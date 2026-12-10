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
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-race-'));
const SESSIONS_ROOT = path.join(RUN_ROOT, 'sessions');
const STUB_STATE_DIR = path.join(RUN_ROOT, 'stub-state');
const BACKEND_LOG = '/tmp/transcript-race-backend.log';
const VITE_LOG = '/tmp/transcript-race-vite.log';
const STAMP = `transcript-race-suite-${Date.now()}`;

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

function turnLines(id, prev, role, text, stop) {
  return [
    JSON.stringify({
      type: 'message',
      id: `${id}-${role}`,
      parentId: prev,
      timestamp: new Date().toISOString(),
      message: {
        role,
        content: [{ type: 'text', text }],
        timestamp: Date.now(),
        ...(stop ? { stopReason: 'stop' } : {}),
      },
    }),
  ];
}

function writeSessionFile(name, turns) {
  const dir = path.join(SESSIONS_ROOT, '--workspace-sf--');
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
  ];
  let prev = id;
  for (const t of turns) {
    lines.push(...turnLines(`${name}-u${t.n}`, prev, 'user', t.user, false));
    prev = `${name}-u${t.n}`;
    lines.push(...turnLines(`${name}-a${t.n}`, prev, 'assistant', t.assistant, true));
    prev = `${name}-a${t.n}`;
  }
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function appendTurn(name, file, n, userText, assistantText) {
  const content = fs.readFileSync(file, 'utf8');
  const lines = content.trimEnd().split('\n');
  let prev = idOfLastMessage(lines);
  lines.push(...turnLines(`${name}-u${n}`, prev, 'user', userText, false));
  prev = `${name}-u${n}`;
  lines.push(...turnLines(`${name}-a${n}`, prev, 'assistant', assistantText, true));
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
}

function idOfLastMessage(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const j = JSON.parse(lines[i]);
      if (j.type === 'message' && j.id) return j.id;
    } catch {}
  }
  throw new Error('no message entry found');
}

function sseClient(port) {
  const c = { buf: '', events: [], closed: false, clientId: null };
  c.req = http.get({ host: '127.0.0.1', port, path: '/api/events' }, (res) => {
    res.on('data', (chunk) => {
      c.buf += chunk;
      for (;;) {
        const idx = c.buf.indexOf('\n\n');
        if (idx < 0) break;
        const block = c.buf.slice(0, idx);
        c.buf = c.buf.slice(idx + 2);
        const ready = block.match(/^event: ready\ndata: (\{.*\})$/);
        if (ready && !c.clientId) {
          try {
            c.clientId = JSON.parse(ready[1]).clientId ?? null;
          } catch {}
        }
        for (const line of block.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          try {
            c.events.push(JSON.parse(line.slice(6)));
          } catch {}
        }
      }
    });
    res.on('end', () => (c.closed = true));
    res.on('error', () => (c.closed = true));
  });
  c.destroy = () => {
    try {
      c.req.destroy();
    } catch {}
  };
  return c;
}

async function waitReady(c, tries = 50) {
  for (let i = 0; i < tries; i++) {
    if (c.clientId) return;
    await delay(200);
  }
  throw new Error('sse client never got ready');
}

async function waitFor(c, predicate, label, timeoutMs = 15000, startIdx = 0) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = c.events.slice(startIdx).find(predicate);
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(100);
  }
}

function messagesPayload(file, cwd, messages) {
  return {
    file,
    id: 'race-suite-session',
    name: null,
    cwd,
    created: Date.now() - 60_000,
    modified: Date.now(),
    messageCount: messages.length,
    userMessages: messages.filter((m) => m.role === 'user').length,
    assistantMessages: messages.filter((m) => m.role === 'assistant').length,
    toolCalls: 0,
    toolResults: 0,
    firstMessage: messages[0]?.text ?? '',
    preview: messages[messages.length - 1]?.text ?? '',
    model: 'stub-model',
    tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, prompt: 150, total: 150 },
    cost: 0,
    costBreakdown: [],
    cacheWaste: { missedCost: 0, missedTokens: 0, missCount: 0 },
    running: false,
    state: 'open',
    stateError: '',
    context: { tokens: null, window: 200000, percent: null },
    messages,
    oldestId: messages[0]?.id ?? null,
    hasMore: false,
  };
}

(async () => {
  assertMemoryHeadroom({ label: 'transcript-race' });
  sweepStaleStackProcesses(STAMP, { label: 'transcript-race' });
  const { report, isFailed } = makeReporter();
  const procs = [];
  const browserRef = { current: null };
  installStackCleanup({ procs, stamp: STAMP, browserRef, label: 'transcript-race' });
  let browser;
  try {
    fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
    fs.mkdirSync(STUB_STATE_DIR, { recursive: true });
    const sessionFile = writeSessionFile('race-probe', [
      { n: 0, user: 'race probe q0', assistant: 'race probe a0 reply' },
    ]);
    const encFile = encodeURIComponent(sessionFile);

    const backendPort = await freePort();
    const vitePort = await freePort();
    console.log(`stack: backend :${backendPort} vite :${vitePort} root ${RUN_ROOT}`);

    procs.push(
      spawnStackProc(
        spawn,
        STAMP,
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
            PI_STUDIO_PORT: String(backendPort),
            PI_STUDIO_HOST: '127.0.0.1',
            ...xdgIsolationEnv(RUN_ROOT),
            PI_STUDIO_DB_PATH: path.join(RUN_ROOT, 'studio.db'),
            PI_STUDIO_SPILL_PATH: path.join(RUN_ROOT, 'spill.json'),
            PI_STUDIO_DRAIN_MS: '3000',
            PI_SDK_DIR: STUB_SDK,
            STUB_STATE_DIR,
          },
          stdio: ['ignore', fs.openSync(BACKEND_LOG, 'a'), fs.openSync(BACKEND_LOG, 'a')],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${backendPort}/api/health`, 'backend');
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
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    await page.addInitScript(
      ([enc, label]) => {
        const tabId = 'chat-race-tab';
        const snap = {
          version: 1,
          rootDir: null,
          roots: [{ ratio: 1, node: { kind: 'tile', id: 'tile-race', tabs: [tabId], activeId: tabId } }],
          focusedTileId: 'tile-race',
          defs: {
            [tabId]: {
              id: tabId,
              label,
              icon: 'message',
              closeable: true,
              content: 'chat-window',
              props: { sessionId: enc },
            },
          },
        };
        localStorage.setItem('sf.workspace.layout', JSON.stringify(snap));
      },
      [encFile, 'race probe'],
    );

    const fetchGate = { hits: 0, hold: null, release: null };
    fetchGate.hold = new Promise((resolve) => {
      fetchGate.release = resolve;
    });
    await page.route('**/api/sessions/messages*', async (route) => {
      fetchGate.hits += 1;
      await fetchGate.hold;
      const payload = messagesPayload(sessionFile, RUN_ROOT, [
        { id: 'race-m0', role: 'user', text: 'race probe q0', ts: Date.now() - 60_000 },
        { id: 'race-m1', role: 'assistant', text: 'race probe a0 reply', ts: Date.now() - 59_000 },
        { id: 'race-m2', role: 'user', text: 'race probe q1', ts: Date.now() - 58_000 },
        { id: 'race-m3', role: 'assistant', text: 'race probe a1 reply', ts: Date.now() - 57_000 },
      ]);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
    });

    const sse = sseClient(backendPort);
    await waitReady(sse);

    await page.goto(`http://127.0.0.1:${vitePort}/`, { waitUntil: 'domcontentloaded' });

    for (let i = 0; i < 60 && fetchGate.hits === 0; i++) await delay(250);
    report('restored chat tab fetches its transcript once', fetchGate.hits === 1, `hits=${fetchGate.hits}`);
    if (fetchGate.hits !== 1) throw new Error('transcript fetch never fired');

    appendTurn('race-probe', sessionFile, 1, 'race probe q1', 'race probe a1 reply');
    const upsert = await waitFor(
      sse,
      (ev) => ev.type === 'session_upsert' && ev.session?.file === sessionFile,
      'session_upsert after append',
      15000,
      sse.events.length,
    );
    report(
      'append emits a signature-changing session_upsert',
      (upsert.session?.messageCount ?? 0) >= 4,
      `messageCount=${upsert.session?.messageCount}`,
    );

    await delay(500);
    fetchGate.release?.();

    let rendered = false;
    let stuckEmpty = '';
    for (let i = 0; i < 24; i++) {
      const st = await page.evaluate(() => ({
        empty: document.querySelector('.chat-empty')?.textContent?.trim() ?? null,
        body: document.querySelector('.chat-messages')?.textContent ?? '',
      }));
      if (st.body.includes('race probe q0') && st.body.includes('race probe a1 reply')) {
        rendered = true;
        break;
      }
      stuckEmpty = st.empty ?? '';
      await delay(250);
    }
    report(
      'transcript renders after the response lands on a merged session',
      rendered,
      rendered ? '' : `empty=${JSON.stringify(stuckEmpty)}`,
    );

    report('no page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

    sse.destroy();
  } catch (e) {
    report('suite completed', false, String(e));
  } finally {
    if (browser) await browser.close().catch(() => {});
  }

  const failed = isFailed();
  console.log(failed ? 'SUITE FAILED' : 'SUITE PASSED');
  process.exit(failed ? 1 : 0);
})();
