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

function waitHttp(url, label, tries = 60) {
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

const T0 = Date.parse('2026-08-10T09:00:00.000Z');

function seedSession() {
  const dir = path.join(SESSIONS_ROOT, '2026-08-10');
  fs.mkdirSync(dir, { recursive: true });
  const id = '019f8aaa-1111-75c6-af26-f6ec5ae40001';
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id,
      parentId: null,
      timestamp: new Date(T0).toISOString(),
      cwd: '/tmp/flash-check-cwd',
    }),
    JSON.stringify({
      type: 'message',
      id: 'u1',
      parentId: id,
      timestamp: new Date(T0 + 10000).toISOString(),
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'please write the file' }],
        timestamp: T0 + 10000,
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: new Date(T0 + 11000).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Will do, writing it now.' }],
        timestamp: T0 + 11000,
        stopReason: 'stop',
      },
    }),
  ];
  const fn = path.join(dir, '2026-08-10T09-00-00-000Z_flash-check.jsonl');
  fs.writeFileSync(fn, `${lines.join('\n')}\n`);
  return fn;
}

const OBSERVER_JS = `
  window.__flashLog = [];
  window.__moStart = Date.now();
  const target = document.querySelector('.chat-messages');
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type !== 'attributes') continue;
      const el = m.target;
      const old = m.oldValue || '';
      const hasOk = el.classList.contains('chat-work--flash-ok');
      const hadOk = old.includes('chat-work--flash-ok');
      const hasFail = el.classList.contains('chat-work--flash-fail');
      const hadFail = old.includes('chat-work--flash-fail');
      if ((hasOk && !hadOk) || (hasFail && !hadFail)) {
        window.__flashLog.push({
          t: Date.now() - window.__moStart,
          group: el.closest('.chat-agent-part')?.getAttribute('data-part-id') ?? null,
          kind: hasFail ? 'fail' : 'ok',
          head: el.querySelector('.chat-work-head')?.textContent?.trim() ?? '',
        });
      }
    }
  });
  mo.observe(target, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['class'] });
`;

async function groupHeads(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.chat-work')].map((el) => ({
      group: el.closest('.chat-agent-part')?.getAttribute('data-part-id') ?? null,
      head: el.querySelector('.chat-work-head')?.textContent?.trim() ?? '',
    })),
  );
}

(async () => {
  const { report, isFailed } = makeReporter();
  assertMemoryHeadroom({ label: 'check-flash' });
  sweepStaleStackProcesses('check-flash:stack');
  const procs = [];
  const browserRef = { current: null };
  installStackCleanup({ procs, stamp: 'check-flash:stack', browserRef, label: 'check-flash' });
  try {
    const stub = writeStubClient(RUN_ROOT);
    const file = seedSession();
    const backendPort = await freePort();
    const vitePort = await freePort();
    console.log(`stack: backend :${backendPort} vite :${vitePort}`);

    procs.push(
      spawnStackProc(spawn, 'check-flash:stack', 'node', ['src/pi-studio/server/index.mjs'], {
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
          fs.openSync('/tmp/check-flash-backend.log', 'a'),
          fs.openSync('/tmp/check-flash-backend.log', 'a'),
        ],
      }),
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

    const emit = (type, payload) => stub.emit(type, file, payload);

    const browser = await chromium.launch();
    browserRef.current = browser;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    await page.goto(`http://127.0.0.1:${vitePort}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.sf-pl-item', { timeout: 60000, state: 'attached' });
    await page.locator('.sf-pl-item').first().click({ force: true });
    await page.waitForSelector('.chat-messages .chat-group', { timeout: 20000 });
    await delay(800);
    await page.evaluate(OBSERVER_JS);

    const T1 = T0 + 60000;
    const asstId = `asst-${T1}`;
    const asstMsg = (stage) => {
      const blocks = [];
      const toolCalls = [];
      blocks.push({ t: 'think', i: 0 });
      if (stage >= 1) {
        blocks.push({ t: 'tool', i: 0 });
        toolCalls.push({ id: 'call-w1', name: 'write', args: '{ "path": "/tmp/x.txt" }' });
      }
      return {
        id: asstId,
        role: 'assistant',
        text: '',
        ts: T1,
        model: 'glm-5.3',
        provider: 'zai-coding-cn',
        stopReason: 'toolUse',
        blocks,
        thinkings: ['plan the write'],
        toolCalls: toolCalls.length ? toolCalls : undefined,
      };
    };

    emit('session_status', { status: 'running', runningSince: Date.now() });
    await delay(300);
    emit('message', asstMsg(0));
    await delay(500);
    emit('message', asstMsg(1));
    await delay(700);
    emit('tool_start', { toolCallId: 'call-w1', toolName: 'write', args: { path: '/tmp/x.txt' } });
    await delay(500);
    emit('tool_partial', { toolCallId: 'call-w1', text: 'writing...' });
    await delay(500);

    const headsDuringRun = await groupHeads(page);
    const logDuringRun = await page.evaluate(() => window.__flashLog);
    report(
      'bug: no green flash while the tool is still working (thinking done, write running)',
      logDuringRun.length === 0,
      JSON.stringify(logDuringRun),
    );
    report(
      'setup: group shows the running write bubble',
      headsDuringRun.some((h) => h.group === `work-${asstId}` && h.head.startsWith('write')),
      JSON.stringify(headsDuringRun),
    );

    emit('tool_result', { toolCallId: 'call-w1', toolName: 'write', text: 'wrote 1 file', isError: false });
    await delay(900);
    const logAfterResult1 = await page.evaluate(() => window.__flashLog);
    report(
      'exactly one ok flash when the tool call succeeds',
      logAfterResult1.length === 1 &&
        logAfterResult1[0].kind === 'ok' &&
        logAfterResult1[0].group === `work-${asstId}`,
      JSON.stringify(logAfterResult1),
    );

    emit('message', asstMsg(1));
    await delay(900);
    const headsAfterWipe = await groupHeads(page);
    report(
      'store: re-broadcast of a finished assistant message keeps merged tool results (no wipe to pending)',
      headsAfterWipe.some((h) => h.group === `work-${asstId}` && h.head.includes('action')),
      JSON.stringify(headsAfterWipe),
    );
    emit('tool_result', { toolCallId: 'call-w1', toolName: 'write', text: 'wrote 1 file', isError: false });
    await delay(900);
    const headsAfterReplay = await groupHeads(page);
    const logAfterReplay = await page.evaluate(() => window.__flashLog);
    report(
      'replayed group stays done',
      headsAfterReplay.some((h) => h.group === `work-${asstId}` && h.head.includes('action')),
      JSON.stringify(headsAfterReplay),
    );
    report(
      'no extra flash from the turn-end message replay',
      logAfterReplay.length === 1,
      JSON.stringify(logAfterReplay),
    );

    const T2 = T0 + 120000;
    emit('message', {
      id: `asst-${T2}`,
      role: 'assistant',
      text: '',
      ts: T2,
      model: 'glm-5.3',
      provider: 'zai-coding-cn',
      stopReason: 'toolUse',
      blocks: [
        { t: 'think', i: 0 },
        { t: 'tool', i: 0 },
      ],
      thinkings: ['next edit'],
      toolCalls: [{ id: 'call-e2', name: 'edit', args: '{ "path": "/tmp/y.txt" }' }],
    });
    await delay(700);
    const logDuringTurn2 = await page.evaluate(() => window.__flashLog);
    report(
      'second turn streams into the same group without flashing while it works',
      logDuringTurn2.length === 1,
      JSON.stringify(logDuringTurn2),
    );

    emit('tool_result', { toolCallId: 'call-e2', toolName: 'edit', text: 'edited 1 file', isError: false });
    emit('session_status', { status: 'idle' });
    await delay(900);
    const logFinal = await page.evaluate(() => window.__flashLog);
    report(
      'second tool success flashes once more (two flashes total, both ok)',
      logFinal.length === 2 && logFinal.every((f) => f.kind === 'ok'),
      JSON.stringify(logFinal),
    );
    report('no page errors', errors.length === 0, errors.join(' | '));

    await browser.close();
    browserRef.current = null;
  } catch (e) {
    report('suite completed', false, String(e));
  } finally {
    for (const p of procs) {
      try {
        p.kill('SIGTERM');
      } catch {}
    }
  }
  process.exitCode = isFailed() ? 1 : 0;
})();
