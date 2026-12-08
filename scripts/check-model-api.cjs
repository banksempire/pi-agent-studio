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
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'model-api-check-'));
const SESSIONS_ROOT = path.join(RUN_ROOT, 'sessions');
const STATES_PATH = path.join(RUN_ROOT, 'states.json');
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
      spawnStackProc(spawn, 'check-model-api:stack', 'node', ['src/pi-studio/server/index.mjs'], {
        cwd: PRODUCT_ROOT,
        env: {
          ...process.env,
          PI_STUDIO_PORT: String(backendPort),
          PI_STUDIO_CLIENT_MODULE: stub.stubPath,
          STUB_CONTROL_FILE: stub.controlPath,
          PI_STUDIO_SESSIONS: SESSIONS_ROOT,
          PI_STUDIO_STATES_PATH: STATES_PATH,
          PI_STUDIO_CWD: RUN_ROOT,
        },
        stdio: [
          'ignore',
          fs.openSync('/tmp/model-api-check-backend.log', 'a'),
          fs.openSync('/tmp/model-api-check-backend.log', 'a'),
        ],
      }),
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
      explicit: true,
      defLevel: null,
      latestChatId: 'stub-pro',
      posts: [],
      gets: [],
      flow: [],
    };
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
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          models: STUB_MODELS,
          default: STUB_MODELS.find((m) => m.id === state.defaultId) ?? null,
          defaultSource: state.explicit ? 'settings' : 'latest-chat',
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
    await page.waitForFunction(() => (window.__clipWrites ?? []).length >= 1);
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
    const offReverted = await page
      .waitForFunction(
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
    await page.waitForFunction(() => (window.__clipWrites ?? []).length >= 2);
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
      state.explicit = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          models: STUB_MODELS,
          default: STUB_MODELS[0],
          defaultSource: 'settings',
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
      if (body.model === null) {
        state.explicit = false;
        state.defaultId = state.latestChatId;
      } else {
        state.explicit = true;
        state.defaultId = String(body.model).split('/').pop();
        if (body.thinkLevel) state.defLevel = body.thinkLevel;
      }
      const hit = STUB_MODELS.find((m) => m.id === state.defaultId) ?? null;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          models: STUB_MODELS,
          default: hit,
          defaultSource: state.explicit ? 'settings' : 'latest-chat',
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
    const catalogGroups = await page.locator('.model-catalog-group').count();
    const catalogRows = await page.locator('.model-catalog-row').count();
    const defaultBadge = await page.locator('.model-catalog-badge').count();
    report(
      'Model Catalog window lists models grouped by provider with default badge',
      catalogGroups === 1 && catalogRows === 2 && defaultBadge === 1,
      `groups=${catalogGroups} rows=${catalogRows} badges=${defaultBadge}`,
    );

    const themed = await page.evaluate(() => {
      const input = document.querySelector('.model-catalog-filter');
      const btn = document.querySelector('.model-catalog-refresh');
      if (!input || !btn) return null;
      const si = getComputedStyle(input);
      const sb = getComputedStyle(btn);
      return {
        inputBg: si.backgroundColor,
        inputBorder: si.borderTopWidth !== '0px' && si.borderTopStyle !== 'none',
        btnBorder: sb.borderTopWidth !== '0px' && sb.borderTopStyle !== 'none',
        btnBg: sb.backgroundColor,
        btnText: sb.color,
        btnLabel: (btn.textContent ?? '').trim(),
      };
    });
    report(
      'filter input themed; refresh button is a blue accent button labeled Refresh',
      !!themed &&
        themed.inputBg === 'rgb(30, 30, 30)' &&
        themed.inputBorder &&
        themed.btnBorder &&
        themed.btnBg === 'rgb(0, 122, 204)' &&
        themed.btnText === 'rgb(255, 255, 255)' &&
        themed.btnLabel === 'Refresh',
      themed ? JSON.stringify(themed) : 'controls not found',
    );

    const idCols = await page.locator('.model-catalog-id').count();
    report('redundant model id column removed', idCols === 0, `idCols=${idCols}`);

    const levelsCols = await page.locator('.model-catalog-levels').count();
    const ctxCells = await page.locator('.model-catalog-ctx').count();
    const costCells = await page.locator('.model-catalog-cost').count();
    const subCellsDesktop = await page.locator('.model-catalog-sub').count();
    const proRow = await page.locator('.model-catalog-row', { hasText: 'Stub Pro' }).first().textContent();
    const miniRow = await page.locator('.model-catalog-row', { hasText: 'Stub Mini' }).first().textContent();
    report(
      'desktop rows: name, input, context and cost cells — no per-M, no mobile detail line',
      levelsCols === 0 &&
        ctxCells === 2 &&
        costCells === 2 &&
        subCellsDesktop === 0 &&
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
      `levelsCols=${levelsCols} ctx=${ctxCells} cost=${costCells} sub=${subCellsDesktop} pro=${proRow ? proRow.slice(0, 60) : '?'}`,
    );

    const aligns = await page.evaluate(() => {
      const row = document.querySelector('.model-catalog-row');
      if (!row) return null;
      const get = (sel) => {
        const el = row.querySelector(sel);
        return el ? getComputedStyle(el).textAlign : null;
      };
      return {
        name: get('.model-catalog-name'),
        input: get('.model-catalog-input'),
        ctx: get('.model-catalog-ctx'),
        cost: get('.model-catalog-cost'),
      };
    });
    report(
      'desktop cells: all right-aligned except the model name',
      !!aligns &&
        aligns.name === 'start' &&
        aligns.input === 'right' &&
        aligns.ctx === 'right' &&
        aligns.cost === 'right',
      aligns ? JSON.stringify(aligns) : 'no row',
    );

    const detailHint = await page.locator('[data-sub-body="model-detail"] .sf-empty').count();
    report('model detail panel shows hint before selection', detailHint === 1, `hint=${detailHint}`);

    await page.setViewportSize({ width: 375, height: 900 });
    await delay(400);
    const mobileCatalog = await page.evaluate(() => {
      const root = document.querySelector('.sf-root');
      const body = document.querySelector('.model-catalog-body');
      const row = document.querySelector('.model-catalog-row');
      if (!root || !body || !row) return null;
      const truncation = (sel) => {
        const el = row.querySelector(sel);
        if (!el) return null;
        const cs = getComputedStyle(el);
        return cs.overflow === 'hidden' && cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap';
      };
      return {
        mobile: root.classList.contains('sf-root--mobile'),
        scrollW: body.scrollWidth,
        clientW: body.clientWidth,
        docScrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        nameTrunc: truncation('.model-catalog-name'),
        costTrunc: truncation('.model-catalog-cost'),
        rowW: row.getBoundingClientRect().width,
      };
    });
    report(
      'mobile: catalog fits the viewport — no horizontal scroll, cell values truncate',
      !!mobileCatalog &&
        mobileCatalog.mobile &&
        mobileCatalog.scrollW <= mobileCatalog.clientW + 1 &&
        mobileCatalog.docScrollW <= mobileCatalog.innerW + 1 &&
        mobileCatalog.rowW <= mobileCatalog.clientW + 1 &&
        mobileCatalog.nameTrunc === true &&
        mobileCatalog.costTrunc === true,
      mobileCatalog ? JSON.stringify(mobileCatalog) : 'not found',
    );

    await page.locator('.model-catalog-row', { hasText: 'Stub Pro' }).first().click();
    await delay(300);
    const mobileSelected = await page.evaluate(() => {
      const sel = document.querySelector('.model-catalog-row--selected');
      const row = sel ?? document.querySelector('.model-catalog-row');
      const sub = document.querySelector('.model-catalog-sub');
      const subIn = sub ? sub.querySelector('.model-catalog-sub-in') : null;
      const subCtx = sub ? sub.querySelector('.model-catalog-sub-ctx') : null;
      const subRect = sub ? sub.getBoundingClientRect() : null;
      return {
        selText: sel ? sel.textContent || '' : null,
        selCount: document.querySelectorAll('.model-catalog-row--selected').length,
        rowH: row ? row.getBoundingClientRect().height : 0,
        subText: sub ? (sub.textContent || '').trim().replace(/\s+/g, ' ') : null,
        subH: sub ? sub.getBoundingClientRect().height : 0,
        subDisplay: sub ? getComputedStyle(sub).display : null,
        inText: subIn ? subIn.textContent : null,
        ctxText: subCtx ? subCtx.textContent : null,
        inLeftDelta: subIn && subRect ? subIn.getBoundingClientRect().left - subRect.left : null,
        ctxRightDelta: subCtx && subRect ? subRect.right - subCtx.getBoundingClientRect().right : null,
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
      'mobile: detail line — input info left-aligned, context/max-out right-aligned',
      !!mobileSelected &&
        mobileSelected.rowH >= 50 &&
        mobileSelected.subH > 0 &&
        mobileSelected.subDisplay === 'flex' &&
        mobileSelected.inLeftDelta !== null &&
        mobileSelected.inLeftDelta <= 1 &&
        mobileSelected.ctxRightDelta !== null &&
        mobileSelected.ctxRightDelta <= 1 &&
        mobileSelected.inText === 'text + image' &&
        mobileSelected.ctxText === '1,049k · 8,192 out' &&
        !!mobileSelected.subText &&
        !mobileSelected.subText.includes('stub/'),
      JSON.stringify({
        rowH: mobileSelected?.rowH,
        subH: mobileSelected?.subH,
        display: mobileSelected?.subDisplay,
        in: mobileSelected?.inText,
        ctx: mobileSelected?.ctxText,
        inLeftDelta: mobileSelected?.inLeftDelta,
        ctxRightDelta: mobileSelected?.ctxRightDelta,
      }),
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await delay(400);

    await page.locator('.model-catalog-group-head').click();
    await delay(300);
    const rowsCollapsed = await page.locator('.model-catalog-row').count();
    await page.locator('.model-catalog-group-head').click();
    await delay(300);
    const rowsExpanded = await page.locator('.model-catalog-row').count();
    report(
      'provider group collapses and expands from its banner',
      rowsCollapsed === 0 && rowsExpanded === 2,
      `collapsed=${rowsCollapsed} expanded=${rowsExpanded}`,
    );

    await page.locator('.model-catalog-filter').fill('mini');
    await delay(300);
    const filteredRows = await page.locator('.model-catalog-row').count();
    report('catalog filter narrows the list', filteredRows === 1, `rows=${filteredRows}`);
    await page.locator('.model-catalog-filter').fill('');
    await delay(300);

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

    await page.locator('.model-catalog-row', { hasText: 'Stub Mini' }).first().click();
    await delay(400);
    const defPill = page.locator(
      '[data-sub-body="model-preference"] .sf-form-field[data-field="default"] .sf-pill-item',
      { hasText: 'Yes' },
    );
    const miniSwitchBefore = await defPill.getAttribute('aria-pressed');
    await defPill.click();
    await delay(600);
    const togglePost = defaultPosts[defaultPosts.length - 1];
    const badgeRow = await page.locator('.model-catalog-row:has(.model-catalog-badge)').first().textContent();
    const miniSwitchAfter = await defPill.getAttribute('aria-pressed');
    const miniPills = await page
      .locator('[data-sub-body="model-preference"] .sf-form-field[data-field="think"] .sf-pill-item')
      .count();
    const srcNote = await page.locator('[data-sub-body="model-preference"] .sf-pf-note').count();
    report(
      'default-model toggle in the detail panel POSTs provider/id and moves the badge',
      miniSwitchBefore === 'false' &&
        !!togglePost &&
        togglePost.model === 'stub/stub-mini' &&
        togglePost.thinkLevel === undefined &&
        !!badgeRow &&
        badgeRow.includes('Stub Mini') &&
        miniSwitchAfter === 'true' &&
        miniPills === 1 &&
        srcNote === 0,
      `before=${miniSwitchBefore} post=${JSON.stringify(togglePost)} badge=${badgeRow ? (badgeRow.includes('Stub Mini') ? 'Mini' : 'other') : '?'} after=${miniSwitchAfter} pills=${miniPills}`,
    );

    await page.locator('.model-catalog-row', { hasText: 'Stub Pro' }).first().click();
    await delay(400);
    await page
      .locator('[data-sub-body="model-preference"] .sf-form-field[data-field="default"] .sf-pill-item', {
        hasText: 'Yes',
      })
      .click();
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

    await page
      .locator('[data-sub-body="model-preference"] .sf-form-field[data-field="default"] .sf-pill-item', {
        hasText: 'No',
      })
      .click();
    await delay(600);
    const clearPost = defaultPosts[defaultPosts.length - 1];
    const clearBadge = await page
      .locator('.model-catalog-row:has(.model-catalog-badge)')
      .first()
      .textContent();
    const clearSwitch = await page
      .locator('[data-sub-body="model-preference"] .sf-form-field[data-field="default"] .sf-pill-item', {
        hasText: 'Yes',
      })
      .getAttribute('aria-pressed');
    const clearSrc = await page.locator('[data-sub-body="model-preference"] .sf-form-info').textContent();
    report(
      'unsetting the default POSTs null and falls back to the latest-chat model',
      !!clearPost &&
        clearPost.model === null &&
        !!clearBadge &&
        clearBadge.includes('Stub Pro') &&
        clearSwitch === 'true' &&
        (clearSrc ?? '').includes('via latest new chat'),
      `post=${JSON.stringify(clearPost)} badge=${clearBadge ? (clearBadge.includes('Stub Pro') ? 'Pro' : 'other') : '?'} switch=${clearSwitch} src=${clearSrc}`,
    );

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
    await page.waitForFunction((n) => (window.__clipWrites ?? []).length > n, writesBefore);
    const clipText = await page.evaluate(() => window.__clipWrites[window.__clipWrites.length - 1]);
    report('Copy Info writes exactly provider/model Thinking: level', clipText === expectedCopy, clipText);
    const flashed = await modelActionBtn('Copied')
      .waitFor({ timeout: 2000 })
      .then(() => true)
      .catch(() => false);
    report('Copy Info flashes Copied again on the second copy', flashed);
    const reverted = await page
      .waitForFunction(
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
    const agentProfile = path.join(agentHome, 'config', 'agent');
    fs.mkdirSync(sdkSessions, { recursive: true });
    fs.mkdirSync(agentProfile, { recursive: true });
    const settingsFile = path.join(agentProfile, 'settings.json');
    const sdkBackend = spawnStackProc(
      spawn,
      'check-model-api:stack',
      'node',
      ['src/pi-studio/server/index.mjs'],
      {
        cwd: PRODUCT_ROOT,
        env: {
          ...process.env,
          PI_STUDIO_PORT: String(sdkPort),
          PI_STUDIO_HOST: '127.0.0.1',
          PI_STUDIO_SESSIONS: sdkSessions,
          PI_STUDIO_CWD: RUN_ROOT,
          PI_STUDIO_STATES_PATH: sdkStates,
          PI_STUDIO_DB_PATH: path.join(RUN_ROOT, 'sdk-studio.db'),
          PI_STUDIO_SPILL_PATH: path.join(RUN_ROOT, 'sdk-spill.json'),
          PI_SDK_DIR: path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk'),
          PI_STUDIO_DIR: agentHome,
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

    let r = await jfetch('/api/models');
    report(
      'server default resolution: fallback when no settings and no chat history',
      r.status === 200 &&
        r.body.models?.length === 3 &&
        r.body.default?.id === 'stub-pro' &&
        r.body.defaultSource === 'fallback' &&
        r.body.defaultThinkingLevel === null,
      JSON.stringify({ status: r.status, def: r.body.default?.id, src: r.body.defaultSource }),
    );

    fs.writeFileSync(
      settingsFile,
      `${JSON.stringify({ defaultProvider: 'stub', defaultModel: 'stub-mini', defaultThinkingLevel: 'low' }, null, 2)}\n`,
    );
    r = await jfetch('/api/models');
    report(
      'server default resolution: explicit settings win',
      r.body.default?.id === 'stub-mini' &&
        r.body.defaultSource === 'settings' &&
        r.body.defaultThinkingLevel === 'low',
      JSON.stringify({
        def: r.body.default?.id,
        src: r.body.defaultSource,
        lvl: r.body.defaultThinkingLevel,
      }),
    );

    r = await jfetch('/api/models/default', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'stub/stub-pro', thinkLevel: 'high' }),
    });
    const afterSet = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    report(
      'POST /api/models/default persists model and thinking level to settings',
      r.status === 200 &&
        afterSet.defaultProvider === 'stub' &&
        afterSet.defaultModel === 'stub-pro' &&
        afterSet.defaultThinkingLevel === 'high' &&
        r.body.default?.id === 'stub-pro' &&
        r.body.defaultThinkingLevel === 'high',
      JSON.stringify({ status: r.status, settings: afterSet }),
    );

    const safeCwd = `--${RUN_ROOT.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}`;
    const chatDir = path.join(sdkSessions, safeCwd);
    fs.mkdirSync(chatDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const chatFile = path.join(chatDir, `${ts}_00000000-0000-4000-8000-000000000001.jsonl`);
    fs.writeFileSync(
      chatFile,
      `${JSON.stringify({
        type: 'message',
        id: 'latest-a0',
        parentId: null,
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'latest chat answer' }],
          provider: 'stub',
          model: 'stub-mini',
          timestamp: Date.now(),
          stopReason: 'stop',
        },
      })}\n`,
    );
    r = await jfetch('/api/models/default', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: null }),
    });
    const afterClear = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    r = await jfetch('/api/models');
    report(
      'clearing the default falls back to the latest-chat model',
      r.body.default?.id === 'stub-mini' &&
        r.body.defaultSource === 'latest-chat' &&
        !('defaultModel' in afterClear) &&
        !('defaultProvider' in afterClear),
      JSON.stringify({ def: r.body.default?.id, src: r.body.defaultSource, settings: afterClear }),
    );

    r = await jfetch('/api/new-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: RUN_ROOT }),
    });
    const newFile = r.body.file;
    r = await jfetch(`/api/models?file=${encodeURIComponent(newFile)}`);
    report(
      'a new chat inherits the implicit latest-chat default',
      r.body.current?.id === 'stub-mini' && r.body.defaultSource === 'latest-chat',
      JSON.stringify({ current: r.body.current?.id, src: r.body.defaultSource }),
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
