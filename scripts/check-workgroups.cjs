const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { writeStubClient } = require('./lib/stub-backend.cjs');
const {
  assertMemoryHeadroom,
  installStackCleanup,
  spawnStackProc,
  sweepStaleStackProcesses,
  xdgIsolationEnv,
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'workgroups-check-'));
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

function seedSession() {
  const dir = path.join(SESSIONS_ROOT, '2026-08-10');
  fs.mkdirSync(dir, { recursive: true });
  const id = '019f-workgroups-check-session';
  const base = 1786342000000;
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id,
      parentId: null,
      timestamp: new Date(base).toISOString(),
      cwd: RUN_ROOT,
    }),
    JSON.stringify({
      type: 'message',
      id: 'seed-u1',
      parentId: id,
      timestamp: new Date(base + 1000).toISOString(),
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'interleave tools and text' }],
        timestamp: base + 1000,
      },
    }),
  ];
  const fn = path.join(dir, '2026-08-10T00-00-00-050Z_workgroups-check.jsonl');
  fs.writeFileSync(fn, `${lines.join('\n')}\n`);
  return fn;
}

function asstMsg(id, ts, segments, stop = 'stop') {
  const blocks = [];
  const thinkings = [];
  const toolCalls = [];
  let text = '';
  for (const seg of segments) {
    if (seg.text !== undefined) {
      if (text) text = `${text}\n${seg.text}`;
      else text = seg.text;
      blocks.push({ t: 'text', text: seg.text });
      continue;
    }
    if (seg.think !== undefined) {
      thinkings.push(seg.think);
      blocks.push({ t: 'think', i: thinkings.length - 1 });
      continue;
    }
    toolCalls.push({
      id: seg.tool.id,
      name: seg.tool.name,
      args: JSON.stringify(seg.tool.args ?? {}, null, 1),
      result: seg.tool.result,
      isError: !!seg.tool.isError,
    });
    blocks.push({ t: 'tool', i: toolCalls.length - 1 });
  }
  return {
    id,
    role: 'assistant',
    text,
    ts,
    model: 'glm-5.3',
    provider: 'zai-coding-cn',
    stopReason: stop,
    thinking: thinkings.join('\n') || undefined,
    thinkings: thinkings.length ? thinkings : undefined,
    toolCalls: toolCalls.length ? toolCalls : undefined,
    blocks,
  };
}

(async () => {
  const { report, isFailed } = makeReporter();
  assertMemoryHeadroom({ label: 'check-workgroups' });
  sweepStaleStackProcesses('check-workgroups:stack', { label: 'check-workgroups' });
  const procs = [];
  const browserRef = { current: null };
  const { cleanupAndWait } = installStackCleanup({
    procs,
    stamp: 'check-workgroups:stack',
    browserRef,
    label: 'check-workgroups',
  });
  let browser = null;
  try {
    const stub = writeStubClient(RUN_ROOT);
    const file = seedSession();
    const backendPort = await freePort();
    const vitePort = await freePort();
    console.log(`stack: backend :${backendPort} vite :${vitePort}`);
    procs.push(
      spawnStackProc(
        spawn,
        'check-workgroups:stack',
        'node',
        [
          'src/pi-studio/server/index.mjs',
          '--sessions',
          SESSIONS_ROOT,
          '--cwd',
          RUN_ROOT,
          '--states',
          STATES_PATH,
        ],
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
            fs.openSync('/tmp/check-workgroups-backend.log', 'a'),
            fs.openSync('/tmp/check-workgroups-backend.log', 'a'),
          ],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${backendPort}/api/health`, 'backend');
    procs.push(
      spawnStackProc(
        spawn,
        'check-workgroups:stack',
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
            fs.openSync('/tmp/check-workgroups-vite.log', 'a'),
            fs.openSync('/tmp/check-workgroups-vite.log', 'a'),
          ],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${vitePort}/`, 'vite');

    browser = await chromium.launch();
    browserRef.current = browser;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(`http://127.0.0.1:${vitePort}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.sf-pl-item', { timeout: 60000, state: 'attached' });
    await page.locator('.sf-pl-item').first().click({ force: true });
    await page.waitForSelector('.chat-messages', { timeout: 20000 });
    await delay(800);

    const emit = (type, payload) => stub.emit(type, file, payload);
    const T0 = Date.now();

    emit('session_status', { status: 'running' });
    emit(
      'message',
      asstMsg('asst-x', T0, [
        { tool: { id: 'tc-x1', name: 'read', args: { path: '/tmp/a.ts' }, result: 'file a contents' } },
        { tool: { id: 'tc-x2', name: 'grep', args: { pattern: 'needle' }, result: '2 matches' } },
        { text: 'First pass complete — checking the second half.' },
        { tool: { id: 'tc-x3', name: 'read', args: { path: '/tmp/b.ts' }, result: 'file b contents' } },
        { tool: { id: 'tc-x4', name: 'grep', args: { pattern: 'needle' }, result: '1 match' } },
        { text: 'All done.' },
      ]),
    );
    emit('session_status', { status: 'idle' });
    emit('refresh', {});
    await delay(800);

    const groupParts = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.chat-messages .chat-agent-part')]
          .filter((p) => p.querySelector('.chat-work'))
          .map((p) => p.getAttribute('data-part-id')),
      );
    const toggleIds = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.chat-messages .chat-work-head')].map((h) =>
          h.getAttribute('data-toggle-id'),
        ),
      );
    const bodyOpen = (nth) =>
      page.evaluate((i) => {
        const head = document.querySelectorAll('.chat-messages .chat-work-head')[i];
        if (!head) return null;
        return !!head.closest('.chat-work').querySelector(':scope > .chat-work-body');
      }, nth);
    const clickHead = async (id) => {
      await page.click(`[data-toggle-id="${id}"]`);
      await delay(300);
    };

    report(
      'render: one interleaved assistant message yields two work groups',
      JSON.stringify(await groupParts()) === JSON.stringify(['work-asst-x', 'work-asst-x#1']),
      JSON.stringify(await groupParts()),
    );
    const ids = await toggleIds();
    report(
      'ids: the two group headers carry distinct toggle ids',
      ids.length === 2 && ids[0] !== ids[1],
      JSON.stringify(ids),
    );

    await clickHead('work-asst-x');
    report(
      'toggle: expanding group 1 leaves group 2 collapsed',
      (await bodyOpen(0)) === true && (await bodyOpen(1)) === false,
      `g1=${await bodyOpen(0)} g2=${await bodyOpen(1)}`,
    );
    await clickHead('work-asst-x#1');
    report(
      'toggle: both groups can be open at once',
      (await bodyOpen(0)) === true && (await bodyOpen(1)) === true,
      `g1=${await bodyOpen(0)} g2=${await bodyOpen(1)}`,
    );
    await clickHead('work-asst-x');
    report(
      'toggle: collapsing group 1 leaves group 2 open',
      (await bodyOpen(0)) === false && (await bodyOpen(1)) === true,
      `g1=${await bodyOpen(0)} g2=${await bodyOpen(1)}`,
    );

    await clickHead('work-asst-x');
    const subHeads = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.chat-messages .chat-work')].map((g) =>
          [...g.querySelectorAll('.chat-ab-sub-head')].map((h) => h.getAttribute('data-toggle-id')),
        ),
      );
    const subOpen = (g, i) =>
      page.evaluate(
        ({ g, i }) => {
          const groups = document.querySelectorAll('.chat-messages .chat-work');
          const group = groups[g];
          if (!group) return null;
          const heads = group.querySelectorAll('.chat-ab-sub-head');
          const head = heads[i];
          if (!head) return null;
          return !!head.nextElementSibling?.classList.contains('chat-ab-sub-details');
        },
        { g, i },
      );
    const subIds = await subHeads();
    report(
      'bubbles: sub-bubble toggle ids are distinct across the two groups',
      subIds.length === 2 &&
        subIds[0].length === 2 &&
        subIds[1].length === 2 &&
        !subIds[0].some((k) => subIds[1].includes(k)),
      JSON.stringify(subIds),
    );
    await page.click(`[data-toggle-id="${subIds[0][0]}"]`);
    await delay(300);
    report(
      'bubbles: opening a sub-bubble in group 1 leaves group 2 sub-bubbles closed',
      (await subOpen(0, 0)) === true && (await subOpen(1, 0)) === false,
      `g1s0=${await subOpen(0, 0)} g2s0=${await subOpen(1, 0)}`,
    );

    emit('session_status', { status: 'running' });
    const T2 = Date.now();
    emit(
      'message',
      asstMsg(
        'asst-y',
        T2,
        [{ tool: { id: 'tc-y1', name: 'read', args: { path: '/tmp/c.ts' } } }],
        'toolUse',
      ),
    );
    await delay(250);
    emit(
      'message',
      asstMsg(
        'asst-z',
        T2 + 200,
        [{ tool: { id: 'tc-z1', name: 'grep', args: { pattern: 'x' } } }],
        'toolUse',
      ),
    );
    await delay(400);
    const mergedIds = await toggleIds();
    const mergedParts = await groupParts();
    report(
      'merge: consecutive tool-only assistant messages still form one group',
      mergedIds.length === 3 &&
        mergedIds[2] === 'work-asst-y' &&
        JSON.stringify(mergedParts) === JSON.stringify(['work-asst-x', 'work-asst-x#1', 'work-asst-y']),
      `ids=${JSON.stringify(mergedIds)} parts=${JSON.stringify(mergedParts)}`,
    );
    emit('message', asstMsg('asst-w', T2 + 1000, [{ text: 'Wrapped up.' }]));
    emit('session_status', { status: 'idle' });
    emit('refresh', {});
    await delay(700);
    const settledIds = await toggleIds();
    report(
      'ids: group ids survive the turn-end replay unchanged',
      JSON.stringify(settledIds) === JSON.stringify(['work-asst-x', 'work-asst-x#1', 'work-asst-y']),
      JSON.stringify(settledIds),
    );
    report('no page errors during the whole run', pageErrors.length === 0, pageErrors.join(' | '));
  } catch (e) {
    report('suite completed', false, e.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await cleanupAndWait();
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  }
  process.exit(isFailed() ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
