const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const http2 = require('node:http2');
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

const SUITE_STAMP = 'chat-idem-check-stack';
const PRODUCT_ROOT = path.join(__dirname, '..');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-idem-'));
const SESSIONS_ROOT = path.join(RUN_ROOT, 'sessions');
const CERT_DIR = path.join(RUN_ROOT, 'cert');
const SDK_STATE_DIR = path.join(RUN_ROOT, 'sdk-state');
const RELEASE = path.join(SDK_STATE_DIR, 'release');
const SDK_PROMPT_LOG = path.join(SDK_STATE_DIR, 'prompts.jsonl');
const BACKEND_LOG = '/tmp/chat-idem-backend.log';
const VITE_LOG = '/tmp/chat-idem-vite.log';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};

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

function withTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms: ${label}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function getJson(port, p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p }, (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(out));
          } catch {
            resolve(null);
          }
        });
      })
      .on('error', reject);
  });
}

function postJson(port, p, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(out) });
          } catch {
            resolve({ status: res.statusCode, body: null });
          }
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

const safePost = (port, p, body, ms, label) =>
  withTimeout(postJson(port, p, body), ms, label).catch((e) => ({
    status: 0,
    body: null,
    error: e.message,
  }));

function readLines(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

const readSdkPrompts = () => readLines(SDK_PROMPT_LOG);
const promptsFor = (file) => readSdkPrompts().filter((p) => p.file === file);

async function waitPromptsFor(file, atLeast, tries = 40) {
  for (let i = 0; i < tries; i++) {
    if (promptsFor(file).length >= atLeast) return promptsFor(file);
    await delay(250);
  }
  return promptsFor(file);
}

async function agentStateOf(port, file) {
  const r = await getJson(port, '/api/agent-states').catch(() => null);
  return (r?.states ?? []).find((s) => s.agentId === file) ?? null;
}

async function waitStatus(port, file, want, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const st = await agentStateOf(port, file);
    if (want === 'running' && st?.status === 'running') return true;
    if (want === 'idle' && st && st.status !== 'running') return true;
    await delay(250);
  }
  return false;
}

async function statusStays(port, file, holdMs) {
  const deadline = Date.now() + holdMs;
  while (Date.now() < deadline) {
    const st = await agentStateOf(port, file);
    if (st && st.status !== 'running') return false;
    await delay(150);
  }
  return true;
}

async function findSessionByFirstMessage(port, text) {
  for (let i = 0; i < 40; i++) {
    const r = await getJson(port, '/api/sessions?limit=50').catch(() => null);
    const hit = (r?.sessions ?? []).find((x) => x.firstMessage.includes(text));
    if (hit) return hit.file;
    await delay(250);
  }
  return null;
}

function makeSession(name) {
  fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
  const file = path.join(SESSIONS_ROOT, `${name}.jsonl`);
  const base = Date.now() - 60_000;
  const lines = [
    JSON.stringify({ type: 'session', id: name, timestamp: new Date(base).toISOString(), cwd: RUN_ROOT }),
    JSON.stringify({
      type: 'message',
      id: `${name}-u0`,
      parentId: null,
      timestamp: new Date(base).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: 'q0' }], timestamp: base },
    }),
    JSON.stringify({
      type: 'message',
      id: `${name}-a0`,
      parentId: `${name}-u0`,
      timestamp: new Date(base).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'a0' }],
        timestamp: base,
        stopReason: 'stop',
      },
    }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function writeCerts() {
  fs.mkdirSync(CERT_DIR, { recursive: true });
  const key = path.join(CERT_DIR, 'key.pem');
  const cert = path.join(CERT_DIR, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-subj',
      '/CN=127.0.0.1',
      '-days',
      '2',
    ],
    { stdio: 'ignore' },
  );
  return { key, cert };
}

function startH2Proxy(proxyPort, vitePort, keyPem, certPem) {
  const hits = [];
  let n = 0;
  let caseMark = 0;
  let holdChatMs = 0;
  let destroyArmedMs = null;
  let destroyFired = true;
  const clientSockets = new Set();
  const server = http2.createSecureServer({ key: keyPem, cert: certPem, allowHTTP1: true });
  server.on('session', (session) => {
    const sock = session.socket;
    if (!sock) return;
    clientSockets.add(sock);
    sock.on('close', () => clientSockets.delete(sock));
  });
  server.on('sessionError', () => {});
  server.on('error', () => {});
  const destroyClientSockets = () => {
    for (const sock of [...clientSockets]) {
      try {
        sock.destroy();
      } catch {}
    }
  };
  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(vitePort, '127.0.0.1', () => {
      const h = req.headers;
      const lines = [
        `GET ${req.url} HTTP/1.1`,
        `Host: 127.0.0.1:${vitePort}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${h['sec-websocket-key'] ?? ''}`,
        `Sec-WebSocket-Version: ${h['sec-websocket-version'] ?? '13'}`,
      ];
      if (h['sec-websocket-extensions'])
        lines.push(`Sec-WebSocket-Extensions: ${h['sec-websocket-extensions']}`);
      if (h['sec-websocket-protocol']) lines.push(`Sec-WebSocket-Protocol: ${h['sec-websocket-protocol']}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  server.on('stream', (stream, headers) => {
    if (headers[':protocol']) {
      stream.close();
      return;
    }
    const method = headers[':method'] ?? 'GET';
    const rawPath = headers[':path'] ?? '/';
    const isChatPost = method === 'POST' && rawPath === '/api/chat';
    const reqChunks = [];
    stream.on('data', (c) => reqChunks.push(c));
    stream.on('error', () => {});
    stream.on('end', () => {
      let reqId = '';
      if (isChatPost) {
        try {
          reqId = String(JSON.parse(Buffer.concat(reqChunks).toString('utf8')).reqId ?? '');
        } catch {}
      }
      const hit = {
        n: ++n,
        method,
        path: rawPath,
        reqId,
        forwardedAt: Date.now(),
        status: null,
        respondedAt: null,
        body: null,
      };
      hits.push(hit);
      if (isChatPost && destroyArmedMs !== null && !destroyFired) {
        destroyFired = true;
        setTimeout(destroyClientSockets, destroyArmedMs).unref();
      }
      const fwdHeaders = {};
      if (headers['content-type']) fwdHeaders['Content-Type'] = headers['content-type'];
      if (reqChunks.length) fwdHeaders['Content-Length'] = Buffer.concat(reqChunks).length;
      const upReq = http.request(
        { host: '127.0.0.1', port: vitePort, path: rawPath, method, headers: fwdHeaders, agent: false },
        (upRes) => {
          hit.status = upRes.statusCode ?? 0;
          const ctype = upRes.headers['content-type'];
          if (isChatPost && holdChatMs > 0) {
            const resChunks = [];
            upRes.on('data', (c) => resChunks.push(c));
            upRes.on('end', () => {
              const resBuf = Buffer.concat(resChunks);
              try {
                hit.body = JSON.parse(resBuf.toString('utf8'));
              } catch {
                hit.body = null;
              }
              hit.respondedAt = Date.now();
              setTimeout(() => {
                try {
                  stream.respond({
                    ':status': hit.status,
                    'content-type': ctype ?? 'application/octet-stream',
                    'content-length': String(resBuf.length),
                  });
                  stream.end(resBuf);
                } catch {}
              }, holdChatMs).unref();
            });
            upRes.on('error', () => {
              try {
                stream.close();
              } catch {}
            });
            return;
          }
          hit.respondedAt = Date.now();
          try {
            stream.respond({ ':status': hit.status, ...(ctype ? { 'content-type': ctype } : {}) });
            if (isChatPost) {
              const resChunks = [];
              upRes.on('data', (c) => resChunks.push(c));
              upRes.on('end', () => {
                const resBuf = Buffer.concat(resChunks);
                try {
                  hit.body = JSON.parse(resBuf.toString('utf8'));
                } catch {
                  hit.body = null;
                }
                try {
                  stream.end(resBuf);
                } catch {}
              });
              upRes.on('error', () => {
                try {
                  stream.close();
                } catch {}
              });
              return;
            }
            upRes.on('data', (c) => {
              try {
                stream.write(c);
              } catch {}
            });
            upRes.on('end', () => {
              try {
                stream.end();
              } catch {}
            });
            upRes.on('error', () => {
              try {
                stream.close();
              } catch {}
            });
          } catch {
            try {
              stream.close();
            } catch {}
          }
        },
      );
      upReq.on('error', () => {
        try {
          stream.respond({ ':status': 502 });
          stream.end();
        } catch {}
      });
      stream.on('close', () => {
        if (!upReq.destroyed) upReq.destroy();
      });
      if (reqChunks.length) upReq.write(Buffer.concat(reqChunks));
      upReq.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(proxyPort, '127.0.0.1', () => {
      resolve({
        port: proxyPort,
        hits: () => hits,
        chatHits: () => hits.filter((h) => h.method === 'POST' && h.path === '/api/chat' && h.n > caseMark),
        begin: ({ holdMs = 0, destroyAfterChatMs = null }) => {
          caseMark = n;
          holdChatMs = holdMs;
          destroyArmedMs = destroyAfterChatMs;
          destroyFired = destroyAfterChatMs === null;
        },
        end: () => {
          holdChatMs = 0;
          destroyArmedMs = null;
          destroyFired = true;
        },
        destroyNow: destroyClientSockets,
        close: () => {
          try {
            server.close();
          } catch {}
        },
      });
    });
  });
}

async function waitHttp(url, label, tries = 90) {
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
      if (code && code < 500) return code;
    } catch {}
  }
  throw new Error(`${label} did not come up`);
}

async function openChatPage(browser, proxyPort, errors) {
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`https://127.0.0.1:${proxyPort}/`, { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 120; i++) {
    if ((await page.locator('.welcome-d-cta').count()) > 0) break;
    const closable = page.locator('.sf-tab-close');
    if ((await closable.count()) > 0) await closable.first().click({ force: true });
    await delay(250);
  }
  await page.waitForSelector('.welcome-d-cta', { timeout: 90000 });
  await page.click('.welcome-d-cta');
  await page.waitForSelector('.chat-window', { timeout: 30000 });
  return page;
}

async function sendViaUi(page, text) {
  await page.locator('.chat-input').fill(text);
  await page.locator('.chat-send-btn:not(.chat-send-btn--stop):not(.chat-send-btn--queue)').click();
}

async function waitForChatHit(proxy, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const hits = proxy.chatHits();
    if (hits.length >= 1) return hits;
    await delay(250);
  }
  return proxy.chatHits();
}

(async () => {
  const procs = [];
  const browserRef = { current: null };
  installStackCleanup({ procs, stamp: SUITE_STAMP, browserRef, label: 'chat-idem' });
  let browser = null;
  let proxy = null;
  try {
    assertMemoryHeadroom({ label: 'chat-idem' });
    sweepStaleStackProcesses(SUITE_STAMP, { label: 'chat-idem' });
    fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
    fs.mkdirSync(SDK_STATE_DIR, { recursive: true });
    fs.rmSync(RELEASE, { force: true });
    const backendPort = await freePort();
    const vitePort = await freePort();
    const proxyPort = await freePort();
    console.log(
      `stack: backend :${backendPort} vite :${vitePort} h2-tls-proxy :${proxyPort} root ${RUN_ROOT}`,
    );

    procs.push(
      spawnStackProc(
        spawn,
        SUITE_STAMP,
        'node',
        ['src/pi-studio/server/index.mjs', '--sessions', SESSIONS_ROOT, '--cwd', RUN_ROOT],
        {
          cwd: PRODUCT_ROOT,
          env: {
            ...process.env,
            PI_STUDIO_PORT: String(backendPort),
            PI_STUDIO_HOST: '127.0.0.1',
            ...xdgIsolationEnv(RUN_ROOT),
            PI_STUDIO_DB_PATH: path.join(RUN_ROOT, 'studio.db'),
            PI_STUDIO_SPILL_PATH: path.join(RUN_ROOT, 'spill.json'),
            PI_SDK_DIR: STUB_SDK,
            STUB_STATE_DIR: SDK_STATE_DIR,
          },
          stdio: ['ignore', fs.openSync(BACKEND_LOG, 'a'), fs.openSync(BACKEND_LOG, 'a')],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${backendPort}/api/health`, 'backend');
    procs.push(
      spawnStackProc(
        spawn,
        SUITE_STAMP,
        'node',
        [
          'node_modules/.bin/vite',
          '--config',
          'vite.config.ts',
          '--host',
          '127.0.0.1',
          '--port',
          String(vitePort),
          '--strictPort',
        ],
        {
          cwd: PRODUCT_ROOT,
          env: { ...process.env, PI_API_PROXY: `http://127.0.0.1:${backendPort}` },
          stdio: ['ignore', fs.openSync(VITE_LOG, 'a'), fs.openSync(VITE_LOG, 'a')],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${vitePort}/`, 'vite');
    const { key, cert } = writeCerts();
    proxy = await startH2Proxy(proxyPort, vitePort, fs.readFileSync(key), fs.readFileSync(cert));

    console.log('phase 1 — POST /api/chat is non-blocking and reqId deduplicates');
    const F1 = makeSession('idem-basic');
    const r1 = await safePost(
      backendPort,
      '/api/chat',
      { file: F1, message: 'first message', reqId: 'req-1' },
      3000,
      'first /api/chat',
    );
    report(
      'hanging run: POST /api/chat answers 200 within 3s (non-blocking)',
      r1.status === 200 && r1.body?.ok === true,
      `status:${r1.status} body:${JSON.stringify(r1.body)} ${r1.error ?? ''}`,
    );
    const p1 = await waitPromptsFor(F1, 1, 20);
    report(
      'the accepted send reaches the stub SDK exactly once',
      p1.length === 1 && p1[0]?.message === 'first message',
      `prompts:${JSON.stringify(promptsFor(F1).map((p) => p.message))}`,
    );
    report(
      'the session transitions to running while the stub hangs',
      await waitStatus(backendPort, F1, 'running', 20),
    );
    const r2 = await safePost(
      backendPort,
      '/api/chat',
      { file: F1, message: 'duplicate retry', reqId: 'req-1' },
      8000,
      'duplicate /api/chat',
    );
    report(
      'same (file, reqId) while running → 200 { ok, deduplicated }',
      r2.status === 200 && r2.body?.ok === true && r2.body?.deduplicated === true,
      `status:${r2.status} body:${JSON.stringify(r2.body)} ${r2.error ?? ''}`,
    );
    await delay(600);
    const dupPrompts = promptsFor(F1);
    const stillRunning = await statusStays(backendPort, F1, 1500);
    report(
      'the duplicate neither aborted run #1 nor delivered a second prompt',
      stillRunning && dupPrompts.length === 1,
      `running:${stillRunning} prompts:${JSON.stringify(dupPrompts.map((p) => p.message))}`,
    );
    fs.writeFileSync(RELEASE, '1');
    await waitStatus(backendPort, F1, 'idle', 40);
    await delay(400);
    report(
      'after release: exactly one delivered prompt for (file, reqId)',
      promptsFor(F1).length === 1,
      `prompts:${JSON.stringify(promptsFor(F1).map((p) => p.message))}`,
    );
    const r3 = await safePost(
      backendPort,
      '/api/chat',
      { file: F1, message: 'replay after completion', reqId: 'req-1' },
      8000,
      'replay within TTL',
    );
    report(
      'the same (file, reqId) re-sent within the TTL is still deduplicated',
      r3.status === 200 &&
        r3.body?.ok === true &&
        r3.body?.deduplicated === true &&
        promptsFor(F1).length === 1,
      `status:${r3.status} body:${JSON.stringify(r3.body)} prompts:${promptsFor(F1).length} ${r3.error ?? ''}`,
    );
    await waitStatus(backendPort, F1, 'idle', 20);
    const r4 = await safePost(
      backendPort,
      '/api/chat',
      { file: F1, message: 'no reqId message' },
      8000,
      'no-reqId send',
    );
    await waitPromptsFor(F1, 2, 20);
    await waitStatus(backendPort, F1, 'idle', 40);
    const r5 = await safePost(
      backendPort,
      '/api/chat',
      { file: F1, message: 'blank reqId message', reqId: '   ' },
      8000,
      'blank-reqId send',
    );
    await waitPromptsFor(F1, 3, 20);
    await waitStatus(backendPort, F1, 'idle', 40);
    const f1Texts = promptsFor(F1).map((p) => p.message);
    report(
      'missing and blank reqId are never deduplicated',
      r4.status === 200 &&
        r4.body?.ok === true &&
        r5.status === 200 &&
        r5.body?.ok === true &&
        f1Texts.length === 3,
      `r4:${r4.status} r5:${r5.status} prompts:${JSON.stringify(f1Texts)}`,
    );

    console.log('phase 2 — a second send defaults to queueing, never interrupting');
    fs.rmSync(RELEASE, { force: true });
    const F2 = makeSession('idem-noabort');
    const b1 = await safePost(
      backendPort,
      '/api/chat',
      { file: F2, message: 'm one', reqId: 'req-a' },
      3000,
      'F2 first send',
    );
    report(
      'run #1 accepted non-blocking on the second session',
      b1.status === 200 && b1.body?.ok === true,
      `status:${b1.status} ${b1.error ?? ''}`,
    );
    await waitPromptsFor(F2, 1, 20);
    report('run #1 is running', await waitStatus(backendPort, F2, 'running', 20));
    const b2 = await safePost(
      backendPort,
      '/api/chat',
      { file: F2, message: 'm two', reqId: 'req-b' },
      3000,
      'F2 different-reqId send',
    );
    report(
      'a different-reqId send without interrupt answers 200 within 3s',
      b2.status === 200 && b2.body?.ok === true && b2.body?.deduplicated === undefined,
      `status:${b2.status} body:${JSON.stringify(b2.body)} ${b2.error ?? ''}`,
    );
    await delay(600);
    const f2Early = promptsFor(F2);
    const f2StillRunning = await statusStays(backendPort, F2, 1200);
    report(
      'run #1 was not aborted: only prompt #1 while the stub still hangs',
      f2StillRunning && f2Early.length === 1,
      `running:${f2StillRunning} prompts:${JSON.stringify(f2Early.map((p) => p.message))}`,
    );
    const b3 = await safePost(
      backendPort,
      '/api/chat',
      { file: F2, message: '/wait queued three', reqId: 'req-c' },
      3000,
      'F2 /wait send',
    );
    report(
      '/wait <msg> answers 200 within 3s without interrupting',
      b3.status === 200 && b3.body?.ok === true,
      `status:${b3.status} ${b3.error ?? ''}`,
    );
    await delay(600);
    const f2Held = promptsFor(F2);
    report(
      '/wait queues behind the running turn (still 1 prompt)',
      f2Held.length === 1,
      `prompts:${JSON.stringify(f2Held.map((p) => p.message))}`,
    );
    fs.writeFileSync(RELEASE, '1');
    await waitPromptsFor(F2, 3, 40);
    await waitStatus(backendPort, F2, 'idle', 40);
    const f2Texts = promptsFor(F2).map((p) => p.message);
    report(
      'queued sends deliver in order right after run #1 settles, /wait stripped',
      JSON.stringify(f2Texts) === JSON.stringify(['m one', 'm two', 'queued three']),
      `prompts:${JSON.stringify(f2Texts)}`,
    );
    fs.rmSync(RELEASE, { force: true });
    await safePost(
      backendPort,
      '/api/chat',
      { file: F2, message: 'm four', reqId: 'req-d' },
      3000,
      'F2 interrupt-target send',
    );
    await waitPromptsFor(F2, 4, 20);
    report(
      'run #4 is running for the explicit-interrupt probe',
      await waitStatus(backendPort, F2, 'running', 20),
    );
    const b5 = await safePost(
      backendPort,
      '/api/chat',
      { file: F2, message: 'm five', reqId: 'req-e', interrupt: true },
      5000,
      'F2 explicit-interrupt send',
    );
    await waitPromptsFor(F2, 5, 20);
    const f2AfterInt = promptsFor(F2).map((p) => p.message);
    report(
      'explicit interrupt: true still aborts the run and delivers immediately',
      b5.status === 200 && f2AfterInt.includes('m five'),
      `status:${b5.status} prompts:${JSON.stringify(f2AfterInt)} ${b5.error ?? ''}`,
    );
    fs.writeFileSync(RELEASE, '1');
    await waitStatus(backendPort, F2, 'idle', 40);

    console.log('phase 3 — POST /api/retry is non-blocking and reqId deduplicates');
    fs.rmSync(RELEASE, { force: true });
    const F3 = makeSession('idem-retry');
    const c1 = await safePost(
      backendPort,
      '/api/retry',
      { file: F3, reqId: 'retry-req-1' },
      3000,
      '/api/retry',
    );
    report(
      'retry answers 200 within 3s while the retried run hangs',
      c1.status === 200 && c1.body?.ok === true && c1.body?.deduplicated !== true,
      `status:${c1.status} body:${JSON.stringify(c1.body)} ${c1.error ?? ''}`,
    );
    const f3p = await waitPromptsFor(F3, 1, 20);
    report(
      'the retried run delivers the last user turn once',
      f3p.length === 1 && f3p[0]?.message === 'q0',
      `prompts:${JSON.stringify(promptsFor(F3).map((p) => p.message))}`,
    );
    report('the retried session is running', await waitStatus(backendPort, F3, 'running', 20));
    const c2 = await safePost(
      backendPort,
      '/api/retry',
      { file: F3, reqId: 'retry-req-1' },
      8000,
      'duplicate /api/retry',
    );
    report(
      'same (file, reqId) while running → 200 { ok, deduplicated }, not 409',
      c2.status === 200 && c2.body?.ok === true && c2.body?.deduplicated === true,
      `status:${c2.status} body:${JSON.stringify(c2.body)} ${c2.error ?? ''}`,
    );
    await delay(600);
    report(
      'the duplicate retry delivered no second prompt',
      promptsFor(F3).length === 1,
      `prompts:${JSON.stringify(promptsFor(F3).map((p) => p.message))}`,
    );
    fs.writeFileSync(RELEASE, '1');
    await waitStatus(backendPort, F3, 'idle', 40);

    browser = await chromium.launch();
    browserRef.current = browser;
    const errorsA = [];

    console.log('phase 4 — real Chromium over TLS HTTP/2: a mid-run TLS drop never duplicates the send');
    fs.rmSync(RELEASE, { force: true });
    proxy.begin({ holdMs: 0, destroyAfterChatMs: 900 });
    const pageA = await openChatPage(browser, proxyPort, errorsA);
    const msgA = `h2 case five a ${Date.now()}`;
    await sendViaUi(pageA, msgA);
    const hitsA = await waitForChatHit(proxy, 40);
    report(
      'the UI send reached the backend through the H2 proxy',
      hitsA.length === 1,
      `chat hits:${hitsA.length}`,
    );
    const hitA = hitsA[0];
    let answered = null;
    for (let i = 0; i < 16 && !answered; i++) {
      if (hitA.status !== null) answered = hitA;
      else await delay(250);
    }
    report(
      '/api/chat answered 200 promptly while the stub run still hangs',
      !!answered &&
        answered.status === 200 &&
        answered.body?.ok === true &&
        answered.respondedAt - answered.forwardedAt < 3000,
      `status:${hitA.status} body:${JSON.stringify(hitA.body)} latency:${
        hitA.respondedAt ? hitA.respondedAt - hitA.forwardedAt : 'none'
      }ms`,
    );
    const fileA = await findSessionByFirstMessage(backendPort, msgA);
    report('the realized draft session exists', !!fileA, fileA ?? 'not listed');
    await waitPromptsFor(fileA, 1, 20);
    await delay(1200);
    const hitsAfterDropA = proxy.chatHits();
    report(
      'after the mid-run TLS socket drop the backend saw exactly one /api/chat',
      hitsAfterDropA.length === 1,
      `chat hits:${hitsAfterDropA.length}`,
    );
    const stillA = await statusStays(backendPort, fileA, 1500);
    report(
      'the run was not aborted by the dropped socket (still running)',
      stillA,
      `status:${(await agentStateOf(backendPort, fileA))?.status}`,
    );
    const fAPrompts = promptsFor(fileA);
    report(
      'still exactly one delivered prompt for the dropped-socket send',
      fAPrompts.length === 1 && fAPrompts[0]?.message === msgA,
      `prompts:${JSON.stringify(fAPrompts.map((p) => p.message))}`,
    );
    fs.writeFileSync(RELEASE, '1');
    await waitStatus(backendPort, fileA, 'idle', 40);
    await delay(400);
    report(
      'the single run settles after release with no duplicate deliveries',
      promptsFor(fileA).length === 1,
      `prompts:${promptsFor(fileA).length}`,
    );
    report('no page errors on the dropped-socket page', errorsA.length === 0, errorsA.join(' | '));
    await pageA.close();
    proxy.end();

    console.log('phase 5 — drop-before-headers race: the Chromium H2 retry is deduplicated by reqId');
    fs.rmSync(RELEASE, { force: true });
    proxy.begin({ holdMs: 1200, destroyAfterChatMs: 400 });
    const errorsB = [];
    const pageB = await openChatPage(browser, proxyPort, errorsB);
    const msgB = `h2 case five b ${Date.now()}`;
    await sendViaUi(pageB, msgB);
    const hitsBReady = (h) =>
      h.length >= 2 &&
      h[0].status !== null &&
      h[0].body !== null &&
      h.slice(1).some((x) => x.status !== null && x.body !== null);
    let hitsB = [];
    for (let i = 0; i < 60 && !hitsBReady(hitsB); i++) {
      hitsB = proxy.chatHits();
      if (!hitsBReady(hitsB)) await delay(250);
    }
    report(
      'Chromium re-sent the POST on a fresh H2 connection after the TLS drop',
      hitsB.length >= 2,
      `chat hits:${hitsB.length}`,
    );
    const reqIdsB = [...new Set(hitsB.map((h) => h.reqId))];
    report(
      'every hit carries the identical reqId',
      hitsB.length >= 2 && reqIdsB.length === 1 && !!reqIdsB[0],
      `reqIds:${JSON.stringify(reqIdsB)}`,
    );
    report(
      'the first hit was accepted, not a dedup echo',
      hitsB[0]?.status === 200 && hitsB[0]?.body?.ok === true && hitsB[0]?.body?.deduplicated !== true,
      `body:${JSON.stringify(hitsB[0]?.body)}`,
    );
    report(
      'the retried hit was deduplicated by the backend',
      hitsB.slice(1).some((h) => h.status === 200 && h.body?.deduplicated === true),
      `bodies:${JSON.stringify(hitsB.map((h) => h.body))}`,
    );
    const fileB = await findSessionByFirstMessage(backendPort, msgB);
    report('the second realized draft session exists', !!fileB, fileB ?? 'not listed');
    await waitPromptsFor(fileB, 1, 20);
    await delay(600);
    const fBPrompts = promptsFor(fileB);
    report(
      'the race produced exactly ONE delivered prompt — no abort, no duplicate',
      fBPrompts.length === 1 && fBPrompts[0]?.message === msgB,
      `prompts:${JSON.stringify(fBPrompts.map((p) => p.message))}`,
    );
    const stillB = await statusStays(backendPort, fileB, 1500);
    report(
      'the original run was not aborted by the retry (still running)',
      stillB,
      `status:${(await agentStateOf(backendPort, fileB))?.status}`,
    );
    proxy.end();
    await delay(2200);
    const sawBubbleB = await pageB.evaluate(
      (m) => [...document.querySelectorAll('.chat-group')].some((g) => g.textContent.includes(m)),
      msgB,
    );
    report('the user message stays visible in the UI across the race', sawBubbleB, '');
    fs.writeFileSync(RELEASE, '1');
    await waitStatus(backendPort, fileB, 'idle', 40);
    await delay(400);
    report(
      'exactly one prompt end-to-end after the race settles',
      promptsFor(fileB).length === 1,
      `prompts:${promptsFor(fileB).length}`,
    );
    report('no page errors on the race page', errorsB.length === 0, errorsB.join(' | '));
    await pageB.close();
  } catch (e) {
    report('suite crashed', false, String(e?.message ?? e));
  } finally {
    try {
      fs.writeFileSync(RELEASE, '1');
    } catch {}
    proxy?.close();
    try {
      await browser?.close();
    } catch {}
    for (const p of procs.splice(0).reverse()) {
      try {
        p.kill('SIGKILL');
      } catch {}
    }
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  }

  if (failed) {
    console.log('\nCHAT-IDEMPOTENCY CHECKS FAILED');
    process.exit(1);
  }
  console.log('\nALL CHAT-IDEMPOTENCY CHECKS PASSED');
  process.exit(0);
})().catch((e) => {
  console.error('fatal:', e);
  process.exit(1);
});
