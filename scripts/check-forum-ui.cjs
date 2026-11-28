const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { chromium } = createRequire(path.join(__dirname, '..', 'package.json'))('playwright');
const {
  assertMemoryHeadroom,
  installStackCleanup,
  spawnStackProc,
  sweepStaleStackProcesses,
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-ui-check-'));
const SESSIONS_ROOT = path.join(RUN_ROOT, 'sessions');
const STUB_STATE_DIR = path.join(RUN_ROOT, 'stub-state');
const FORUM_DIR = path.join(RUN_ROOT, 'forum');
const BACKEND_LOG = '/tmp/forum-ui-check-backend.log';
const VITE_LOG = '/tmp/forum-ui-check-vite.log';
const STAMP = 'check-forum-ui:stack';
const TEST_CWD = '/tmp/forum-ui-check';

fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
fs.mkdirSync(STUB_STATE_DIR, { recursive: true });

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn, ms = 8000, step = 250) {
  const deadline = Date.now() + ms;
  let value = await fn();
  while (!value && Date.now() < deadline) {
    await delay(step);
    value = await fn();
  }
  return value;
}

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

async function waitHttp(url, label, tries = 60) {
  for (let i = 0; i < tries; i++) {
    await delay(500);
    try {
      const code = await new Promise((resolve, reject) => {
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
      if (code === 200) return;
    } catch {}
  }
  throw new Error(`${label} did not come up`);
}

async function fetchRaw(port, p, opts = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, opts);
  let body = null;
  try {
    body = await res.json();
  } catch {}
  return { status: res.status, body };
}

function writeSessionFile(name) {
  const dir = path.join(SESSIONS_ROOT, '--tmp-forum-ui--');
  fs.mkdirSync(dir, { recursive: true });
  const id = `019f${Math.random().toString(16).slice(2, 14)}`;
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id,
      parentId: null,
      timestamp: new Date().toISOString(),
      cwd: TEST_CWD,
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
  fs.writeFileSync(path.join(dir, `${name}.jsonl`), `${lines.join('\n')}\n`);
}

function topicEntries(slug, archived = false) {
  const file = path.join(FORUM_DIR, archived ? 'archive' : 'topics', `${slug}.jsonl`);
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

async function seedForum() {
  process.env.FORUM_GIT = '0';
  const mod = await import(pathToFileURL(path.join(PRODUCT_ROOT, 'src/pi-nest/src/forum-store.mjs')).href);
  const store = mod.createForumStore({ dir: FORUM_DIR });
  const toolRoot = await store.post({
    topic: 'tool:workflow-check',
    kind: 'broken',
    title: 'workflow aborts the run on a needs-graph cycle',
    body: 'A cycle in needs aborts the whole run instead of failing just the cyclic node.',
    excerpt: 'spec.needs must form a DAG; cycle detected while resolving node order',
    author: 'node:tester',
    authorInfo: { role: 'child' },
  });
  const toolReplyRef = await store.reply({
    id: toolRoot.id,
    body: 'Reproduced with a two-node cycle.',
    ref: 'src/pi-nest/src/workflow.mjs',
    author: 'node:verifier',
  });
  await store.reply({
    id: toolRoot.id,
    body: 'Fix: fail the node, keep the run going.',
    excerpt: 'onFailure isolate keeps a failed node from counting against the run',
    author: 'node:coder',
  });
  await store.setStatus(toolReplyRef.id, 'confirmed', { maintainer: true });
  const doneRoot = await store.post({
    topic: 'done-topic',
    kind: 'proposal',
    title: 'Bump panel border contrast',
    body: 'Panel borders are hard to tell apart from the background.',
    author: 'node:styler',
  });
  const doneReply = await store.reply({
    id: doneRoot.id,
    body: 'Applied in the merged diff.',
    author: 'node:styler',
  });
  await store.setStatus(doneRoot.id, 'addressed', { maintainer: true });
  await store.setStatus(doneReply.id, 'addressed', { maintainer: true });
  const uiRoot = await store.post({
    topic: 'ui-nit',
    kind: 'confusing',
    title: 'Docker badge overlaps the icon',
    body: 'The unread badge overlaps the icon on narrow docks.',
    author: 'node:tester',
  });
  await store.reply({ id: uiRoot.id, body: 'Cannot reproduce at 1440px.', author: 'node:verifier' });
  await store.post({
    topic: 'old-plan',
    kind: 'plan',
    title: 'Legacy store migration plan',
    body: 'Steps to split entries.jsonl into per-topic files.',
    author: 'node:main',
  });
  await store.archiveTopic('old-plan', { maintainer: true });
  const pagRoot = await store.post({
    topic: 'pag-topic',
    kind: 'note',
    title: 'pag entry 001',
    body: 'Pagination probe root.',
    author: 'node:filler',
  });
  for (let i = 1; i < 250; i++) {
    await store.post({
      topic: 'pag-topic',
      kind: 'note',
      title: `pag entry ${String(i + 1).padStart(3, '0')}`,
      body: `Pagination filler entry ${i + 1}.`,
      author: 'node:filler',
    });
  }
  return { toolRoot, uiRoot, pagRoot, storeMod: mod };
}

(async () => {
  const { report, isFailed } = makeReporter();
  assertMemoryHeadroom({ label: 'check-forum-ui' });
  sweepStaleStackProcesses(STAMP, { label: 'check-forum-ui' });
  const procs = [];
  const browserRef = { current: null };
  installStackCleanup({ procs, stamp: STAMP, browserRef, label: 'check-forum-ui' });
  let browser;
  try {
    writeSessionFile('forum-ui-check');
    const { toolRoot, uiRoot, pagRoot, storeMod } = await seedForum();
    const seeded = topicEntries('pag-topic').length;
    report(
      'seed: forum store holds the expected topics (mixed statuses, one archived, 250-entry topic)',
      seeded === 250 &&
        topicEntries('tool:workflow-check').length === 3 &&
        topicEntries('done-topic').every((e) => e.status === 'addressed') &&
        !fs.existsSync(path.join(FORUM_DIR, 'topics', 'old-plan.jsonl')) &&
        fs.existsSync(path.join(FORUM_DIR, 'archive', 'old-plan.jsonl')),
      `pag=${seeded}`,
    );

    const backendPort = await freePort();
    const vitePort = await freePort();
    console.log(`stack: backend :${backendPort} vite :${vitePort} root ${RUN_ROOT}`);

    const backendEnv = { ...process.env };
    backendEnv.PI_STUDIO_PORT = String(backendPort);
    backendEnv.PI_STUDIO_HOST = '127.0.0.1';
    backendEnv.PI_STUDIO_SESSIONS = SESSIONS_ROOT;
    backendEnv.PI_STUDIO_CWD = TEST_CWD;
    backendEnv.PI_STUDIO_DB_PATH = path.join(RUN_ROOT, 'studio.db');
    backendEnv.PI_STUDIO_SPILL_PATH = path.join(RUN_ROOT, 'spill.json');
    backendEnv.PI_STUDIO_STATES_PATH = path.join(RUN_ROOT, 'states.json');
    backendEnv.PI_STUDIO_DRAIN_MS = '3000';
    backendEnv.PI_SDK_DIR = STUB_SDK;
    backendEnv.STUB_STATE_DIR = STUB_STATE_DIR;
    backendEnv.PI_STUDIO_FORUM_DIR = FORUM_DIR;
    delete backendEnv.FORUM_ROOT;
    delete backendEnv.FORUM_GIT;

    procs.push(
      spawnStackProc(spawn, STAMP, 'node', ['src/pi-studio/server/index.mjs'], {
        cwd: PRODUCT_ROOT,
        env: backendEnv,
        stdio: ['ignore', fs.openSync(BACKEND_LOG, 'a'), fs.openSync(BACKEND_LOG, 'a')],
      }),
    );
    await waitHttp(`http://127.0.0.1:${backendPort}/api/health`, 'backend');

    const topicsProbe = await fetchRaw(backendPort, '/api/forum/topics?status=all');
    report(
      'API: topics route serves the seeded board (counts + archived flag, lastTs desc)',
      topicsProbe.status === 200 &&
        topicsProbe.body.topics.length === 5 &&
        topicsProbe.body.topics[0].topic === 'pag-topic' &&
        topicsProbe.body.topics[0].total === 250 &&
        topicsProbe.body.topics.find((t) => t.topic === 'old-plan')?.archived === true,
      JSON.stringify(topicsProbe.body ?? topicsProbe.status),
    );

    procs.push(
      spawnStackProc(
        spawn,
        STAMP,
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
          stdio: ['ignore', fs.openSync(VITE_LOG, 'a'), fs.openSync(VITE_LOG, 'a')],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${vitePort}/`, 'vite');

    browser = await chromium.launch();
    browserRef.current = browser;
    const pageErrors = [];
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('503')) pageErrors.push(`console: ${m.text()}`);
    });

    await page.goto(`http://127.0.0.1:${vitePort}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.sf-docker', { timeout: 60000 });
    await page.waitForSelector('.sf-pl-item', { timeout: 60000 });
    await delay(1200);

    const apps = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.sf-docker-app')).map((app) => ({
        title: app.title,
        svg: !!app.querySelector('.sf-docker-app-icon.sf-icon--svg'),
      })),
    );
    report(
      'docker bar renders 3 apps (chat, forum, workspaces)',
      apps.length === 3 && apps.some((a) => a.title === 'Forum'),
      apps.map((a) => `${a.title}:svg=${a.svg}`).join(' '),
    );
    report(
      'forum docker app icon renders as an SVG (sf-icon--svg)',
      apps.find((a) => a.title === 'Forum')?.svg === true,
      JSON.stringify(apps),
    );

    await page.locator('.sf-docker-app[title="Forum"]').click();
    const topicsBody = page.locator('[data-sub-body="topics"]');
    await topicsBody.locator('.sf-pl-item').first().waitFor({ timeout: 20000 });
    const labels = await topicsBody.locator('.sf-pl-item .sf-pl-label').allTextContents();
    report(
      'topics list renders with labels under the default unresolved filter',
      labels.length === 3 &&
        labels.includes('pag-topic') &&
        labels.includes('tool:workflow-check') &&
        labels.includes('ui-nit'),
      labels.join(','),
    );
    const pagBadge = topicsBody.locator('.sf-pl-item[data-id="pag-topic"] .sf-pl-badge');
    const pagBadgeText = (await pagBadge.textContent())?.trim() ?? '';
    const pagBadgeClass = (await pagBadge.getAttribute('class')) ?? '';
    const pagMeta =
      (await topicsBody.locator('.sf-pl-item[data-id="pag-topic"] .sf-pl-meta').textContent())?.trim() ?? '';
    report(
      'topic rows carry unresolved badges (err tone) and open/total meta',
      pagBadgeText === '250' &&
        pagBadgeClass.includes('sf-pl-badge--err') &&
        pagMeta.includes('250 open') &&
        pagMeta.includes('250 total'),
      `badge=${pagBadgeText} class=${pagBadgeClass} meta=${pagMeta}`,
    );
    const doneRows = await topicsBody.locator('.sf-pl-item[data-id="done-topic"]').count();
    report(
      'default filter unresolved hides the fully-addressed topic',
      doneRows === 0,
      `done-topic rows=${doneRows}`,
    );

    const topicsSub = page.locator('.sf-subsection', { has: page.locator('[data-sub-body="topics"]') });
    await topicsSub.locator('.sf-subsection-util[title="Filter topics by status"]').click();
    await page.locator('.sf-menu-pop .sf-menu-row').first().waitFor({ timeout: 5000 });
    await page
      .locator('.sf-menu-pop .sf-menu-row')
      .filter({ hasText: /\ball\b/ })
      .first()
      .click();
    await topicsBody.locator('.sf-pl-item[data-id="old-plan"]').waitFor({ timeout: 15000 });
    await page.keyboard.press('Escape').catch(() => {});
    await delay(300);
    const allRows = await topicsBody.locator('.sf-pl-item').count();
    const oldClass =
      (await topicsBody.locator('.sf-pl-item[data-id="old-plan"]').getAttribute('class')) ?? '';
    report(
      'filter menu all shows the archived topic (muted row)',
      allRows === 5 && oldClass.includes('sf-pl-item--muted'),
      `rows=${allRows} class=${oldClass}`,
    );

    await topicsBody.locator('.sf-pl-item[data-id="tool:workflow-check"]').click();
    await page
      .locator('.sf-tab-label')
      .filter({ hasText: /^Forum$/ })
      .waitFor({ timeout: 15000 });
    const tab = page.locator('.forum-tab');
    await tab.locator('.forum-entry').first().waitFor({ timeout: 15000 });
    const d0 = await tab.locator('.forum-entry--d0').count();
    const d1 = await tab.locator('.forum-entry--d1').count();
    report(
      'topic click opens the forum-view tab with reply nesting',
      d0 === 1 && d1 === 2,
      `roots=${d0} replies=${d1}`,
    );
    const quotes = await tab.locator('.forum-grounding-quote').allTextContents();
    const refChips = await tab.locator('.forum-chip--ref').count();
    report(
      'grounding excerpts render as quote blocks and the ref chip renders',
      quotes.length === 2 && quotes.some((q) => q.includes('cycle detected')) && refChips >= 1,
      `quotes=${quotes.length} refs=${refChips}`,
    );
    const authors = await tab.locator('.forum-author').allTextContents();
    const ages = await tab.locator('.forum-age').allTextContents();
    report(
      'author and relative age render on entries',
      authors.includes('node:tester') && ages.length === 3 && ages.every((a) => a.trim().length > 0),
      `authors=${authors.join(',')} ages=${ages.join(',')}`,
    );

    await topicsBody.locator('.sf-pl-item[data-id="ui-nit"]').click();
    const uiSel = `[data-forum-entry="${uiRoot.id}"]`;
    await page.locator(uiSel).waitFor({ timeout: 15000 });
    await page
      .locator(`${uiSel} .forum-status-btn`)
      .filter({ hasText: /^confirmed$/ })
      .click();
    await page.locator(`${uiSel} .forum-status--confirmed`).waitFor({ timeout: 15000 });
    const onDisk = topicEntries('ui-nit').find((e) => e.id === uiRoot.id)?.status;
    report(
      'status flip via the tab control writes the new status to disk and updates the UI',
      onDisk === 'confirmed',
      `disk=${onDisk}`,
    );

    await page.locator('.forum-head-actions .forum-btn[title="Archive this topic"]').click();
    await page.locator('.forum-confirm').waitFor({ timeout: 5000 });
    await page.locator('.forum-confirm .forum-btn--danger').click();
    let moved = false;
    for (let i = 0; i < 40 && !moved; i++) {
      moved =
        !fs.existsSync(path.join(FORUM_DIR, 'topics', 'ui-nit.jsonl')) &&
        fs.existsSync(path.join(FORUM_DIR, 'archive', 'ui-nit.jsonl'));
      if (!moved) await delay(250);
    }
    await page.locator('.forum-head .forum-chip', { hasText: 'archived' }).waitFor({ timeout: 15000 });
    const archiveBtnDisabled = await page
      .locator('.forum-head-actions .forum-btn[title="Archive this topic"]')
      .isDisabled();
    report(
      'archive via the tab confirm step moves the topic file to archive/ and marks the tab archived',
      moved && archiveBtnDisabled,
      `moved=${moved} btnDisabled=${archiveBtnDisabled}`,
    );
    const mutedRow = await waitUntil(
      () =>
        page.evaluate(
          () =>
            !!document.querySelector(
              '[data-sub-body="topics"] .sf-pl-item[data-id="ui-nit"].sf-pl-item--muted',
            ),
        ),
      15000,
    );
    report(
      'panel updates after archive without manual refresh (topic row goes muted)',
      mutedRow,
      `muted=${mutedRow}`,
    );

    await topicsBody.locator('.sf-pl-item[data-id="tool:workflow-check"]').click();
    const toolSel = `[data-forum-entry="${toolRoot.id}"]`;
    await page.locator(toolSel).waitFor({ timeout: 15000 });
    await page.evaluate(() => {
      window.__forumChangedCount = 0;
      const es = new EventSource('/api/events');
      es.onmessage = (e) => {
        if (String(e.data ?? '').includes('"type":"forum_changed"')) window.__forumChangedCount += 1;
      };
    });
    await delay(500);
    const before = await page.evaluate(() => window.__forumChangedCount);
    const liveStore = storeMod.createForumStore({ dir: FORUM_DIR });
    const liveReply = await liveStore.reply({
      id: toolRoot.id,
      body: 'Out-of-process live-refresh probe reply.',
      author: 'node:lurker',
    });
    await delay(1600);
    const after = await page.evaluate(() => window.__forumChangedCount);
    report(
      'live refresh: out-of-process append pushes forum_changed over SSE (count delta)',
      after > before,
      `${before} -> ${after}`,
    );
    await page.locator(`[data-forum-entry="${liveReply.id}"]`).waitFor({ timeout: 6000 });
    const threadMeta = await waitUntil(async () => {
      const meta =
        (
          await page
            .locator(`[data-sub-body="threads"] .sf-pl-item[data-id="${toolRoot.id}"] .sf-pl-meta`)
            .textContent()
        )?.trim() ?? '';
      return meta.includes('3 replies') ? meta : '';
    }, 8000);
    report(
      'live refresh: open tab and threads panel show the new entry without manual refresh',
      (await page.locator(`[data-forum-entry="${liveReply.id}"]`).count()) === 1 &&
        threadMeta.includes('3 replies'),
      `meta=${threadMeta}`,
    );

    await topicsBody.locator('.sf-pl-item[data-id="pag-topic"]').click();
    const pagSel = `[data-forum-entry="${pagRoot.id}"]`;
    await page.locator(pagSel).waitFor({ timeout: 15000 });
    let pageCount = 0;
    for (let i = 0; i < 40; i++) {
      pageCount = await page.locator('.forum-tab .forum-entry').count();
      if (pageCount === 200) break;
      await delay(250);
    }
    const moreBtn = page.locator('.forum-tab .forum-more');
    const moreLabel = (await moreBtn.count()) > 0 ? ((await moreBtn.textContent()) ?? '').trim() : '';
    report(
      'pagination: 250-entry topic loads a bounded first page (200) with a Show more control',
      pageCount === 200 && /50 more/.test(moreLabel),
      `entries=${pageCount} label=${moreLabel}`,
    );
    await moreBtn.click();
    let fullCount = 0;
    for (let i = 0; i < 40; i++) {
      fullCount = await page.locator('.forum-tab .forum-entry').count();
      if (fullCount === 250) break;
      await delay(250);
    }
    const moreGone = (await page.locator('.forum-tab .forum-more').count()) === 0;
    report(
      'pagination: Show more appends the remaining page and the control disappears',
      fullCount === 250 && moreGone,
      `entries=${fullCount} moreGone=${moreGone}`,
    );

    report('no page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
    await page.close();
    await browser.close().catch(() => {});
    browserRef.current = null;
    browser = null;

    const degradedPort = await freePort();
    const degradedEnv = { ...process.env };
    degradedEnv.PI_STUDIO_PORT = String(degradedPort);
    degradedEnv.PI_STUDIO_HOST = '127.0.0.1';
    degradedEnv.PI_STUDIO_SESSIONS = path.join(RUN_ROOT, 'sessions-degraded');
    degradedEnv.PI_STUDIO_CWD = TEST_CWD;
    degradedEnv.PI_STUDIO_DB_PATH = path.join(RUN_ROOT, 'degraded-studio.db');
    degradedEnv.PI_STUDIO_SPILL_PATH = path.join(RUN_ROOT, 'degraded-spill.json');
    degradedEnv.PI_STUDIO_STATES_PATH = path.join(RUN_ROOT, 'degraded-states.json');
    degradedEnv.PI_SDK_DIR = STUB_SDK;
    degradedEnv.STUB_STATE_DIR = STUB_STATE_DIR;
    delete degradedEnv.PI_STUDIO_FORUM_DIR;
    delete degradedEnv.FORUM_ROOT;
    delete degradedEnv.FORUM_GIT;
    fs.mkdirSync(degradedEnv.PI_STUDIO_SESSIONS, { recursive: true });
    const degraded = spawnStackProc(spawn, STAMP, 'node', ['src/pi-studio/server/index.mjs'], {
      cwd: PRODUCT_ROOT,
      env: degradedEnv,
      stdio: ['ignore', fs.openSync(BACKEND_LOG, 'a'), fs.openSync(BACKEND_LOG, 'a')],
    });
    procs.push(degraded);
    await waitHttp(`http://127.0.0.1:${degradedPort}/api/health`, 'degraded backend');
    const dTopics = await fetchRaw(degradedPort, '/api/forum/topics');
    const dStatus = await fetchRaw(degradedPort, '/api/forum/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 1, status: 'open' }),
    });
    report(
      'degraded: boot without a forum dir serves 503 on forum routes (API-only, no browser)',
      dTopics.status === 503 && String(dTopics.body?.error ?? '').includes('forum') && dStatus.status === 503,
      `topics=${dTopics.status} status=${dStatus.status}`,
    );
    if (degraded.exitCode === null) {
      try {
        degraded.kill('SIGTERM');
      } catch {}
    }

    const unknownTopic = await fetchRaw(backendPort, '/api/forum/topic/no-such-topic');
    const badFilter = await fetchRaw(backendPort, '/api/forum/topics?status=bogus');
    const badStatus = await fetchRaw(backendPort, '/api/forum/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: uiRoot.id, status: 'bogus' }),
    });
    const unknownId = await fetchRaw(backendPort, '/api/forum/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 2147483000, status: 'open' }),
    });
    report(
      'API hygiene: unknown topic and unknown entry id answer 404',
      unknownTopic.status === 404 && unknownId.status === 404,
      `topic=${unknownTopic.status} id=${unknownId.status}`,
    );
    report(
      'API hygiene: invalid status answers 400 on the filter and the status POST',
      badFilter.status === 400 && badStatus.status === 400,
      `filter=${badFilter.status} post=${badStatus.status}`,
    );
  } catch (e) {
    report('suite completed', false, String(e?.message ?? e));
  } finally {
    try {
      await browser?.close();
    } catch {}
    for (const p of procs) {
      if (!p || p.exitCode !== null) continue;
      try {
        p.kill('SIGTERM');
      } catch {}
    }
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  }
  process.exit(isFailed() ? 1 : 0);
})().catch((e) => {
  console.error('fatal:', e);
  process.exit(1);
});
