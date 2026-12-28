const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const CGROUP_V2 = '/sys/fs/cgroup/memory.current';
const CGROUP_V2_MAX = '/sys/fs/cgroup/memory.max';
const CGROUP_V2_STAT = '/sys/fs/cgroup/memory.stat';

function livePids() {
  const out = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    out.push(Number(entry));
  }
  return out;
}

const STAMP_ENV_KEY = 'SF_SUITE_STACK_STAMP';

function pidEnvStampMatches(pid, marker) {
  try {
    const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    return env.split('\0').includes(`${STAMP_ENV_KEY}=${marker}`);
  } catch {
    return false;
  }
}

function protectedPidSet() {
  const spared = new Set([process.pid]);
  const seen = new Set();
  let pid = process.pid;
  while (pid > 0 && !seen.has(pid)) {
    seen.add(pid);
    spared.add(pid);
    let ppid = 0;
    let session = 0;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat
        .slice(stat.lastIndexOf(')') + 1)
        .trim()
        .split(/\s+/);
      ppid = Number(fields[1]);
      session = Number(fields[3]);
    } catch {
      break;
    }
    if (Number.isFinite(session) && session > 0) spared.add(session);
    if (!Number.isFinite(ppid) || ppid <= 0) break;
    pid = ppid;
  }
  return spared;
}

function sweepStaleStackProcesses(marker, { label = 'suite' } = {}) {
  const spared = protectedPidSet();
  let killed = 0;
  for (const pid of livePids()) {
    if (spared.has(pid)) continue;
    if (!pidEnvStampMatches(pid, marker)) continue;
    try {
      process.kill(pid, 0);
      process.kill(pid, 9);
      killed += 1;
    } catch {}
  }
  if (killed > 0) {
    console.log(`  [${label}] swept ${killed} stale process(es) from a previous run`);
  }
  return killed;
}

function cgroupMemory() {
  try {
    const total = Number(fs.readFileSync(CGROUP_V2, 'utf8'));
    const maxRaw = fs.readFileSync(CGROUP_V2_MAX, 'utf8').trim();
    const max = maxRaw === 'max' ? null : Number(maxRaw);
    const stat = {};
    for (const line of fs.readFileSync(CGROUP_V2_STAT, 'utf8').split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length === 2) stat[parts[0]] = Number(parts[1]);
    }
    const held = (stat.anon ?? 0) + (stat.kernel ?? 0);
    const reclaimable = Math.max(0, total - held);
    return {
      used: Math.min(held, total),
      total,
      reclaimable,
      max,
      ratio: max ? Math.min(held, total) / max : 0,
    };
  } catch {
    return { used: 0, total: 0, reclaimable: 0, max: null, ratio: 0 };
  }
}

function assertMemoryHeadroom({ threshold = 0.75, label = 'suite' } = {}) {
  const m = cgroupMemory();
  if (m.max && m.ratio > threshold) {
    console.error(
      `[${label}] refusing to start: cgroup held memory at ${(m.ratio * 100).toFixed(0)}% ` +
        `(${(m.used / 1048576).toFixed(0)}MB of ${(m.max / 1048576).toFixed(0)}MB anon+kernel, ` +
        `${(m.reclaimable / 1048576).toFixed(0)}MB auto-reclaimable cache not counted, ` +
        `threshold ${(threshold * 100).toFixed(0)}%). ` +
        `Sweep stale stack processes first (studio doctor --fix) — an OOM kill here takes down the product stacks.`,
    );
    process.exit(3);
  }
  return m;
}

function suiteStudioRoot(stamp) {
  const safe = String(stamp).replace(/[^a-zA-Z0-9._-]+/g, '-');
  return path.join(os.tmpdir(), 'pi-studio-suite-root', `${safe}-${process.pid}`);
}

function xdgIsolationEnv(root) {
  return {
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_STATE_HOME: path.join(root, 'state'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    PI_STUDIO_APP_DIR: path.join(root, 'app'),
  };
}

function pickSuitePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function writeSuiteSettings(root, opts = {}) {
  const settings = {
    webPort: opts.webPort ?? (await pickSuitePort()),
    backendPort: opts.backendPort ?? (await pickSuitePort()),
    host: opts.host ?? '127.0.0.1',
  };
  if (opts.cwd) settings.cwd = opts.cwd;
  if (opts.serve) settings.serve = opts.serve;
  const dir = path.join(root, 'config', 'pi-agent-studio');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  return settings;
}

function spawnStackProc(spawn, stamp, cmd, args, opts = {}) {
  if (process.env.STUDIO_BOX === 'cockpit') {
    console.error(
      "[suite-stack] STUDIO_BOX=cockpit — suites belong in a dev box (development-pipeline's env.mjs creates one; sessions inside it run bash there)",
    );
  }
  return spawn(cmd, args, {
    ...opts,
    env: { ...xdgIsolationEnv(suiteStudioRoot(stamp)), ...opts.env, [STAMP_ENV_KEY]: stamp },
  });
}

function installStackCleanup({ procs, stamp, browserRef, label = 'suite' }) {
  const isLive = (p) => !!p && p.exitCode === null && p.signalCode === null;
  let browserClosed = false;
  let armed = false;
  let escalated = false;
  const termed = new Set();
  const closeBrowser = () => {
    if (browserClosed) return;
    browserClosed = true;
    try {
      browserRef?.current?.close?.();
    } catch {}
  };
  const termProcs = () => {
    for (const p of procs) {
      if (!isLive(p) || termed.has(p)) continue;
      termed.add(p);
      try {
        p.kill('SIGTERM');
      } catch {}
    }
  };
  const escalate = () => {
    if (escalated) return 0;
    escalated = true;
    for (const p of procs) {
      if (!isLive(p)) continue;
      try {
        p.kill(9);
      } catch {}
    }
    return sweepStaleStackProcesses(stamp, { label });
  };
  const cleanup = () => {
    closeBrowser();
    termProcs();
    if (armed || escalated) return;
    armed = true;
    setTimeout(escalate, 1500).unref();
  };
  const waitProcsDead = (graceMs) =>
    new Promise((resolve) => {
      const deadline = Date.now() + graceMs;
      const poll = setInterval(() => {
        if (procs.every((p) => !isLive(p)) || Date.now() > deadline) {
          clearInterval(poll);
          resolve();
        }
      }, 50);
    });
  const cleanupAndWait = async (graceMs = 1500) => {
    closeBrowser();
    termProcs();
    await waitProcsDead(graceMs);
    return escalate();
  };
  process.on('SIGTERM', () => {
    cleanupAndWait().then(() => process.exit(1));
  });
  process.on('SIGINT', () => {
    cleanupAndWait().then(() => process.exit(1));
  });
  process.on('exit', cleanup);
  return { cleanup, cleanupAndWait };
}

function waitForFunction(page, fn, arg, opts = {}) {
  return page.waitForFunction(fn, arg, { ...opts, polling: 100 });
}

module.exports = {
  assertMemoryHeadroom,
  cgroupMemory,
  installStackCleanup,
  spawnStackProc,
  suiteStudioRoot,
  sweepStaleStackProcesses,
  waitForFunction,
  writeSuiteSettings,
  xdgIsolationEnv,
};
