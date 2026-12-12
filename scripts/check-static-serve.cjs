const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {
  assertMemoryHeadroom,
  installStackCleanup,
  spawnStackProc,
  sweepStaleStackProcesses,
  writeSuiteSettings,
  xdgIsolationEnv,
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const BIN = path.join(PRODUCT_ROOT, 'bin', 'pi-agent-studio.mjs');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const DIST_DIR = path.join(PRODUCT_ROOT, 'dist');
const DIST_INDEX = path.join(DIST_DIR, 'index.html');
const ASSETS_DIR = path.join(DIST_DIR, 'assets');
const DIST_BACKUP = path.join(PRODUCT_ROOT, 'dist-staticserve-backup');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'staticserve-check-'));
const SESSIONS_ROOT = path.join(RUN_ROOT, 'sessions');
fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
const STACK_STAMP = 'check-static-serve:stack';
const BACKEND_LOG = '/tmp/staticserve-check-backend.log';
const SERVE_OFF_LOG = '/tmp/staticserve-check-serveoff-backend.log';
const NO_DIST_LOG = '/tmp/staticserve-check-nodist-backend.log';
const BUILD_LOG = '/tmp/staticserve-check-build.log';
const BUILD_TIMEOUT_MS = 15 * 60 * 1000;

const EXPECTED_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json',
};

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function makeReporter() {
  let failed = false;
  const report = (name, ok, extra = '') => {
    console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) failed = true;
  };
  return { report, isFailed: () => failed };
}

function killProc(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {}
}

async function waitHttp(url, label, tries = 40) {
  for (let i = 0; i < tries; i++) {
    await delay(500);
    try {
      const res = await new Promise((resolve, reject) => {
        const req = http.get(url, (r) => {
          r.resume();
          resolve(r.statusCode);
        });
        req.on('error', reject);
        req.setTimeout(1500, () => {
          req.destroy();
          reject(new Error('timeout'));
        });
      });
      if (res === 200) return true;
    } catch {}
  }
  throw new Error(`${label} did not come up`);
}

function get(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }),
      );
    });
    req.on('error', reject);
    req.setTimeout(10000, () => {
      req.destroy(new Error('timeout'));
    });
  });
}

function firstSseFrame(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let buf = '';
      res.on('data', (c) => {
        buf += c;
        if (buf.includes('\n\n')) {
          req.destroy();
          resolve({
            status: res.statusCode,
            contentType: res.headers['content-type'],
            frame: buf.split('\n\n')[0],
          });
        }
      });
      res.on('end', () =>
        resolve({ status: res.statusCode, contentType: res.headers['content-type'], frame: buf }),
      );
    });
    req.on('error', (e) => {
      if (e?.code === 'ECONNRESET') return;
      reject(e);
    });
    req.setTimeout(10000, () => {
      req.destroy(new Error('timeout'));
    });
  });
}

function runBuild() {
  return new Promise((resolve) => {
    const out = fs.openSync(BUILD_LOG, 'w');
    const child = spawn('npx', ['vite', 'build'], {
      cwd: PRODUCT_ROOT,
      stdio: ['ignore', out, out],
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
    }, BUILD_TIMEOUT_MS);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(-1);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
  });
}

function contentTypeFor(file) {
  const ext = path.extname(file).toLowerCase();
  return EXPECTED_TYPES[ext] ?? null;
}

function pickAsset() {
  let files = [];
  try {
    files = fs.readdirSync(ASSETS_DIR).filter((f) => fs.statSync(path.join(ASSETS_DIR, f)).isFile());
  } catch {
    return null;
  }
  const order = ['.js', '.css', '.svg', '.png', '.map'];
  for (const ext of order) {
    const hit = files.find((f) => f.endsWith(ext) && contentTypeFor(f));
    if (hit) return path.join(ASSETS_DIR, hit);
  }
  return null;
}

function distRootFiles() {
  const wanted = ['manifest.webmanifest', 'favicon.svg', 'favicon.png', 'favicon.ico'];
  return wanted
    .map((f) => path.join(DIST_DIR, f))
    .filter((f) => {
      try {
        return fs.statSync(f).isFile() && contentTypeFor(f);
      } catch {
        return false;
      }
    });
}

function bootBackend(port, logPath, extraEnv = {}) {
  return spawnStackProc(
    spawn,
    STACK_STAMP,
    'node',
    [
      'src/pi-studio/server/index.mjs',
      '--sessions',
      SESSIONS_ROOT,
      '--cwd',
      RUN_ROOT,
      '--states',
      path.join(RUN_ROOT, 'states.json'),
    ],
    {
      cwd: PRODUCT_ROOT,
      env: {
        ...process.env,
        PI_STUDIO_PORT: String(port),
        ...xdgIsolationEnv(RUN_ROOT),
        PI_STUDIO_DB_PATH: path.join(RUN_ROOT, 'studio.db'),
        PI_SDK_DIR: STUB_SDK,
        STUB_STATE_DIR: path.join(RUN_ROOT, 'stub-state'),
        ...extraEnv,
      },
      stdio: ['ignore', fs.openSync(logPath, 'w'), fs.openSync(logPath, 'w')],
    },
  );
}

function isJsonError(res, status) {
  if (res.status !== status) return false;
  try {
    const parsed = JSON.parse(res.body.toString('utf8'));
    return typeof parsed.error === 'string' && !res.headers['content-type']?.includes('text/html');
  } catch {
    return false;
  }
}

function cliEnv(root, extra = {}) {
  return {
    ...process.env,
    ...xdgIsolationEnv(root),
    PI_STUDIO_APP_DIR: path.dirname(PRODUCT_ROOT),
    PI_SDK_DIR: STUB_SDK,
    STUB_STATE_DIR: path.join(RUN_ROOT, `stub-state-${path.basename(root)}`),
    ...extra,
  };
}

function cliSync(args, root, extra = {}) {
  const res = spawnSync('node', [BIN, ...args], {
    cwd: PRODUCT_ROOT,
    encoding: 'utf8',
    timeout: 120000,
    env: cliEnv(root, extra),
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function pidfileAt(root, service) {
  const file = path.join(root, 'state', 'pi-agent-studio', 'pids', `${service}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

async function probeStatus(url) {
  try {
    return (await get(url)).status;
  } catch {
    return 0;
  }
}

async function distModeTests({ report, procs }) {
  console.log('deployment: dist serve mode via the CLI (backend-only)');
  const root = path.join(RUN_ROOT, 'dist-deploy');
  const cfgDir = path.join(root, 'config', 'pi-agent-studio');
  fs.mkdirSync(cfgDir, { recursive: true });
  const webPort = await freePort();
  fs.writeFileSync(
    path.join(cfgDir, 'settings.json'),
    `${JSON.stringify({ webPort, serve: 'dist' }, null, 2)}\n`,
  );
  const cliLog = '/tmp/staticserve-check-dist-cli.log';
  const cli = spawnStackProc(spawn, STACK_STAMP, 'node', [BIN, 'up'], {
    cwd: PRODUCT_ROOT,
    env: cliEnv(root),
    stdio: ['ignore', fs.openSync(cliLog, 'w'), fs.openSync(cliLog, 'w')],
  });
  procs.push(cli);
  const cliExit = await new Promise((resolve) => cli.on('exit', resolve));
  report(
    'dist mode: pi-agent-studio up exits 0 (settings serve: dist)',
    cliExit === 0,
    `exit=${cliExit} log=${cliLog}`,
  );

  const backendRec = pidfileAt(root, 'backend');
  report(
    'dist mode: exactly one pidfile — backend on the web port, no web/vite pidfile',
    backendRec?.port === webPort && backendRec?.serve === 'dist' && pidfileAt(root, 'web') === null,
    `backend=${JSON.stringify(backendRec)} web=${pidfileAt(root, 'web')}`,
  );

  await waitHttp(`http://127.0.0.1:${webPort}/api/health`, 'dist-mode backend');
  const rootDoc = await get(`http://127.0.0.1:${webPort}/`);
  report(
    'dist mode: the backend serves the built index.html on 0.0.0.0 at the settings web port',
    rootDoc.status === 200 && rootDoc.body.equals(fs.readFileSync(DIST_INDEX)),
    `status=${rootDoc.status} type=${rootDoc.headers['content-type']}`,
  );
  const health = await get(`http://127.0.0.1:${webPort}/api/health`);
  let healthJson = null;
  try {
    healthJson = JSON.parse(health.body.toString('utf8'));
  } catch {}
  report(
    'dist mode: /api/health answers 200 ok:true on the web port',
    health.status === 200 && healthJson?.ok === true,
    `status=${health.status}`,
  );
  const backendLog = fs.readFileSync(
    path.join(root, 'state', 'pi-agent-studio', 'logs', 'backend.log'),
    'utf8',
  );
  report(
    'dist mode: the backend logs static serving enabled (PI_STUDIO_SERVE_DIST env reached it)',
    backendLog.includes('serving static frontend from'),
    `log tail=${backendLog.slice(-160)}`,
  );

  const statusJson = cliSync(['status', '--json'], root);
  let parsed = null;
  try {
    parsed = JSON.parse(statusJson.stdout.trim().split('\n').pop());
  } catch {}
  report(
    'dist mode: status --json reports a single backend service and serve: dist',
    statusJson.status === 0 &&
      parsed?.serve === 'dist' &&
      parsed?.services?.backend?.state === 'up' &&
      !('web' in (parsed?.services ?? {})),
    `status=${statusJson.status} out=${statusJson.stdout.slice(0, 120)}`,
  );
  for (const args of [
    ['status', 'web'],
    ['restart', 'web'],
    ['down', 'web'],
    ['logs', 'web'],
    ['kill', 'web'],
  ]) {
    const res = cliSync(args, root);
    report(
      `dist mode: '${args.join(' ')}' names the mode and exits nonzero`,
      res.status !== 0 && (res.stderr + res.stdout).includes('dist'),
      `status=${res.status} err=${res.stderr.slice(0, 100)}`,
    );
  }

  const downRes = cliSync(['down', '--yes'], root);
  await delay(1000);
  report(
    'dist mode: down tears the single service down (pidfile gone, port released)',
    downRes.status === 0 &&
      pidfileAt(root, 'backend') === null &&
      (await probeStatus(`http://127.0.0.1:${webPort}/api/health`)) === 0,
    `status=${downRes.status} err=${downRes.stderr.slice(0, 100)}`,
  );

  console.log('deployment: source serve mode control via the CLI (vite present)');
  const srcRoot = path.join(RUN_ROOT, 'src-deploy');
  const suiteSettings = await writeSuiteSettings(srcRoot, { host: '127.0.0.1' });
  const srcUp = cliSync(['up'], srcRoot);
  report(
    'source mode control: up exits 0 and boots the two-service shape',
    srcUp.status === 0 && pidfileAt(srcRoot, 'backend') !== null && pidfileAt(srcRoot, 'web') !== null,
    `status=${srcUp.status} err=${srcUp.stderr.slice(0, 120)}`,
  );
  if (pidfileAt(srcRoot, 'web')) {
    await waitHttp(`http://127.0.0.1:${suiteSettings.webPort}/`, 'source-mode web');
    const webDoc = await get(`http://127.0.0.1:${suiteSettings.webPort}/`);
    report(
      'source mode control: vite serves the web port (frontend present)',
      webDoc.status === 200,
      `status=${webDoc.status}`,
    );
  }
  const flipRes = cliSync(['up'], srcRoot, { PI_STUDIO_SERVE: 'dist' });
  report(
    'serve-mode flip under a live stack: up refuses naming the recorded stack (exit 4)',
    flipRes.status === 4 && (flipRes.stderr + flipRes.stdout).includes('run down first'),
    `status=${flipRes.status} err=${flipRes.stderr.slice(0, 140)}`,
  );
  const srcDown = cliSync(['down', '--yes'], srcRoot);
  report('source mode control: down exits 0', srcDown.status === 0, `status=${srcDown.status}`);
  const dstNoDistRoot = path.join(RUN_ROOT, 'dst-no-dist');
  await writeSuiteSettings(dstNoDistRoot, { serve: 'dist' });
  fs.renameSync(DIST_DIR, DIST_BACKUP);
  let noDistRes;
  try {
    noDistRes = cliSync(['up'], dstNoDistRoot);
  } finally {
    fs.renameSync(DIST_BACKUP, DIST_DIR);
  }
  report(
    'dist mode without a built dist/: up refuses with the build remedy (exit 1)',
    noDistRes.status === 1 && (noDistRes.stderr + noDistRes.stdout).includes('npm run build'),
    `status=${noDistRes.status} err=${noDistRes.stderr.slice(0, 140)}`,
  );
}

(async () => {
  const { report, isFailed } = makeReporter();
  assertMemoryHeadroom({ label: 'check-staticserve' });
  sweepStaleStackProcesses(STACK_STAMP);
  const procs = [];
  const browserRef = { current: null };
  installStackCleanup({ procs, stamp: STACK_STAMP, browserRef, label: 'check-staticserve' });
  const distExisted = fs.existsSync(DIST_INDEX);
  let distRemoved = false;
  try {
    const backendPort = await freePort();
    console.log('building frontend with npx vite build (minutes, one build reused across assertions)');
    const buildCode = await runBuild();
    report(
      'npx vite build succeeds and emits dist/index.html',
      buildCode === 0 && fs.existsSync(DIST_INDEX),
      `exit=${buildCode} log=${BUILD_LOG}`,
    );
    if (buildCode !== 0 || !fs.existsSync(DIST_INDEX)) throw new Error('vite build failed');

    const asset = pickAsset();
    report('dist/assets contains a hashed static asset', Boolean(asset), asset ?? 'no asset file found');
    if (!asset) throw new Error('no hashed asset in dist/assets');

    console.log('stack: backend (dist present, auto-detect)');
    const backend = bootBackend(backendPort, BACKEND_LOG);
    procs.push(backend);
    await waitHttp(`http://127.0.0.1:${backendPort}/api/health`, 'backend');
    const bootLog = fs.readFileSync(BACKEND_LOG, 'utf8');
    report(
      'backend auto-detects dist/ and logs static serving enabled',
      bootLog.includes('serving static frontend from'),
      `log=${BACKEND_LOG}`,
    );

    const indexBytes = fs.readFileSync(DIST_INDEX);
    const root = await get(`http://127.0.0.1:${backendPort}/`);
    report(
      'GET / returns the built index.html document',
      root.status === 200 && root.body.equals(indexBytes),
      `status=${root.status} type=${root.headers['content-type']}`,
    );

    const assetRes = await get(`http://127.0.0.1:${backendPort}/assets/${path.basename(asset)}`);
    const assetBytes = fs.readFileSync(asset);
    report(
      `GET /assets/${path.basename(asset)} returns 200 with content type ${contentTypeFor(asset)}`,
      assetRes.status === 200 &&
        assetRes.headers['content-type'] === contentTypeFor(asset) &&
        assetRes.body.equals(assetBytes),
      `status=${assetRes.status} type=${assetRes.headers['content-type']}`,
    );

    for (const file of distRootFiles()) {
      const name = path.basename(file);
      const res = await get(`http://127.0.0.1:${backendPort}/${name}`);
      report(
        `GET /${name} returns 200 with content type ${contentTypeFor(file)}`,
        res.status === 200 &&
          res.headers['content-type'] === contentTypeFor(file) &&
          res.body.equals(fs.readFileSync(file)),
        `status=${res.status} type=${res.headers['content-type']}`,
      );
    }

    const fallback = await get(`http://127.0.0.1:${backendPort}/anything/else`);
    report(
      'GET /anything/else falls back to the index.html document',
      fallback.status === 200 && fallback.body.equals(indexBytes),
      `status=${fallback.status} type=${fallback.headers['content-type']}`,
    );

    const health = await get(`http://127.0.0.1:${backendPort}/api/health`);
    let healthJson = null;
    try {
      healthJson = JSON.parse(health.body.toString('utf8'));
    } catch {}
    report(
      'GET /api/health still answers JSON',
      health.status === 200 && healthJson?.ok === true,
      `status=${health.status} type=${health.headers['content-type']}`,
    );

    const sessions = await get(`http://127.0.0.1:${backendPort}/api/sessions`);
    let sessionsJson = null;
    try {
      sessionsJson = JSON.parse(sessions.body.toString('utf8'));
    } catch {}
    report(
      'GET /api/sessions still answers JSON',
      sessions.status === 200 && Array.isArray(sessionsJson?.sessions),
      `status=${sessions.status} type=${sessions.headers['content-type']}`,
    );

    const sse = await firstSseFrame(`http://127.0.0.1:${backendPort}/api/events`);
    report(
      'GET /api/events still streams SSE (ready frame, text/event-stream)',
      sse.status === 200 &&
        sse.contentType?.startsWith('text/event-stream') &&
        sse.frame.includes('event: ready'),
      `status=${sse.status} type=${sse.contentType}`,
    );

    const unknownApi = await get(`http://127.0.0.1:${backendPort}/api/does-not-exist`);
    report(
      'GET /api/does-not-exist stays JSON 404 (API routing precedence)',
      isJsonError(unknownApi, 404),
      `status=${unknownApi.status} type=${unknownApi.headers['content-type']}`,
    );

    killProc(backend);
    await delay(500);

    const offPort = await freePort();
    console.log('stack: backend (PI_STUDIO_SERVE_DIST=0 override)');
    const serveOff = bootBackend(offPort, SERVE_OFF_LOG, { PI_STUDIO_SERVE_DIST: '0' });
    procs.push(serveOff);
    await waitHttp(`http://127.0.0.1:${offPort}/api/health`, 'serve-off backend');
    const offRoot = await get(`http://127.0.0.1:${offPort}/`);
    report(
      'PI_STUDIO_SERVE_DIST=0: GET / stays JSON 404',
      isJsonError(offRoot, 404),
      `status=${offRoot.status} type=${offRoot.headers['content-type']}`,
    );
    const offAsset = await get(`http://127.0.0.1:${offPort}/assets/${path.basename(asset)}`);
    report(
      'PI_STUDIO_SERVE_DIST=0: GET /assets/... stays JSON 404',
      isJsonError(offAsset, 404),
      `status=${offAsset.status} type=${offAsset.headers['content-type']}`,
    );
    killProc(serveOff);
    await delay(500);

    await distModeTests({ report, procs });

    if (distExisted) {
      fs.renameSync(DIST_DIR, DIST_BACKUP);
    } else {
      fs.rmSync(DIST_DIR, { recursive: true, force: true });
    }
    distRemoved = true;
    const noDistPort = await freePort();
    console.log('stack: backend (dist/ absent)');
    const noDist = bootBackend(noDistPort, NO_DIST_LOG);
    procs.push(noDist);
    await waitHttp(`http://127.0.0.1:${noDistPort}/api/health`, 'no-dist backend');
    const noDistRoot = await get(`http://127.0.0.1:${noDistPort}/`);
    report(
      'dist/ absent: GET / stays JSON 404 (static serving inert)',
      isJsonError(noDistRoot, 404),
      `status=${noDistRoot.status} type=${noDistRoot.headers['content-type']}`,
    );
    const noDistAsset = await get(`http://127.0.0.1:${noDistPort}/assets/${path.basename(asset)}`);
    report(
      'dist/ absent: GET /assets/... stays JSON 404',
      isJsonError(noDistAsset, 404),
      `status=${noDistAsset.status} type=${noDistAsset.headers['content-type']}`,
    );
    killProc(noDist);
  } catch (e) {
    console.error('check-staticserve crashed:', e);
    process.exitCode = 1;
  } finally {
    for (const p of procs) killProc(p);
    await delay(1500);
    for (const p of procs) {
      try {
        if (p.exitCode === null) p.kill('SIGKILL');
      } catch {}
    }
    if (distRemoved) {
      if (fs.existsSync(DIST_BACKUP)) {
        fs.rmSync(DIST_DIR, { recursive: true, force: true });
        fs.renameSync(DIST_BACKUP, DIST_DIR);
      } else {
        fs.rmSync(DIST_DIR, { recursive: true, force: true });
      }
    }
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  }
  process.exit(isFailed() || process.exitCode === 1 ? 1 : 0);
})();
