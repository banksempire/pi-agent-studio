const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');

const ISOLATED_ROOT = '/tmp/drafts-check-sessions';
const TEST_STATES_PATH = '/tmp/drafts-check-states.json';
const TEST_CWD = '/tmp/drafts-check';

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

function spawnBg(cmd, args, env, logFile) {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', env: { ...process.env, ...env } });
  child.stderr?.pipe(fs.createWriteStream(logFile));
  return child;
}

function killProc(child) {
  try {
    process.kill(-child.pid, 'SIGTERM');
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

function httpJson(port, path_) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: path_ }, (r) => {
      let data = '';
      r.on('data', (c) => (data += c));
      r.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(3000, () => {
      req.destroy();
      reject(new Error('timeout'));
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

function writeSession() {
  fs.rmSync(ISOLATED_ROOT, { recursive: true, force: true });
  const dir = path.join(ISOLATED_ROOT, '--drafts-check--');
  fs.mkdirSync(dir, { recursive: true });
  const id = `019f${Math.random().toString(16).slice(2, 14)}`;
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
      id: 'u1',
      parentId: id,
      timestamp: new Date(base + 60000).toISOString(),
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Drafts-A: question' }],
        timestamp: base + 60000,
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: new Date(base + 61000).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Drafts-A: answer' }],
        timestamp: base + 61000,
        stopReason: 'stop',
      },
    }),
  ];
  const file = `2026-08-10T00-00-00-001Z_drafts-a-${id}.jsonl`;
  fs.writeFileSync(path.join(dir, file), `${lines.join('\n')}\n`);
}

(async () => {
  const { report, isFailed } = makeReporter();
  const procs = [];
  const cleanup = () => {
    for (const p of procs) killProc(p);
    fs.rmSync(ISOLATED_ROOT, { recursive: true, force: true });
    fs.rmSync(TEST_STATES_PATH, { force: true });
  };

  let browser;
  try {
    const backend = await freePort();
    const vite = await freePort();
    console.log(`stack: backend :${backend} vite :${vite}`);
    writeSession();
    fs.rmSync(TEST_STATES_PATH, { force: true });

    procs.push(
      spawnBg(
        'node',
        [
          'src/pi-studio/server/index.mjs',
          '--sessions',
          ISOLATED_ROOT,
          '--cwd',
          TEST_CWD,
          '--states',
          TEST_STATES_PATH,
        ],
        {
          PI_STUDIO_PORT: String(backend),
          ...xdgIsolationEnv(ISOLATED_ROOT),
          PI_STUDIO_DB_PATH: path.join(ISOLATED_ROOT, 'studio.db'),
        },
        '/tmp/drafts-check-backend.log',
      ),
    );
    await waitHttp(`http://127.0.0.1:${backend}/api/health`, 'backend');
    procs.push(
      spawnBg(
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
        { PI_API_PROXY: `http://127.0.0.1:${backend}` },
        '/tmp/drafts-check-vite.log',
      ),
    );
    await waitHttp(`http://127.0.0.1:${vite}/`, 'vite');

    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`);
    });
    await page.goto(`http://127.0.0.1:${vite}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.sf-pl-item', { timeout: 60000 });
    await delay(1500);

    await page.locator('.sf-pl-item').first().click({ force: true });
    await page.waitForSelector('.chat-input', { timeout: 20000 });
    await delay(1500);

    const DRAFT_A = 'draft alpha xyzzy';
    const DRAFT_B = 'draft beta quux';

    await page.fill('.chat-input', DRAFT_A);
    await delay(800);

    const storedA = await page.evaluate(() => {
      const dedicated = JSON.parse(localStorage.getItem('sf-chat:drafts') || 'null');
      const ui = JSON.parse(localStorage.getItem('sf.ui.state') || '{}').values ?? {};
      return { dedicated, uiHasDrafts: 'app.chat.drafts' in ui, uiValues: ui };
    });
    report(
      'draft is stored in the dedicated sf-chat:drafts key',
      storedA.dedicated !== null && Object.values(storedA.dedicated).includes(DRAFT_A),
    );
    report('ui store has no drafts key', !storedA.uiHasDrafts);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.chat-input', { timeout: 20000 });
    await delay(2000);
    const afterReload = await page.inputValue('.chat-input');
    report('draft survives a page refresh', afterReload === DRAFT_A, `"${afterReload}"`);

    const wsPanelVisible = async () => {
      const el = await page.$('[data-sub-body="ws-list"]');
      return el !== null && (await el.isVisible());
    };
    while (!(await wsPanelVisible())) {
      await page.click('.sf-docker-app[title="Workspace"]');
      await delay(400);
    }
    await page.click('.sf-subsection-util[title="Save the current layout as a workspace"]');
    await delay(600);
    const savedName = (await page.textContent('[data-sub-body="ws-list"] .sf-pl-item .sf-pl-label'))?.trim();

    const remote = await httpJson(backend, '/api/workspaces');
    const entry = (remote.workspaces ?? []).find((w) => w.name === savedName);
    let rawJson = null;
    let uiHasDraftsKey = false;
    let liveUiHasDrafts = false;
    if (entry) {
      const full = await httpJson(backend, `/api/workspaces/${encodeURIComponent(entry.id)}`);
      rawJson = JSON.stringify(full.workspace ?? null);
      uiHasDraftsKey = 'app.chat.drafts' in (full.workspace?.snapshot?.ui ?? {});
    }
    liveUiHasDrafts = await page.evaluate(
      () => 'app.chat.drafts' in (JSON.parse(localStorage.getItem('sf.ui.state') || '{}').values ?? {}),
    );
    report('saved workspace exists on the backend', !!entry);
    report(
      'mandatory rule: snapshot ui block has no drafts key',
      uiHasDraftsKey === false && liveUiHasDrafts === false,
    );
    report(
      'draft text appears nowhere in the saved workspace json',
      rawJson !== null && rawJson.includes(DRAFT_A) === false,
    );

    const backToComposer = async () => {
      for (let i = 0; i < 6; i++) {
        const el = await page.$('.chat-input');
        if (el && (await el.isVisible())) return;
        await page.keyboard.press('Escape');
        await page
          .locator('.sf-docker-app[title="Chat"]')
          .click()
          .catch(() => {});
        await delay(500);
      }
    };
    await backToComposer();
    await page.fill('.chat-input', DRAFT_B);
    await delay(800);

    while (!(await wsPanelVisible())) {
      await page.click('.sf-docker-app[title="Workspace"]');
      await delay(400);
    }
    await page.locator('[data-sub-body="ws-list"] .sf-pl-item', { hasText: savedName }).click();
    await delay(800);
    await backToComposer();
    const afterLoad = await page.inputValue('.chat-input');
    report('loading a workspace leaves the current draft untouched', afterLoad === DRAFT_B, `"${afterLoad}"`);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.chat-input', { timeout: 20000 });
    await delay(2000);
    const afterLoadReload = await page.inputValue('.chat-input');
    report(
      'draft still survives refresh after a workspace load',
      afterLoadReload === DRAFT_B,
      `"${afterLoadReload}"`,
    );

    report('no console/page errors', errors.length === 0, errors.join('; ').slice(0, 300));
  } finally {
    if (browser) await browser.close();
    cleanup();
  }

  if (isFailed()) {
    console.log('\nDRAFTS CHECKS FAILED');
    process.exit(1);
  }
  console.log('\nALL DRAFTS CHECKS PASSED');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
