const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { writeSuiteSettings, xdgIsolationEnv } = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const SF_ROOT = path.join(path.dirname(PRODUCT_ROOT), 'StudioFramework');
const BIN = path.join(PRODUCT_ROOT, 'bin', 'pi-agent-studio.mjs');
const workspaceHooksDir = () => {
  const segs = PRODUCT_ROOT.split(path.sep);
  const bi = segs.indexOf('.branch');
  return path.join(bi > 0 ? segs.slice(0, bi).join(path.sep) : path.dirname(PRODUCT_ROOT), 'hooks');
};
const RUN_ID = `studio-cli-check-${process.pid}-${Date.now()}`;
const TMPROOT = path.join(os.tmpdir(), 'studio-cli-check');
const BASE = path.join(TMPROOT, RUN_ID);
const WT = path.join(BASE, '.branch');
const PAIR = path.join(WT, 'check');
const CFG = path.join(BASE, 'config', 'pi-agent-studio');
const DATA = path.join(BASE, 'data', 'pi-agent-studio');
const STATE = path.join(BASE, 'state', 'pi-agent-studio');
const CHAT_CWD = path.join(BASE, 'chat-cwd');
const XDG_KEYS = [
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'PI_STUDIO_APP_DIR',
];

for (const key of Object.keys(process.env)) {
  if (key.startsWith('PI_STUDIO_') || key === 'PI_API_PROXY') delete process.env[key];
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const run = (cmd, args, cwd, env) => spawnSync(cmd, args, { cwd, encoding: 'utf8', env: env ?? process.env });

function makeReporter() {
  let failed = false;
  const report = (name, ok, extra = '') => {
    console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) failed = true;
  };
  return { report, isFailed: () => failed };
}

function studio(args, { env = {}, expect = null, label = '', cwd = null } = {}) {
  const res = spawnSync('node', [BIN, ...args], {
    cwd: cwd ?? PRODUCT_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...xdgIsolationEnv(BASE),
      PI_STUDIO_APP_DIR: PAIR,
      ...env,
    },
  });
  if (expect != null && res.status !== expect) {
    console.log(`--- pi-agent-studio ${args.join(' ')} ${label} ---`);
    console.log(res.stdout);
    console.error(res.stderr);
  }
  return res;
}

function sh(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (res.status !== 0 && !opts.allowFail) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res;
}

function pidfile(service) {
  const file = path.join(STATE, 'pids', `${service}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function backendLog() {
  const file = path.join(STATE, 'logs', 'backend.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function portServing(port, hostHeader = null) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/', headers: hostHeader ? { host: hostHeader } : {} },
      (res) => {
        res.resume();
        resolve(true);
      },
    );
    req.on('error', () => resolve(false));
    req.setTimeout(2000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function getJson(port, p, method = 'GET', body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: p, method, headers: { 'content-type': 'application/json' } },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(out));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function procEnviron(pid) {
  return fs.existsSync(`/proc/${pid}/environ`)
    ? fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
    : [];
}

function procArgv(pid) {
  return fs.existsSync(`/proc/${pid}/cmdline`)
    ? fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
    : [];
}

function spawnOccupier(port) {
  const child = spawn('node', ['-e', `require('http').createServer(() => {}).listen(${port}, '127.0.0.1')`], {
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
  return child;
}

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function main() {
  const { report, isFailed } = makeReporter();

  const CHECK_ROOT = TMPROOT;
  if (fs.existsSync(CHECK_ROOT)) {
    let swept = 0;
    for (const pidDir of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
      let cwd = null;
      try {
        cwd = fs.readlinkSync(`/proc/${pidDir}/cwd`);
      } catch {
        continue;
      }
      if (cwd?.startsWith(`${CHECK_ROOT}${path.sep}`)) {
        try {
          process.kill(Number(pidDir), 'SIGKILL');
          swept += 1;
        } catch {}
      }
    }
    if (swept > 0) console.log(`  swept ${swept} leftover process(es) from a prior/killed run`);
  }
  fs.mkdirSync(WT, { recursive: true });

  const HOOKS = process.env.STUDIO_HOOKS_DIR
    ? path.resolve(process.env.STUDIO_HOOKS_DIR)
    : workspaceHooksDir();
  const WORKSPACE_ROOT = path.dirname(workspaceHooksDir());
  const WEP_REPO = fs.existsSync(path.join(WORKSPACE_ROOT, 'references', 'enhancement-proposals', '.git'))
    ? 'enhancement-proposals'
    : 'wep';
  const scratch = path.join(BASE, 'guard-scratch');
  fs.mkdirSync(scratch, { recursive: true });
  run('git', ['init', '-q', '-b', 'main'], scratch);
  run('git', ['config', 'user.email', 'check@studio.local'], scratch);
  run('git', ['config', 'user.name', 'studio-check'], scratch);
  run('git', ['config', 'core.hooksPath', HOOKS], scratch);
  fs.writeFileSync(path.join(scratch, 'code.ts'), 'x\n');
  run('git', ['add', '.'], scratch);
  const g1 = run('git', ['commit', '-qm', 'probe'], scratch);
  report(
    'guard blocks non-docs commit outside .branch',
    g1.status !== 0 && /refusing commit on main/.test(g1.stderr),
    '',
  );
  const g2 = run('git', ['commit', '-qm', 'probe'], scratch, { ...process.env, STUDIO_ALLOW_MAIN: '1' });
  report('STUDIO_ALLOW_MAIN overrides the main rule', g2.status === 0, g2.stderr);
  fs.writeFileSync(path.join(scratch, 'notes.md'), 'x\n');
  run('git', ['add', '.'], scratch);
  const g3 = run('git', ['commit', '-qm', 'docs'], scratch);
  report(
    'docs-only commit on main refused',
    g3.status !== 0 && /refusing commit on main/.test(g3.stderr),
    g3.stderr,
  );
  const g3a = run('git', ['commit', '-qm', 'docs'], scratch, { ...process.env, STUDIO_ALLOW_MAIN: '1' });
  report('STUDIO_ALLOW_MAIN allows the docs-only commit on main', g3a.status === 0, g3a.stderr);
  run('git', ['checkout', '-q', '-b', 'feat'], scratch);
  fs.writeFileSync(path.join(scratch, 'feat.ts'), 'x\n');
  run('git', ['add', '.'], scratch);
  run('git', ['commit', '-qm', 'feat'], scratch, { ...process.env, STUDIO_ALLOW_MAIN: '1' });
  run('git', ['checkout', '-q', 'main'], scratch);
  const g4 = run('git', ['merge', '--no-ff', '-qm', 'merge feat', 'feat'], scratch);
  report('merge commits allowed on main (release path)', g4.status === 0, g4.stderr);

  const branchRepo = path.join(BASE, '.branch', 'demo-repo');
  fs.mkdirSync(branchRepo, { recursive: true });
  run('git', ['init', '-q', '-b', 'main'], branchRepo);
  run('git', ['config', 'user.email', 'check@studio.local'], branchRepo);
  run('git', ['config', 'user.name', 'studio-check'], branchRepo);
  run('git', ['config', 'core.hooksPath', HOOKS], branchRepo);
  fs.writeFileSync(path.join(branchRepo, 'code.ts'), 'x\n');
  run('git', ['add', '.'], branchRepo);
  const g5 = run('git', ['commit', '-qm', 'probe'], branchRepo);
  report('commits inside .branch/* allowed', g5.status === 0, g5.stderr);

  const mergeHook = path.join(HOOKS, 'pre-merge-commit');
  if (fs.existsSync(mergeHook)) {
    const mergeScratch = path.join(BASE, 'merge-scratch');
    fs.rmSync(mergeScratch, { recursive: true, force: true });
    fs.mkdirSync(mergeScratch, { recursive: true });
    run('git', ['init', '-q', '-b', 'main'], mergeScratch);
    run('git', ['config', 'user.email', 'check@studio.local'], mergeScratch);
    run('git', ['config', 'user.name', 'studio-check'], mergeScratch);
    run('git', ['config', 'core.hooksPath', HOOKS], mergeScratch);
    fs.writeFileSync(path.join(mergeScratch, 'README.md'), 'base\n');
    run('git', ['add', '.'], mergeScratch);
    run('git', ['commit', '-qm', 'base'], mergeScratch, { ...process.env, STUDIO_ALLOW_MAIN: '1' });
    run('git', ['checkout', '-q', '-b', 'dev'], mergeScratch);
    fs.writeFileSync(path.join(mergeScratch, 'dev.txt'), 'x\n');
    run('git', ['add', '.'], mergeScratch);
    run('git', ['commit', '-qm', 'dev'], mergeScratch, { ...process.env, STUDIO_ALLOW_MAIN: '1' });
    run('git', ['checkout', '-q', 'main'], mergeScratch);
    const m1 = run('git', ['merge', '--no-ff', '-q', 'dev', '-m', 'merge dev'], mergeScratch);
    report(
      'pre-merge-commit lets the sanctioned dev -> main merge through (no .branch refusal; the suites run)',
      m1.status === 0 && !/refusing commit on main/.test(m1.stderr),
      m1.stderr,
    );
    const m2 = run('git', ['log', '--oneline', '-1'], mergeScratch);
    report('the merge commit landed', /merge dev/.test(m2.stdout), m2.stdout.trim());
    fs.rmSync(mergeScratch, { recursive: true, force: true });
  } else {
    console.log(
      `  - SKIP pre-merge-commit is not in the hooks dir yet (staged on the env-management branch until the merge act) — ${HOOKS}`,
    );
  }

  const hookWs = path.join(BASE, 'hook-ws');
  fs.mkdirSync(path.join(hookWs, 'pi-agent-studio', 'skills', 'instruction-writing', 'guard'), {
    recursive: true,
  });
  fs.copyFileSync(
    path.join(PRODUCT_ROOT, 'skills', 'instruction-writing', 'guard', 'check-docs.mjs'),
    path.join(hookWs, 'pi-agent-studio', 'skills', 'instruction-writing', 'guard', 'check-docs.mjs'),
  );
  const nestedRepo = path.join(hookWs, 'references', 'enhancement-proposals');
  fs.mkdirSync(nestedRepo, { recursive: true });
  run('git', ['init', '-q', '-b', 'main'], nestedRepo);
  run('git', ['config', 'user.email', 'check@studio.local'], nestedRepo);
  run('git', ['config', 'user.name', 'studio-check'], nestedRepo);
  run('git', ['config', 'core.hooksPath', HOOKS], nestedRepo);
  fs.writeFileSync(path.join(nestedRepo, 'doc.md'), '[broken](missing.md)\n');
  run('git', ['add', '.'], nestedRepo);
  const hw1 = run('git', ['commit', '-qm', 'docs'], nestedRepo, {
    ...process.env,
    STUDIO_ALLOW_MAIN: '1',
  });
  report(
    'a repository nested under references/ is guarded: the hook walks up to the workspace root and the workspace docs guard refuses a broken link',
    hw1.status !== 0 && /check:docs failed/.test(hw1.stderr),
    hw1.stderr,
  );
  fs.writeFileSync(path.join(nestedRepo, 'doc.md'), '[ok](doc.md)\n');
  run('git', ['add', '.'], nestedRepo);
  const hw2 = run('git', ['commit', '-qm', 'docs'], nestedRepo, {
    ...process.env,
    STUDIO_ALLOW_MAIN: '1',
  });
  report('a repository nested under references/ passes once the link resolves', hw2.status === 0, hw2.stderr);

  sh('git', ['worktree', 'add', '--detach', path.join(PAIR, 'pi-agent-studio'), 'HEAD'], {
    cwd: PRODUCT_ROOT,
  });
  sh('git', ['worktree', 'add', '--detach', path.join(PAIR, 'StudioFramework'), 'HEAD'], {
    cwd: SF_ROOT,
  });
  sh('cp', ['-r', `${path.join(PRODUCT_ROOT, 'src')}/.`, path.join(PAIR, 'pi-agent-studio', 'src')]);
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

  const stampPast = new Date(Date.now() - 60_000);
  const stampWalk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
        stampWalk(full);
      } else {
        fs.utimesSync(full, stampPast, stampPast);
      }
    }
  };
  for (const rel of ['src/pi-nest', 'src/pi-studio/server']) {
    stampWalk(path.join(PAIR, 'pi-agent-studio', rel));
  }

  const suiteSettings = await writeSuiteSettings(BASE, { cwd: CHAT_CWD });
  report(
    'suite settings.json lands in the isolated config home (own ports, never the product ports)',
    fs.existsSync(path.join(CFG, 'settings.json')) &&
      suiteSettings.webPort !== 17000 &&
      suiteSettings.backendPort !== 7494,
    JSON.stringify(suiteSettings),
  );

  try {
    const pairRepo = path.join(PAIR, 'pi-agent-studio');
    const hookGit = ['-c', `core.hooksPath=${HOOKS}`];
    fs.writeFileSync(path.join(pairRepo, 'lintprobe.mjs'), 'const x = "double";\n');
    sh('git', [...hookGit, 'add', 'lintprobe.mjs'], { cwd: pairRepo });
    const b1 = run('git', [...hookGit, 'commit', '-qm', 'lint probe'], pairRepo);
    report(
      'pre-commit blocks lint errors (biome gate)',
      b1.status !== 0 && /biome|lint/.test(b1.stdout + b1.stderr),
      b1.stdout.slice(0, 80),
    );
    fs.writeFileSync(path.join(pairRepo, 'lintprobe.mjs'), "export const x = 'single';\n");
    sh('git', [...hookGit, 'add', 'lintprobe.mjs'], { cwd: pairRepo });
    const b2 = run('git', [...hookGit, 'commit', '-qm', 'lint probe fixed'], pairRepo);
    report('pre-commit passes when biome-clean', b2.status === 0, b2.stderr);

    const upRes = studio(['up'], { expect: 0, label: 'up' });
    report(
      'pi-agent-studio up starts the stack (no -i, implicit deployment)',
      upRes.status === 0,
      upRes.stderr,
    );

    const backendRec = pidfile('backend');
    const webRec = pidfile('web');
    report(
      'backend port comes from the config home settings.json',
      backendRec?.port === suiteSettings.backendPort,
      `${backendRec?.port} vs ${suiteSettings.backendPort}`,
    );
    report(
      'web port comes from the config home settings.json',
      webRec?.port === suiteSettings.webPort,
      `${webRec?.port} vs ${suiteSettings.webPort}`,
    );
    report(
      'pidfiles live flat in the XDG state home (no instance nesting)',
      fs.existsSync(path.join(STATE, 'pids', 'backend.json')) &&
        !fs.existsSync(path.join(STATE, 'instances')),
      '',
    );

    const health = await getJson(suiteSettings.backendPort, '/api/health');
    report('backend healthy (merged agents + HTTP in one process)', !!health?.ok && health.nest === true);

    const chat = await getJson(suiteSettings.backendPort, '/api/new-chat', 'POST', {});
    report(
      'new chats land in the data home sessions root',
      typeof chat?.file === 'string' && chat.file.startsWith(path.join(DATA, 'sessions')),
      chat?.file ?? 'no file',
    );

    const injectedWiring = procEnviron(backendRec?.pid).filter((v) =>
      /^(PI_STUDIO_HOST|PI_STUDIO_SESSIONS|PI_STUDIO_CWD|PI_STUDIO_DB_PATH|PI_STUDIO_SPILL_PATH|PI_STUDIO_STATES_PATH)=/.test(
        v,
      ),
    );
    report(
      'backend is wired via argv — CLI injects no wiring env',
      backendRec?.pid > 0 && injectedWiring.length === 0,
      injectedWiring.join(' '),
    );
    report(
      'backend environ carries no PI_STUDIO_DIR (the variable is retired)',
      !procEnviron(backendRec?.pid).some((v) => v.startsWith('PI_STUDIO_DIR=')),
      '',
    );
    const injectedXdg = procEnviron(backendRec?.pid).filter((v) =>
      /^XDG_(CONFIG|DATA|STATE|CACHE)_HOME=/.test(v),
    );
    report(
      'backend inherits the four XDG homes verbatim (per-deployment env, nothing injected)',
      backendRec?.pid > 0 &&
        injectedXdg.length === 4 &&
        injectedXdg.includes(`XDG_CONFIG_HOME=${path.join(BASE, 'config')}`) &&
        injectedXdg.includes(`XDG_DATA_HOME=${path.join(BASE, 'data')}`),
      injectedXdg.join(' ') || 'missing',
    );
    const backendArgv = procArgv(backendRec?.pid);
    const argvHas = (flag, value) => {
      const i = backendArgv.indexOf(`--${flag}`);
      return i >= 0 && backendArgv[i + 1] === value;
    };
    report(
      'backend argv wires --port/--sessions/--db/--spill from the deployment record',
      argvHas('port', String(suiteSettings.backendPort)) &&
        argvHas('sessions', path.join(DATA, 'sessions')) &&
        argvHas('db', path.join(DATA, 'studio.db')) &&
        argvHas('spill', path.join(DATA, 'backend-spill.json')),
      backendArgv.join(' ').slice(0, 160),
    );
    report(
      'backend argv carries --cwd pinned by settings.json cwd',
      argvHas('cwd', CHAT_CWD),
      backendArgv.join(' ').slice(0, 160),
    );
    report(
      'web environ carries no PI_API_PROXY (proxy target from the pidfile record)',
      webRec?.pid > 0 && !procEnviron(webRec?.pid).some((v) => v.startsWith('PI_API_PROXY=')),
      '',
    );
    report(
      'web pidfile records the backend port',
      webRec?.backendPort === suiteSettings.backendPort,
      `${webRec?.backendPort} vs ${suiteSettings.backendPort}`,
    );
    const viaWeb = await getJson(suiteSettings.webPort, '/api/health');
    report(
      '/api proxies through web to the argv-wired backend (XDG-state pidfile lookup)',
      !!viaWeb?.ok,
      JSON.stringify(viaWeb)?.slice(0, 80),
    );

    const upAgain = studio(['up'], { expect: 0, label: 'up idempotent' });
    report(
      'up is idempotent: a live pidfile with a healthy probe is adopted',
      upAgain.status === 0 && pidfile('backend')?.pid === backendRec.pid && /already up/.test(upAgain.stdout),
      upAgain.stdout.slice(0, 120),
    );

    const statusJson = studio(['status', '--json'], { expect: 0, label: 'status json' });
    let statusParsed = null;
    try {
      statusParsed = JSON.parse(statusJson.stdout);
    } catch {}
    report(
      'status --json reports both services with settings ports',
      statusParsed?.services?.backend?.state === 'up' &&
        statusParsed?.services?.backend?.port === suiteSettings.backendPort &&
        statusParsed?.services?.web?.state === 'up' &&
        statusParsed?.services?.web?.port === suiteSettings.webPort,
      statusJson.stdout.slice(0, 160),
    );
    const statusHuman = studio(['status'], { expect: 0, label: 'status' });
    report(
      'status renders the single-stack table',
      /SERVICE/.test(statusHuman.stdout) &&
        /backend/.test(statusHuman.stdout) &&
        /web/.test(statusHuman.stdout),
      statusHuman.stdout.split('\n').slice(0, 3).join(' | '),
    );

    const logsRes = studio(['logs', 'backend'], { expect: 0, label: 'logs' });
    report('logs tails the managed backend log', logsRes.status === 0 && logsRes.stdout.trim() !== '', '');

    const phAdd = studio(
      [
        'peak-hours',
        'add',
        '--model',
        'cli-pro/m1',
        '--start',
        '14:00',
        '--end',
        '18:00',
        '--offset',
        'UTC+8',
      ],
      { label: 'peak-hours add' },
    );
    let phAll = await getJson(suiteSettings.backendPort, '/api/peak-hours');
    const phEntry = (phAll?.entries ?? []).find((e) => e.key === 'cli-pro/m1');
    report(
      'peak-hours add creates the window with canonical UTC',
      phAdd.status === 0 &&
        /created/.test(phAdd.stdout) &&
        phEntry?.startUtc === '06:00' &&
        phEntry?.endUtc === '10:00' &&
        phEntry?.utcOffset === 480 &&
        phEntry?.enabled === true &&
        Array.isArray(phEntry?.weekdays) &&
        phEntry?.weekdays.join() === '0,1,2,3,4,5,6',
      `exit=${phAdd.status} out=${phAdd.stdout.trim().slice(0, 80)} entry=${JSON.stringify(phEntry)}`,
    );

    const phAgain = studio(
      ['peak-hours', 'add', '--model', 'cli-pro/m1', '--start', '14:00', '--end', '18:00', '--offset', '480'],
      { label: 'peak-hours add again' },
    );
    phAll = await getJson(suiteSettings.backendPort, '/api/peak-hours');
    report(
      're-adding an identical window is an idempotent skip (minutes offset form)',
      phAgain.status === 0 &&
        /skip/.test(phAgain.stdout) &&
        /0 created, 1 skipped/.test(phAgain.stdout) &&
        (phAll?.entries ?? []).filter((e) => e.key === 'cli-pro/m1').length === 1,
      `exit=${phAgain.status} out=${phAgain.stdout.trim().slice(0, 80)}`,
    );

    const phWeekdays = studio(
      [
        'peak-hours',
        'add',
        '--model',
        'cli-pro/m3',
        '--start',
        '09:00',
        '--end',
        '12:00',
        '--weekdays',
        'mon-fri',
      ],
      { label: 'peak-hours add weekdays' },
    );
    phAll = await getJson(suiteSettings.backendPort, '/api/peak-hours');
    const phM3 = (phAll?.entries ?? []).find((e) => e.key === 'cli-pro/m3');
    report(
      'add --weekdays mon-fri stores working days only',
      phWeekdays.status === 0 &&
        phM3?.weekdays?.join() === '1,2,3,4,5' &&
        /Mon–Fri/.test(phWeekdays.stdout) &&
        /cli-pro\/m3/.test(phWeekdays.stdout),
      `exit=${phWeekdays.status} out=${phWeekdays.stdout.trim().slice(0, 80)} m3=${JSON.stringify(phM3?.weekdays)}`,
    );

    const phList = studio(['peak-hours', 'list'], { label: 'peak-hours list' });
    report(
      'peak-hours list shows key, window and UTC equivalent',
      phList.status === 0 &&
        /cli-pro\/m1/.test(phList.stdout) &&
        /\(UTC\+8\) 14:00-18:00/.test(phList.stdout) &&
        /\(UTC\) 06:00-10:00/.test(phList.stdout) &&
        /cli-pro\/m3.*Mon–Fri/.test(phList.stdout.replace(/\s+/g, ' ')) &&
        /cli-pro\/m1[^\n]*daily/.test(phList.stdout),
      phList.stdout.split('\n').slice(0, 4).join(' | '),
    );

    const phBadWeekdays = studio(
      [
        'peak-hours',
        'add',
        '--model',
        'cli-pro/m2',
        '--start',
        '09:00',
        '--end',
        '12:00',
        '--weekdays',
        'soonday',
      ],
      { label: 'peak-hours bad weekdays' },
    );
    report(
      'an unparsable --weekdays is rejected client-side',
      phBadWeekdays.status === 2 && /--weekdays/.test(phBadWeekdays.stderr),
      `exit=${phBadWeekdays.status}`,
    );

    const phNoProvider = studio(
      ['peak-hours', 'add', '--provider', 'no-such-provider-zzz', '--start', '14:00', '--end', '18:00'],
      { label: 'peak-hours unknown provider' },
    );
    report(
      'adding for an unknown provider fails with exit 2',
      phNoProvider.status === 2 && /no models/.test(phNoProvider.stderr + phNoProvider.stdout),
      `exit=${phNoProvider.status}`,
    );

    const phNoStart = studio(['peak-hours', 'add', '--model', 'cli-pro/m2', '--end', '18:00'], {
      label: 'peak-hours missing start',
    });
    report(
      'missing --start is a usage error',
      phNoStart.status === 2 && /--start and --end are required/.test(phNoStart.stderr),
      `exit=${phNoStart.status}`,
    );

    const phBadOffset = studio(
      [
        'peak-hours',
        'add',
        '--model',
        'cli-pro/m2',
        '--start',
        '14:00',
        '--end',
        '18:00',
        '--offset',
        'UTC+25',
      ],
      { label: 'peak-hours bad offset' },
    );
    report(
      'an out-of-range offset is rejected client-side',
      phBadOffset.status === 2 && /--offset/.test(phBadOffset.stderr),
      `exit=${phBadOffset.status}`,
    );

    if (phEntry?.id) {
      const phDisable = studio(['peak-hours', 'disable', phEntry.id], { label: 'peak-hours disable' });
      phAll = await getJson(suiteSettings.backendPort, '/api/peak-hours');
      report(
        'disable toggles the window off',
        phDisable.status === 0 && (phAll?.entries ?? []).find((e) => e.id === phEntry.id)?.enabled === false,
        `exit=${phDisable.status}`,
      );
      const phEnable = studio(['peak-hours', 'enable', phEntry.id], { label: 'peak-hours enable' });
      phAll = await getJson(suiteSettings.backendPort, '/api/peak-hours');
      report(
        'enable toggles the window back on',
        phEnable.status === 0 && (phAll?.entries ?? []).find((e) => e.id === phEntry.id)?.enabled === true,
        `exit=${phEnable.status}`,
      );
    }

    const phRm = studio(['peak-hours', 'rm', '--key', 'cli-pro/m1'], { label: 'peak-hours rm' });
    phAll = await getJson(suiteSettings.backendPort, '/api/peak-hours');
    report(
      'rm --key deletes the window',
      phRm.status === 0 &&
        /deleted 1 window/.test(phRm.stdout) &&
        !(phAll?.entries ?? []).some((e) => e.key === 'cli-pro/m1'),
      `exit=${phRm.status} out=${phRm.stdout.trim()}`,
    );

    const guardRes = studio(['restart', 'backend'], { expect: 5, label: 'guard' });
    report(
      'backend restart refused without --yes (exit 5)',
      guardRes.status === 5,
      `exit=${guardRes.status}`,
    );
    report(
      'guard explains the refusal',
      /src\/pi-nest|src\/pi-studio/.test(guardRes.stderr + guardRes.stdout),
      '',
    );

    const oldPid = backendRec?.pid;
    const restartRes = studio(['restart', 'backend', '--yes'], { expect: 0, label: 'restart' });
    const newRec = pidfile('backend');
    report('backend restart succeeds with --yes', restartRes.status === 0, restartRes.stderr);
    report(
      'backend restart spawns a new pid on the same fixed port',
      newRec?.pid != null && newRec.pid !== oldPid && newRec?.port === suiteSettings.backendPort,
      `${oldPid} → ${newRec?.pid} :${newRec?.port}`,
    );
    let health2 = null;
    for (let i = 0; i < 12 && health2?.ok !== true; i++) {
      health2 = await getJson(suiteSettings.backendPort, '/api/health').catch(() => null);
      if (health2?.ok !== true) await delay(500);
    }
    report('backend healthy after restart', health2?.ok === true);
    report(
      'graceful drain logged on stop (SIGTERM handler drains before exit)',
      /drain complete/.test(backendLog()),
      backendLog().split('\n').slice(-3).join(' | ').slice(0, 120),
    );

    const auditFile = path.join(STATE, 'audit.log');
    const auditText = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '';
    report(
      'CLI terminates are audited in the state home (pid + reason + caller)',
      auditText.includes(String(oldPid)) && auditText.includes('"reason":"stop"'),
      auditFile,
    );

    fs.utimesSync(
      path.join(PAIR, 'pi-agent-studio', 'src', 'pi-nest', 'src', 'registry.mjs'),
      new Date(),
      new Date(Date.now() + 5000),
    );
    const restartNoYes = studio(['restart', 'backend'], { expect: 0, label: 'restart-code-changed' });
    report(
      'backend restart allowed without --yes when backend code changed',
      restartNoYes.status === 0 && pidfile('backend')?.pid !== newRec?.pid,
      restartNoYes.stderr.slice(0, 100),
    );

    const spillPath = path.join(DATA, 'backend-spill.json');
    fs.writeFileSync(
      spillPath,
      JSON.stringify({
        spilledAt: Date.now(),
        entries: [{ agentId: '/nonexistent/gone.jsonl', items: [{ message: 'x' }] }],
      }),
    );
    const spillRestart = studio(['restart', 'backend', '--yes'], { expect: 0, label: 'spill-restart' });
    report(
      'spill file consumed on boot (stale agents skipped, no crash)',
      spillRestart.status === 0 && !fs.existsSync(spillPath),
      spillRestart.stderr.slice(0, 100),
    );

    const killRes = studio(['kill', 'backend', '--yes'], { expect: 0, label: 'kill backend' });
    report('kill backend stops it', killRes.status === 0 && !pidfile('backend')?.pid, killRes.stderr);
    studio(['kill', 'web', '--yes'], { expect: 0, label: 'kill web' });

    const upWebAfterKill = studio(['up', 'web'], { expect: 3, label: 'up web after kill' });
    report(
      'up web refuses without a live backend',
      upWebAfterKill.status === 3,
      `exit=${upWebAfterKill.status} ${upWebAfterKill.stderr.slice(0, 80)}`,
    );

    const revive = studio(['up'], { expect: 0, label: 'revive' });
    report(
      'up revives the stack on the settings port',
      revive.status === 0 && pidfile('backend')?.port === suiteSettings.backendPort,
      revive.stderr.slice(0, 100),
    );

    const downRes = studio(['down'], { expect: 0, label: 'down' });
    report('down tears down the full stack (no --yes needed, no agents)', downRes.status === 0, '');
    report('down stops the backend', !pidfile('backend')?.pid, '');
    const webAfterDown = await portServing(suiteSettings.webPort);
    report('web port released after down', webAfterDown === false, '');

    const backendOccupier = spawnOccupier(suiteSettings.backendPort);
    await delay(400);
    const collisionUp = studio(['up', 'backend'], { expect: 4, label: 'up backend on held port' });
    report(
      'up refuses to start onto a backend port held by a foreign process (exit 4)',
      collisionUp.status === 4 && /held by a foreign process/.test(collisionUp.stderr),
      collisionUp.stderr.slice(0, 120),
    );
    try {
      process.kill(backendOccupier.pid, 'SIGKILL');
    } catch {}
    await delay(200);

    const pairUp = studio(['up', 'backend'], { expect: 0, label: 'up backend' });
    report(
      'up backend works standalone after the holder is gone',
      pairUp.status === 0 && pidfile('backend')?.pid != null,
      pairUp.stderr,
    );

    const webOccupier = spawnOccupier(suiteSettings.webPort);
    await delay(400);
    const docForeign = studio(['doctor', '--json'], { expect: 1, label: 'doctor foreign web port' });
    let foreignRow = null;
    try {
      foreignRow = JSON.parse(docForeign.stdout).results.find(
        (r) => r.scope === 'web port' && r.level === 'err',
      );
    } catch {}
    report(
      'doctor flags a web port held by a foreign process',
      foreignRow != null && /foreign/.test(foreignRow.detail ?? ''),
      docForeign.stdout.slice(0, 160),
    );
    const collisionWeb = studio(['up', 'web'], { expect: 4, label: 'up web on held port' });
    report(
      'up refuses to start onto a web port held by a foreign process (exit 4)',
      collisionWeb.status === 4 && /held by a foreign process/.test(collisionWeb.stderr),
      collisionWeb.stderr.slice(0, 120),
    );
    try {
      process.kill(webOccupier.pid, 'SIGKILL');
    } catch {}
    await delay(200);
    const webBack = studio(['up', 'web'], { expect: 0, label: 'up web after holder gone' });
    report('up web succeeds once the port is free again', webBack.status === 0, webBack.stderr);

    studio(['kill', 'web', '--yes'], { expect: 0, label: 'kill web for stale pidfile' });
    const deadPid = spawnSync('node', ['-e', 'process.exit(0)']).pid;
    await delay(300);
    fs.writeFileSync(
      path.join(STATE, 'pids', 'web.json'),
      `${JSON.stringify({ service: 'web', pid: deadPid, port: suiteSettings.webPort })}\n`,
    );
    const docStale = studio(['doctor', '--json'], { expect: 0, label: 'doctor stale pidfile' });
    let staleRow = null;
    try {
      staleRow = JSON.parse(docStale.stdout).results.find((r) => r.scope === 'pidfile');
    } catch {}
    report(
      'doctor warns about a stale pidfile (pid-scoped check)',
      staleRow != null && staleRow.level === 'warn' && /stale/.test(`${staleRow.name} ${staleRow.detail}`),
      docStale.stdout.slice(0, 160),
    );
    const guardPre = studio(['guard', 'install'], { expect: 0, label: 'guard install before doctor --fix' });
    const guardWiredRepos = guardPre.stdout
      .split('\n')
      .filter((l) => l.includes('→ core.hooksPath '))
      .map((l) =>
        l
          .split('→')[0]
          .trim()
          .replace(/^[^A-Za-z]+/, ''),
      );
    report(
      'guard install wires every discovered repository (the WEP repository under its directory name)',
      ['pi-agent-studio', 'StudioFramework', 'quant-studio', WEP_REPO].every((r) =>
        guardWiredRepos.includes(r),
      ) &&
        !guardWiredRepos.some((r) => r.startsWith('.') || r.startsWith('forum')) &&
        !/\.(forum|forum-v1-archive)/.test(guardPre.stdout),
      guardWiredRepos.join(', ') || guardPre.stderr.slice(0, 80),
    );
    const docFix = studio(['doctor', '--fix'], { expect: 0, label: 'doctor --fix stale pidfile' });
    report(
      'doctor --fix clears the stale pidfile and nothing else',
      docFix.status === 0 &&
        !fs.existsSync(path.join(STATE, 'pids', 'web.json')) &&
        /applied 1 fix/.test(docFix.stdout),
      docFix.stdout.slice(0, 120),
    );

    const fullUp = studio(['up'], { expect: 0, label: 'up full for cascade' });
    report('up full stack brings web back', fullUp.status === 0, fullUp.stderr);
    const cascadeDown = studio(['down', 'backend'], { expect: 0, label: 'down backend' });
    const webAfterCascade = await portServing(suiteSettings.webPort);
    report(
      'down backend cascades to web (web port released)',
      cascadeDown.status === 0 && !pidfile('backend')?.pid && webAfterCascade === false,
      cascadeDown.stderr.slice(0, 100),
    );

    const upForRestart = studio(['up'], { expect: 0, label: 'up for restart' });
    report('up full stack again', upForRestart.status === 0, upForRestart.stderr);
    const cascadeRestartRes = studio(['restart', 'backend', '--yes'], {
      expect: 0,
      label: 'restart backend --yes',
    });
    const webAfterRestart = await portServing(suiteSettings.webPort);
    report(
      'restart backend keeps web running (no cascade)',
      cascadeRestartRes.status === 0 && pidfile('backend')?.pid != null && webAfterRestart === true,
      cascadeRestartRes.stderr.slice(0, 100),
    );
    const webBeforeRestartWeb = pidfile('web')?.pid;
    const restartWebRes = studio(['restart', 'web'], { expect: 0, label: 'restart web' });
    const webAfterRestartWeb = await portServing(suiteSettings.webPort);
    report(
      'restart web respawns vite (new pid, still serving)',
      restartWebRes.status === 0 &&
        pidfile('web')?.pid != null &&
        pidfile('web')?.pid !== webBeforeRestartWeb &&
        webAfterRestartWeb === true,
      restartWebRes.stderr.slice(0, 100),
    );

    studio(['down'], { expect: 0, label: 'down before port precedence' });
    const envPortNum = await freePort();
    const envUp = studio(['up', 'backend'], {
      env: { PI_STUDIO_PORT: String(envPortNum) },
      expect: 0,
      label: 'up env port',
    });
    report(
      'PI_STUDIO_PORT env overrides settings.json for the backend port (env > settings)',
      envUp.status === 0 && pidfile('backend')?.port === envPortNum,
      `${pidfile('backend')?.port} vs ${envPortNum}`,
    );
    studio(['down'], { expect: 0, label: 'down after env port' });

    const argPort = await freePort();
    const argUp = studio(['up', 'backend', '--port', `backend=${argPort}`], {
      env: { PI_STUDIO_PORT: String(envPortNum) },
      expect: 0,
      label: 'up argv port',
    });
    report(
      'CLI --port overrides ambient env for service wiring (args > env > settings)',
      argUp.status === 0 && pidfile('backend')?.port === argPort,
      `${pidfile('backend')?.port} vs ${argPort}`,
    );
    studio(['down'], { expect: 0, label: 'down after argv port' });

    const settingsUp = studio(['up', 'backend'], { expect: 0, label: 'up settings port' });
    report(
      'plain up resolves the settings.json port again',
      settingsUp.status === 0 && pidfile('backend')?.port === suiteSettings.backendPort,
      `${pidfile('backend')?.port} vs ${suiteSettings.backendPort}`,
    );

    const altSessions = path.join(BASE, 'alt-sessions');
    studio(['down'], { expect: 0, label: 'down before --sessions' });
    const sessionsUp = studio(['up', '--sessions', altSessions], { expect: 0, label: 'up --sessions' });
    const altChat = await getJson(suiteSettings.backendPort, '/api/new-chat', 'POST', {});
    report(
      'up --sessions pins the backend argv and new chats land there',
      sessionsUp.status === 0 &&
        pidfile('backend')?.sessionsDir === altSessions &&
        typeof altChat?.file === 'string' &&
        altChat.file.startsWith(altSessions),
      `${pidfile('backend')?.sessionsDir} ${altChat?.file ?? ''}`,
    );

    const allowHost = 'mbp-check.example.org';
    studio(['kill', 'web', '--yes'], { expect: 0, label: 'kill web for allow-host' });
    const allowUp = studio(['up', 'web', '--allow-host', allowHost], {
      expect: 0,
      label: 'up web allow-host',
    });
    const wrapper = path.join(STATE, 'vite.config.allow-hosts.mjs');
    const customHostServing = await portServing(
      suiteSettings.webPort,
      `${allowHost}:${suiteSettings.webPort}`,
    );
    report(
      'up web --allow-host wires the wrapper config and the custom host serves',
      allowUp.status === 0 &&
        fs.existsSync(wrapper) &&
        procArgv(pidfile('web')?.pid).some((a) => a.endsWith('vite.config.allow-hosts.mjs')) &&
        procArgv(pidfile('web')?.pid).includes('runner') &&
        customHostServing === true,
      `wrapper=${fs.existsSync(wrapper)} host=${customHostServing}`,
    );

    const strictProbe = studio(['up'], { env: { PI_STUDIO_STRICT: '1' }, expect: 0, label: 'strict inert' });
    report(
      'PI_STUDIO_STRICT is retired: bare commands run regardless (the guard is gone)',
      strictProbe.status === 0 && /already up/.test(strictProbe.stdout),
      strictProbe.stderr.slice(0, 100),
    );

    const removedFlags = studio(['-i', 'main', 'status'], { expect: 2, label: '-i removed' });
    report(
      '-i/--instance is rejected loudly (exit 2, PAEP-0009)',
      removedFlags.status === 2 && /removed/.test(removedFlags.stderr),
      removedFlags.stderr.slice(0, 100),
    );
    for (const [args, name] of [
      [['init', '--pair-root', PAIR], 'init'],
      [['instance', 'ls'], 'instance'],
      [['worktree', 'add', 'x'], 'worktree'],
    ]) {
      const res = studio(args, { expect: 2, label: `removed ${name}` });
      report(
        `the ${name} command family is gone (unknown command, exit 2)`,
        res.status === 2 && /unknown command/.test(res.stderr),
        res.stderr.slice(0, 80),
      );
    }

    const helpRes = studio(['help']);
    report(
      'help shows the single-stack surface (no -i, no init/worktree/instance, no strict guard)',
      /^ {2}up /m.test(helpRes.stdout) &&
        !/--instance/.test(helpRes.stdout) &&
        !/^ {2}(init|worktree|instance) /m.test(helpRes.stdout) &&
        !/PI_STUDIO_STRICT/.test(helpRes.stdout),
      '',
    );
    report('tui appears in the CLI help command list', /^ {2}tui /m.test(helpRes.stdout), '');

    const guardStatus = studio(['guard', 'status']);
    const guardRepos = guardStatus.stdout
      .split('\n')
      .filter((l) => /^[A-Za-z-]+: /.test(l))
      .map((l) => l.split(':')[0]);
    report(
      'guard status lists every discovered repository (the WEP repository under its directory name)',
      guardStatus.status === 0 &&
        ['pi-agent-studio', 'StudioFramework', 'quant-studio', WEP_REPO].every((r) =>
          guardRepos.includes(r),
        ) &&
        !/^[.]\S*: /m.test(guardStatus.stdout) &&
        !guardStatus.stdout.includes('.forum'),
      guardRepos.join(', ') || guardStatus.stderr.slice(0, 80),
    );

    const badPair = path.join(BASE, 'bad-pair');
    fs.mkdirSync(path.join(badPair, 'pi-agent-studio'), { recursive: true });
    fs.writeFileSync(path.join(badPair, 'pi-agent-studio', 'package.json'), '{"name":"x"}\n');
    const badUp = studio(['up'], {
      env: { PI_STUDIO_APP_DIR: badPair },
      expect: 1,
      label: 'up without node_modules',
    });
    report(
      'up fails loudly when the deployment repo has no node_modules',
      badUp.status === 1 && /node_modules missing/.test(badUp.stderr),
      badUp.stderr.slice(0, 100),
    );
    const emptyPair = path.join(BASE, 'empty-pair');
    fs.mkdirSync(emptyPair, { recursive: true });
    const noRepoUp = studio(['up'], {
      env: { PI_STUDIO_APP_DIR: emptyPair },
      expect: 1,
      label: 'up without a repo',
    });
    report(
      'up fails loudly when the app dir holds no pi-agent-studio repo',
      noRepoUp.status === 1 && /deployment repo not found/.test(noRepoUp.stderr),
      noRepoUp.stderr.slice(0, 100),
    );

    const jobs = await import(path.join(PRODUCT_ROOT, 'bin', 'lib', 'jobs.mjs'));
    report('waitSeconds defaults to 600 without --wait', jobs.waitSeconds({}) === 600);
    report('waitSeconds 0 exits immediately', jobs.waitSeconds({ wait: '0' }) === 0);
    report('waitSeconds 30 passes through', jobs.waitSeconds({ wait: '30' }) === 30);
    report('waitSeconds negative falls back to 600', jobs.waitSeconds({ wait: -5 }) === 600);
    report('waitSeconds unparsable falls back to 600', jobs.waitSeconds({ wait: 'abc' }) === 600);
    report(
      'runSettled queued without finishAt is unsettled',
      jobs.runSettled({ status: 'queued' }) === false,
    );
    report(
      'runSettled queued with finishedAt is settled',
      jobs.runSettled({ status: 'queued', finishedAt: 123 }) === true,
    );
    report('runSettled ok is settled', jobs.runSettled({ status: 'ok' }) === true);
    report('runSettled error is settled', jobs.runSettled({ status: 'error', error: 'x' }) === true);

    const tuiSpawn = await import(path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'tui-spawn.mjs'));
    const tuiBuilt = tuiSpawn.buildTuiCommand({
      sdkDir: '/sdk',
      agentDir: path.join('/root', 'agent'),
      sessionsDir: path.join('/root', 'sessions'),
    });
    report(
      'tui command spawns node on the SDK bundle with --agent-dir at the given profile dir',
      tuiBuilt.command === process.execPath &&
        JSON.stringify(tuiBuilt.args) ===
          JSON.stringify([
            path.join('/sdk', 'dist', 'bundle', 'cli.js'),
            '--agent-dir',
            path.join('/root', 'agent'),
          ]),
      JSON.stringify(tuiBuilt.args),
    );
    report(
      'tui command env carries the profile dirs verbatim',
      tuiBuilt.env.PI_CODING_AGENT_DIR === path.join('/root', 'agent') &&
        tuiBuilt.env.PI_CODING_AGENT_SESSION_DIR === path.join('/root', 'sessions'),
    );
    const tuiEnvCanary = 'ANTHROPIC_API_KEY';
    const tuiEnvCanaryPrev = process.env[tuiEnvCanary];
    process.env[tuiEnvCanary] = 'k-tui-env-canary';
    const tuiBuiltScrub = tuiSpawn.buildTuiCommand({
      sdkDir: '/sdk',
      agentDir: path.join('/root', 'agent'),
      sessionsDir: path.join('/root', 'sessions'),
    });
    if (tuiEnvCanaryPrev === undefined) delete process.env[tuiEnvCanary];
    else process.env[tuiEnvCanary] = tuiEnvCanaryPrev;
    report(
      'tui command env strips provider env keys (ANTHROPIC_API_KEY planted in process.env around the call is absent from the env handed to the engine)',
      tuiBuiltScrub.env[tuiEnvCanary] === undefined &&
        tuiBuiltScrub.env.PI_CODING_AGENT_DIR === path.join('/root', 'agent'),
      `canary=${JSON.stringify(tuiBuiltScrub.env[tuiEnvCanary] ?? null)}`,
    );
    const tuiBuiltPass = tuiSpawn.buildTuiCommand({
      sdkDir: '/sdk',
      agentDir: path.join('/root', 'agent'),
      sessionsDir: path.join('/root', 'sessions'),
      args: ['--version', '--profile', 'x'],
    });
    report(
      'tui command appends passthrough args verbatim after --agent-dir',
      JSON.stringify(tuiBuiltPass.args.slice(3)) === JSON.stringify(['--version', '--profile', 'x']),
      JSON.stringify(tuiBuiltPass.args),
    );

    const tuiLib = await import(path.join(PRODUCT_ROOT, 'bin', 'lib', 'tui.mjs'));
    const prevXdg = Object.fromEntries(XDG_KEYS.map((k) => [k, process.env[k]]));
    let tuiDefault = null;
    try {
      for (const key of XDG_KEYS) delete process.env[key];
      tuiDefault = await tuiLib.tuiCommand([], { sdkDir: '/sdk' });
    } finally {
      for (const [key, value] of Object.entries(prevXdg)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    report(
      'tui resolves the default profile from the XDG config home when no home vars are set',
      tuiDefault.args[2] === path.join(os.homedir(), '.config', 'pi-agent-studio', 'agent'),
      tuiDefault.args[2],
    );

    const stubSdk = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
    const tuiRoot = path.join(BASE, 'tui-root');
    const tuiArgvFile = path.join(BASE, 'tui-argv.json');
    const tuiRes = spawnSync('node', [BIN, 'tui', '--version'], {
      cwd: PRODUCT_ROOT,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        ...xdgIsolationEnv(tuiRoot),
        PI_SDK_DIR: stubSdk,
        STUB_TUI_ARGV_FILE: tuiArgvFile,
        STUB_TUI_STDOUT: 'tui-stub-live',
        STUB_STATE_DIR: path.join(BASE, 'tui-stub-state'),
      },
    });
    report(
      'tui spawn forwards the child exit code',
      tuiRes.status === 7,
      `exit ${tuiRes.status} ${tuiRes.signal ?? ''} ${tuiRes.stderr}`,
    );
    report(
      'tui spawn inherits stdio (child output reaches the caller)',
      tuiRes.stdout.includes('tui-stub-live'),
      tuiRes.stdout,
    );
    let tuiArgv = null;
    try {
      tuiArgv = JSON.parse(fs.readFileSync(tuiArgvFile, 'utf8'));
    } catch {}
    report(
      'tui spawn pins the PI_SDK_DIR bundle + --agent-dir to the XDG-derived profile dir',
      !!tuiArgv &&
        tuiArgv.script === path.join(stubSdk, 'dist', 'bundle', 'cli.js') &&
        tuiArgv.argv[0] === '--agent-dir' &&
        tuiArgv.argv[1] === path.join(tuiRoot, 'config', 'pi-agent-studio', 'agent') &&
        tuiArgv.argv[2] === '--version',
      JSON.stringify({ script: tuiArgv?.script, argv: tuiArgv?.argv ?? null }),
    );
    report(
      'tui spawn carries the profile env vars to the child',
      tuiArgv?.agentDir === path.join(tuiRoot, 'config', 'pi-agent-studio', 'agent') &&
        tuiArgv?.sessionDir === path.join(tuiRoot, 'data', 'pi-agent-studio', 'sessions'),
      JSON.stringify({ agentDir: tuiArgv?.agentDir, sessionDir: tuiArgv?.sessionDir }),
    );

    const openRes = studio(['open'], { expect: 0, label: 'open' });
    report(
      'open prints the deployment web URL (settings webPort)',
      openRes.status === 0 && openRes.stdout.includes(`http://127.0.0.1:${suiteSettings.webPort}/`),
      openRes.stdout.slice(0, 80),
    );

    return isFailed() ? 1 : 0;
  } finally {
    studio(['down', '--yes']);
    sh('git', ['worktree', 'remove', '--force', path.join(PAIR, 'pi-agent-studio')], {
      cwd: PRODUCT_ROOT,
      allowFail: true,
    });
    sh('git', ['worktree', 'remove', '--force', path.join(PAIR, 'StudioFramework')], {
      cwd: SF_ROOT,
      allowFail: true,
    });
    sh('git', ['worktree', 'prune'], { cwd: PRODUCT_ROOT, allowFail: true });
    sh('git', ['worktree', 'prune'], { cwd: SF_ROOT, allowFail: true });
    if (!process.env.KEEPDIR) fs.rmSync(BASE, { recursive: true, force: true });
  }
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
