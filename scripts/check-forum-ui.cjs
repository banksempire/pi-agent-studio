const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { chromium } = createRequire(path.join(__dirname, '..', 'package.json'))('playwright');
const { writeStubClient } = require('./lib/stub-backend.cjs');
const {
  assertMemoryHeadroom,
  installStackCleanup,
  spawnStackProc,
  sweepStaleStackProcesses,
  xdgIsolationEnv,
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-ui-check-'));
const SESSIONS_ROOT = path.join(RUN_ROOT, 'sessions');
const STUB_STATE_DIR = path.join(RUN_ROOT, 'stub-state');
const FORUM_DIR = path.join(RUN_ROOT, 'data', 'pi-agent-studio', 'forum');
const BACKEND_LOG = '/tmp/forum-ui-check-backend.log';
const VITE_LOG = '/tmp/forum-ui-check-vite.log';
const STAMP = 'check-forum-ui:stack';
const TEST_CWD = '/tmp/forum-ui-check';
const USER_FILTER = "('tool:workflow' OR 'tool:forum') AND 'maintainer' AND NOT ('done' OR 'wip')";
const BAD_FILTER = "('foo'";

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

const postJson = (port, p, payload) =>
  fetchRaw(port, p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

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

function topicLines(slug) {
  const file = path.join(FORUM_DIR, 'topics', `${slug}.jsonl`);
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

const rootLineOf = (slug) => topicLines(slug).find((e) => e.parent_id === null) ?? null;

async function freshStoreTags(mod) {
  const fresh = mod.createForumStore({ dir: FORUM_DIR });
  const rows = await fresh.topicRows({ includeArchived: true });
  return new Map(rows.rows.map((r) => [r.id, r.tags.slice().sort()]));
}

async function freshStoreRow(mod, id) {
  const fresh = mod.createForumStore({ dir: FORUM_DIR });
  const page = await fresh.topicRows({ includeArchived: true });
  return page.rows.find((r) => r.id === id) ?? null;
}

async function seedForum() {
  process.env.FORUM_GIT = '0';
  const mod = await import(pathToFileURL(path.join(PRODUCT_ROOT, 'src/pi-nest/src/forum-store.mjs')).href);
  const store = mod.createForumStore({ dir: FORUM_DIR });
  await store.group({ group: 'status', tags: ['open', 'done'] });
  const toolRoot = await store.post({
    title: 'workflow aborts the run on a needs-graph cycle',
    body: 'A cycle in needs aborts the whole run instead of failing just the cyclic node.',
    tags: ['tool:workflow', 'maintainer'],
    excerpt: 'spec.needs must form a DAG; cycle detected while resolving node order',
    author: 'node:tester',
    authorInfo: { role: 'child' },
  });
  const refReply = await store.reply({
    id: toolRoot.id,
    body: 'Reproduced with a two-node cycle.',
    ref: 'src/pi-nest/src/workflow.mjs',
    author: 'node:verifier',
  });
  await store.reply({
    id: refReply.id,
    body: 'Fix: fail the node, keep the run going.',
    excerpt: 'onFailure isolate keeps a failed node from counting against the run',
    author: 'node:coder',
  });
  const plainRoot = await store.post({
    title: 'Docker badge overlaps the icon',
    body: 'The unread badge overlaps the icon on narrow docks.',
    author: 'node:tester',
  });
  const openRoot = await store.post({
    title: 'Bump panel border contrast',
    body: 'Panel borders are hard to tell apart from the background.',
    tags: ['open'],
    author: 'node:styler',
  });
  const swapRoot = await store.post({
    title: 'Peak hours guard fires at midnight',
    body: 'The peak guard rejects jobs that are due exactly at the window edge.',
    tags: ['open'],
    author: 'node:scheduler',
  });
  const archivedRoot = await store.post({
    title: 'Legacy store migration plan',
    body: 'Steps to split entries.jsonl into per-topic files.',
    tags: ['legacy'],
    author: 'node:main',
  });
  await store.tag({ topic: archivedRoot.id, tags: ['archived'] });
  const pagRoot = await store.post({
    title: 'Pagination probe',
    body: 'Pagination probe root.',
    author: 'node:filler',
  });
  for (let i = 1; i < 250; i++) {
    await store.reply({ id: pagRoot.id, body: `Pagination filler reply ${i}.`, author: 'node:filler' });
  }
  return { toolRoot, refReply, plainRoot, openRoot, swapRoot, archivedRoot, pagRoot, storeMod: mod };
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
    const { toolRoot, refReply, plainRoot, openRoot, swapRoot, archivedRoot, pagRoot, storeMod } =
      await seedForum();
    const seedTags = await freshStoreTags(storeMod);
    report(
      'seed: v2 store holds the expected topics (tags, grounding, ref, archived, 250-entry topic, status group)',
      topicLines(pagRoot.slug).length === 250 &&
        rootLineOf(toolRoot.slug).tags.join() === 'tool:workflow,maintainer' &&
        rootLineOf(toolRoot.slug).grounding?.excerpt?.includes('cycle detected') &&
        topicLines(toolRoot.slug).some((e) => e.ref === 'src/pi-nest/src/workflow.mjs') &&
        rootLineOf(archivedRoot.slug).tags.includes('archived') &&
        seedTags.get(archivedRoot.id)?.includes('archived'),
      `pag=${topicLines(pagRoot.slug).length}`,
    );

    const backendPort = await freePort();
    const vitePort = await freePort();
    console.log(`stack: backend :${backendPort} vite :${vitePort} root ${RUN_ROOT}`);

    const backendEnv = { ...process.env };
    backendEnv.PI_STUDIO_PORT = String(backendPort);
    backendEnv.PI_STUDIO_HOST = '127.0.0.1';
    Object.assign(backendEnv, xdgIsolationEnv(RUN_ROOT));
    backendEnv.PI_STUDIO_DB_PATH = path.join(RUN_ROOT, 'studio.db');
    backendEnv.PI_STUDIO_SPILL_PATH = path.join(RUN_ROOT, 'spill.json');
    backendEnv.PI_STUDIO_DRAIN_MS = '3000';
    backendEnv.PI_SDK_DIR = STUB_SDK;
    backendEnv.STUB_STATE_DIR = STUB_STATE_DIR;
    backendEnv.FORUM_GIT = '0';

    procs.push(
      spawnStackProc(
        spawn,
        STAMP,
        'node',
        ['src/pi-studio/server/index.mjs', '--sessions', SESSIONS_ROOT, '--cwd', TEST_CWD],
        {
          cwd: PRODUCT_ROOT,
          env: backendEnv,
          stdio: ['ignore', fs.openSync(BACKEND_LOG, 'a'), fs.openSync(BACKEND_LOG, 'a')],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${backendPort}/api/health`, 'backend');

    const topicsProbe = await fetchRaw(backendPort, '/api/forum/topics');
    const toolRow = topicsProbe.body?.rows?.find((r) => r.id === toolRoot.id);
    report(
      'API: topics route serves structured rows with tags, counts and author (archived excluded)',
      topicsProbe.status === 200 &&
        topicsProbe.body.total === 5 &&
        Array.isArray(topicsProbe.body.rows) &&
        topicsProbe.body.rows[0].slug === pagRoot.slug &&
        toolRow?.tags.includes('tool:workflow') &&
        toolRow?.tags.includes('maintainer') &&
        toolRow?.replyCount === 2 &&
        toolRow?.entryCount === 3 &&
        typeof toolRow?.lastTs === 'number' &&
        toolRow?.author === 'node:tester' &&
        !topicsProbe.body.rows.some((r) => r.id === archivedRoot.id),
      JSON.stringify(topicsProbe.body?.rows?.[0] ?? topicsProbe.status),
    );

    const filtered = await fetchRaw(
      backendPort,
      `/api/forum/topics?filter=${encodeURIComponent(USER_FILTER)}`,
    );
    report(
      'API: the user-style filter expression matches exactly the tagged topic',
      filtered.status === 200 &&
        filtered.body.total === 1 &&
        filtered.body.rows[0]?.id === toolRoot.id &&
        filtered.body.rows[0]?.tags.includes('maintainer'),
      JSON.stringify({ total: filtered.body?.total, rows: filtered.body?.rows?.map((r) => r.slug) }),
    );

    const badFilter = await fetchRaw(
      backendPort,
      `/api/forum/topics?filter=${encodeURIComponent(BAD_FILTER)}`,
    );
    report(
      'API: a bad filter answers 400 with the parse error',
      badFilter.status === 400 && String(badFilter.body?.error ?? '').includes('filter parse error'),
      `${badFilter.status} ${badFilter.body?.error}`,
    );

    const withArchived = await fetchRaw(backendPort, '/api/forum/topics?includeArchived=true');
    const archRow = withArchived.body?.rows?.find((r) => r.id === archivedRoot.id);
    report(
      'API: includeArchived lifts the default exclusion',
      withArchived.status === 200 && withArchived.body.total === 6 && archRow?.tags.includes('archived'),
      `total=${withArchived.body?.total}`,
    );

    const topicPage = await fetchRaw(backendPort, `/api/forum/topic/${toolRoot.slug}?limit=2`);
    report(
      'API: topic route returns topic meta (id, slug, title, tags) and raw entries in id order',
      topicPage.status === 200 &&
        topicPage.body.topic.id === toolRoot.id &&
        topicPage.body.topic.slug === toolRoot.slug &&
        topicPage.body.topic.title === 'workflow aborts the run on a needs-graph cycle' &&
        topicPage.body.topic.tags.join() === 'tool:workflow,maintainer' &&
        topicPage.body.total === 3 &&
        topicPage.body.offset === 0 &&
        topicPage.body.limit === 2 &&
        topicPage.body.entries.map((e) => e.id).join() === [toolRoot.id, refReply.id].join() &&
        topicPage.body.entries[0].grounding?.excerpt?.includes('cycle detected'),
      JSON.stringify(topicPage.body?.topic ?? topicPage.status),
    );
    const paged = await fetchRaw(backendPort, `/api/forum/topic/${toolRoot.slug}?offset=1&limit=1`);
    report(
      'API: topic route pages by offset and limit',
      paged.status === 200 &&
        paged.body.entries.length === 1 &&
        paged.body.entries[0].id === refReply.id &&
        paged.body.total === 3 &&
        paged.body.offset === 1 &&
        paged.body.limit === 1,
      JSON.stringify(paged.body?.entries?.map((e) => e.id) ?? paged.status),
    );
    const unknownTopic = await fetchRaw(backendPort, '/api/forum/topic/no-such-topic');
    report(
      'API: unknown topic answers 404',
      unknownTopic.status === 404 && String(unknownTopic.body?.error ?? '').includes('no topic'),
      `${unknownTopic.status} ${unknownTopic.body?.error}`,
    );

    const census = await fetchRaw(backendPort, '/api/forum/tags');
    const statusGroup = census.body?.groups?.find((g) => g.name === 'status');
    report(
      'API: tags census returns counts and group declarations',
      census.status === 200 &&
        census.body.tags.some((t) => t.tag === 'tool:workflow' && t.count === 1) &&
        census.body.tags.some((t) => t.tag === 'open' && t.count === 2) &&
        census.body.tags.some((t) => t.tag === 'archived' && t.count === 1) &&
        statusGroup?.tags.join() === 'done,open',
      JSON.stringify(census.body),
    );

    const addTag = await postJson(backendPort, '/api/forum/tags', {
      topic: plainRoot.slug,
      add: ['contrast'],
      remove: [],
    });
    const afterAdd = await freshStoreTags(storeMod);
    report(
      'API: POST tags adds a tag on disk (jsonl root line + meta.db via a fresh store read)',
      addTag.status === 200 &&
        addTag.body.ok === true &&
        addTag.body.topic?.tags?.includes('contrast') &&
        rootLineOf(plainRoot.slug)?.tags?.includes('contrast') &&
        afterAdd.get(plainRoot.id)?.includes('contrast'),
      `${addTag.status} ${JSON.stringify(addTag.body)}`,
    );
    const removeTag = await postJson(backendPort, '/api/forum/tags', {
      topic: plainRoot.slug,
      add: [],
      remove: ['contrast'],
    });
    const afterRemove = await freshStoreTags(storeMod);
    report(
      'API: POST tags removes a tag on disk (jsonl root line + meta.db via a fresh store read)',
      removeTag.status === 200 &&
        !removeTag.body.topic?.tags?.includes('contrast') &&
        !rootLineOf(plainRoot.slug)?.tags?.includes('contrast') &&
        !afterRemove.get(plainRoot.id)?.includes('contrast'),
      `${removeTag.status}`,
    );
    const swap = await postJson(backendPort, '/api/forum/tags', {
      topic: swapRoot.id,
      add: ['done'],
      remove: ['open'],
    });
    const swapRootLine = rootLineOf(swapRoot.slug);
    const afterSwap = await freshStoreTags(storeMod);
    report(
      'API: POST tags applies the group swap on disk (jsonl + meta.db via a fresh store read, siblings cleared)',
      swap.status === 200 &&
        swap.body.topic?.tags?.join() === 'done' &&
        swapRootLine?.tags?.join() === 'done' &&
        afterSwap.get(swapRoot.id)?.join() === 'done',
      `${swap.status} jsonl=${swapRootLine?.tags?.join()} db=${afterSwap.get(swapRoot.id)?.join()}`,
    );
    const swapUnknown = await postJson(backendPort, '/api/forum/tags', {
      topic: 'nope-99',
      add: ['x'],
      remove: [],
    });
    const swapBadBody = await postJson(backendPort, '/api/forum/tags', { topic: swapRoot.id });
    report(
      'API: POST tags unknown topic 404 and bad body 400',
      swapUnknown.status === 404 && swapBadBody.status === 400,
      `unknown=${swapUnknown.status} bad=${swapBadBody.status}`,
    );
    const caseRemove = await postJson(backendPort, '/api/forum/tags', {
      topic: swapRoot.id,
      add: [],
      remove: [' Done '],
    });
    const afterCaseRemove = await freshStoreTags(storeMod);
    report(
      'API: POST tags remove matches tags case/trim-insensitively (no silent no-op)',
      caseRemove.status === 200 &&
        !caseRemove.body.topic?.tags?.includes('done') &&
        !rootLineOf(swapRoot.slug)?.tags?.includes('done') &&
        !afterCaseRemove.get(swapRoot.id)?.includes('done'),
      `${caseRemove.status} tags=${caseRemove.body.topic?.tags?.join()}`,
    );
    const badTagTypes = await postJson(backendPort, '/api/forum/tags', {
      topic: swapRoot.id,
      add: [],
      remove: [7],
    });
    report(
      'API: POST tags rejects non-string tag entries with 400',
      badTagTypes.status === 400,
      `${badTagTypes.status}`,
    );

    const declare = await postJson(backendPort, '/api/forum/groups', {
      group: 'prio',
      tags: ['urgent', 'low'],
    });
    const censusDeclared = await fetchRaw(backendPort, '/api/forum/tags');
    report(
      'API: POST groups declares an exclusive group',
      declare.status === 200 &&
        declare.body.ok === true &&
        declare.body.group?.group === 'prio' &&
        declare.body.group?.tags?.sort().join() === 'low,urgent' &&
        censusDeclared.body?.groups?.some((g) => g.name === 'prio'),
      `${declare.status} ${JSON.stringify(declare.body)}`,
    );
    const dissolve = await postJson(backendPort, '/api/forum/groups', {
      group: 'prio',
      tags: [],
      dissolve: true,
    });
    const censusDissolved = await fetchRaw(backendPort, '/api/forum/tags');
    report(
      'API: POST groups dissolves it and the census reflects it',
      dissolve.status === 200 &&
        dissolve.body.group?.dissolved === true &&
        !censusDissolved.body?.groups?.some((g) => g.name === 'prio'),
      `${dissolve.status}`,
    );

    const removedStatus = await postJson(backendPort, '/api/forum/status', { id: 1, status: 'open' });
    const removedArchive = await postJson(backendPort, '/api/forum/archive', { topic: 'x' });
    const unknownRoute = await fetchRaw(backendPort, '/api/forum/bogus');
    report(
      'API: v1 status/archive routes removed and unknown forum routes answer 404',
      removedStatus.status === 404 && removedArchive.status === 404 && unknownRoute.status === 404,
      `status=${removedStatus.status} archive=${removedArchive.status} bogus=${unknownRoute.status}`,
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
      if (m.type() !== 'error') return;
      const text = m.text();
      if (text.includes('Failed to load resource') && text.includes('400')) return;
      pageErrors.push(`console: ${text}`);
    });

    await page.goto(`http://127.0.0.1:${vitePort}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.sf-docker', { timeout: 60000 });
    await delay(1200);

    const apps = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.sf-docker-app')).map((app) => ({
        title: app.title,
        svg: !!app.querySelector('.sf-docker-app-icon.sf-icon--svg'),
      })),
    );
    report(
      'UI: docker bar renders 3 apps (chat, forum, workspaces) with the forum icon as SVG',
      apps.length === 3 &&
        apps.some((a) => a.title === 'Forum') &&
        apps.find((a) => a.title === 'Forum')?.svg === true,
      apps.map((a) => `${a.title}:svg=${a.svg}`).join(' '),
    );

    await page.locator('.sf-docker-app[title="Forum"]').click();
    const topicsBody = page.locator('[data-sub-body="topics"]');
    await topicsBody.locator('.sf-pl-item').first().waitFor({ timeout: 20000 });
    const filterInput = topicsBody.locator('input.sf-form-input');
    const applyBtn = topicsBody.locator('.sf-panel-btn');
    await filterInput.waitFor({ timeout: 10000 });

    const labels = await topicsBody.locator('.sf-pl-item .sf-pl-label').allTextContents();
    report(
      'UI: topics list renders titles with reply badges and tag metas (archived hidden by default)',
      labels.length === 5 &&
        labels.includes('workflow aborts the run on a needs-graph cycle') &&
        labels.includes('Docker badge overlaps the icon') &&
        !labels.includes('Legacy store migration plan'),
      labels.join(','),
    );
    const toolRowEl = topicsBody.locator(`.sf-pl-item[data-id="${toolRoot.slug}"]`);
    const toolMeta = (await toolRowEl.locator('.sf-pl-meta').textContent())?.trim() ?? '';
    const toolBadge = (await toolRowEl.locator('.sf-pl-badge').textContent())?.trim() ?? '';
    const plainMeta =
      (
        await topicsBody.locator(`.sf-pl-item[data-id="${plainRoot.slug}"] .sf-pl-meta`).textContent()
      )?.trim() ?? '';
    report(
      'UI: topic rows carry tag metas and reply badges',
      toolMeta === 'maintainer · tool:workflow' && toolBadge === '2' && plainMeta === '-',
      `meta=${toolMeta} badge=${toolBadge} plainMeta=${plainMeta}`,
    );

    await filterInput.fill(USER_FILTER);
    await applyBtn.click();
    await waitUntil(async () => (await topicsBody.locator('.sf-pl-item').count()) === 1, 10000);
    const filteredLabels = await topicsBody.locator('.sf-pl-item .sf-pl-label').allTextContents();
    report(
      'UI: filter input narrows the list to the matching topic',
      filteredLabels.length === 1 && filteredLabels[0] === 'workflow aborts the run on a needs-graph cycle',
      filteredLabels.join(','),
    );

    await filterInput.fill(BAD_FILTER);
    await applyBtn.click();
    const errText = await waitUntil(
      async () => (await topicsBody.locator('.sf-empty').textContent())?.trim() ?? '',
      10000,
    );
    report(
      'UI: a bad filter surfaces the server error text',
      errText.includes('filter parse error'),
      errText,
    );

    await filterInput.fill('');
    await applyBtn.click();
    report(
      'UI: clearing the filter restores the full list',
      !!(await waitUntil(async () => (await topicsBody.locator('.sf-pl-item').count()) === 5, 10000)),
    );

    await toolRowEl.click();
    await page
      .locator('.sf-tab-label')
      .filter({ hasText: /^Forum$/ })
      .waitFor({ timeout: 15000 });
    const tab = page.locator('.forum-tab');
    await tab.locator('.forum-entry').first().waitFor({ timeout: 15000 });
    const headName = (await tab.locator('.forum-head-name').textContent())?.trim() ?? '';
    const chipTexts = await tab.locator('.forum-head .forum-tag-chip').allTextContents();
    report(
      'UI: topic tab header shows the title and tag chips',
      headName === 'workflow aborts the run on a needs-graph cycle' &&
        chipTexts.length === 2 &&
        chipTexts.some((c) => c.includes('tool:workflow')) &&
        chipTexts.some((c) => c.includes('maintainer')),
      `name=${headName} chips=${chipTexts.join(',')}`,
    );
    const d0 = await tab.locator('.forum-entry--d0').count();
    const d1 = await tab.locator('.forum-entry--d1').count();
    const d2 = await tab.locator('.forum-entry--d2').count();
    report(
      'UI: reply tree nests by depth (d0 root, d1/d2 replies)',
      d0 === 1 && d1 === 1 && d2 === 1,
      `d0=${d0} d1=${d1} d2=${d2}`,
    );
    const quotes = await tab.locator('.forum-grounding-quote').allTextContents();
    const refChips = await tab.locator('.forum-chip--ref').count();
    report(
      'UI: grounding excerpts render as quote blocks and the ref chip renders',
      quotes.length === 2 &&
        quotes.some((q) => q.includes('cycle detected')) &&
        quotes.some((q) => q.includes('onFailure isolate')) &&
        refChips === 1,
      `quotes=${quotes.length} refs=${refChips}`,
    );
    const groupCtls = await tab.locator('.forum-group-ctl').count();
    const segOn = await tab.locator('.forum-seg-btn--on').count();
    report(
      'UI: census groups render a segmented control for unaffiliated topics with no option highlighted',
      groupCtls === 1 && segOn === 0,
      `groups=${groupCtls} on=${segOn}`,
    );
    await tab.locator('.forum-seg-btn', { hasText: 'open' }).click();
    await tab.locator('.forum-tag-chip', { hasText: 'open' }).waitFor({ timeout: 15000 });
    const afterGroupClick = await freshStoreTags(storeMod);
    report(
      'UI: clicking an unaffiliated group member lands the tag on disk',
      rootLineOf(toolRoot.slug)?.tags?.includes('open') === true &&
        afterGroupClick.get(toolRoot.id)?.includes('open'),
      `jsonl=${rootLineOf(toolRoot.slug)?.tags?.join()}`,
    );

    await topicsBody.locator(`.sf-pl-item[data-id="${plainRoot.slug}"]`).click();
    await tab.locator('.forum-entry--d0').waitFor({ timeout: 15000 });
    const tagAdd = tab.locator('.forum-tag-add');
    await tagAdd.fill('triage');
    await tagAdd.press('Enter');
    await tab.locator('.forum-tag-chip', { hasText: 'triage' }).waitFor({ timeout: 15000 });
    const afterUiAdd = await freshStoreTags(storeMod);
    report(
      'UI: add-tag input round-trips to disk (chip appears, jsonl + meta.db updated)',
      rootLineOf(plainRoot.slug)?.tags?.includes('triage') &&
        afterUiAdd.get(plainRoot.id)?.includes('triage'),
      `jsonl=${rootLineOf(plainRoot.slug)?.tags?.join()}`,
    );

    await topicsBody.locator(`.sf-pl-item[data-id="${openRoot.slug}"]`).click();
    await tab.locator('.forum-entry--d0').waitFor({ timeout: 15000 });
    const segBtns = tab.locator('.forum-seg-btn');
    await segBtns.first().waitFor({ timeout: 10000 });
    const openOn = await tab.locator('.forum-seg-btn--on', { hasText: 'open' }).count();
    await tab.locator('.forum-seg-btn', { hasText: 'done' }).click();
    await tab.locator('.forum-tag-chip', { hasText: 'done' }).waitFor({ timeout: 15000 });
    const openRootLine = rootLineOf(openRoot.slug);
    const afterUiSwap = await freshStoreTags(storeMod);
    report(
      'UI: group segmented control swaps the exclusive tag on disk',
      openOn === 1 &&
        openRootLine?.tags?.join() === 'done' &&
        afterUiSwap.get(openRoot.id)?.join() === 'done',
      `jsonl=${openRootLine?.tags?.join()} db=${afterUiSwap.get(openRoot.id)?.join()}`,
    );

    await filterInput.fill('triage OR archived');
    await applyBtn.click();
    await waitUntil(async () => (await topicsBody.locator('.sf-pl-item').count()) === 2, 10000);
    const archRowClass =
      (await topicsBody.locator(`.sf-pl-item[data-id="${archivedRoot.slug}"]`).getAttribute('class')) ?? '';
    report(
      'UI: filter composes atoms; an explicit archived mention surfaces the archived topic as a muted row',
      archRowClass.includes('sf-pl-item--muted'),
      archRowClass,
    );

    await topicsBody.locator(`.sf-pl-item[data-id="${plainRoot.slug}"]`).click();
    await tab.locator('.forum-entry--d0').waitFor({ timeout: 15000 });
    await tab.locator('.forum-head-actions .forum-btn[title^="Archive this topic"]').click();
    await tab.locator('.forum-confirm').waitFor({ timeout: 5000 });
    await page.evaluate(() => {
      window.__forumChangedCount = 0;
      const es = new EventSource('/api/events');
      es.onmessage = (e) => {
        if (String(e.data ?? '').includes('"type":"forum_changed"')) window.__forumChangedCount += 1;
      };
      window.__forumChangedEs = es;
    });
    await delay(500);
    await tab.locator('.forum-confirm .forum-btn--danger').click();
    await tab.locator('.forum-tag-chip--archived').waitFor({ timeout: 15000 });
    const archivedOnDisk = await waitUntil(
      () => rootLineOf(plainRoot.slug)?.tags?.includes('archived') === true,
      10000,
    );
    const mutedRow = await waitUntil(
      () =>
        page.evaluate(
          (slug) =>
            !!document.querySelector(
              `[data-sub-body="topics"] .sf-pl-item[data-id="${slug}"].sf-pl-item--muted`,
            ),
          plainRoot.slug,
        ),
      15000,
    );
    report(
      'UI: archive toggle applies the archived tag on disk and the row goes muted without manual refresh (SSE)',
      archivedOnDisk && mutedRow,
      `disk=${archivedOnDisk} muted=${mutedRow}`,
    );
    let changedPeak = 0;
    for (let i = 0; i < 30 && changedPeak < 1; i++) {
      await delay(100);
      changedPeak = await page.evaluate(() => window.__forumChangedCount ?? 0);
    }
    await delay(2500);
    changedPeak = await page.evaluate(() => window.__forumChangedCount ?? 0);
    await page.evaluate(() => window.__forumChangedEs?.close());
    report(
      'SSE: a single UI mutation pushes exactly one forum_changed wave (never two)',
      changedPeak === 1,
      `count=${changedPeak}`,
    );

    await filterInput.fill('');
    await applyBtn.click();
    report(
      'UI: clearing the filter after archiving shows the non-archived topics (archived hidden by default)',
      !!(await waitUntil(async () => (await topicsBody.locator('.sf-pl-item').count()) === 4, 10000)),
    );
    await filterInput.fill('triage OR archived');
    await applyBtn.click();
    await waitUntil(async () => (await topicsBody.locator('.sf-pl-item').count()) === 2, 10000);
    await tab.locator('.forum-head-actions .forum-btn', { hasText: 'Unarchive' }).click();
    const unarchivedOnDisk = await waitUntil(
      () => rootLineOf(plainRoot.slug)?.tags?.includes('archived') !== true,
      10000,
    );
    const unmutedRow = await waitUntil(
      () =>
        page.evaluate((slug) => {
          const el = document.querySelector(`[data-sub-body="topics"] .sf-pl-item[data-id="${slug}"]`);
          return !!el && !el.className.includes('sf-pl-item--muted');
        }, plainRoot.slug),
      15000,
    );
    report(
      'UI: unarchive round-trip removes the archived tag on disk and un-mutes the row (SSE)',
      unarchivedOnDisk && unmutedRow,
      `disk=${unarchivedOnDisk} unmuted=${unmutedRow}`,
    );
    await filterInput.fill('');
    await applyBtn.click();
    report(
      'UI: clearing the filter after unarchiving shows all five topics',
      !!(await waitUntil(async () => (await topicsBody.locator('.sf-pl-item').count()) === 5, 10000)),
    );
    await topicsBody.locator(`.sf-pl-item[data-id="${toolRoot.slug}"]`).click();
    const liveReplySel = (id) => `[data-forum-entry="${id}"]`;
    await tab.locator('.forum-entry--d0').waitFor({ timeout: 15000 });
    const liveStore = storeMod.createForumStore({ dir: FORUM_DIR });
    const liveReply = await liveStore.reply({
      id: toolRoot.id,
      body: 'Out-of-process live-refresh probe reply.',
      author: 'node:lurker',
    });
    let liveAppeared = true;
    try {
      await tab.locator(liveReplySel(liveReply.id)).waitFor({ timeout: 6000 });
    } catch {
      liveAppeared = false;
    }
    report(
      'UI: out-of-process reply appears in the open tab without manual refresh (watcher-driven SSE)',
      liveAppeared,
      `appeared=${liveAppeared}`,
    );

    await topicsBody.locator(`.sf-pl-item[data-id="${pagRoot.slug}"]`).click();
    await tab.locator('.forum-entry--d0').waitFor({ timeout: 15000 });
    let pageCount = 0;
    for (let i = 0; i < 40; i++) {
      pageCount = await page.locator('.forum-tab .forum-entry').count();
      if (pageCount === 200) break;
      await delay(250);
    }
    const moreBtn = page.locator('.forum-tab .forum-more');
    const moreLabel = (await moreBtn.count()) > 0 ? ((await moreBtn.textContent()) ?? '').trim() : '';
    report(
      'UI: pagination: 250-entry topic loads a bounded first page (200) with a Show more control',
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
      'UI: pagination: Show more appends the remaining page and the control disappears',
      fullCount === 250 && moreGone,
      `entries=${fullCount} moreGone=${moreGone}`,
    );

    await topicsBody.locator(`.sf-pl-item[data-id="${toolRoot.slug}"]`).click();
    await tab.locator('.forum-entry--d0').waitFor({ timeout: 15000 });
    const replyText = 'Web reply composer round-trip probe.';
    const entriesBeforeReply = await tab.locator('.forum-entry').count();
    await tab.locator('.forum-reply-body').fill(replyText);
    await tab.locator('.forum-reply-excerpt').fill('grounding excerpt for the web reply probe');
    await tab.locator('.forum-reply-submit').click();
    const replyCountOk = !!(await waitUntil(
      async () => (await tab.locator('.forum-entry').count()) === entriesBeforeReply + 1,
      15000,
    ));
    const replyOnDisk = topicLines(toolRoot.slug).find((e) => e.body === replyText);
    const replyRowAfter = await freshStoreRow(storeMod, toolRoot.id);
    report(
      'UI: reply composer lands the reply in the tree and on disk (parent = root, human author)',
      replyCountOk &&
        (await tab.locator('.forum-body', { hasText: replyText }).count()) === 1 &&
        replyOnDisk?.parent_id === toolRoot.id &&
        String(replyOnDisk?.author ?? '').endsWith(' via web') &&
        replyOnDisk?.author_info?.role === 'human' &&
        replyOnDisk?.grounding?.excerpt === 'grounding excerpt for the web reply probe' &&
        (replyRowAfter?.entryCount ?? 0) === entriesBeforeReply + 1,
      `tree=${replyCountOk} parent=${replyOnDisk?.parent_id} entries=${replyRowAfter?.entryCount}`,
    );

    const newTopicBtn = page.locator('.sf-subsection-util[title="New topic"]');
    await newTopicBtn.click();
    await tab.locator('.forum-compose').waitFor({ timeout: 10000 });
    const composeTitleText = 'Web compose round-trip';
    await tab.locator('.forum-compose-title').fill(composeTitleText);
    await tab.locator('.forum-compose-tags').fill('webcheck, WebCheck');
    await tab.locator('.forum-compose-body').fill('Composed from the web UI.');
    await tab.locator('.forum-compose-submit').click();
    await tab.locator('.forum-head-name', { hasText: composeTitleText }).waitFor({ timeout: 15000 });
    const composeFile = fs
      .readdirSync(path.join(FORUM_DIR, 'topics'))
      .find((f) => f.endsWith('-web-compose-round-trip.jsonl'));
    const composeRoot = composeFile ? rootLineOf(path.basename(composeFile, '.jsonl')) : null;
    const composeTagsFresh = await freshStoreTags(storeMod);
    report(
      'UI: compose round-trip lands the tab on the new topic and writes it to disk (tags, human author)',
      !!composeRoot &&
        composeRoot.title === composeTitleText &&
        composeRoot.tags.join() === 'webcheck' &&
        String(composeRoot.author ?? '').endsWith(' via web') &&
        composeRoot.author_info?.role === 'human' &&
        composeTagsFresh.get(composeRoot.id)?.includes('webcheck') === true &&
        (await tab
          .locator('.forum-entry--d0 .forum-body', { hasText: 'Composed from the web UI.' })
          .count()) === 1,
      `file=${composeFile ?? 'none'}`,
    );

    await newTopicBtn.click();
    await tab.locator('.forum-compose').waitFor({ timeout: 10000 });
    await tab.locator('.forum-compose-title').fill('Grounding reject probe');
    await tab.locator('.forum-compose-tags').fill('tool:probe');
    await tab.locator('.forum-compose-body').fill('No excerpt here.');
    await tab.locator('.forum-compose-submit').click();
    const groundingErr = await waitUntil(
      async () => (await tab.locator('.forum-compose .forum-error--inline').textContent()) ?? '',
      10000,
    );
    const groundingFileGone = !fs
      .readdirSync(path.join(FORUM_DIR, 'topics'))
      .some((f) => f.endsWith('-grounding-reject-probe.jsonl'));
    report(
      'UI: compose with a tool:* tag and no excerpt renders the 400 inline and writes nothing',
      groundingErr.includes('grounding required') && groundingFileGone,
      `err=${groundingErr.slice(0, 90)}`,
    );

    const groupsBtn = page.locator('.sf-subsection-util[title="Tag groups"]');
    await groupsBtn.click();
    await tab.locator('.forum-groups').waitFor({ timeout: 10000 });
    const statusCard = tab.locator('.forum-group-card[data-forum-group="status"]');
    const statusChips = await statusCard.locator('.forum-tag-chip').allTextContents();
    await tab.locator('.forum-group-name').fill('webprio');
    await tab.locator('.forum-group-tags').fill('hot, cold');
    await tab.locator('.forum-group-submit').click();
    await tab.locator('.forum-group-card[data-forum-group="webprio"]').waitFor({ timeout: 15000 });
    const censusAfterDeclare = await fetchRaw(backendPort, '/api/forum/tags');
    const webprioApi = censusAfterDeclare.body?.groups?.find((g) => g.name === 'webprio');
    report(
      'UI: groups screen lists census groups and the declare form round-trips (census route reflects it)',
      (await statusCard.count()) === 1 &&
        statusChips.join() === 'done,open' &&
        webprioApi?.tags?.slice().sort().join() === 'cold,hot',
      `chips=${statusChips.join()} api=${JSON.stringify(webprioApi)}`,
    );
    await tab.locator('.forum-group-card[data-forum-group="webprio"] .forum-btn--danger').click();
    const dissolvedGone = !!(await waitUntil(
      async () => (await tab.locator('.forum-group-card[data-forum-group="webprio"]').count()) === 0,
      15000,
    ));
    const censusAfterDissolve = await fetchRaw(backendPort, '/api/forum/tags');
    report(
      'UI: dissolve button removes the group (card gone, census route reflects it)',
      dissolvedGone && !censusAfterDissolve.body?.groups?.some((g) => g.name === 'webprio'),
      `cardGone=${dissolvedGone}`,
    );
    await tab.locator('.forum-group-name').fill('collide');
    await tab.locator('.forum-group-tags').fill('tool:workflow, maintainer');
    await tab.locator('.forum-group-submit').click();
    const conflictErr = await waitUntil(
      async () => (await tab.locator('.forum-groups .forum-error--inline').textContent()) ?? '',
      10000,
    );
    report(
      'UI: a conflicting group declare renders the fail-loud error inline',
      conflictErr.includes("group 'collide' conflicts with existing topics"),
      conflictErr.slice(0, 90),
    );

    const tagsMenuBtn = page.locator('.sf-subsection-util[title="Add a tag to the filter"]');
    await tagsMenuBtn.click();
    const maintainerRow = page.locator('.sf-menu-row', { hasText: 'maintainer' });
    await maintainerRow.first().waitFor({ timeout: 10000 });
    await maintainerRow.first().click();
    const draftAfterMenu = await filterInput.inputValue();
    const openRow = page.locator('.sf-menu-row', { hasText: 'open' });
    await openRow.first().waitFor({ timeout: 10000 });
    await openRow.first().click();
    const draftAfterAnd = await filterInput.inputValue();
    await openRow.first().click();
    const draftAfterRepeat = await filterInput.inputValue();
    await page.keyboard.press('Escape');
    await applyBtn.click();
    const narrowedByMenu = !!(await waitUntil(
      async () => (await topicsBody.locator('.sf-pl-item').count()) === 1,
      10000,
    ));
    const labelsAfterMenu = await topicsBody.locator('.sf-pl-item .sf-pl-label').allTextContents();
    report(
      'UI: tags menu appends the census atom to the filter draft, AND-composes onto a non-empty draft without duplicates, and Apply narrows the list',
      draftAfterMenu === "'maintainer'" &&
        draftAfterAnd === "'maintainer' AND 'open'" &&
        draftAfterRepeat === draftAfterAnd &&
        narrowedByMenu &&
        labelsAfterMenu.length === 1 &&
        labelsAfterMenu[0] === 'workflow aborts the run on a needs-graph cycle',
      `empty=${draftAfterMenu} and=${draftAfterAnd} repeat=${draftAfterRepeat} labels=${labelsAfterMenu.join(',')}`,
    );
    await filterInput.fill('');
    await applyBtn.click();

    const pagingStore = storeMod.createForumStore({ dir: FORUM_DIR });
    for (let i = 0; i < 120; i++) {
      await pagingStore.post({
        title: `Paging filler topic ${i}`,
        body: `Paging filler body ${i}.`,
        tags: ['paging-filler'],
        author: 'node:filler',
      });
    }
    const firstPageOk = !!(await waitUntil(
      async () => (await topicsBody.locator('.sf-pl-item').count()) === 100,
      30000,
    ));
    const moreTopicsBtn = topicsBody.locator('.sf-pl-footer-btn');
    const moreTopicsLabel =
      (await moreTopicsBtn.count()) > 0 ? ((await moreTopicsBtn.textContent()) ?? '').trim() : '';
    await moreTopicsBtn.click();
    const allPagesOk = !!(await waitUntil(
      async () => (await topicsBody.locator('.sf-pl-item').count()) === 126,
      30000,
    ));
    const moreTopicsGone = (await topicsBody.locator('.sf-pl-footer-btn').count()) === 0;
    report(
      'UI: topics paging shows the first page, More topics appends the rest and disappears',
      firstPageOk && /More topics \(26 more\)/.test(moreTopicsLabel) && allPagesOk && moreTopicsGone,
      `first=${firstPageOk} label=${moreTopicsLabel} all=${allPagesOk} moreGone=${moreTopicsGone}`,
    );

    const sseStore = storeMod.createForumStore({ dir: FORUM_DIR });
    const expandedRows = await topicsBody.locator('.sf-pl-item').count();
    await sseStore.post({
      title: 'SSE expansion probe',
      body: 'Out-of-process topic posted after the list was expanded.',
      tags: ['paging-filler'],
      author: 'node:filler',
    });
    const sseKept = !!(await waitUntil(
      async () =>
        (await topicsBody.locator('.sf-pl-item', { hasText: 'SSE expansion probe' }).count()) === 1 &&
        (await topicsBody.locator('.sf-pl-item').count()) >= expandedRows,
      20000,
    ));
    const rowsAfterSse = await topicsBody.locator('.sf-pl-item').count();
    report(
      'SSE: an out-of-process topic after expanding refreshes the list in place without collapsing it back to the page size',
      sseKept && rowsAfterSse >= expandedRows,
      `before=${expandedRows} after=${rowsAfterSse}`,
    );

    report('UI: no page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
    await page.close();
    await browser.close().catch(() => {});
    browserRef.current = null;
    browser = null;

    const pagedTopics = await fetchRaw(backendPort, '/api/forum/topics?offset=1&limit=2');
    report(
      'API: topics route echoes offset/limit and pages rows (total stays the unpaged count)',
      pagedTopics.status === 200 &&
        pagedTopics.body.offset === 1 &&
        pagedTopics.body.limit === 2 &&
        pagedTopics.body.rows.length === 2 &&
        pagedTopics.body.total === 127,
      JSON.stringify({
        offset: pagedTopics.body?.offset,
        limit: pagedTopics.body?.limit,
        total: pagedTopics.body?.total,
      }),
    );
    const clampedTopics = await fetchRaw(backendPort, '/api/forum/topics?offset=-4&limit=9999');
    const zeroLimitTopics = await fetchRaw(backendPort, '/api/forum/topics?limit=0');
    const negLimitTopics = await fetchRaw(backendPort, '/api/forum/topics?limit=-3');
    const defaultLimitTopics = await fetchRaw(backendPort, '/api/forum/topics?limit=abc');
    report(
      'API: topics route clamps offset to >= 0, limit to 500 and limit <= 0 to 1 (absent/non-numeric keeps the default 100)',
      clampedTopics.status === 200 &&
        clampedTopics.body.offset === 0 &&
        clampedTopics.body.limit === 500 &&
        clampedTopics.body.total === 127 &&
        zeroLimitTopics.body.limit === 1 &&
        negLimitTopics.body.limit === 1 &&
        defaultLimitTopics.body.limit === 100,
      `offset=${clampedTopics.body?.offset} limit=${clampedTopics.body?.limit} zero=${zeroLimitTopics.body?.limit} neg=${negLimitTopics.body?.limit} default=${defaultLimitTopics.body?.limit}`,
    );

    const apiCompose = await postJson(backendPort, '/api/forum/topic', {
      title: 'API compose probe',
      body: 'Posted straight through the HTTP route.',
      tags: ['apicheck'],
    });
    const apiComposeRoot = rootLineOf(apiCompose.body?.topic?.slug ?? '');
    report(
      'API: POST topic creates the topic with the human author shape on disk',
      apiCompose.status === 200 &&
        apiCompose.body.ok === true &&
        apiCompose.body.topic?.tags?.join() === 'apicheck' &&
        apiComposeRoot?.title === 'API compose probe' &&
        String(apiComposeRoot?.author ?? '').endsWith(' via web') &&
        apiComposeRoot?.author_info?.role === 'human',
      `${apiCompose.status} ${JSON.stringify(apiCompose.body?.topic)}`,
    );
    const apiGrounding = await postJson(backendPort, '/api/forum/topic', {
      title: 'ng',
      body: 'b',
      tags: ['tool:x'],
    });
    report(
      'API: POST topic with a tool:* tag and no excerpt answers 400 with the store message',
      apiGrounding.status === 400 && String(apiGrounding.body?.error ?? '').includes('grounding required'),
      `${apiGrounding.status}`,
    );

    const apiReply = await postJson(backendPort, '/api/forum/reply', {
      id: toolRoot.id,
      body: 'API reply probe.',
      excerpt: 'api reply grounding',
    });
    const apiReplyEntry = topicLines(toolRoot.slug).find((e) => e.body === 'API reply probe.');
    report(
      'API: POST reply lands on disk under the root with the human author shape',
      apiReply.status === 200 &&
        apiReply.body.ok === true &&
        apiReply.body.slug === toolRoot.slug &&
        apiReplyEntry?.parent_id === toolRoot.id &&
        String(apiReplyEntry?.author ?? '').endsWith(' via web') &&
        apiReplyEntry?.author_info?.role === 'human' &&
        apiReplyEntry?.grounding?.excerpt === 'api reply grounding',
      `${apiReply.status}`,
    );
    const apiReplyUnknown = await postJson(backendPort, '/api/forum/reply', { id: 999999, body: 'nope' });
    const apiComposeBad = await postJson(backendPort, '/api/forum/topic', { title: 'x' });
    report(
      'API: POST reply unknown id 404; POST topic missing body 400',
      apiReplyUnknown.status === 404 &&
        String(apiReplyUnknown.body?.error ?? '').includes('no entry') &&
        apiComposeBad.status === 400,
      `reply=${apiReplyUnknown.status} compose=${apiComposeBad.status}`,
    );

    const degradedPort = await freePort();
    const degradedStub = writeStubClient(RUN_ROOT);
    const degradedEnv = { ...process.env };
    degradedEnv.PI_STUDIO_PORT = String(degradedPort);
    degradedEnv.PI_STUDIO_HOST = '127.0.0.1';
    Object.assign(degradedEnv, xdgIsolationEnv(path.join(RUN_ROOT, 'degraded-root')));
    degradedEnv.PI_STUDIO_CLIENT_MODULE = degradedStub.stubPath;
    degradedEnv.STUB_CONTROL_FILE = degradedStub.controlPath;
    degradedEnv.PI_SDK_DIR = STUB_SDK;
    degradedEnv.STUB_STATE_DIR = STUB_STATE_DIR;
    degradedEnv.FORUM_GIT = '0';
    const degraded = spawnStackProc(
      spawn,
      STAMP,
      'node',
      ['src/pi-studio/server/index.mjs', '--cwd', TEST_CWD],
      {
        cwd: PRODUCT_ROOT,
        env: degradedEnv,
        stdio: ['ignore', fs.openSync(BACKEND_LOG, 'a'), fs.openSync(BACKEND_LOG, 'a')],
      },
    );
    procs.push(degraded);
    await waitHttp(`http://127.0.0.1:${degradedPort}/api/health`, 'degraded backend');
    const dTopics = await fetchRaw(degradedPort, '/api/forum/topics');
    const dTags = await fetchRaw(degradedPort, '/api/forum/tags');
    const dPost = await postJson(degradedPort, '/api/forum/tags', {
      topic: 1,
      add: ['x'],
      remove: [],
    });
    const dTopicPost = await postJson(degradedPort, '/api/forum/topic', {
      title: 'degraded compose probe',
      body: 'Body that must not land anywhere.',
      tags: [],
    });
    const dReplyPost = await postJson(degradedPort, '/api/forum/reply', { id: 1, body: 'nope' });
    report(
      'degraded: stub-client backend (no forum store attached) answers 503 on every forum route (API-only, no browser)',
      dTopics.status === 503 &&
        String(dTopics.body?.error ?? '').includes('forum') &&
        dTags.status === 503 &&
        dPost.status === 503 &&
        dTopicPost.status === 503 &&
        dReplyPost.status === 503,
      `topics=${dTopics.status} tags=${dTags.status} post=${dPost.status} topic=${dTopicPost.status} reply=${dReplyPost.status}`,
    );
    if (degraded.exitCode === null) {
      try {
        degraded.kill('SIGTERM');
      } catch {}
    }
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
    const drainDeadline = Date.now() + 3000;
    while (Date.now() < drainDeadline && procs.some((p) => p && p.exitCode === null)) {
      await delay(100);
    }
    for (const p of procs) {
      if (!p || p.exitCode !== null) continue;
      try {
        p.kill('SIGKILL');
      } catch {}
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(RUN_ROOT, { recursive: true, force: true });
        break;
      } catch {
        await delay(200);
      }
    }
  }
  process.exit(isFailed() ? 1 : 0);
})().catch((e) => {
  console.error('fatal:', e);
  process.exit(1);
});
