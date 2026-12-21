const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  assertMemoryHeadroom,
  installStackCleanup,
  sweepStaleStackProcesses,
  writeSuiteSettings,
  xdgIsolationEnv,
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const SF_ROOT = path.join(path.dirname(PRODUCT_ROOT), 'StudioFramework');
const BIN = path.join(PRODUCT_ROOT, 'bin', 'pi-agent-studio.mjs');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const RUN_ID = `daemon-check-${process.pid}-${Date.now()}`;
const TMPROOT = path.join(os.tmpdir(), 'studio-daemon-check');
const BASE = path.join(TMPROOT, RUN_ID);
const BASE2 = path.join(BASE, 'b2');
const WT = path.join(BASE, '.branch');
const PAIR = path.join(WT, 'daemon');
const PAIR2 = path.join(BASE2, 'pair-noci');
const STATE = path.join(BASE, 'state', 'pi-agent-studio');
const STATE2 = path.join(BASE2, 'state', 'pi-agent-studio');
const STUB_STATE_DIR = path.join(BASE, 'stub-state');
const STATUS_FILE = path.join(STATE, 'daemon-status.json');
const STATUS_FILE2 = path.join(STATE2, 'daemon-status.json');
const AUDIT_FILE = path.join(STATE, 'audit.log');
const AUDIT_FILE2 = path.join(STATE2, 'audit.log');
const STAMP = 'studio-daemon-check';
const POLL_MS = '250';
const RETRY_MS = '300';
const RETRY_BUDGET = 10;

for (const key of Object.keys(process.env)) {
  if (key.startsWith('PI_STUDIO_') || key === 'PI_API_PROXY') delete process.env[key];
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function makeReporter() {
  let failed = false;
  const report = (name, ok, extra = '') => {
    console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) failed = true;
  };
  return { report, isFailed: () => failed };
}

function sh(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (res.status !== 0 && !opts.allowFail) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res;
}

function envFor(root, pairRoot, extra = {}) {
  return {
    ...process.env,
    ...xdgIsolationEnv(root),
    PI_STUDIO_APP_DIR: pairRoot,
    SF_SUITE_STACK_STAMP: STAMP,
    PI_SDK_DIR: STUB_SDK,
    STUB_STATE_DIR,
    PI_STUDIO_DAEMON_POLL_MS: POLL_MS,
    PI_STUDIO_DAEMON_RETRY_MS: RETRY_MS,
    ...extra,
  };
}

function studioSync(args, env = {}, timeoutMs = 120000) {
  return spawnSync('node', [BIN, ...args], {
    cwd: PRODUCT_ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: envFor(BASE, PAIR, env),
  });
}

function getJson(port, p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p }, (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(out));
          } catch {
            resolve(null);
          }
        });
      })
      .on('error', reject);
  });
}

function probePort(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', () => resolve(0));
    req.setTimeout(2000, () => {
      req.destroy();
      resolve(0);
    });
  });
}

async function waitHealthy(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const h = await getJson(port, '/api/health');
      if (h?.ok && !h.draining) return h;
    } catch {}
    await delay(250);
  }
  return null;
}

async function waitFor(fn, timeoutMs, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(stepMs);
  }
  return null;
}

async function waitForExit(child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return child.exitCode;
    await delay(100);
  }
  return null;
}

async function stopDaemon(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {}
  await waitForExit(child, 15000);
}

function pidfile(service) {
  const file = path.join(STATE, 'pids', `${service}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function auditEntries(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const daemonAudit = (action, file = AUDIT_FILE) => auditEntries(file).filter((e) => e.action === action);

function spawnDaemon(envExtra = {}) {
  const child = spawn('node', [BIN, 'daemon'], {
    cwd: PRODUCT_ROOT,
    env: envFor(BASE, PAIR, envExtra),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.errText = '';
  child.stdout.on('data', (d) => (child.errText += d));
  child.stderr.on('data', (d) => (child.errText += d));
  procs.push(child);
  return child;
}

const procs = [];

function setupPair() {
  fs.mkdirSync(WT, { recursive: true });
  sh('git', ['worktree', 'add', '--detach', path.join(PAIR, 'pi-agent-studio'), 'HEAD'], {
    cwd: PRODUCT_ROOT,
  });
  sh('git', ['worktree', 'add', '--detach', path.join(PAIR, 'StudioFramework'), 'HEAD'], {
    cwd: SF_ROOT,
  });
  sh('cp', ['-r', `${path.join(PRODUCT_ROOT, 'src')}/.`, path.join(PAIR, 'pi-agent-studio', 'src')]);
  sh('cp', ['-r', `${path.join(PRODUCT_ROOT, 'bin')}/.`, path.join(PAIR, 'pi-agent-studio', 'bin')]);
  fs.copyFileSync(
    path.join(PRODUCT_ROOT, 'vite.config.ts'),
    path.join(PAIR, 'pi-agent-studio', 'vite.config.ts'),
  );
  fs.symlinkSync(
    path.join(PRODUCT_ROOT, 'node_modules'),
    path.join(PAIR, 'pi-agent-studio', 'node_modules'),
    'dir',
  );
  fs.symlinkSync(
    path.join(SF_ROOT, 'node_modules'),
    path.join(PAIR, 'StudioFramework', 'node_modules'),
    'dir',
  );
}

async function main() {
  const { report, isFailed } = makeReporter();
  assertMemoryHeadroom({ label: 'daemon' });
  sweepStaleStackProcesses(STAMP, { label: 'daemon' });
  const { cleanup: cleanupRef } = installStackCleanup({ procs, stamp: STAMP, label: 'daemon' });
  const suiteSettings = await writeSuiteSettings(BASE);
  const backendPort = suiteSettings.backendPort;
  const webPort = suiteSettings.webPort;
  let daemon = null;
  let daemon2 = null;

  try {
    setupPair();

    daemon = spawnDaemon();
    const bootHealth = await waitHealthy(backendPort, 60000);
    report(
      'daemon boots the stack against an isolated XDG home (backend healthy, settings port)',
      !!bootHealth,
      `:${backendPort} ${daemon.errText.slice(0, 120)}`,
    );
    const webUp = await waitFor(async () => (await probePort(webPort)) === 200, 60000);
    report('daemon boots web (vite serving on the settings port)', !!webUp, `:${webPort}`);
    const backendRec = pidfile('backend');
    const webRec = pidfile('web');
    report(
      'pidfiles land in the isolated state home with suite-pinned ports',
      backendRec?.port === backendPort && webRec?.port === webPort,
      `backend=${backendRec?.port} web=${webRec?.port}`,
    );
    const bootAudited = await waitFor(
      () =>
        daemonAudit('daemon-boot').length >= 1 && daemonAudit('daemon-up').some((e) => e.reason === 'boot'),
      10000,
    );
    report(
      'daemon boot is audited (daemon-boot + daemon-up boot)',
      !!bootAudited,
      bootAudited
        ? ''
        : `boot=${daemonAudit('daemon-boot').length} upBoot=${daemonAudit('daemon-up').filter((e) => e.reason === 'boot').length}`,
    );
    report(
      'npm ci bootstrap is skipped when node_modules is present',
      daemonAudit('daemon-bootstrap').length === 0,
      '',
    );

    const oldPid = backendRec?.pid;
    process.kill(oldPid, 'SIGKILL');
    const respawned = await waitFor(() => {
      const rec = pidfile('backend');
      return rec?.pid && rec.pid !== oldPid ? rec : null;
    }, 30000);
    const backHealthy = respawned ? await waitHealthy(backendPort, 20000) : null;
    report(
      'daemon restarts a SIGKILLed backend by pidfile pid (new pid, healthy)',
      !!respawned && !!backHealthy,
      `${oldPid} → ${respawned?.pid}`,
    );
    const respawnAudited = respawned
      ? await waitFor(() => daemonAudit('daemon-up').some((e) => e.reason === 'supervise:backend'), 10000)
      : null;
    report('daemon-driven restart is audited (supervise:backend)', !!respawnAudited, '');

    const upsBefore = daemonAudit('daemon-up').length;
    const failsBefore = daemonAudit('daemon-retry-failed').length;
    const restartRes = studioSync(['restart', 'backend', '--yes']);
    const afterRestartPid = pidfile('backend')?.pid;
    await delay(3000);
    const stablePid = pidfile('backend')?.pid;
    report(
      'a CLI restart backend in flight is not fought (exit 0, single new pid, no daemon attempts)',
      restartRes.status === 0 &&
        !!afterRestartPid &&
        stablePid === afterRestartPid &&
        daemonAudit('daemon-up').length === upsBefore &&
        daemonAudit('daemon-retry-failed').length === failsBefore,
      `exit=${restartRes.status} pid ${afterRestartPid}→${stablePid} ups ${upsBefore}→${daemonAudit('daemon-up').length} fails ${failsBefore}→${daemonAudit('daemon-retry-failed').length} stderr=${restartRes.stderr.slice(0, 120)}`,
    );
    report('daemon keeps supervising through the CLI restart window', daemon.exitCode === null, '');

    const serverEntry = path.join(PAIR, 'pi-agent-studio', 'src', 'pi-studio', 'server', 'index.mjs');
    fs.renameSync(serverEntry, `${serverEntry}.bak`);
    process.kill(stablePid, 'SIGKILL');
    const status = await waitFor(() => readJson(STATUS_FILE), 60000);
    report(
      'daemon exhausts the retry budget against a broken boot and enters gave-up',
      status?.gaveUp === true,
      JSON.stringify(status)?.slice(0, 120),
    );
    report(
      'gave-up status records reason, timestamps and the attempt count',
      !!status?.reason && !!status?.gaveUpAt && !!status?.firstFailedAt && status.attempts === RETRY_BUDGET,
      JSON.stringify(status)?.slice(0, 160),
    );
    report('gave-up transition is audited', daemonAudit('daemon-gave-up').length >= 1, '');
    report(
      'ten failed attempts were audited before gave-up',
      daemonAudit('daemon-retry-failed').length === RETRY_BUDGET,
      `count=${daemonAudit('daemon-retry-failed').length}`,
    );
    const attemptsAtGaveUp = daemonAudit('daemon-retry-failed').length;
    await delay(4000);
    report(
      'gave-up stops retrying (no further attempts in the window)',
      daemonAudit('daemon-retry-failed').length === attemptsAtGaveUp,
      `${attemptsAtGaveUp}→${daemonAudit('daemon-retry-failed').length}`,
    );
    report('no backend process remains while gave-up', !pidfile('backend')?.pid, '');

    fs.renameSync(`${serverEntry}.bak`, serverEntry);
    const upRes = studioSync(['up']);
    report(
      'explicit up brings the stack back on the broken-then-fixed pair',
      upRes.status === 0,
      `exit=${upRes.status} stderr=${upRes.stderr.slice(0, 120)}`,
    );
    report('explicit up clears the gave-up status file', !fs.existsSync(STATUS_FILE), '');
    const cleared = await waitFor(() => daemonAudit('daemon-gave-up-cleared').length >= 1, 15000);
    report('daemon observes the clear and re-engages (audited)', !!cleared, '');
    const clearedPid = pidfile('backend')?.pid;
    const upsAtClear = daemonAudit('daemon-up').length;
    process.kill(clearedPid, 'SIGKILL');
    const respawn2 = await waitFor(async () => {
      const rec = pidfile('backend');
      if (!rec?.pid || rec.pid === clearedPid) return null;
      const h = await getJson(backendPort, '/api/health').catch(() => null);
      if (!h?.ok) return null;
      return daemonAudit('daemon-up').length === upsAtClear + 1 ? rec : null;
    }, 30000);
    report(
      'post-clear crash respawns again (retry budget reset, supervision live)',
      !!respawn2 && daemonAudit('daemon-up').length === upsAtClear + 1,
      `ups ${upsAtClear}→${daemonAudit('daemon-up').length} fails ${daemonAudit('daemon-retry-failed').length} respawn=${respawn2?.pid ?? 'none'} daemon-tail=${daemon.errText.slice(-400)}`,
    );

    daemon.kill('SIGTERM');
    const daemonExit = await waitForExit(daemon, 60000);
    report('SIGTERM: daemon exits 0 (graceful)', daemonExit === 0, `exit=${daemonExit}`);
    const webGone = await waitFor(async () => (await probePort(webPort)) === 0, 10000);
    const backendGone = await waitFor(async () => (await probePort(backendPort)) === 0, 10000);
    report(
      'SIGTERM: stack down (pidfiles gone, ports released)',
      !pidfile('backend')?.pid && !pidfile('web')?.pid && !!webGone && !!backendGone,
      `web=${webGone} backend=${backendGone}`,
    );
    report('SIGTERM: status file removed on shutdown', !fs.existsSync(STATUS_FILE), '');

    fs.mkdirSync(path.join(PAIR2, 'pi-agent-studio'), { recursive: true });
    fs.writeFileSync(
      path.join(PAIR2, 'pi-agent-studio', 'package.json'),
      '{"name":"broken-pair","private":true}\n',
    );
    await writeSuiteSettings(BASE2);
    daemon2 = spawn('node', [BIN, 'daemon'], {
      cwd: PRODUCT_ROOT,
      env: envFor(BASE2, PAIR2),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    daemon2.errText = '';
    daemon2.stdout.on('data', (d) => (daemon2.errText += d));
    daemon2.stderr.on('data', (d) => (daemon2.errText += d));
    procs.push(daemon2);
    const bootstrap = await waitFor(() => {
      const entries = daemonAudit('daemon-bootstrap', AUDIT_FILE2);
      return entries.length >= 1 ? entries[0] : null;
    }, 30000);
    report(
      'npm ci bootstrap runs when node_modules is missing (audited; fails on a lockfile-less pair)',
      bootstrap?.step === 'npm-ci' && bootstrap?.status === 'failed',
      JSON.stringify(bootstrap)?.slice(0, 120),
    );
    const status2 = await waitFor(() => readJson(STATUS_FILE2), 60000);
    report(
      'daemon gives up on a boot that cannot start (status file in the state home)',
      status2?.gaveUp === true,
      JSON.stringify(status2)?.slice(0, 120),
    );
    daemon2.kill('SIGTERM');
    const daemon2Exit = await waitForExit(daemon2, 30000);
    report('SIGTERM exits 0 even when the stack never came up', daemon2Exit === 0, `exit=${daemon2Exit}`);
    report(
      'daemon shutdown removes the gave-up status file (daemon restart clears gave-up)',
      !fs.existsSync(STATUS_FILE2),
      '',
    );
  } finally {
    await stopDaemon(daemon);
    await stopDaemon(daemon2);
    try {
      studioSync(['down', '--yes'], {}, 60000);
    } catch {}
    try {
      sh('git', ['worktree', 'remove', '--force', path.join(PAIR, 'pi-agent-studio')], {
        cwd: PRODUCT_ROOT,
        allowFail: true,
      });
    } catch {}
    try {
      sh('git', ['worktree', 'remove', '--force', path.join(PAIR, 'StudioFramework')], {
        cwd: SF_ROOT,
        allowFail: true,
      });
    } catch {}
    if (!process.env.KEEPDIR) fs.rmSync(TMPROOT, { recursive: true, force: true });
    cleanupRef();
  }

  if (isFailed()) {
    console.log('\nDAEMON CHECKS FAILED');
    process.exit(1);
  }
  console.log('\nALL DAEMON CHECKS PASSED');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
