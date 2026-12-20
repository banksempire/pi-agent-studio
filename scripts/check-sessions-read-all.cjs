const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.join(__dirname, '..', 'package.json'))('playwright');
const {
  assertMemoryHeadroom,
  installStackCleanup,
  spawnStackProc,
  sweepStaleStackProcesses,
  xdgIsolationEnv,
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-read-all-check-'));
const SESSIONS_ROOT = path.join(RUN_ROOT, 'sessions');
const TEST_DIR = path.join(SESSIONS_ROOT, '--tmp-readall--');
const TEST_CWD = RUN_ROOT;
const STACK_STAMP = 'check-sessions-read-all:stack';
const DB_PATH = path.join(RUN_ROOT, 'studio.db');
const BACKEND_LOG = '/tmp/sessions-read-all-check-backend.log';
const VITE_LOG = '/tmp/sessions-read-all-check-vite.log';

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

const sessionFiles = [];

function writeSessions() {
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const uid = () => `019f${Math.random().toString(16).slice(2, 14)}`;
  const mk = (name) => {
    const id = uid();
    const base = 1786342000000;
    const lines = [
      JSON.stringify({
        type: 'session',
        version: 3,
        id,
        parentId: null,
        timestamp: new Date(base).toISOString(),
        cwd: TEST_CWD,
      }),
      JSON.stringify({
        type: 'message',
        id: `${name}-u1`,
        parentId: id,
        timestamp: new Date(base + 60000).toISOString(),
        message: {
          role: 'user',
          content: [{ type: 'text', text: `${name} question` }],
          timestamp: base + 60000,
        },
      }),
      JSON.stringify({
        type: 'message',
        id: `${name}-a1`,
        parentId: `${name}-u1`,
        timestamp: new Date(base + 61000).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `${name} answer` }],
          timestamp: base + 61000,
          stopReason: 'stop',
        },
      }),
    ];
    const fn = path.join(TEST_DIR, `2026-08-10T00-00-00-000Z_${name}-${uid()}.jsonl`);
    fs.writeFileSync(fn, `${lines.join('\n')}\n`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(fn, old, old);
    sessionFiles.push(fn);
  };
  mk('ReadAll-A');
  mk('ReadAll-B');
}

function appendTurn(file, name) {
  const ts = Date.now();
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      type: 'message',
      id: `${name}-u2`,
      parentId: null,
      timestamp: new Date(ts).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: `${name} follow-up` }], timestamp: ts },
    })}\n`,
  );
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      type: 'message',
      id: `${name}-a2`,
      parentId: `${name}-u2`,
      timestamp: new Date(ts + 1000).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `${name} follow-up answer` }],
        timestamp: ts + 1000,
        stopReason: 'stop',
      },
    })}\n`,
  );
}

const sessionsBody = '[data-sub-body="sessions"]';
const readAllButton = '.sf-subsection-util[title="Mark all unread sessions as read"]';

function isInducedReadAllResourceLine(m) {
  const text = m.text();
  if (
    !text.startsWith('Failed to load resource: the server responded with a status of 500') &&
    !text.startsWith('Failed to load resource: the server responded with a status of 502')
  )
    return false;
  return (m.location()?.url ?? '').includes('/api/events/read');
}

function collectPageErrors(page, errors) {
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (isInducedReadAllResourceLine(m)) return;
    errors.push(`console: ${m.text()}`);
  });
}

(async () => {
  const { report, isFailed } = makeReporter();
  assertMemoryHeadroom({ label: 'check-sessions-read-all' });
  sweepStaleStackProcesses(STACK_STAMP);
  const procs = [];
  const browserRef = { current: null };
  installStackCleanup({ procs, stamp: STACK_STAMP, browserRef, label: 'check-sessions-read-all' });

  let browser;
  try {
    const backendPort = await freePort();
    const vite = await freePort();
    console.log(`stack: backend :${backendPort} vite :${vite}`);
    writeSessions();
    const backendUrl = `http://127.0.0.1:${backendPort}`;

    const backend = spawnStackProc(
      spawn,
      STACK_STAMP,
      'node',
      [
        'src/pi-studio/server/index.mjs',
        '--sessions',
        SESSIONS_ROOT,
        '--cwd',
        TEST_CWD,
        '--states',
        path.join(RUN_ROOT, 'states.json'),
      ],
      {
        cwd: PRODUCT_ROOT,
        env: {
          ...process.env,
          PI_STUDIO_PORT: String(backendPort),
          ...xdgIsolationEnv(RUN_ROOT),
          PI_STUDIO_DB_PATH: DB_PATH,
          PI_SDK_DIR: STUB_SDK,
          STUB_STATE_DIR: path.join(RUN_ROOT, 'stub-state'),
        },
        stdio: ['ignore', fs.openSync(BACKEND_LOG, 'a'), fs.openSync(BACKEND_LOG, 'a')],
      },
    );
    procs.push(backend);
    await waitHttp(`${backendUrl}/api/health`, 'backend');

    for (const file of sessionFiles) appendTurn(file, path.basename(file).split('_')[1].split('-019f')[0]);
    await delay(4000);

    procs.push(
      spawnStackProc(
        spawn,
        STACK_STAMP,
        'node',
        [
          'node_modules/.bin/vite',
          '--config',
          'vite.config.ts',
          '--host',
          '127.0.0.1',
          '--port',
          String(vite),
        ],
        {
          cwd: PRODUCT_ROOT,
          env: { ...process.env, PI_API_PROXY: backendUrl },
          stdio: ['ignore', fs.openSync(VITE_LOG, 'a'), fs.openSync(VITE_LOG, 'a')],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${vite}/`, 'vite');

    browser = await chromium.launch();
    browserRef.current = browser;
    const errors = [];
    const page = await browser.newPage({ viewport: { width: 1440, height: 844 } });
    collectPageErrors(page, errors);
    await page.goto(`http://127.0.0.1:${vite}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`${sessionsBody} .sf-pl-item`, { timeout: 60000 });
    await delay(500);

    const badgeOf = (page, label) =>
      page
        .locator(`${sessionsBody} .sf-pl-item`, { hasText: label })
        .first()
        .locator('.sf-pl-badge')
        .textContent()
        .catch(() => '');

    const a0 = await badgeOf(page, 'ReadAll-A');
    const b0 = await badgeOf(page, 'ReadAll-B');
    report(
      'R1 two settled runs show as UNREAD in the Sessions panel',
      a0?.trim() === 'unread' && b0?.trim() === 'unread',
      `A="${a0}" B="${b0}"`,
    );

    const button = page.locator(readAllButton);
    const iconPaths = await button.locator('svg.sf-icon--svg path').count();
    report(
      'R2 the read-all utility renders the checks icon next to the filter in the Sessions header',
      (await button.count()) === 1 && iconPaths === 3,
      `count=${await button.count()} tick-paths=${iconPaths}`,
    );

    const readPosts = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/events/read')) {
        readPosts.push(req.postData() ?? '');
      }
    });
    await page.evaluate((sel) => {
      const body = document.querySelector(sel);
      window.__readAllMin = body ? body.querySelectorAll('.sf-pl-item').length : 0;
      const obs = new MutationObserver(() => {
        const n = document.querySelectorAll(`${sel} .sf-pl-item`).length;
        if (n < window.__readAllMin) window.__readAllMin = n;
      });
      window.__readAllObs = obs;
      if (body) obs.observe(body, { childList: true, subtree: true, characterData: true });
    }, sessionsBody);
    await button.click();
    await page.waitForFunction(
      (sel) =>
        ![...document.querySelectorAll(`${sel} .sf-pl-item`)].some((el) =>
          el.textContent?.includes('ReadAll-B'),
        ) &&
        [...document.querySelectorAll(`${sel} .sf-pl-item`)].some(
          (el) =>
            el.textContent?.includes('ReadAll-A') &&
            el.querySelector('.sf-pl-badge')?.textContent?.trim() === 'open',
        ),
      sessionsBody,
      { timeout: 5000, polling: 100 },
    );

    const bulk = readPosts.find((body) => {
      try {
        const j = JSON.parse(body);
        return (
          Array.isArray(j.files) &&
          j.files.length === 2 &&
          sessionFiles.every((f) => j.files.includes(f)) &&
          j.file === undefined
        );
      } catch {
        return false;
      }
    });
    const aBadge = await badgeOf(page, 'ReadAll-A');
    const bLeft = await page.locator(`${sessionsBody} .sf-pl-item`, { hasText: 'ReadAll-B' }).count();
    const minSeen = await page.evaluate(() => {
      window.__readAllObs?.disconnect();
      return window.__readAllMin;
    });
    report(
      'R3 one click marks every unread session read via a single bulk read request; the unviewed session leaves the panel and the session open in the chat tab shows open',
      bulk !== undefined && bLeft === 0 && aBadge?.trim() === 'open',
      `bulk=${bulk !== undefined} bLeft=${bLeft} aBadge=${aBadge?.trim()} posts=${readPosts.length}`,
    );
    report(
      'R4 the open session never leaves the panel during read-all (no optimistic-clear flicker)',
      minSeen >= 1,
      `minItems=${minSeen}`,
    );

    let readAllHits = 0;
    let readAllPost = '';
    await page.route('**/api/events/read', (route) => {
      readAllHits += 1;
      readAllPost = route.request().postData() ?? '';
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'read-all probe failure' }),
      });
    });
    await button.click();
    let bannerText = '';
    try {
      const banner = page.locator('.chat-banner--error', { hasText: 'read-all probe failure' });
      await banner.waitFor({ timeout: 5000 });
      bannerText = (await banner.textContent()) ?? '';
    } catch {}
    const secondPostTargetsOpen = (() => {
      try {
        const j = JSON.parse(readAllPost);
        return (
          Array.isArray(j.files) &&
          j.files.length === 1 &&
          j.files[0] === sessionFiles[0] &&
          j.file === undefined
        );
      } catch {
        return false;
      }
    })();
    report(
      'R5 a failed bulk read surfaces the server error in the active chat window error banner',
      readAllHits === 1 && secondPostTargetsOpen && bannerText.includes('read-all probe failure'),
      `hits=${readAllHits} postOpen=${secondPostTargetsOpen} banner="${bannerText.trim()}"`,
    );
    await page.unroute('**/api/events/read');

    let failAllHits = 0;
    let failAllPost = '';
    await page.route('**/api/events/read', (route) => {
      failAllHits += 1;
      failAllPost = route.request().postData() ?? '';
      route.fulfill({ status: 502, contentType: 'text/plain', body: '' });
    });
    await button.click();
    let connBannerText = '';
    try {
      const banner = page.locator('.chat-banner--error', {
        hasText: 'Could not mark sessions read — HTTP 502',
      });
      await banner.waitFor({ timeout: 5000 });
      connBannerText = (await banner.textContent()) ?? '';
    } catch {}
    const failPostTargetsOpen = (() => {
      try {
        const j = JSON.parse(failAllPost);
        return (
          Array.isArray(j.files) &&
          j.files.length === 1 &&
          j.files[0] === sessionFiles[0] &&
          j.file === undefined
        );
      } catch {
        return false;
      }
    })();
    report(
      'R6 a 502 bulk read failure surfaces the action fallback with the HTTP status in the active chat window error banner',
      failAllHits === 1 &&
        failPostTargetsOpen &&
        connBannerText.includes('Could not mark sessions read — HTTP 502'),
      `hits=${failAllHits} postOpen=${failPostTargetsOpen} banner="${connBannerText.trim()}"`,
    );
    await page.unroute('**/api/events/read');

    await delay(400);
    report('no console/page errors', errors.length === 0, errors.join('; '));
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    for (const p of procs) killProc(p);
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  }
  process.exit(isFailed() || process.exitCode === 1 ? 1 : 0);
})();
