const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');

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
const CFG = path.join(BASE, 'config', 'pi-agent-studio');
const WT = path.join(BASE, '.branch');
const PAIR = path.join(WT, 'check');
const ID = 'check';
const RESERVED = [17000, 7494];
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

function bindable(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function freePortAbove(min) {
  for (let p = min; p < min + 400; p++) {
    if (RESERVED.includes(p)) continue;
    if (await bindable(p)) return p;
  }
  throw new Error('no free port for check');
}

function studio(args, { env = {}, expect = null, label = '', cwd = null } = {}) {
  const res = spawnSync('node', [BIN, ...args], {
    cwd: cwd ?? PRODUCT_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...xdgIsolationEnv(BASE),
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
  const file = path.join(PAIR, '.studio', 'state', 'pids', `${service}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function backendLog() {
  const file = path.join(PAIR, '.studio', 'state', 'logs', 'backend.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function portServing(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
      res.resume();
      resolve(true);
    });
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

async function main() {
  const { report, isFailed } = makeReporter();
  const backendPort = await freePortAbove(7600);
  const webPort = await freePortAbove(7800);
  const env = { PI_STUDIO_PORT: String(backendPort), PI_STUDIO_DRAIN_MS: '1500' };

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

  const HOOKS = workspaceHooksDir();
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
  report('docs-only commits allowed on main', g3.status === 0, g3.stderr);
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

  const envProbe = spawnSync(
    'node',
    [
      '--input-type=module',
      `-e`,
      `import { configDir, stateRoot } from ${JSON.stringify(
        `file://${path.join(PRODUCT_ROOT, 'bin', 'lib', 'instances.mjs')}`,
      )}; console.log(configDir()); console.log(stateRoot());`,
    ],
    {
      encoding: 'utf8',
      env: (() => {
        const e = { ...process.env };
        for (const key of XDG_KEYS) delete e[key];
        return e;
      })(),
    },
  );
  const [defConfig, defState] = (envProbe.stdout ?? '').split('\n');
  report(
    'default registry/state derive from the XDG homes (HOME defaults, restart-persistent)',
    envProbe.status === 0 &&
      defConfig === path.join(os.homedir(), '.config', 'pi-agent-studio') &&
      defState === path.join(os.homedir(), '.local', 'state', 'pi-agent-studio'),
    `${defConfig ?? envProbe.stderr?.split('\n')[0] ?? 'no output'}`,
  );

  sh('git', ['worktree', 'add', '--detach', path.join(PAIR, 'pi-agent-studio'), 'HEAD'], {
    cwd: PRODUCT_ROOT,
  });
  sh('git', ['worktree', 'add', '--detach', path.join(PAIR, 'StudioFramework'), 'HEAD'], {
    cwd: SF_ROOT,
  });
  sh('cp', ['-r', `${path.join(PRODUCT_ROOT, 'src')}/.`, path.join(PAIR, 'pi-agent-studio', 'src')]);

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

  try {
    const initRes = studio(
      ['init', '--pair-root', PAIR, '--id', ID, `--port`, `web=${webPort}`, '--no-install'],
      {
        expect: 0,
        label: 'init',
      },
    );
    report('pi-agent-studio init registers the pair', initRes.status === 0);
    report(
      'init copies node_modules (zero-friction branch setup)',
      fs.existsSync(path.join(PAIR, 'pi-agent-studio', 'node_modules', '.bin', 'vite')),
      '',
    );

    const pairRepo = path.join(PAIR, 'pi-agent-studio');
    const hookGit = ['-c', `core.hooksPath=${workspaceHooksDir()}`];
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

    const upRes = studio(['-i', ID, 'up'], { env, expect: 0, label: 'up' });
    report('pi-agent-studio up starts the stack', upRes.status === 0, upRes.status === 0 ? '' : upRes.stderr);

    const backendRec = pidfile('backend');
    const webRec = pidfile('web');
    report(
      'ENV pins backend port (args > env > config)',
      backendRec?.port === backendPort,
      `${backendRec?.port} vs ${backendPort}`,
    );
    report('web port comes from instance config', webRec?.port === webPort, `${webRec?.port} vs ${webPort}`);
    report(
      'nest service is gone (merged into backend)',
      !fs.existsSync(path.join(PAIR, '.studio', 'state', 'pids', 'nest.json')),
      '',
    );

    const health = await getJson(backendPort, '/api/health');
    report('backend healthy (merged agents + HTTP in one process)', !!health?.ok && health.nest === true);

    const chat = await getJson(backendPort, '/api/new-chat', 'POST', {});
    report(
      'sessions isolated in the pair (--sessions argv pins the pair sessions dir)',
      typeof chat?.file === 'string' && chat.file.startsWith(path.join(PAIR, '.studio', 'sessions')),
      chat?.file ?? 'no file',
    );
    report(
      'pair sessions do not leak into the default root',
      typeof chat?.file === 'string' && !chat.file.includes(`${path.sep}.pi${path.sep}`),
      '',
    );

    const procEnviron = (pid) =>
      fs.existsSync(`/proc/${pid}/environ`)
        ? fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
        : [];
    const injectedWiring = (pid) =>
      procEnviron(pid).filter((v) =>
        /^(PI_STUDIO_HOST|PI_STUDIO_SESSIONS|PI_STUDIO_CWD|PI_STUDIO_DB_PATH|PI_STUDIO_SPILL_PATH|PI_STUDIO_STATES_PATH)=/.test(
          v,
        ),
      );
    const backendInjected = injectedWiring(backendRec?.pid);
    report(
      'backend is wired via argv — CLI injects no wiring env',
      backendRec?.pid > 0 && backendInjected.length === 0,
      backendInjected.join(' '),
    );
    const injectedRoot = procEnviron(backendRec?.pid).find((v) => v.startsWith('PI_STUDIO_DIR='));
    report(
      'backend environ carries no PI_STUDIO_DIR (the variable is retired)',
      injectedRoot === undefined,
      injectedRoot ?? 'absent',
    );
    const injectedXdg = procEnviron(backendRec?.pid).filter((v) =>
      /^XDG_(CONFIG|DATA|STATE|CACHE)_HOME=/.test(v),
    );
    report(
      'non-main backend gets its four XDG homes injected under the instance state root',
      backendRec?.pid > 0 &&
        injectedXdg.length === 4 &&
        injectedXdg.includes(`XDG_CONFIG_HOME=${path.join(PAIR, '.studio', 'state', 'config')}`) &&
        injectedXdg.includes(`XDG_DATA_HOME=${path.join(PAIR, '.studio', 'state', 'data')}`),
      injectedXdg.join(' ') || 'missing',
    );
    const webInjected = procEnviron(webRec?.pid).filter((v) => /^PI_API_PROXY=/.test(v));
    report(
      'web proxy target comes from the pidfile record — no PI_API_PROXY injected',
      webRec?.pid > 0 && webInjected.length === 0,
      webInjected.join(' '),
    );
    const viaWeb = await getJson(webPort, '/api/health');
    report(
      '/api proxies through web to the argv-wired backend',
      !!viaWeb?.ok,
      JSON.stringify(viaWeb)?.slice(0, 80),
    );

    const phAdd = studio(
      [
        '-i',
        ID,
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
    let phAll = await getJson(backendPort, '/api/peak-hours');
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
      [
        '-i',
        ID,
        'peak-hours',
        'add',
        '--model',
        'cli-pro/m1',
        '--start',
        '14:00',
        '--end',
        '18:00',
        '--offset',
        '480',
      ],
      { label: 'peak-hours add again' },
    );
    phAll = await getJson(backendPort, '/api/peak-hours');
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
        '-i',
        ID,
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
    phAll = await getJson(backendPort, '/api/peak-hours');
    const phM3 = (phAll?.entries ?? []).find((e) => e.key === 'cli-pro/m3');
    report(
      'add --weekdays mon-fri stores working days only',
      phWeekdays.status === 0 &&
        phM3?.weekdays?.join() === '1,2,3,4,5' &&
        /Mon–Fri/.test(phWeekdays.stdout) &&
        /cli-pro\/m3/.test(phWeekdays.stdout),
      `exit=${phWeekdays.status} out=${phWeekdays.stdout.trim().slice(0, 80)} m3=${JSON.stringify(phM3?.weekdays)}`,
    );

    const phList = studio(['-i', ID, 'peak-hours', 'list'], { label: 'peak-hours list' });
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
        '-i',
        ID,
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
      [
        '-i',
        ID,
        'peak-hours',
        'add',
        '--provider',
        'no-such-provider-zzz',
        '--start',
        '14:00',
        '--end',
        '18:00',
      ],
      { label: 'peak-hours unknown provider' },
    );
    report(
      'adding for an unknown provider fails with exit 2',
      phNoProvider.status === 2 && /no models/.test(phNoProvider.stderr + phNoProvider.stdout),
      `exit=${phNoProvider.status}`,
    );

    const phNoStart = studio(['-i', ID, 'peak-hours', 'add', '--model', 'cli-pro/m2', '--end', '18:00'], {
      label: 'peak-hours missing start',
    });
    report(
      'missing --start is a usage error',
      phNoStart.status === 2 && /--start and --end are required/.test(phNoStart.stderr),
      `exit=${phNoStart.status}`,
    );

    const phBadOffset = studio(
      [
        '-i',
        ID,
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

    const phDisable = studio(['-i', ID, 'peak-hours', 'disable', phEntry.id], {
      label: 'peak-hours disable',
    });
    phAll = await getJson(backendPort, '/api/peak-hours');
    report(
      'disable toggles the window off',
      phDisable.status === 0 && (phAll?.entries ?? []).find((e) => e.id === phEntry.id)?.enabled === false,
      `exit=${phDisable.status}`,
    );
    const phEnable = studio(['-i', ID, 'peak-hours', 'enable', phEntry.id], {
      label: 'peak-hours enable',
    });
    phAll = await getJson(backendPort, '/api/peak-hours');
    report(
      'enable toggles the window back on',
      phEnable.status === 0 && (phAll?.entries ?? []).find((e) => e.id === phEntry.id)?.enabled === true,
      `exit=${phEnable.status}`,
    );

    const phRm = studio(['-i', ID, 'peak-hours', 'rm', '--key', 'cli-pro/m1'], {
      label: 'peak-hours rm',
    });
    phAll = await getJson(backendPort, '/api/peak-hours');
    report(
      'rm --key deletes the window',
      phRm.status === 0 &&
        /deleted 1 window/.test(phRm.stdout) &&
        !(phAll?.entries ?? []).some((e) => e.key === 'cli-pro/m1'),
      `exit=${phRm.status} out=${phRm.stdout.trim()}`,
    );

    const otherPair = path.join(BASE, 'other-pair');
    const otherSrv = path.join(otherPair, 'pi-agent-studio', 'src', 'pi-studio', 'server');
    fs.mkdirSync(otherSrv, { recursive: true });
    fs.writeFileSync(path.join(otherSrv, 'index.mjs'), 'setInterval(() => {}, 60000);\n');
    const fakeOther = spawn('node', [path.join(otherSrv, 'index.mjs')], {
      cwd: otherSrv,
      stdio: 'ignore',
      detached: true,
    });
    fakeOther.unref();
    fs.writeFileSync(
      path.join(CFG, 'instances', 'other.json'),
      JSON.stringify(
        {
          createdAt: Date.now(),
          id: 'other',
          pairRoot: otherPair,
          branch: 'other',
          webPort: webPort + 1,
          host: '127.0.0.1',
          sessionsDir: path.join(otherPair, '.studio', 'sessions'),
        },
        null,
        2,
      ),
    );
    await delay(600);
    const docRes = studio(['-i', ID, 'doctor', '--json'], { label: 'doctor scoped' });
    let orphanRows = null;
    try {
      orphanRows = JSON.parse(docRes.stdout).results.filter((r) => r.scope === 'orphans');
    } catch {}
    report(
      'scoped doctor never classifies another instance service as an orphan (kill-sweep guard)',
      Array.isArray(orphanRows) && !orphanRows.some((r) => (r.detail ?? '').includes(`pid ${fakeOther.pid}`)),
      orphanRows === null
        ? docRes.stdout.slice(0, 100)
        : orphanRows
            .map((r) => r.detail)
            .join(' | ')
            .slice(0, 120),
    );

    const fakeBrowser = spawn('setsid', ['bash', '-c', 'exec -a headless_shell sleep 300'], {
      stdio: 'ignore',
      detached: true,
    });
    fakeBrowser.unref();
    await delay(600);
    const browserPid = (() => {
      for (const d of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(d)) continue;
        try {
          const argv = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0');
          if (argv[0] === 'headless_shell' && argv[1] === '300') {
            const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
            const parts = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            if (parts[1] === '1') return Number(d);
          }
        } catch {}
      }
      return null;
    })();
    report('planted an orphaned headless-shell process', browserPid !== null, `pid ${browserPid}`);
    const docBrowsers = studio(['doctor', '--json'], { label: 'doctor browser orphans' });
    let browserRows = null;
    try {
      browserRows = JSON.parse(docBrowsers.stdout).results.filter(
        (r) =>
          r.scope === 'orphans' && r.name === 'browser' && (r.detail ?? '').includes(`pid ${browserPid}`),
      );
    } catch {}
    report(
      'doctor lists the orphaned browser process',
      Array.isArray(browserRows) && browserRows.length === 1,
      docBrowsers.stdout.slice(0, 120),
    );
    const docFixBrowsers = studio(['doctor', '--fix'], { label: 'doctor --fix browser orphans' });
    await delay(400);
    const procAlive = (pid) => {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
        return state !== 'Z';
      } catch {
        return false;
      }
    };
    const browserGone = browserPid !== null && !procAlive(browserPid);
    report(
      'doctor --fix kills the orphaned browser process',
      docFixBrowsers.status === 0 && browserGone,
      docFixBrowsers.stderr.slice(0, 120),
    );

    const foreignPair = path.join(BASE, 'foreign-pair');
    const foreignSrv = path.join(foreignPair, 'pi-agent-studio', 'src', 'pi-studio', 'server');
    fs.mkdirSync(foreignSrv, { recursive: true });
    fs.writeFileSync(path.join(foreignSrv, 'index.mjs'), 'setInterval(() => {}, 60000);\n');
    const fakeForeign = spawn('node', [path.join(foreignSrv, 'index.mjs')], {
      cwd: foreignSrv,
      stdio: 'ignore',
      detached: true,
    });
    fakeForeign.unref();
    await delay(600);
    const branchCli = path.join(BASE, 'branchcli', 'pi-agent-studio');
    fs.cpSync(path.join(PRODUCT_ROOT, 'bin'), path.join(branchCli, 'bin'), { recursive: true });
    fs.cpSync(path.join(PRODUCT_ROOT, 'src'), path.join(branchCli, 'src'), { recursive: true });
    fs.copyFileSync(path.join(PRODUCT_ROOT, 'package.json'), path.join(branchCli, 'package.json'));
    const cleanEnv = { ...process.env };
    for (const k of Object.keys(cleanEnv)) {
      if (k.startsWith('PI_STUDIO_') || k === 'PI_API_PROXY') delete cleanEnv[k];
    }
    Object.assign(cleanEnv, xdgIsolationEnv(BASE));
    const branchCliRun = (args) =>
      spawnSync('node', [path.join(branchCli, 'bin', 'pi-agent-studio.mjs'), ...args], {
        cwd: BASE,
        encoding: 'utf8',
        env: cleanEnv,
      });
    const strayMain = path.join(BASE, 'branchcli', '.studio', 'config', 'instances', 'main.json');
    branchCliRun(['status']);
    report(
      'bare commands from a worktree-style checkout never create a stray main instance',
      !fs.existsSync(strayMain),
      fs.existsSync(strayMain) ? `unexpected ${strayMain}` : '',
    );
    const branchDoc = branchCliRun(['doctor', '--fix']);
    await delay(300);
    let foreignAlive = true;
    try {
      process.kill(fakeForeign.pid, 0);
    } catch {
      foreignAlive = false;
    }
    report(
      "branch-registry doctor --fix never kills another registry's service",
      branchDoc.status === 0 && foreignAlive,
      branchDoc.stderr.slice(0, 120),
    );
    try {
      process.kill(fakeForeign.pid, 9);
    } catch {}
    try {
      process.kill(fakeOther.pid, 'SIGKILL');
    } catch {}
    fs.rmSync(path.join(CFG, 'instances', 'other.json'), { force: true });

    const guardRes = studio(['-i', ID, 'restart', 'backend'], { expect: 5, label: 'guard' });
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
    const restartRes = studio(['-i', ID, 'restart', 'backend', '--yes'], {
      env,
      expect: 0,
      label: 'restart',
    });
    const newRec = pidfile('backend');
    report('backend restart succeeds with --yes', restartRes.status === 0, restartRes.stderr);
    report(
      'backend restart spawns a new pid',
      newRec?.pid != null && newRec.pid !== oldPid,
      `${oldPid} → ${newRec?.pid}`,
    );
    report(
      'backend restart reuses the internal port (tombstone)',
      newRec?.port === backendPort,
      `${newRec?.port} vs ${backendPort}`,
    );
    let health2 = null;
    for (let i = 0; i < 12 && health2?.ok !== true; i++) {
      health2 = await getJson(backendPort, '/api/health').catch(() => null);
      if (health2?.ok !== true) await delay(500);
    }
    report('backend healthy after restart', health2?.ok === true);
    report(
      'graceful drain logged on stop (SIGTERM handler drains before exit)',
      /drain complete/.test(backendLog()),
      backendLog().split('\n').slice(-3).join(' | ').slice(0, 120),
    );

    const auditFile = path.join(PAIR, '.studio', 'state', 'audit.log');
    report(
      'CLI terminates are audited (pid + reason + caller)',
      fs.existsSync(auditFile) &&
        fs.readFileSync(auditFile, 'utf8').includes(String(oldPid)) &&
        fs.readFileSync(auditFile, 'utf8').includes('"reason":"stop"'),
      auditFile,
    );

    fs.utimesSync(
      path.join(PAIR, 'pi-agent-studio', 'src', 'pi-nest', 'src', 'registry.mjs'),
      new Date(),
      new Date(Date.now() + 5000),
    );
    const restartNoYes = studio(['-i', ID, 'restart', 'backend'], {
      env,
      expect: 0,
      label: 'restart-code-changed',
    });
    report(
      'backend restart allowed without --yes when backend code changed',
      restartNoYes.status === 0 && pidfile('backend')?.pid !== newRec?.pid,
      restartNoYes.stderr.slice(0, 100),
    );

    const spillPath = path.join(PAIR, '.studio', 'state', 'backend-spill.json');
    fs.writeFileSync(
      spillPath,
      JSON.stringify({
        spilledAt: Date.now(),
        entries: [{ agentId: '/nonexistent/gone.jsonl', items: [{ message: 'x' }] }],
      }),
    );
    const spillRestart = studio(['-i', ID, 'restart', 'backend', '--yes'], {
      env,
      expect: 0,
      label: 'spill-restart',
    });
    report(
      'spill file consumed on boot (stale agents skipped, no crash)',
      spillRestart.status === 0 && !fs.existsSync(spillPath),
      spillRestart.stderr.slice(0, 100),
    );

    const killRes = studio(['-i', ID, 'kill', 'backend', '--yes'], { expect: 0, label: 'kill backend' });
    report('kill backend stops it', killRes.status === 0 && !pidfile('backend')?.pid, killRes.stderr);
    studio(['-i', ID, 'kill', 'web', '--yes'], { expect: 0, label: 'kill web' });

    const upWebAfterKill = studio(['-i', ID, 'up', 'web'], { env, expect: 3, label: 'up web after kill' });
    report(
      'up web refuses without a live backend',
      upWebAfterKill.status === 3,
      `exit=${upWebAfterKill.status}`,
    );

    const afterFailedUp = pidfile('backend');
    report(
      'failed up does not destroy the backend tombstone (port survives)',
      afterFailedUp?.port === backendPort,
      JSON.stringify(afterFailedUp),
    );

    const revive = studio(['-i', ID, 'up'], { env, expect: 0, label: 'revive' });
    report(
      'up revives the stack on the same backend port',
      revive.status === 0 && pidfile('backend')?.port === backendPort,
      revive.stderr.slice(0, 100),
    );

    const downRes = studio(['-i', ID, 'down'], { expect: 0, label: 'down' });
    report('down tears down the full stack (no --yes needed, no agents)', downRes.status === 0, '');
    report('down stops the backend', !pidfile('backend')?.pid, '');
    const webAfterDown = await portServing(webPort);
    report('web port released after down', webAfterDown === false, '');

    const occupiedPort = await freePortAbove(8600);
    const occupier = spawn(
      'node',
      ['-e', `require('http').createServer(() => {}).listen(${occupiedPort}, '127.0.0.1')`],
      { stdio: 'ignore', detached: true },
    );
    occupier.unref();
    await delay(400);
    const collisionUp = studio(['-i', ID, 'up', 'backend'], {
      env: { ...env, PI_STUDIO_PORT: String(occupiedPort) },
      expect: 4,
      label: 'up backend on held port',
    });
    report(
      'up refuses to re-wire the backend onto a port held by a foreign process (exit 4)',
      collisionUp.status === 4 && /held by foreign pid/.test(collisionUp.stderr),
      collisionUp.stderr.slice(0, 120),
    );
    try {
      process.kill(occupier.pid, 'SIGKILL');
    } catch {}
    await delay(200);

    const pairUp = studio(['-i', ID, 'up', 'backend'], { env, expect: 0, label: 'up backend' });
    report(
      'up backend works standalone',
      pairUp.status === 0 && pidfile('backend')?.pid != null,
      pairUp.stderr,
    );

    const rogueId = 'check2';
    const roguePair = path.join(BASE, 'check2pair');
    fs.mkdirSync(roguePair, { recursive: true });
    fs.writeFileSync(
      path.join(CFG, 'instances', `${rogueId}.json`),
      `${JSON.stringify({ createdAt: Date.now(), id: rogueId, pairRoot: roguePair, webPort: 0 }, null, 2)}\n`,
    );
    const rogueStateDir = path.join(roguePair, '.studio', 'state', 'pids');
    fs.mkdirSync(rogueStateDir, { recursive: true });
    const liveBackendRec = pidfile('backend');
    const roguePidfile = {
      service: 'backend',
      instance: rogueId,
      pid: liveBackendRec.pid,
      port: liveBackendRec.port,
    };
    fs.writeFileSync(path.join(rogueStateDir, 'backend.json'), `${JSON.stringify(roguePidfile)}\n`);
    const rogueKill = studio(['-i', rogueId, 'kill', 'backend', '--yes'], {
      expect: 5,
      label: 'rogue cross-instance kill',
    });
    const stillAlive = await getJson(backendPort, '/api/health').catch(() => null);
    report(
      'kill refuses to terminate a backend whose identity belongs to another instance (exit 5)',
      rogueKill.status === 5 && /refused/.test(rogueKill.stderr) && stillAlive?.ok === true,
      `${rogueKill.stderr.slice(0, 100)} alive=${!!stillAlive?.ok}`,
    );
    fs.writeFileSync(
      path.join(rogueStateDir, 'backend.json'),
      `${JSON.stringify({ ...roguePidfile, pid: roguePidfile.pid + 900000 })}\n`,
    );
    const rogueKill2 = studio(['-i', rogueId, 'kill', 'backend', '--yes'], {
      expect: 0,
      label: 'rogue kill with dead pid (incident replay)',
    });
    const stillAlive2 = await getJson(backendPort, '/api/health').catch(() => null);
    report(
      'poisoned-port pidfile cannot lure a kill onto a live foreign backend (incident replay)',
      rogueKill2.status === 0 && stillAlive2?.ok === true && pidfile('backend')?.pid === liveBackendRec.pid,
      `alive=${!!stillAlive2?.ok}`,
    );
    fs.rmSync(path.join(CFG, 'instances', `${rogueId}.json`), { force: true });
    fs.rmSync(roguePair, { recursive: true, force: true });

    const fullUp = studio(['-i', ID, 'up'], { env, expect: 0, label: 'up full for cascade' });
    report('up full stack brings web back', fullUp.status === 0, fullUp.stderr);
    const cascadeDown = studio(['-i', ID, 'down', 'backend'], { expect: 0, label: 'down backend' });
    const webAfterCascade = await portServing(webPort);
    report(
      'down backend cascades to web (web port released)',
      cascadeDown.status === 0 && !pidfile('backend')?.pid && webAfterCascade === false,
      cascadeDown.stderr.slice(0, 100),
    );

    const upForRestart = studio(['-i', ID, 'up'], { env, expect: 0, label: 'up for restart' });
    report('up full stack again', upForRestart.status === 0, upForRestart.stderr);
    const cascadeRestartRes = studio(['-i', ID, 'restart', 'backend', '--yes'], {
      env,
      expect: 0,
      label: 'restart backend --yes',
    });
    const webAfterRestart = await portServing(webPort);
    report(
      'restart backend keeps web running (no cascade)',
      cascadeRestartRes.status === 0 && pidfile('backend')?.pid != null && webAfterRestart === true,
      cascadeRestartRes.stderr.slice(0, 100),
    );

    const strictEnv = { ...env, PI_STUDIO_STRICT: '1' };
    const strictUp = studio(['up'], { cwd: PAIR, env: strictEnv, expect: 2, label: 'strict blocks bare up' });
    report(
      'PI_STUDIO_STRICT blocks bare studio up',
      strictUp.status === 2 && /PI_STUDIO_STRICT/.test(strictUp.stderr),
      strictUp.stderr.slice(0, 120),
    );
    const strictKill = studio(['kill', 'web'], {
      cwd: PAIR,
      env: strictEnv,
      expect: 2,
      label: 'strict blocks bare kill',
    });
    report(
      'PI_STUDIO_STRICT blocks bare pi-agent-studio kill',
      strictKill.status === 2 && /PI_STUDIO_STRICT/.test(strictKill.stderr),
      strictKill.stderr.slice(0, 120),
    );
    const strictExplicit = studio(['-i', ID, 'up', 'backend'], {
      env: strictEnv,
      expect: 0,
      label: 'strict allows explicit -i up',
    });
    report(
      'PI_STUDIO_STRICT allows explicit -i up',
      strictExplicit.status === 0 && pidfile('backend')?.pid != null,
      strictExplicit.stderr.slice(0, 120),
    );

    const argvPort = await freePortAbove(8800);
    const preArgvDown = studio(['-i', ID, 'down', '--yes'], { expect: 0, label: 'down before argv test' });
    const argvUp = studio(['-i', ID, 'up', 'backend', '--port', `backend=${argvPort}`], {
      env,
      expect: 0,
      label: 'up backend --port',
    });
    report(
      'CLI --port overrides ambient env for service wiring (args > env)',
      preArgvDown.status === 0 && argvUp.status === 0 && pidfile('backend')?.port === argvPort,
      `${pidfile('backend')?.port} vs ${argvPort} · ${argvUp.stderr.slice(0, 80)}`,
    );
    const argvHealth = await getJson(argvPort, '/api/health');
    const envPortGone = !(await portServing(backendPort));
    report(
      'backend binds the argv port; the ambient env port stays dead (args > env in the service)',
      !!argvHealth?.ok && envPortGone,
      `argv ok=${!!argvHealth?.ok} env port serving=${!envPortGone}`,
    );

    const taskName = 'probe-task';
    const taskBranch = `${ID}-task-${taskName}`;
    const taskRoot = path.join(PAIR, 'tasks', taskName);
    const taskRepo = path.join(taskRoot, 'pi-agent-studio');
    const parentTip = sh('git', ['rev-parse', 'HEAD'], { cwd: PRODUCT_ROOT });
    fs.mkdirSync(path.join(BASE, 'pi-agent-studio'), { recursive: true });
    fs.mkdirSync(path.join(BASE, 'StudioFramework'), { recursive: true });
    const addTaskRes = studio(['worktree', 'add-task', ID, taskName, '--from', 'HEAD'], {
      expect: 0,
      label: 'worktree add-task',
      cwd: BASE,
    });
    report(
      'worktree add-task creates the task worktree (branch + node_modules, no instance)',
      addTaskRes.status === 0 &&
        fs.existsSync(taskRepo) &&
        fs.existsSync(path.join(taskRepo, 'node_modules')) &&
        !fs.existsSync(path.join(CFG, 'instances', `${taskName}.json`)),
      addTaskRes.stderr,
    );
    const sfLink = path.join(taskRoot, 'StudioFramework');
    let sfLinkOk = false;
    try {
      sfLinkOk =
        fs.lstatSync(sfLink).isSymbolicLink() &&
        fs.realpathSync(sfLink) === fs.realpathSync(path.join(PAIR, 'StudioFramework'));
    } catch {}
    report('task StudioFramework sibling is a symlink to the parent pair', sfLinkOk);
    const taskTip = sh('git', ['rev-parse', '--verify', `refs/heads/${taskBranch}`], {
      cwd: PRODUCT_ROOT,
      allowFail: true,
    });
    report(
      'task branch is stacked on the parent tip',
      taskTip.status === 0 && taskTip.stdout.trim() === parentTip.stdout.trim(),
      `${taskTip.stdout?.trim()} vs ${parentTip.stdout.trim()}`,
    );
    fs.appendFileSync(path.join(taskRepo, 'package.json'), '\n');
    const rmDirty = studio(['worktree', 'rm-task', ID, taskName], {
      expect: 2,
      label: 'rm-task refuses dirty',
      cwd: BASE,
    });
    report(
      'rm-task refuses uncommitted tracked changes without --force',
      rmDirty.status === 2 && /uncommitted/.test(rmDirty.stderr),
      rmDirty.stderr,
    );
    const rmTaskRes = studio(['worktree', 'rm-task', ID, taskName, '--force', '--branch'], {
      expect: 0,
      label: 'rm-task --force --branch',
      cwd: BASE,
    });
    report(
      'rm-task --force removes the task worktree',
      rmTaskRes.status === 0 && !fs.existsSync(taskRoot),
      rmTaskRes.stderr,
    );
    const branchGone = sh('git', ['rev-parse', '--verify', `refs/heads/${taskBranch}`], {
      cwd: PRODUCT_ROOT,
      allowFail: true,
    });
    report('rm-task --branch deletes the task branch ref', branchGone.status !== 0);

    const rmRes = studio(['worktree', 'rm', ID, '--purge', '--yes'], { expect: 0, label: 'worktree rm' });
    report('worktree rm tears down the pair', rmRes.status === 0 && !fs.existsSync(PAIR), rmRes.stderr);
    report('instance record removed', !fs.existsSync(path.join(CFG, 'instances', `${ID}.json`)), '');
    report('sessions purged with the pair', !fs.existsSync(path.join(PAIR, '.studio')), '');

    const proc = await import(path.join(PRODUCT_ROOT, 'bin', 'lib', 'proc.mjs'));
    const wrapperArgv = [
      'node',
      'node_modules/.bin/vite',
      '--config',
      '/tmp/anywhere/state/vite.config.allow-hosts.mjs',
      '--configLoader',
      'runner',
      '--host',
      '0.0.0.0',
      '--port',
      '17099',
      '--strictPort',
    ];
    report(
      'allow-hosts wrapper argv still classifies as web (restart/attribution guard)',
      proc.serviceOfCmdline(wrapperArgv, PRODUCT_ROOT) === 'web',
    );
    report(
      'plain vite.config.ts argv classifies as web (unchanged path)',
      proc.serviceOfCmdline(
        ['node', 'node_modules/.bin/vite', '--config', 'vite.config.ts'],
        PRODUCT_ROOT,
      ) === 'web',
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

    const helpRes = studio(['help']);
    report('tui appears in the CLI help command list', /^ {2}tui /m.test(helpRes.stdout), '');

    const tuiRoot = path.join(BASE, 'tui-root');
    const stubSdk = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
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

    return isFailed() ? 1 : 0;
  } finally {
    studio(['-i', ID, 'down', '--yes']);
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
