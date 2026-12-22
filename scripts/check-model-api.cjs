const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.join(__dirname, '..', 'package.json'))('playwright');
const { writeStubClient } = require('./lib/stub-backend.cjs');
const {
  assertMemoryHeadroom,
  installStackCleanup,
  spawnStackProc,
  sweepStaleStackProcesses,
  waitForFunction,
  xdgIsolationEnv,
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'model-api-check-'));
const SESSIONS_ROOT = path.join(RUN_ROOT, 'sessions');
fs.mkdirSync(SESSIONS_ROOT, { recursive: true });

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function makeReporter() {
  let failed = false;
  const report = (name, ok, extra = '') => {
    console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) failed = true;
  };
  return { report, isFailed: () => failed };
}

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

function waitHttp(url, label, tries = 40) {
  return (async () => {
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
  })();
}

function writeSessionFile(name) {
  const dir = path.join(SESSIONS_ROOT, '--tmp-model-api--');
  fs.mkdirSync(dir, { recursive: true });
  const id = `019f${Math.random().toString(16).slice(2, 14)}`;
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id,
      parentId: null,
      timestamp: new Date().toISOString(),
      cwd: RUN_ROOT,
    }),
    JSON.stringify({
      type: 'message',
      id: `${name}-u0`,
      parentId: id,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: `${name} q0` }], timestamp: Date.now() },
    }),
    JSON.stringify({
      type: 'message',
      id: `${name}-a0`,
      parentId: `${name}-u0`,
      timestamp: new Date().toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `${name} answer text` }],
        timestamp: Date.now(),
        stopReason: 'stop',
      },
    }),
  ];
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

const STUB_MODELS = [
  {
    id: 'stub-pro',
    provider: 'stub',
    name: 'Stub Pro',
    reasoning: true,
    contextWindow: 1048576,
    maxTokens: 8192,
    api: 'openai-completions',
    baseUrl: 'https://stub.example/v1',
    input: ['text', 'image'],
    thinkingLevels: ['off', 'low', 'high'],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    id: 'stub-mini',
    provider: 'stub',
    name: 'Stub Mini',
    reasoning: false,
    contextWindow: 100000,
    maxTokens: 4096,
    api: 'openai-completions',
    baseUrl: 'https://stub.example/v1',
    input: ['text'],
    thinkingLevels: ['off'],
  },
];

const STUB_UNKEYED_MODEL = {
  id: 'stub-off',
  provider: 'unkeyed',
  name: 'Stub Off',
  reasoning: false,
  contextWindow: 4096,
  maxTokens: 1024,
  api: 'openai-completions',
  baseUrl: 'https://unkeyed.example/v1',
  input: ['text'],
  thinkingLevels: ['off'],
  cost: { input: 0.5, output: 2, cacheRead: 0.05, cacheWrite: 0.5 },
};
const ALL_STUB_MODELS = [
  ...STUB_MODELS.map((m) => ({ ...m, hasAuth: true })),
  { ...STUB_UNKEYED_MODEL, hasAuth: false },
];

(async () => {
  const { report, isFailed } = makeReporter();
  assertMemoryHeadroom({ label: 'check-model-api' });
  sweepStaleStackProcesses('check-model-api:stack');
  const procs = [];
  const browserRef = { current: null };
  installStackCleanup({ procs, stamp: 'check-model-api:stack', browserRef, label: 'check-model-api' });
  let browser;
  try {
    const backendPort = await freePort();
    const vitePort = await freePort();
    console.log(`stack: backend :${backendPort} vite :${vitePort}`);
    const stub = writeStubClient(RUN_ROOT);
    const sessionFile = writeSessionFile('model-api-check');

    procs.push(
      spawnStackProc(
        spawn,
        'check-model-api:stack',
        'node',
        ['src/pi-studio/server/index.mjs', '--sessions', SESSIONS_ROOT, '--cwd', RUN_ROOT],
        {
          cwd: PRODUCT_ROOT,
          env: {
            ...process.env,
            PI_STUDIO_PORT: String(backendPort),
            PI_STUDIO_CLIENT_MODULE: stub.stubPath,
            STUB_CONTROL_FILE: stub.controlPath,
            ...xdgIsolationEnv(RUN_ROOT),
          },
          stdio: [
            'ignore',
            fs.openSync('/tmp/model-api-check-backend.log', 'a'),
            fs.openSync('/tmp/model-api-check-backend.log', 'a'),
          ],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${backendPort}/api/health`, 'backend');
    procs.push(
      spawnStackProc(
        spawn,
        'check-model-api:stack',
        'node',
        [
          'node_modules/.bin/vite',
          '--config',
          'vite.config.ts',
          '--host',
          '127.0.0.1',
          '--port',
          String(vitePort),
        ],
        {
          cwd: PRODUCT_ROOT,
          env: { ...process.env, PI_API_PROXY: `http://127.0.0.1:${backendPort}` },
          stdio: [
            'ignore',
            fs.openSync('/tmp/model-api-check-vite.log', 'a'),
            fs.openSync('/tmp/model-api-check-vite.log', 'a'),
          ],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${vitePort}/`, 'vite');

    browser = await chromium.launch();
    browserRef.current = browser;
    const errors = [];
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('503')) errors.push(`console: ${m.text()}`);
    });

    const state = {
      currentId: 'stub-mini',
      currentName: 'Stub Mini',
      currentLevel: 'off',
      defaultId: 'stub-mini',
      defLevel: null,
      defaultOrigin: 'user',
      defaultWarning: null,
      posts: [],
      gets: [],
      flow: [],
    };
    let authKeyed = true;
    await page.route('**/api/models*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (req.method() === 'POST') {
        const body = req.postDataJSON();
        state.posts.push(body);
        if (body.file) state.flow.push('apply-model');
        if (body.model === 'stub/stub-pro') {
          state.currentId = 'stub-pro';
          state.currentName = 'Stub Pro';
        } else if (body.model === 'stub/stub-mini') {
          state.currentId = 'stub-mini';
          state.currentName = 'Stub Mini';
        }
        if (body.thinkLevel !== undefined && body.thinkLevel !== null) {
          state.currentLevel = body.thinkLevel;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, notice: 'Model: stub/Stub Pro · Thinking: high' }),
        });
        return;
      }
      const file = url.searchParams.get('file');
      state.gets.push(file || '');
      const current = file ? (STUB_MODELS.find((m) => m.id === state.currentId) ?? null) : null;
      const available = authKeyed ? STUB_MODELS : [];
      const universe = authKeyed
        ? ALL_STUB_MODELS
        : [...STUB_MODELS.map((m) => ({ ...m, hasAuth: false })), { ...STUB_UNKEYED_MODEL, hasAuth: false }];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          models: available,
          allModels: universe,
          default: STUB_MODELS.find((m) => m.id === state.defaultId) ?? null,
          defaultOrigin: state.defaultOrigin,
          defaultWarning: state.defaultWarning,
          defaultThinkingLevel: state.defLevel ?? null,
          current,
          currentThinkingLevel: file ? state.currentLevel : null,
        }),
      });
    });

    await page.goto(`http://127.0.0.1:${vitePort}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.sf-docker', { timeout: 60000 });

    const modelRow = (key) =>
      page.locator(`[data-sub-body="session-model"] .kv-row:has(.kv-key:text-is("${key}")) .kv-value`);
    const modelActionBtn = (label) =>
      page.locator('[data-sub-body="session-model"] .sf-pc-btn-row .sf-dialog-btn', { hasText: label });

    await page.locator('.sf-subsection-util[title="New Chat (Ctrl+N)"]').first().click();
    await page.waitForSelector('.sf-tab:has-text("New Chat")', { timeout: 10000 });
    let coldGet = false;
    for (let i = 0; i < 40 && !coldGet; i++) {
      await delay(250);
      coldGet = state.gets.includes('');
    }
    report(
      'opening a New Chat fetches the no-file catalog on a cold app',
      coldGet,
      JSON.stringify(state.gets),
    );
    await modelRow('Model').waitFor({ timeout: 10000 });
    const nModel = (await modelRow('Model').textContent()) ?? '';
    const nThinking = (await modelRow('Thinking').textContent()) ?? '';
    report(
      'new chat shows the effective default model and thinking level before any send',
      nModel === 'Stub Mini' && nThinking === '(None)',
      `${nModel}/${nThinking}`,
    );

    const itemSel = '.sf-pl-item:has-text("model-api-check")';
    await page.waitForSelector(itemSel, { timeout: 60000 });
    await delay(1000);
    await page.locator(itemSel).first().click({ force: true });
    await page.waitForSelector('.chat-msg', { timeout: 20000 });
    report('chat window opens with message content', true);

    await page.waitForSelector('[data-sub-body="session-model"] .kv-row', { timeout: 10000 });
    await modelRow('Model').waitFor({ timeout: 10000 });
    const btnRow = page.locator('[data-sub-body="session-model"] .sf-pc-btn-row');
    const btnRowCount = await btnRow.count();
    report('Model section renders one buttonRow', btnRowCount === 1, `rows=${btnRowCount}`);
    const rowButtons = btnRow.locator('.sf-dialog-btn');
    const btnCount = await rowButtons.count();
    report('buttonRow renders exactly two buttons', btnCount === 2, `buttons=${btnCount}`);
    const boxA = await rowButtons.nth(0).boundingBox();
    const boxB = await rowButtons.nth(1).boundingBox();
    const shareA = boxA && boxB ? boxA.width / (boxA.width + boxB.width) : 0;
    report(
      'buttonRow buttons sit side by side',
      boxA !== null &&
        boxB !== null &&
        Math.abs(boxA.y - boxB.y) < 2 &&
        (boxA.x + boxA.width <= boxB.x + 0.5 || boxB.x + boxB.width <= boxA.x + 0.5),
      JSON.stringify([boxA, boxB]),
    );
    report(
      'Change Model takes the 60% share incl. its menu wrapper',
      shareA > 0.585 && shareA < 0.615,
      `shareA=${shareA.toFixed(3)}`,
    );
    const btnLabels = (await rowButtons.allTextContents()).map((t) => t.trim());
    report(
      "buttonRow buttons are 'Change Model' and 'Copy Info'",
      btnLabels[0] === 'Change Model' && btnLabels[1] === 'Copy Info',
      JSON.stringify(btnLabels),
    );
    const beforeProvider = await modelRow('Provider').textContent();
    const beforeModel = await modelRow('Model').textContent();
    const beforeThinking = await modelRow('Thinking').textContent();
    report(
      'session model view loads from GET /api/models?file=',
      beforeProvider === 'stub' && beforeModel === 'Stub Mini' && beforeThinking === '(None)',
      `${beforeProvider}/${beforeModel}/${beforeThinking}`,
    );

    await page.evaluate(() => {
      window.__clipWrites = [];
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: (t) => {
            window.__clipWrites.push(t);
            return Promise.resolve();
          },
        },
        configurable: true,
      });
    });
    const miniDef = STUB_MODELS.find((m) => m.id === 'stub-mini');
    const expectedOffCopy = `${miniDef.provider}/${miniDef.name}`;
    await modelActionBtn('Copy Info').click();
    await waitForFunction(page, () => (window.__clipWrites ?? []).length >= 1);
    const offCopy = await page.evaluate(() => window.__clipWrites[0]);
    report(
      'Copy Info writes exactly provider/model with thinking off — no (None), no Thinking suffix',
      offCopy === expectedOffCopy,
      offCopy,
    );
    const offFlashed = await modelActionBtn('Copied')
      .waitFor({ timeout: 2000 })
      .then(() => true)
      .catch(() => false);
    report('Copy Info label flashes to Copied right after the click', offFlashed);
    const offReverted = await waitForFunction(
      page,
      () =>
        [...document.querySelectorAll('[data-sub-body="session-model"] .sf-dialog-btn')].some(
          (b) => b.textContent?.trim() === 'Copy Info',
        ),
      null,
      { timeout: 2500 },
    )
      .then(() => true)
      .catch(() => false);
    report('Copied label reverts to Copy Info within ~2s', offReverted);

    const fileRow = page.locator('[data-sub-body="session-general"] .kv-row[data-key="File"]');
    await fileRow.waitFor({ timeout: 10000 });
    const fileDisplay = (await fileRow.locator('.kv-value').textContent()) ?? '';
    report(
      'session File row displays a middle-truncated path',
      fileDisplay.includes('…') && `File: ${fileDisplay}` !== `File: ${sessionFile}`,
      fileDisplay,
    );
    await fileRow.click();
    await waitForFunction(page, () => (window.__clipWrites ?? []).length >= 2);
    const fileCopy = await page.evaluate(() => window.__clipWrites[window.__clipWrites.length - 1]);
    report(
      'clicking the session File row copies the full path, never the truncated display',
      fileCopy === `File: ${sessionFile}`,
      fileCopy,
    );

    await modelActionBtn('Change Model').click();
    await page.waitForSelector('.sf-menu-pop', { timeout: 5000 });
    await page.locator('.sf-menu-row', { hasText: 'stub' }).hover();
    await page.locator('.sf-menu-row', { hasText: 'Stub Pro' }).waitFor({ timeout: 5000 });
    await page.locator('.sf-menu-row', { hasText: 'Stub Pro' }).hover();
    await page.locator('.sf-menu-row', { hasText: 'high' }).waitFor({ timeout: 5000 });
    await page.locator('.sf-menu-row', { hasText: 'high' }).click();
    await delay(500);

    const post = state.posts[state.posts.length - 1];
    report(
      'switching model POSTs provider/id + thinkLevel to /api/models',
      !!post && post.file === sessionFile && post.model === 'stub/stub-pro' && post.thinkLevel === 'high',
      post ? JSON.stringify({ model: post.model, thinkLevel: post.thinkLevel }) : 'no POST seen',
    );

    await modelRow('Model').filter({ hasText: 'Stub Pro' }).waitFor({ timeout: 10000 });
    const afterModel = await modelRow('Model').textContent();
    const afterThinking = await modelRow('Thinking').textContent();
    report(
      'picker reflects the applied model after POST',
      afterModel === 'Stub Pro' && afterThinking === 'high',
      `${afterModel}/${afterThinking}`,
    );

    const input = page.locator('.chat-input');
    await input.click();
    await input.fill('/');
    await delay(600);
    const completions = await page.locator('.chat-completions').count();
    const pickerOverlay = await page.locator('.chat-picker').count();
    report('typing / no longer opens a slash completion popup', completions === 0 && pickerOverlay === 0);

    await input.fill('/model stub/stub-pro');
    await input.press('Enter');
    await delay(800);
    const postsAfterSlash = state.posts.length;
    report(
      'slash text is sent as a plain message, not executed',
      postsAfterSlash === 1,
      `posts=${postsAfterSlash}`,
    );

    let refreshCalls = 0;
    await page.route('**/api/models/refresh', async (route) => {
      refreshCalls += 1;
      state.currentId = 'stub-mini';
      state.defaultId = 'stub-pro';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          models: STUB_MODELS,
          allModels: ALL_STUB_MODELS,
          default: STUB_MODELS[0],
          defaultOrigin: state.defaultOrigin,
          defaultWarning: state.defaultWarning,
          defaultThinkingLevel: state.defLevel ?? null,
          current: null,
          currentThinkingLevel: null,
          errors: [],
        }),
      });
    });

    const defaultPosts = [];
    await page.route('**/api/models/default', async (route) => {
      const body = route.request().postDataJSON();
      defaultPosts.push(body);
      state.defaultId = String(body.model).split('/').pop();
      if (body.thinkLevel) state.defLevel = body.thinkLevel;
      const hit = STUB_MODELS.find((m) => m.id === state.defaultId) ?? null;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          models: STUB_MODELS,
          allModels: ALL_STUB_MODELS,
          default: hit,
          defaultOrigin: state.defaultOrigin,
          defaultWarning: state.defaultWarning,
          defaultThinkingLevel: state.defLevel ?? null,
          current: null,
          currentThinkingLevel: null,
          errors: [],
        }),
      });
    });

    await page.locator('.sf-menu-item', { hasText: 'Chat' }).click();
    await page.locator('.sf-menu-row', { hasText: 'Refresh Catalog' }).waitFor({ timeout: 5000 });
    await page.locator('.sf-menu-row', { hasText: 'Refresh Catalog' }).click();
    await delay(800);
    report(
      'Model menu Refresh Catalog POSTs /api/models/refresh',
      refreshCalls === 1,
      `refreshCalls=${refreshCalls}`,
    );

    await page.locator('.sf-menu-item', { hasText: 'Chat' }).click();
    await page.locator('.sf-menu-row', { hasText: 'Model Catalog…' }).waitFor({ timeout: 5000 });
    await page.locator('.sf-menu-row', { hasText: 'Model Catalog…' }).click();
    await page.waitForSelector('.model-catalog', { timeout: 10000 });
    await page.locator('.model-catalog-row', { hasText: 'Stub Pro' }).first().waitFor({ timeout: 5000 });
    const catalogRows = await page.locator('.model-catalog-row').count();
    const defaultBadge = await page.locator('.model-catalog-badge').count();
    const providerHeader = await page.locator('.model-catalog .sf-tbl-th', { hasText: 'Provider' }).count();
    const providerCell =
      (await page.locator('.model-catalog-row [data-col="provider"]').first().textContent()) ?? '';
    report(
      'Model Catalog window lists models in a flat table with a provider column and the default badge',
      catalogRows === 2 && defaultBadge === 1 && providerHeader === 1 && providerCell.trim() === 'stub',
      `rows=${catalogRows} badges=${defaultBadge} providerHeader=${providerHeader} provider=${providerCell.trim()}`,
    );

    const themed = await page.evaluate(() => {
      const box = document.querySelector('.model-catalog .sf-tbl-search-box');
      const input = document.querySelector('.model-catalog .sf-tbl-search-input');
      const btn = document.querySelector('.model-catalog-refresh');
      if (!box || !input || !btn) return null;
      const sb = getComputedStyle(box);
      const bb = getComputedStyle(btn);
      return {
        boxBg: sb.backgroundColor,
        boxBorder: sb.borderTopWidth !== '0px' && sb.borderTopStyle !== 'none',
        inputLabel: input.placeholder,
        btnBorder: bb.borderTopWidth !== '0px' && bb.borderTopStyle !== 'none',
        btnBg: bb.backgroundColor,
        btnText: bb.color,
        btnLabel: (btn.textContent ?? '').trim(),
      };
    });
    report(
      'search box themed (filter input inside it); refresh button is a blue accent button labeled Refresh',
      !!themed &&
        themed.boxBg === 'rgb(30, 30, 30)' &&
        themed.boxBorder &&
        themed.inputLabel === 'Filter models…' &&
        themed.btnBorder &&
        themed.btnBg === 'rgb(0, 122, 204)' &&
        themed.btnText === 'rgb(255, 255, 255)' &&
        themed.btnLabel === 'Refresh',
      themed ? JSON.stringify(themed) : 'controls not found',
    );

    const idCols = await page.locator('.model-catalog-row [data-col="id"]').count();
    report('no model id column in the table', idCols === 0, `idCols=${idCols}`);

    const headerLabels = await page.evaluate(() =>
      [...document.querySelectorAll('.model-catalog .sf-tbl-th .sf-tbl-hlabel')].map((el) =>
        (el.textContent ?? '').trim(),
      ),
    );
    const levelsCols = await page.locator('.model-catalog-row [data-col="levels"]').count();
    const ctxCells = await page.locator('.model-catalog-row [data-col="context"]').count();
    const costCells = await page.locator('.model-catalog-row [data-col="cost"]').count();
    const desktopCtxTexts = await page.evaluate(() =>
      [...document.querySelectorAll('.model-catalog-row [data-col="context"]')].map((el) =>
        (el.textContent ?? '').trim(),
      ),
    );
    const proRow = await page.locator('.model-catalog-row', { hasText: 'Stub Pro' }).first().textContent();
    const miniRow = await page.locator('.model-catalog-row', { hasText: 'Stub Mini' }).first().textContent();
    report(
      'desktop rows: Provider/Model/Input/Context/Cost/Has Key/Default headers, context and cost cells per row, no mobile detail line',
      JSON.stringify(headerLabels) ===
        JSON.stringify(['Provider', 'Model', 'Input', 'Context', 'Cost', 'Has Key', 'Default']) &&
        levelsCols === 0 &&
        ctxCells === 2 &&
        costCells === 2 &&
        desktopCtxTexts.length === 2 &&
        desktopCtxTexts.every(
          (t) => t.length > 0 && !t.includes('·') && !t.includes('out') && !t.includes('$'),
        ) &&
        !!proRow &&
        proRow.includes('text + image') &&
        proRow.includes('1,049k') &&
        proRow.includes('$3.00 / $15.00') &&
        !proRow.includes('per M') &&
        !proRow.includes('·') &&
        proRow.indexOf('text + image') < proRow.indexOf('1,049k') &&
        !proRow.includes('low, high') &&
        !!miniRow &&
        miniRow.includes('text') &&
        miniRow.includes('100k') &&
        !miniRow.includes('off'),
      `headers=${JSON.stringify(headerLabels)} levelsCols=${levelsCols} ctx=${ctxCells} cost=${costCells} desktopCtx=${JSON.stringify(desktopCtxTexts)} pro=${proRow ? proRow.slice(0, 60) : '?'}`,
    );

    const aligns = await page.evaluate(() => {
      const row = document.querySelector('.model-catalog-row');
      if (!row) return null;
      const get = (col) => {
        const el = row.querySelector(`[data-col="${col}"]`);
        return el ? getComputedStyle(el).justifyContent : null;
      };
      return {
        provider: get('provider'),
        name: get('name'),
        input: get('input'),
        ctx: get('context'),
        cost: get('cost'),
      };
    });
    report(
      'desktop cells: model and provider left-aligned, input, context and cost right-aligned',
      !!aligns &&
        aligns.provider === 'flex-start' &&
        aligns.name === 'flex-start' &&
        aligns.input === 'flex-end' &&
        aligns.ctx === 'flex-end' &&
        aligns.cost === 'flex-end',
      aligns ? JSON.stringify(aligns) : 'no row',
    );

    const detailHint = await page.locator('[data-sub-body="model-detail"] .sf-empty').count();
    report('model detail panel shows hint before selection', detailHint === 1, `hint=${detailHint}`);

    await page.setViewportSize({ width: 375, height: 900 });
    await delay(400);
    const mobileCatalog = await page.evaluate(() => {
      const root = document.querySelector('.sf-root');
      const scroll = document.querySelector('.model-catalog .sf-tbl-scroll');
      const row = document.querySelector('.model-catalog-row');
      if (!root || !scroll || !row) return null;
      const truncation = (sel) => {
        const el = row.querySelector(sel);
        if (!el) return null;
        const cs = getComputedStyle(el);
        return cs.overflow === 'hidden' && cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap';
      };
      return {
        mobile: root.classList.contains('sf-root--mobile'),
        scrollW: scroll.scrollWidth,
        clientW: scroll.clientWidth,
        docScrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        nameTrunc: truncation('.model-catalog-name'),
        subTrunc: truncation('.model-catalog-ctxcell'),
        rowW: row.getBoundingClientRect().width,
      };
    });
    report(
      'mobile: catalog fits the viewport — no horizontal scroll, title and detail cell values truncate',
      !!mobileCatalog &&
        mobileCatalog.mobile &&
        mobileCatalog.scrollW <= mobileCatalog.clientW + 1 &&
        mobileCatalog.docScrollW <= mobileCatalog.innerW + 1 &&
        mobileCatalog.rowW <= mobileCatalog.clientW + 1 &&
        mobileCatalog.nameTrunc === true &&
        mobileCatalog.subTrunc === true,
      mobileCatalog ? JSON.stringify(mobileCatalog) : 'not found',
    );

    const mobileBadge = await page.evaluate(() => {
      const badges = [...document.querySelectorAll('.model-catalog-row .model-catalog-badge')];
      const visible = badges.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.width > 0;
      });
      const el = visible[0];
      const row = el ? el.closest('.model-catalog-row') : null;
      return {
        total: badges.length,
        visible: visible.length,
        text: el ? (el.textContent ?? '').trim() : '',
        inNameCell: !!el?.closest('[data-col="name"]'),
        rowText: row ? (row.textContent ?? '').trim().replace(/\s+/g, ' ') : '',
      };
    });
    report(
      'mobile: the default-model marker renders in the default row\u2019s title line (Stub Pro is the default after the refresh, Stub Mini is not)',
      mobileBadge.total === 1 &&
        mobileBadge.visible === 1 &&
        mobileBadge.text === 'default' &&
        mobileBadge.inNameCell &&
        mobileBadge.rowText.includes('Stub Pro') &&
        !mobileBadge.rowText.includes('Stub Mini'),
      JSON.stringify(mobileBadge),
    );

    await page.locator('.model-catalog-row', { hasText: 'Stub Pro' }).first().click();
    await delay(300);
    const mobileSelected = await page.evaluate(() => {
      const sel = document.querySelector('.model-catalog-row--selected');
      const row = sel ?? document.querySelector('.model-catalog-row');
      const sub = row ? row.querySelector('.model-catalog-ctxcell') : null;
      const subRect = sub ? sub.getBoundingClientRect() : null;
      return {
        selText: sel ? sel.textContent || '' : null,
        selCount: document.querySelectorAll('.model-catalog-row--selected').length,
        rowH: row ? row.getBoundingClientRect().height : 0,
        subText: sub ? (sub.textContent || '').trim().replace(/\s+/g, ' ') : null,
        subH: subRect ? subRect.height : 0,
        subVisible: subRect ? subRect.height > 0 && subRect.width > 0 : false,
      };
    });
    report(
      'mobile: tapping a row highlights exactly that row',
      !!mobileSelected &&
        mobileSelected.selCount === 1 &&
        !!mobileSelected.selText &&
        mobileSelected.selText.includes('Stub Pro'),
      JSON.stringify({
        selCount: mobileSelected?.selCount,
        sel: mobileSelected?.selText ? mobileSelected.selText.slice(0, 40) : null,
      }),
    );
    await page.locator('.model-catalog-row', { hasText: 'Stub Mini' }).first().click();
    await delay(300);
    const mobileMoved = await page.evaluate(() => {
      const sel = document.querySelector('.model-catalog-row--selected');
      return {
        text: sel ? sel.textContent || '' : '',
        count: document.querySelectorAll('.model-catalog-row--selected').length,
      };
    });
    report(
      'mobile: highlight moves to the newly tapped row',
      mobileMoved.count === 1 &&
        mobileMoved.text.includes('Stub Mini') &&
        !mobileMoved.text.includes('Stub Pro'),
      JSON.stringify({ count: mobileMoved.count, sel: mobileMoved.text.slice(0, 40) }),
    );
    report(
      'mobile: detail line carries the input info and the context/max-out info, not the provider id',
      !!mobileSelected &&
        mobileSelected.rowH >= 50 &&
        mobileSelected.subVisible &&
        mobileSelected.subH > 0 &&
        (mobileSelected.subText ?? '').includes('text + image') &&
        (mobileSelected.subText ?? '').includes('1,049k · 8,192 out') &&
        !(mobileSelected.subText ?? '').includes('stub/'),
      JSON.stringify({
        rowH: mobileSelected?.rowH,
        subH: mobileSelected?.subH,
        sub: mobileSelected?.subText,
      }),
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await delay(400);

    await page.locator('.sf-tbl-th button', { hasText: 'Provider' }).click();
    await page.waitForSelector('.model-catalog .sf-tbl-pop', { timeout: 5000 });
    const providerPop = await page.evaluate(() => {
      const pop = document.querySelector('.model-catalog .sf-tbl-pop');
      const sortBtns = pop ? pop.querySelectorAll('.sf-tbl-pop-sortbtn').length : 0;
      const values = pop
        ? [...pop.querySelectorAll('.sf-tbl-chk-val')].map((el) => (el.textContent ?? '').trim())
        : [];
      return { present: !!pop, sortBtns, values };
    });
    await page.locator('.sf-tbl-th button', { hasText: 'Provider' }).click();
    await delay(300);
    report(
      'provider column is sortable and filterable from its header (no group collapse) — popover offers sort controls and the stub value',
      providerPop.present && providerPop.sortBtns === 2 && providerPop.values.includes('stub'),
      JSON.stringify(providerPop),
    );

    await page.locator('.model-catalog .sf-tbl-search-input').fill('mini');
    await delay(300);
    const filteredRows = await page.locator('.model-catalog-row').count();
    report('catalog search narrows the list', filteredRows === 1, `rows=${filteredRows}`);
    await page.locator('.model-catalog .sf-tbl-search-input').fill('');
    await delay(300);

    const chipKeyed = (await page.locator('[data-testid="model-catalog-count"]').textContent()) ?? '';
    const hasKeyActive = await page.evaluate(() => {
      const th = [...document.querySelectorAll('.model-catalog .sf-tbl-th')].find((el) =>
        (el.textContent ?? '').includes('Has Key'),
      );
      return !!th?.classList.contains('sf-tbl-th--active');
    });
    const proKeyCell =
      (await page
        .locator('.model-catalog-row', { hasText: 'Stub Pro' })
        .first()
        .locator('[data-col="hasKey"]')
        .textContent()) ?? '';
    report(
      'default view (the Has Key column filter excludes False) shows keyed providers only, the chip follows, and the header marks the filter active',
      (await page.locator('.model-catalog-row').count()) === 2 &&
        chipKeyed.trim() === '2 models' &&
        hasKeyActive &&
        proKeyCell.trim() === 'True',
      `chip=${chipKeyed.trim()} active=${hasKeyActive} proKey=${proKeyCell.trim()}`,
    );

    await page.locator('.sf-tbl-th', { hasText: 'Has Key' }).locator('.sf-tbl-hbtn').click();
    await page.waitForSelector('.model-catalog .sf-tbl-pop', { timeout: 5000 });
    const hasKeyPop = await page.evaluate(() => {
      const pop = document.querySelector('.model-catalog .sf-tbl-pop');
      return {
        values: pop
          ? [...pop.querySelectorAll('.sf-tbl-chk-val')].map((el) => (el.textContent ?? '').trim())
          : [],
        checked: pop ? [...pop.querySelectorAll('.sf-tbl-chk input')].map((el) => el.checked) : [],
      };
    });
    report(
      'the Has Key popover lists True/False with the default-excluded False unchecked',
      hasKeyPop.values.includes('True') &&
        hasKeyPop.values.includes('False') &&
        hasKeyPop.checked.length === 3 &&
        hasKeyPop.checked[0] === false &&
        hasKeyPop.checked[1] === true &&
        hasKeyPop.checked[2] === false,
      JSON.stringify(hasKeyPop),
    );

    await page.locator('.model-catalog .sf-tbl-pop-clear').click();
    await delay(300);
    const rowsAll = await page.locator('.model-catalog-row').count();
    const chipAll = (await page.locator('[data-testid="model-catalog-count"]').textContent()) ?? '';
    const offRow = await page.locator('.model-catalog-row', { hasText: 'Stub Off' }).first().textContent();
    report(
      'clearing the Has Key filter reveals the unkeyed provider and the count chip follows',
      rowsAll === 3 &&
        chipAll.trim() === '3 models' &&
        !!offRow &&
        offRow.includes('unkeyed') &&
        offRow.includes('False'),
      `rowsAll=${rowsAll} chipAll=${chipAll.trim()} off=${offRow ? offRow.slice(0, 70) : '?'}`,
    );

    const hasKeyChk = (label) =>
      page.locator('.model-catalog .sf-tbl-chk').filter({ hasText: label }).first().locator('input');
    await hasKeyChk('True').click();
    await delay(300);
    const rowsOnlyOff = await page.locator('.model-catalog-row').count();
    const chipOnlyOff = (await page.locator('[data-testid="model-catalog-count"]').textContent()) ?? '';
    const offOnlyRow = await page
      .locator('.model-catalog-row', { hasText: 'Stub Off' })
      .first()
      .textContent();
    report(
      're-toggling re-applies the exclusion (unchecking True leaves only the unkeyed row)',
      rowsOnlyOff === 1 && chipOnlyOff.trim() === '1 models' && !!offOnlyRow,
      `rows=${rowsOnlyOff} chip=${chipOnlyOff.trim()}`,
    );
    await hasKeyChk('True').click();
    await delay(300);
    await hasKeyChk('False').click();
    await delay(300);
    const rowsKeyedAgain = await page.locator('.model-catalog-row').count();
    const chipKeyedAgain = (await page.locator('[data-testid="model-catalog-count"]').textContent()) ?? '';
    report(
      're-checking False restores the keyed-only default view',
      rowsKeyedAgain === 2 && chipKeyedAgain.trim() === '2 models',
      `rows=${rowsKeyedAgain} chip=${chipKeyedAgain.trim()}`,
    );
    await page.mouse.click(400, 10);
    await delay(100);

    await page.locator('.model-catalog-row', { hasText: 'Stub Pro' }).first().click();
    await delay(400);
    const detailText = (await page.locator('[data-sub-body="model-detail"]').textContent()) ?? '';
    const detailPill = await page.locator('[data-sub-body="model-detail"] .kv-pill').count();
    const prefLabel = await page.locator('.sf-subsection-label', { hasText: 'Preference' }).count();
    report(
      'clicking a catalog row shows full metadata in the right panel',
      detailText.includes('stub-pro') &&
        detailText.includes('openai-completions') &&
        detailText.includes('https://stub.example/v1') &&
        detailText.includes('1,049k') &&
        detailText.includes('8,192') &&
        detailText.includes('text + image') &&
        detailText.includes('$3.00 / $15.00') &&
        !detailText.includes('per M') &&
        !detailText.includes('Default') &&
        detailPill === 0 &&
        prefLabel === 1,
      `pill=${detailPill} prefLabel=${prefLabel} text=${detailText.slice(0, 80)}`,
    );

    const rightTitle = (await page.locator('.sf-panel--right .sf-panel-title').textContent()) ?? '';
    report(
      'right panel uses the model-catalog layout while the catalog tab is focused',
      rightTitle.trim() === 'Model Catalog',
      `title=${rightTitle}`,
    );

    const layoutDefs = JSON.parse(
      fs.readFileSync(path.join(PRODUCT_ROOT, 'src/pi-studio/layout/app.layout.json'), 'utf8'),
    );
    const catalogSubs = layoutDefs.rightPanels?.['model-catalog']?.h1?.[0]?.h2 ?? [];
    const detailDef = catalogSubs.find((s) => s.id === 'model-detail');
    report(
      'Model Detail subsection is content-fit, not variable-height',
      detailDef?.height !== 'variable' && detailDef?.minHeight === undefined,
      JSON.stringify(detailDef ?? null),
    );

    const prefDef = catalogSubs.find((s) => s.id === 'model-preference');
    report(
      'Preference subsection is content-fit, not variable-height',
      prefDef?.height !== 'variable' && prefDef?.minHeight === undefined,
      JSON.stringify(prefDef ?? null),
    );

    await page.locator('.sf-tab-label', { hasText: 'model-api-check' }).first().click({ force: true });
    await delay(400);
    const chatTitle = (await page.locator('.sf-panel--right .sf-panel-title').textContent()) ?? '';
    const chatDetail = await page.locator('[data-sub-body="model-detail"]').count();
    await page.locator('.sf-tab-label', { hasText: 'Model Catalog' }).first().click({ force: true });
    await delay(400);
    const backTitle = (await page.locator('.sf-panel--right .sf-panel-title').textContent()) ?? '';
    const backDetail = (await page.locator('[data-sub-body="model-detail"]').textContent()) ?? '';
    report(
      'right panel follows the focused tab: chat layout on chat tabs, catalog layout on catalog',
      chatTitle.trim() === 'Chat' &&
        chatDetail === 0 &&
        backTitle.trim() === 'Model Catalog' &&
        backDetail.includes('stub-pro'),
      `chatTitle=${chatTitle} chatDetail=${chatDetail} backTitle=${backTitle}`,
    );

    const defPillField =
      '[data-sub-body="model-preference"] .sf-form-field[data-field="default"] .sf-pill-item';
    const defPill = page.locator(defPillField, { hasText: 'Default' });
    const defPillCount = await defPill.count();
    const pillLabel = ((await defPill.textContent()) ?? '').trim();
    const proDefaultPressed = await defPill.getAttribute('aria-pressed');
    await page.locator('.model-catalog-row', { hasText: 'Stub Mini' }).first().click();
    await delay(400);
    const miniPressedBefore = await defPill.getAttribute('aria-pressed');
    await defPill.click();
    await delay(600);
    const togglePost = defaultPosts[defaultPosts.length - 1];
    const badgeRow = await page.locator('.model-catalog-row:has(.model-catalog-badge)').first().textContent();
    const miniPressedAfter = await defPill.getAttribute('aria-pressed');
    const miniPills = await page
      .locator('[data-sub-body="model-preference"] .sf-form-field[data-field="think"] .sf-pill-item')
      .count();
    const miniInfo = await page.locator('[data-sub-body="model-preference"] .sf-form-info').count();
    report(
      'the Default pill is a single option and is pressed on the default model; clicking it on another model POSTs provider/id and moves the badge',
      defPillCount === 1 &&
        pillLabel === 'Default' &&
        proDefaultPressed === 'true' &&
        miniPressedBefore === 'false' &&
        !!togglePost &&
        togglePost.model === 'stub/stub-mini' &&
        togglePost.thinkLevel === undefined &&
        !!badgeRow &&
        badgeRow.includes('Stub Mini') &&
        miniPressedAfter === 'true' &&
        miniPills === 1 &&
        miniInfo === 0,
      `pills=${defPillCount} label=${pillLabel} pressedOnDefault=${proDefaultPressed} before=${miniPressedBefore} post=${JSON.stringify(togglePost)} badge=${badgeRow ? (badgeRow.includes('Stub Mini') ? 'Mini' : 'other') : '?'} after=${miniPressedAfter} thinkPills=${miniPills} info=${miniInfo}`,
    );
    const noPills = await page.locator(defPillField, { hasText: 'No' }).count();
    report(
      'no clear option exists (no No pill in the preference form)',
      noPills === 0 && defPillCount === 1,
      `pills=${defPillCount} noPills=${noPills}`,
    );

    await page.locator('.model-catalog-row', { hasText: 'Stub Pro' }).first().click();
    await delay(400);
    await page.locator(defPillField, { hasText: 'Default' }).click();
    await delay(600);
    const proPills = await page
      .locator('[data-sub-body="model-preference"] .sf-form-field[data-field="think"] .sf-pill-item')
      .count();
    const pillGap = await page.evaluate(() => {
      const row = document.querySelector(
        '[data-sub-body="model-preference"] .sf-form-field[data-field="think"]',
      );
      const track = row?.querySelector('.sf-pill-track');
      if (!row || !track) return null;
      return Math.round(row.getBoundingClientRect().right - track.getBoundingClientRect().right);
    });
    const pillItems = await page
      .locator('[data-sub-body="model-preference"] .sf-form-field[data-field="think"] .sf-pill-item')
      .count();
    const itemW = await page.evaluate(() => {
      const el = document.querySelector(
        '[data-sub-body="model-preference"] .sf-form-field[data-field="think"] .sf-pill-item',
      );
      return el ? Math.round(el.getBoundingClientRect().width) : 0;
    });
    const activeBefore = await page
      .locator('[data-sub-body="model-preference"] .sf-form-field[data-field="think"] .sf-pill-item--on')
      .textContent();
    await page
      .locator('[data-sub-body="model-preference"] .sf-form-field[data-field="think"] .sf-pill-item', {
        hasText: 'High',
      })
      .click();
    await delay(600);
    const levelPost = defaultPosts[defaultPosts.length - 1];
    const activeAfter = await page
      .locator('[data-sub-body="model-preference"] .sf-form-field[data-field="think"] .sf-pill-item--on')
      .textContent();
    report(
      'thinking-level pills POST thinkLevel with the default model and mark the active level',
      proPills === 3 &&
        pillGap !== null &&
        pillGap <= 2 &&
        pillItems === proPills &&
        itemW > 24 &&
        !!levelPost &&
        levelPost.model === 'stub/stub-pro' &&
        levelPost.thinkLevel === 'high' &&
        (activeAfter ?? '').trim() === 'High' &&
        (activeBefore ?? '').trim() !== 'High',
      `pills=${proPills} gap=${pillGap} itemW=${itemW} post=${JSON.stringify(levelPost)} active=${activeBefore}->${activeAfter}`,
    );

    const bannerLoc = page.locator('[data-sub-body="model-preference"] .sf-banner');
    const infoLoc = page.locator('[data-sub-body="model-preference"] .sf-form-info');
    const setDefaultViaPill = async (rowText) => {
      await page.locator('.model-catalog-row', { hasText: rowText }).first().click();
      await delay(300);
      await page.locator(defPillField, { hasText: 'Default' }).click();
      await delay(600);
    };
    const bannerBefore = await bannerLoc.count();
    state.defaultWarning = 'the default model stub/ghost is not available — choose another default in Models';
    await setDefaultViaPill('Stub Mini');
    const bannerShown = (await bannerLoc.textContent().catch(() => '')) ?? '';
    const bannerClass = (await bannerLoc.getAttribute('class').catch(() => '')) ?? '';
    state.defaultWarning = null;
    await setDefaultViaPill('Stub Pro');
    const bannerAfter = await bannerLoc.count();
    report(
      'the preference popup shows the defaultWarning text as an error banner when set and nothing otherwise',
      bannerBefore === 0 &&
        bannerShown.includes('stub/ghost') &&
        bannerClass.includes('sf-banner--error') &&
        bannerAfter === 0,
      `before=${bannerBefore} shown=${bannerShown.trim()} class=${bannerClass} after=${bannerAfter}`,
    );

    state.defaultOrigin = 'auto';
    await setDefaultViaPill('Stub Mini');
    const autoText = ((await infoLoc.textContent().catch(() => '')) ?? '').trim();
    state.defaultOrigin = 'migrated';
    await setDefaultViaPill('Stub Pro');
    const migratedText = ((await infoLoc.textContent().catch(() => '')) ?? '').trim();
    state.defaultOrigin = 'user';
    await setDefaultViaPill('Stub Mini');
    const infoAfter = await infoLoc.count();
    await setDefaultViaPill('Stub Pro');
    report(
      'the preference popup names the default origin: auto-selected / migrated from the previous rule',
      autoText === 'auto-selected' && migratedText === 'migrated from the previous rule' && infoAfter === 0,
      `auto=${autoText} migrated=${migratedText} after=${infoAfter}`,
    );

    await page.route('**/api/auth', async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'SDK auth surface unavailable: modelRuntime.listCredentials missing' }),
      });
    });
    await page.locator('[data-testid="model-catalog-add"]').click();
    await page.waitForSelector('.sf-dialog', { timeout: 5000 });
    await page.waitForSelector('.sf-form-error', { timeout: 5000 });
    const managerTitle = await page.locator('.sf-dialog-title').textContent();
    const degradedError = (await page.locator('.sf-form-error').textContent()) ?? '';
    report(
      'Add opens the provider manager dialog; a 503 auth surface (stub SDK answer) surfaces the named reason inline',
      (managerTitle ?? '').includes('Provider API keys') &&
        degradedError.includes('SDK auth surface unavailable'),
      `title=${(managerTitle ?? '').trim()} error=${degradedError.trim().slice(0, 80)}`,
    );
    const dialogGone = () =>
      waitForFunction(page, () => !document.querySelector('.sf-dialog'), null, { timeout: 10000 })
        .then(() => true)
        .catch(() => false);
    await page.locator('.sf-dialog-foot button', { hasText: 'Close' }).click();
    report('Close dismisses the provider manager dialog', await dialogGone(), 'closed');
    await page.unroute('**/api/auth');

    const authPosts = [];
    let deleteCalls = 0;
    const authRoute = async (route) => {
      const req = route.request();
      if (req.method() === 'DELETE') {
        deleteCalls += 1;
        if (deleteCalls === 1) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'SDK auth surface unavailable: modelRuntime.logout missing' }),
          });
          return;
        }
        authKeyed = false;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true }),
        });
        return;
      }
      if (req.method() === 'POST') {
        const body = req.postDataJSON();
        authPosts.push(body);
        if (String(body.apiKey ?? '') === 'k-bad') {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'SDK auth surface unavailable: modelRuntime.login missing' }),
          });
          return;
        }
        if (!body.provider || !String(body.apiKey ?? '').trim()) {
          await route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'provider and apiKey required' }),
          });
          return;
        }
        authKeyed = true;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, provider: body.provider }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          providers: [
            { id: 'stub', hasKey: authKeyed },
            { id: 'unkeyed', hasKey: false },
            ...Array.from({ length: 42 }, (_, i) => ({ id: `bulk-provider-${i + 1}`, hasKey: false })),
          ],
        }),
      });
    };
    await page.route('**/api/auth', authRoute);
    await page.route('**/api/auth/*', authRoute);

    await page.locator('[data-testid="model-catalog-add"]').click();
    await page.waitForSelector('[data-testid="provider-manager-list"]', { timeout: 5000 });
    await delay(300);
    const keyedRows = await page.locator(
      '[data-testid="provider-manager-list"] .sf-pl-item:not(.sf-pl-item--add)',
    );
    const keyedRowCount = await keyedRows.count();
    const keyedRowText = (await keyedRows.first().textContent()) ?? '';
    const removeButtons = await page
      .locator('[data-testid="provider-manager-list"] .sf-pl-btn--danger')
      .count();
    report(
      'provider manager lists the store-keyed provider with the muted stored line and a danger remove button',
      keyedRowCount === 1 &&
        keyedRowText.includes('stub') &&
        keyedRowText.includes('API key stored') &&
        removeButtons === 1,
      `rows=${keyedRowCount} text=${keyedRowText.trim().slice(0, 40)} dangerButtons=${removeButtons}`,
    );

    await page.locator('[data-testid="provider-manager-list"] .sf-pl-btn--danger').first().click();
    await delay(400);
    const removeError = (await page.locator('.sf-form-error').textContent()) ?? '';
    report(
      'a failing remove surfaces the error inline and keeps the dialog open',
      removeError.includes('SDK auth surface unavailable'),
      `error=${removeError.trim().slice(0, 80)}`,
    );
    await page.locator('[data-testid="provider-manager-list"] .sf-pl-btn--danger').first().click();
    await delay(600);
    const keyedAfterRemove = await page
      .locator('[data-testid="provider-manager-list"] .sf-pl-item:not(.sf-pl-item--add)')
      .count();
    const catalogRowsHidden = await page.locator('.model-catalog-row').count();
    report(
      'remove DELETEs the provider, re-lists it under the add section, and the catalog reload auto-hides its models',
      deleteCalls === 2 && keyedAfterRemove === 0 && catalogRowsHidden === 0,
      `deletes=${deleteCalls} keyedRows=${keyedAfterRemove} catalogRows=${catalogRowsHidden}`,
    );
    const emptyStateText = (await page.locator('.model-catalog-table .sf-tbl-empty').textContent()) ?? '';
    report(
      'with zero keyed providers the catalog empty state names the + action (the Has Key default exclusion hid the rows — nothing was filtered)',
      emptyStateText.includes('No provider key stored') && emptyStateText.includes('+'),
      `empty=${emptyStateText.trim()}`,
    );

    await page.locator('[data-testid="provider-manager-list"] .sf-pl-item--add').click();
    await page.waitForSelector('.sf-sm-menu', { timeout: 5000 });
    const addMenuClamp = await page.evaluate(() => {
      const menu = document.querySelector('.sf-sm-menu');
      if (!menu) return null;
      const rect = menu.getBoundingClientRect();
      const style = getComputedStyle(menu);
      return {
        height: rect.height,
        rows: menu.querySelectorAll('.sf-sm-menu-row').length,
        scrollHeight: menu.scrollHeight,
        clientHeight: menu.clientHeight,
        overflowY: style.overflowY,
      };
    });
    report(
      'provider add menu clamps to the viewport and scrolls (long option lists stay on screen)',
      addMenuClamp !== null &&
        addMenuClamp.rows >= 20 &&
        addMenuClamp.height <= 0.6 * 900 + 1 &&
        addMenuClamp.scrollHeight > addMenuClamp.clientHeight &&
        addMenuClamp.overflowY === 'auto',
      JSON.stringify(addMenuClamp),
    );
    await page.locator('.sf-sm-menu-row', { hasText: 'stub' }).first().click();
    await page.waitForSelector('#auth-provider', { timeout: 5000 });
    const preselected = await page.evaluate(() => {
      const btn = document.querySelector('button[role="combobox"]#auth-provider');
      const key = document.querySelector('#auth-api-key');
      return {
        provider: (btn?.textContent ?? '').trim(),
        keyType: key instanceof HTMLInputElement ? key.type : null,
      };
    });
    report(
      'the add dialog opens from the add section with the provider preselected and the token input masked',
      preselected.provider === 'stub' && preselected.keyType === 'password',
      JSON.stringify(preselected),
    );

    await page.fill('#auth-api-key', 'k-bad');
    await page.locator('.sf-dialog-foot button', { hasText: 'Add' }).last().click();
    await delay(400);
    const addError = (await page.locator('.sf-form-error').last().textContent()) ?? '';
    report(
      'a failing add surfaces the 503 inline inside the add dialog',
      addError.includes('SDK auth surface unavailable'),
      `error=${addError.trim().slice(0, 80)}`,
    );
    await page.fill('#auth-api-key', 'k-good');
    await page.locator('.sf-dialog-foot button', { hasText: 'Add' }).last().click();
    await delay(600);
    const addDialogClosed = await page.evaluate(
      () =>
        ![...document.querySelectorAll('.sf-dialog-title')].some((el) =>
          (el.textContent ?? '').includes('Add API key'),
        ),
    );
    const keyedAfterAdd = await page
      .locator('[data-testid="provider-manager-list"] .sf-pl-item:not(.sf-pl-item--add)')
      .count();
    const catalogRowsBack = await page.locator('.model-catalog-row').count();
    report(
      'a successful add closes the add dialog, re-lists the provider as keyed, and the catalog reload shows its models again',
      authPosts.length === 2 &&
        authPosts[1].provider === 'stub' &&
        authPosts[1].apiKey === 'k-good' &&
        addDialogClosed &&
        keyedAfterAdd === 1 &&
        catalogRowsBack === 2,
      `posts=${JSON.stringify(authPosts)} addClosed=${addDialogClosed} keyedRows=${keyedAfterAdd} catalogRows=${catalogRowsBack}`,
    );
    await page.locator('.sf-dialog-foot button', { hasText: 'Close' }).first().click();
    report('Close dismisses the provider manager dialog after the round-trip', await dialogGone(), 'closed');

    await page.locator('.sf-tab-label', { hasText: 'model-api-check' }).first().click({ force: true });
    await delay(400);
    await page.locator('.sf-menu-item', { hasText: 'Chat' }).click();
    await delay(300);
    const changeModelRows = await page.locator('.sf-menu-row', { hasText: 'Change Model' }).count();
    report('the Chat menu no longer offers Change Model…', changeModelRows === 0, `rows=${changeModelRows}`);
    await page.keyboard.press('Escape');
    await delay(300);
    await modelActionBtn('Change Model').click();
    await delay(600);
    const pickerOpen = await page.locator('[data-sub-body="session-model"] .sf-menu-pop').count();
    report(
      'the session panel Change Model button opens the picker menu',
      pickerOpen === 1,
      `pickerPops=${pickerOpen}`,
    );
    await page.keyboard.press('Escape');

    state.gets.length = 0;
    state.flow.length = 0;
    const draftPostsBase = state.posts.length;
    await page.route('**/api/sessions/messages*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ messages: [], oldestId: null, hasMore: false }),
      });
    });
    await page.route('**/api/new-chat', async (route) => {
      state.flow.push('new-chat');
      await route.continue();
    });
    await page.route('**/api/chat', async (route) => {
      state.flow.push('chat');
      await route.continue();
    });
    await page.locator('.sf-subsection-util[title="New Chat (Ctrl+N)"]').first().click();
    await page.waitForSelector('.sf-tab:has-text("New Chat")', { timeout: 10000 });

    await delay(500);
    await page.waitForSelector('[data-sub-body="session-model"] .kv-row', { timeout: 10000 });
    const dProvider = (await modelRow('Provider').textContent()) ?? '';
    const dModel = (await modelRow('Model').textContent()) ?? '';
    const dThinking = (await modelRow('Thinking').textContent()) ?? '';
    report(
      'new chat shows the effective default model in the Session panel',
      dProvider === 'stub' && dModel === 'Stub Pro' && dThinking === 'high',
      `${dProvider}/${dModel}/${dThinking}`,
    );
    report(
      'the new-chat default renders from the cached no-file catalog (no per-file GET)',
      state.gets.length === 0,
      JSON.stringify(state.gets),
    );

    await modelActionBtn('Change Model').click();
    await page.waitForSelector('.sf-menu-pop', { timeout: 5000 });
    await page.locator('.sf-menu-row', { hasText: 'stub' }).hover();
    await page.locator('.sf-menu-row', { hasText: 'Stub Pro' }).waitFor({ timeout: 5000 });
    await page.locator('.sf-menu-row', { hasText: 'Stub Pro' }).hover();
    await page.locator('.sf-menu-row', { hasText: 'low' }).waitFor({ timeout: 5000 });
    await page.locator('.sf-menu-row', { hasText: 'low' }).click();
    await delay(400);
    report(
      'choosing a model on a New Chat stays client-side (no POST until first send)',
      state.posts.length === draftPostsBase,
      `posts=${state.posts.length - draftPostsBase}`,
    );
    const cModel = (await modelRow('Model').textContent()) ?? '';
    const cThinking = (await modelRow('Thinking').textContent()) ?? '';
    report(
      'the New Chat model rows reflect the pre-send choice',
      cModel === 'Stub Pro' && cThinking === 'low',
      `${cModel}/${cThinking}`,
    );

    const draftInput = page.locator('.chat-input');
    await draftInput.click();
    await draftInput.fill('hello draft');
    await draftInput.press('Enter');
    await page.waitForSelector('.chat-msg:has-text("hello draft")', { timeout: 15000 });
    const applyPost = state.posts.find(
      (p) =>
        typeof p.file === 'string' &&
        p.file.length > 0 &&
        p.model === 'stub/stub-pro' &&
        p.thinkLevel === 'low',
    );
    report(
      'first send realizes the draft and applies the chosen model before prompting',
      !!applyPost &&
        state.flow[0] === 'new-chat' &&
        state.flow[1] === 'apply-model' &&
        state.flow[2] === 'chat',
      JSON.stringify({ flow: state.flow, apply: applyPost ?? null }),
    );
    await modelRow('Thinking').filter({ hasText: 'low' }).waitFor({ timeout: 10000 });
    const rModel = (await modelRow('Model').textContent()) ?? '';
    const rThinking = (await modelRow('Thinking').textContent()) ?? '';
    report(
      'realized chat keeps showing the chosen model from GET /api/models?file=',
      rModel === 'Stub Pro' && rThinking === 'low',
      `${rModel}/${rThinking}`,
    );

    const errBeforeCopy = errors.length;
    const proDef = STUB_MODELS.find((m) => m.id === 'stub-pro');
    const expectedCopy = `${proDef.provider}/${proDef.name} Thinking: ${state.currentLevel}`;
    const writesBefore = await page.evaluate(() => (window.__clipWrites ?? []).length);
    await modelActionBtn('Copy Info').click();
    await waitForFunction(page, (n) => (window.__clipWrites ?? []).length > n, writesBefore);
    const clipText = await page.evaluate(() => window.__clipWrites[window.__clipWrites.length - 1]);
    report('Copy Info writes exactly provider/model Thinking: level', clipText === expectedCopy, clipText);
    const flashed = await modelActionBtn('Copied')
      .waitFor({ timeout: 2000 })
      .then(() => true)
      .catch(() => false);
    report('Copy Info flashes Copied again on the second copy', flashed);
    const reverted = await waitForFunction(
      page,
      () =>
        [...document.querySelectorAll('[data-sub-body="session-model"] .sf-dialog-btn')].some(
          (b) => b.textContent?.trim() === 'Copy Info',
        ),
      null,
      { timeout: 2500 },
    )
      .then(() => true)
      .catch(() => false);
    report('second Copied flash also reverts within ~2s', reverted);
    report(
      'no page errors during the copy-info block',
      errors.length === errBeforeCopy,
      errors.join(' | ').slice(0, 300),
    );

    const sdkPort = await freePort();
    const sdkSessions = path.join(RUN_ROOT, 'sdk-sessions');
    const sdkStates = path.join(RUN_ROOT, 'sdk-states.json');
    const agentHome = path.join(RUN_ROOT, 'agent-home');
    const agentProfile = path.join(agentHome, 'config', 'pi-agent-studio', 'agent');
    fs.mkdirSync(sdkSessions, { recursive: true });
    fs.mkdirSync(agentProfile, { recursive: true });
    const settingsFile = path.join(agentProfile, 'settings.json');
    const sdkBackend = spawnStackProc(
      spawn,
      'check-model-api:stack',
      'node',
      ['src/pi-studio/server/index.mjs', '--sessions', sdkSessions, '--cwd', RUN_ROOT, '--states', sdkStates],
      {
        cwd: PRODUCT_ROOT,
        env: {
          ...process.env,
          PI_STUDIO_PORT: String(sdkPort),
          PI_STUDIO_HOST: '127.0.0.1',
          PI_STUDIO_DB_PATH: path.join(RUN_ROOT, 'sdk-studio.db'),
          PI_STUDIO_SPILL_PATH: path.join(RUN_ROOT, 'sdk-spill.json'),
          PI_SDK_DIR: path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk'),
          ...xdgIsolationEnv(agentHome),
          STUB_STATE_DIR: path.join(RUN_ROOT, 'sdk-stub-state'),
        },
        stdio: [
          'ignore',
          fs.openSync('/tmp/model-api-check-sdk-backend.log', 'a'),
          fs.openSync('/tmp/model-api-check-sdk-backend.log', 'a'),
        ],
      },
    );
    procs.push(sdkBackend);
    await waitHttp(`http://127.0.0.1:${sdkPort}/api/health`, 'sdk backend');
    const jfetch = async (p, opts) => {
      const r = await fetch(`http://127.0.0.1:${sdkPort}${p}`, opts);
      return { status: r.status, body: await r.json() };
    };

    const NO_DEFAULT_MESSAGE = 'no usable default model — select one in Models';
    const promptsLog = path.join(RUN_ROOT, 'sdk-stub-state', 'prompts.jsonl');
    const releaseFile = path.join(RUN_ROOT, 'sdk-stub-state', 'release');
    const promptEntries = (file) => {
      try {
        return fs
          .readFileSync(promptsLog, 'utf8')
          .split('\n')
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l))
          .filter((p) => (file ? p.file === file : true));
      } catch {
        return [];
      }
    };
    const settingsOnDisk = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));

    let r = await jfetch('/api/models');
    report(
      'boot migrates the old-rule default: stub/stub-pro, no level, origin migrated',
      r.status === 200 &&
        r.body.models?.length === 3 &&
        r.body.default?.id === 'stub-pro' &&
        r.body.defaultOrigin === 'migrated' &&
        r.body.defaultThinkingLevel === null &&
        r.body.defaultWarning === null,
      JSON.stringify({
        status: r.status,
        def: r.body.default?.id,
        origin: r.body.defaultOrigin,
        lvl: r.body.defaultThinkingLevel,
        warn: r.body.defaultWarning,
      }),
    );

    fs.writeFileSync(
      settingsFile,
      `${JSON.stringify({ defaultProvider: 'stub', defaultModel: 'stub-mini', defaultThinkingLevel: 'low' }, null, 2)}\n`,
    );
    r = await jfetch('/api/models');
    report(
      'explicit settings win and read origin user when the settings file is hand-edited',
      r.body.default?.id === 'stub-mini' &&
        r.body.defaultOrigin === 'user' &&
        r.body.defaultThinkingLevel === 'low' &&
        r.body.defaultWarning === null,
      JSON.stringify({
        def: r.body.default?.id,
        origin: r.body.defaultOrigin,
        lvl: r.body.defaultThinkingLevel,
      }),
    );

    const settingsBefore = fs.readFileSync(settingsFile, 'utf8');
    r = await jfetch('/api/models/default', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: null }),
    });
    const afterNull = fs.readFileSync(settingsFile, 'utf8');
    report(
      'POST null is refused with the cannot-be-unset message and the settings file is byte-identical',
      r.status === 400 &&
        r.body.error === 'the default cannot be unset — choose another model' &&
        afterNull === settingsBefore,
      JSON.stringify({ status: r.status, error: r.body.error }),
    );

    r = await jfetch('/api/models/default', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'stub/ghost' }),
    });
    const afterGhost = fs.readFileSync(settingsFile, 'utf8');
    report(
      'POST of a model not in the catalog is refused naming it',
      r.status === 400 &&
        r.body.error === "'stub/ghost' is not in the catalog — choose a catalog model" &&
        afterGhost === settingsBefore,
      JSON.stringify({ status: r.status, error: r.body.error }),
    );

    r = await jfetch('/api/models/default', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'stub/stub-pro', thinkLevel: 'high' }),
    });
    const afterSet = settingsOnDisk();
    report(
      'POST of a catalog model persists and the origin reads user',
      r.status === 200 &&
        afterSet.defaultProvider === 'stub' &&
        afterSet.defaultModel === 'stub-pro' &&
        afterSet.defaultThinkingLevel === 'high' &&
        r.body.default?.id === 'stub-pro' &&
        r.body.defaultOrigin === 'user' &&
        r.body.defaultThinkingLevel === 'high',
      JSON.stringify({ status: r.status, settings: afterSet, origin: r.body.defaultOrigin }),
    );

    fs.writeFileSync(
      settingsFile,
      `${JSON.stringify({ defaultProvider: 'stub', defaultModel: 'ghost' }, null, 2)}\n`,
    );
    r = await jfetch('/api/models');
    report(
      'the warning names the unusable default',
      r.status === 200 &&
        r.body.default === null &&
        r.body.defaultOrigin === 'user' &&
        typeof r.body.defaultWarning === 'string' &&
        r.body.defaultWarning.includes('stub/ghost'),
      JSON.stringify({ def: r.body.default, origin: r.body.defaultOrigin, warn: r.body.defaultWarning }),
    );

    r = await jfetch('/api/new-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: RUN_ROOT }),
    });
    const gatedFile = r.body.file;
    r = await jfetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: gatedFile, message: 'hello gated' }),
    });
    report(
      'a never-sent chat is refused with the default message while the default is unusable and nothing is prompted',
      r.status === 400 &&
        r.body.error === NO_DEFAULT_MESSAGE &&
        promptEntries(gatedFile).length === 0 &&
        !fs.existsSync(gatedFile),
      JSON.stringify({ status: r.status, error: r.body.error, prompts: promptEntries(gatedFile).length }),
    );

    const jobRes = await jfetch('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'gated-job',
        scheduleType: 'once',
        runAt: Date.now() + 3600000,
        message: 'gated job probe',
        targetMode: 'new',
        cwd: RUN_ROOT,
      }),
    });
    const jobId = jobRes.body?.job?.id;
    const fired = await jfetch(`/api/jobs/${jobId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    let runStatus = null;
    let runError = null;
    for (let i = 0; i < 40 && runStatus !== 'error'; i++) {
      await delay(250);
      const runs = await jfetch(`/api/jobs/${jobId}/runs`);
      const run = (runs.body?.runs ?? []).find((x) => x.id === fired.body?.runId);
      if (run) {
        runStatus = run.status;
        runError = run.error;
      }
    }
    report(
      'a job without its own model fails its run with the default message',
      jobRes.status === 201 &&
        fired.status === 200 &&
        runStatus === 'error' &&
        runError === NO_DEFAULT_MESSAGE,
      JSON.stringify({ created: jobRes.status, fired: fired.status, status: runStatus, error: runError }),
    );

    r = await jfetch('/api/models/default', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'stub/stub-pro' }),
    });
    fs.writeFileSync(releaseFile, '');
    r = await jfetch('/api/new-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: RUN_ROOT }),
    });
    const okFile = r.body.file;
    r = await jfetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: okFile, message: 'hello repaired' }),
    });
    let repairedPrompt = false;
    for (let i = 0; i < 40 && !repairedPrompt; i++) {
      await delay(250);
      repairedPrompt = promptEntries(okFile).length > 0;
    }
    report(
      'once the default is repaired a new chat prompts again',
      r.status === 200 && repairedPrompt && fs.existsSync(okFile),
      JSON.stringify({ status: r.status, prompted: repairedPrompt, file: fs.existsSync(okFile) }),
    );

    report('no page errors', errors.length === 0, errors.join(' | ').slice(0, 300));
  } catch (e) {
    console.error('check-model-api crashed:', e);
    process.exitCode = 1;
  } finally {
    if (browserRef.current) {
      await Promise.race([browserRef.current.close().catch(() => {}), delay(3000)]);
    }
    for (const p of procs) {
      try {
        if (p.exitCode === null) p.kill('SIGTERM');
      } catch {}
    }
    await delay(1500);
    for (const p of procs) {
      try {
        if (p.exitCode === null) p.kill('SIGKILL');
      } catch {}
    }
  }
  if (isFailed() || process.exitCode) process.exitCode = 1;
  process.exit(process.exitCode ?? 0);
})();
