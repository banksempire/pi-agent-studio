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
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-check-'));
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
  const id = '019f-flash-check-session';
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
      message: { role: 'user', content: [{ type: 'text', text: 'fix the flash' }], timestamp: base + 1000 },
    }),
  ];
  const fn = path.join(dir, '2026-08-10T00-00-00-050Z_flash-check.jsonl');
  fs.writeFileSync(fn, `${lines.join('\n')}\n`);
  return fn;
}

function asstMsg(id, ts, opts) {
  const blocks = [];
  const thinkings = [];
  const toolCalls = [];
  if (opts.think !== undefined) {
    thinkings.push(opts.think);
    blocks.push({ t: 'think', i: thinkings.length - 1 });
  }
  if (opts.tool) {
    toolCalls.push({
      id: opts.tool.id,
      name: opts.tool.name,
      args: JSON.stringify(opts.tool.args ?? {}, null, 1),
      result: opts.tool.result,
      isError: opts.tool.isError,
    });
    blocks.push({ t: 'tool', i: toolCalls.length - 1 });
  }
  if (opts.text) blocks.push({ t: 'text', text: opts.text });
  return {
    id,
    role: 'assistant',
    text: opts.text ?? '',
    ts,
    model: 'glm-5.3',
    provider: 'zai-coding-cn',
    stopReason: opts.stop ?? 'toolUse',
    thinking: thinkings.join('\n') || undefined,
    thinkings: thinkings.length ? thinkings : undefined,
    toolCalls: toolCalls.length ? toolCalls : undefined,
    blocks,
  };
}

(async () => {
  const { report, isFailed } = makeReporter();
  assertMemoryHeadroom({ label: 'check-flash' });
  sweepStaleStackProcesses('check-flash:stack', { label: 'check-flash' });
  const procs = [];
  const browserRef = { current: null };
  const { cleanupAndWait } = installStackCleanup({
    procs,
    stamp: 'check-flash:stack',
    browserRef,
    label: 'check-flash',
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
        'check-flash:stack',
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
            fs.openSync('/tmp/check-flash-backend.log', 'a'),
            fs.openSync('/tmp/check-flash-backend.log', 'a'),
          ],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${backendPort}/api/health`, 'backend');
    procs.push(
      spawnStackProc(
        spawn,
        'check-flash:stack',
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
            fs.openSync('/tmp/check-flash-vite.log', 'a'),
            fs.openSync('/tmp/check-flash-vite.log', 'a'),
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

    await page.evaluate(() => {
      window.__flashes = [];
      new MutationObserver((muts) => {
        for (const m of muts) {
          const el = m.target;
          if (!(el instanceof Element)) continue;
          const had = (m.oldValue || '').split(/\s+/);
          const nowCls = String(el.getAttribute('class') ?? '').split(/\s+/);
          for (const cls of ['chat-work--flash-ok', 'chat-work--flash-fail']) {
            if (!had.includes(cls) && nowCls.includes(cls)) {
              window.__flashes.push({
                cls,
                part: el.closest('.chat-agent-part')?.getAttribute('data-part-id') ?? '',
                t: Date.now(),
              });
            }
          }
        }
      }).observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ['class'],
        attributeOldValue: true,
        childList: true,
      });
    });
    const flashes = () => page.evaluate(() => window.__flashes);
    const countCls = (cls, partPrefix) =>
      page.evaluate(
        ({ cls, partPrefix }) =>
          window.__flashes.filter((f) => f.cls === cls && f.part.startsWith(partPrefix)).length,
        { cls, partPrefix },
      );
    report('open: seeded transcript renders without any flash', (await flashes()).length === 0);

    const emit = (type, payload) => stub.emit(type, file, payload);
    const T0 = Date.now();

    emit('session_status', { status: 'running' });
    emit('message', asstMsg('asst-a1', T0, { think: 'I will edit the config now.' }));
    await delay(250);
    emit(
      'message',
      asstMsg('asst-a1', T0 + 200, {
        think: 'I will edit the config now. Let me apply the patch.',
        tool: { id: 'tc-a1', name: 'edit', args: { path: '/tmp/x.conf' } },
      }),
    );
    await delay(250);
    await page.click('[data-toggle-id="work-asst-a1"]');
    await page.click('[data-toggle-id="work-asst-a1:1"]');
    emit('tool_start', { toolCallId: 'tc-a1', toolName: 'edit', args: { path: '/tmp/x.conf' } });
    await delay(150);
    emit('tool_partial', { toolCallId: 'tc-a1', text: '*** Begin Patch\n--- x.conf' });
    await delay(200);
    emit('tool_result', { toolCallId: 'tc-a1', text: 'Edited 1 file', isError: false });
    await delay(300);
    emit(
      'message',
      asstMsg('asst-a1', T0 + 200, {
        think: 'I will edit the config now. Let me apply the patch.',
        tool: { id: 'tc-a1', name: 'edit', args: { path: '/tmp/x.conf' } },
      }),
    );
    await delay(180);
    const resultStillThere = await page.evaluate(() => {
      const part = document.querySelector('[data-part-id="work-asst-a1"]');
      return !!part && !!part.querySelector('.chat-ab-result');
    });
    report(
      'store: turn-end replay keeps the finished tool result (no wipe back to pending)',
      resultStillThere,
    );
    emit('tool_result', { toolCallId: 'tc-a1', text: 'Edited 1 file', isError: false });
    await delay(350);
    const midRunFlashes1 = await flashes();
    report(
      'no flash while the group is still working (edit done, agent mid-run)',
      midRunFlashes1.length === 0,
      JSON.stringify(midRunFlashes1),
    );
    const dotsLive = await page.evaluate(() => {
      const part = document.querySelector('[data-part-id="work-asst-a1"]');
      return !!part && !!part.querySelector('.chat-ab-dots');
    });
    report('group stays wip through the mid-run gap (live header, not done label)', dotsLive);

    emit('message', asstMsg('asst-a2', T0 + 2000, { think: 'Now write the second file.' }));
    await delay(250);
    emit(
      'message',
      asstMsg('asst-a2', T0 + 2100, {
        think: 'Now write the second file. Creating it.',
        tool: { id: 'tc-a2', name: 'write', args: { path: '/tmp/y.conf' } },
      }),
    );
    await delay(250);
    emit('tool_result', { toolCallId: 'tc-a2', text: 'Wrote 1 file', isError: false });
    await delay(250);
    emit(
      'message',
      asstMsg('asst-a2', T0 + 2100, {
        think: 'Now write the second file. Creating it.',
        tool: { id: 'tc-a2', name: 'write', args: { path: '/tmp/y.conf' } },
      }),
    );
    emit('tool_result', { toolCallId: 'tc-a2', text: 'Wrote 1 file', isError: false });
    await delay(350);
    emit('message', asstMsg('asst-a3', T0 + 3500, { text: 'All done.', stop: 'stop' }));
    emit('session_status', { status: 'idle' });
    emit('refresh', {});
    await delay(700);
    const aOk = await countCls('chat-work--flash-ok', 'work-asst-a1');
    const aFail = await countCls('chat-work--flash-fail', 'work-asst-a1');
    const aTotal = (await flashes()).length;
    report(
      'completion: exactly one green flash for the finished work group',
      aOk === 1 && aFail === 0 && aTotal === 1,
      `ok=${aOk} fail=${aFail} total=${aTotal} all=${JSON.stringify(await flashes())}`,
    );
    await delay(1300);
    const flashCleared = await page.evaluate(
      () =>
        !document.querySelector('.chat-work--flash-ok') && !document.querySelector('.chat-work--flash-fail'),
    );
    report('completion: the flash class is removed after its window', flashCleared);

    emit('session_status', { status: 'running' });
    const T3 = Date.now();
    emit('message', asstMsg('asst-b1', T3, { think: 'Trying the protected file.' }));
    await delay(250);
    emit(
      'message',
      asstMsg('asst-b1', T3 + 200, {
        think: 'Trying the protected file. Reading it.',
        tool: { id: 'tc-b1', name: 'edit', args: { path: '/etc/root.conf' } },
      }),
    );
    await delay(250);
    emit('tool_result', { toolCallId: 'tc-b1', text: 'Permission denied', isError: true });
    await delay(300);
    emit(
      'message',
      asstMsg('asst-b1', T3 + 200, {
        think: 'Trying the protected file. Reading it.',
        tool: { id: 'tc-b1', name: 'edit', args: { path: '/etc/root.conf' } },
      }),
    );
    emit('tool_result', { toolCallId: 'tc-b1', text: 'Permission denied', isError: true });
    await delay(350);
    const bMidRun = await flashes();
    report(
      'failure: no flash while the failed tool is mid-run (agent keeps working)',
      bMidRun.length === 1,
      JSON.stringify(bMidRun),
    );
    emit('message', asstMsg('asst-b2', T3 + 1500, { text: 'That file is protected — sorry.', stop: 'stop' }));
    emit('session_status', { status: 'idle' });
    emit('refresh', {});
    await delay(700);
    const bOk = await countCls('chat-work--flash-ok', 'work-asst-b1');
    const bFail = await countCls('chat-work--flash-fail', 'work-asst-b1');
    report(
      'completion: exactly one red flash for the failed group',
      bOk === 0 && bFail === 1,
      `ok=${bOk} fail=${bFail} all=${JSON.stringify(await flashes())}`,
    );
    await delay(1300);
    const bCleared = await page.evaluate(
      () =>
        !document.querySelector('.chat-work--flash-ok') && !document.querySelector('.chat-work--flash-fail'),
    );
    report('completion: the failure flash is removed after its window', bCleared);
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
