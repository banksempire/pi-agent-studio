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
  xdgIsolationEnv,
} = require('./lib/suite-stack.cjs');

const SUITE_STAMP = 'check-send-stop:stack';
const STACK_EXIT_BOUND_MS = 8000;

const PRODUCT_ROOT = path.join(__dirname, '..');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'send-stop-'));
const SESSIONS_ROOT = path.join(RUN_ROOT, 'sessions');
const STATES_PATH = path.join(RUN_ROOT, 'states.json');
const ABORT_LOG = path.join(RUN_ROOT, 'aborts.jsonl');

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

function waitProcsExited(procs, ms) {
  return Promise.all(
    procs
      .filter((p) => p?.pid)
      .map(
        (p) =>
          new Promise((resolve) => {
            if (p.exitCode !== null || p.signalCode !== null) {
              resolve({ pid: p.pid, exited: true });
              return;
            }
            let limit = null;
            const onExit = () => finish(true);
            const finish = (exited) => {
              if (limit) clearTimeout(limit);
              p.removeListener('exit', onExit);
              resolve({ pid: p.pid, exited });
            };
            limit = setTimeout(() => finish(false), ms);
            p.once('exit', onExit);
          }),
      ),
  );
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
  const dir = path.join(SESSIONS_ROOT, '--tmp-send-stop--');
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
        content: [{ type: 'text', text: `${name} a0` }],
        timestamp: Date.now(),
        stopReason: 'stop',
      },
    }),
  ];
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  return file;
}

function isInducedAbortResourceLine(m) {
  if (!m.text().startsWith('Failed to load resource: the server responded with a status of 500'))
    return false;
  return (m.location()?.url ?? '').includes('/api/abort');
}

(async () => {
  const { report, isFailed } = makeReporter();
  const procs = [];
  const browserRef = { current: null };
  const cleanup = installStackCleanup({ procs, stamp: SUITE_STAMP, browserRef, label: 'send-stop' });
  let browser;
  try {
    assertMemoryHeadroom({ label: 'send-stop' });
    sweepStaleStackProcesses(SUITE_STAMP, { label: 'send-stop' });
    const backendPort = await freePort();
    const vitePort = await freePort();
    console.log(`stack: backend :${backendPort} vite :${vitePort}`);
    const stub = writeStubClient(RUN_ROOT);
    const F = writeSessionFile('send-stop-check');
    fs.rmSync(ABORT_LOG, { force: true });

    procs.push(
      spawnStackProc(
        spawn,
        SUITE_STAMP,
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
          detached: true,
          cwd: PRODUCT_ROOT,
          env: {
            ...process.env,
            PI_STUDIO_PORT: String(backendPort),
            PI_STUDIO_CLIENT_MODULE: stub.stubPath,
            STUB_CONTROL_FILE: stub.controlPath,
            STUB_ABORT_LOG: ABORT_LOG,
            ...xdgIsolationEnv(RUN_ROOT),
          },
          stdio: [
            'ignore',
            fs.openSync('/tmp/send-stop-backend.log', 'a'),
            fs.openSync('/tmp/send-stop-backend.log', 'a'),
          ],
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
        ],
        {
          detached: true,
          cwd: PRODUCT_ROOT,
          env: { ...process.env, PI_API_PROXY: `http://127.0.0.1:${backendPort}` },
          stdio: [
            'ignore',
            fs.openSync('/tmp/send-stop-vite.log', 'a'),
            fs.openSync('/tmp/send-stop-vite.log', 'a'),
          ],
        },
      ),
    );
    await waitHttp(`http://127.0.0.1:${vitePort}/`, 'vite');

    browser = await chromium.launch();
    browserRef.current = browser;
    const errors = [];

    for (const vp of [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'mobile', width: 390, height: 844 },
    ]) {
      const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
      page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
      page.on('console', (m) => {
        if (m.type() !== 'error') return;
        if (isInducedAbortResourceLine(m)) return;
        errors.push(`console: ${m.text()}`);
      });
      await page.goto(`http://127.0.0.1:${vitePort}/`, { waitUntil: 'domcontentloaded' });
      let itemSel = '.sf-pl-item:has-text("send-stop-check")';
      if (vp.width < 500) {
        await page.waitForSelector('.sf-root--mobile', { timeout: 60000 });
        await page.locator('.sf-docker-app[title="Chat"]').click();
        itemSel = '[data-sub-body="history"] .sf-pl-item:has-text("send-stop-check")';
      }
      await page.waitForSelector(itemSel, { timeout: 60000 });
      await delay(2000);
      await page.locator(itemSel).first().click({ force: true });
      await page.waitForSelector('.chat-window', { timeout: 20000 });
      await delay(1500);

      const stopBtn = page.locator('.chat-send-btn--stop');
      const sendBtn = page.locator('.chat-send-btn:not(.chat-send-btn--stop)');
      const tag = `[${vp.name}]`;

      const btnRect = () =>
        page.evaluate(() => {
          const el = document.querySelector('.chat-send-btn');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { w: +r.width.toFixed(1), h: +r.height.toFixed(1) };
        });

      const t1 = await (async () => {
        const idleEmptyDisabled = await sendBtn.isDisabled();
        return { ok: idleEmptyDisabled, why: `idle-empty-send-disabled:${idleEmptyDisabled}` };
      })();
      report(`${tag} idle + empty input → Send disabled, no Stop`, t1.ok, t1.why);
      const sendRect = await btnRect();

      const t2 = await (async () => {
        stub.emit('session_status', F, { status: 'running' });
        for (let i = 0; i < 40; i++) {
          if ((await stopBtn.count()) === 1) break;
          await delay(250);
        }
        const visible = (await stopBtn.count()) === 1;
        const label = visible ? ((await stopBtn.textContent()) || '').trim() : '';
        const enabled = visible ? !(await stopBtn.isDisabled()) : false;
        const sendGone = (await sendBtn.count()) === 0;
        return {
          ok: visible && /Stop/.test(label) && enabled && sendGone,
          why: `visible:${visible} label:"${label}" enabled:${enabled} send-hidden:${sendGone}`,
        };
      })();
      report(`${tag} running + empty input → Send becomes enabled Stop`, t2.ok, t2.why);

      const t3 = await (async () => {
        const stopRect = await btnRect();
        const same = !!stopRect && !!sendRect && stopRect.w === sendRect.w && stopRect.h === sendRect.h;
        return { ok: same, why: `send:${JSON.stringify(sendRect)} stop:${JSON.stringify(stopRect)}` };
      })();
      report(`${tag} Stop button is exactly the same size as Send`, t3.ok, t3.why);

      const t4 = await (async () => {
        await page.locator('.chat-input').fill('queued message while running');
        await delay(400);
        const stopGone = (await stopBtn.count()) === 0;
        const queueBtn = page.locator('.chat-send-btn--queue');
        const queueShown = (await queueBtn.count()) === 1;
        const label = queueShown ? ((await queueBtn.textContent()) || '').trim() : '';
        const enabled = queueShown ? !(await queueBtn.isDisabled()) : false;
        return {
          ok: stopGone && queueShown && /Queue/.test(label) && enabled,
          why: `stop-hidden:${stopGone} queue-shown:${queueShown} label:"${label}" enabled:${enabled}`,
        };
      })();
      report(`${tag} running + typed text → Send becomes Queue`, t4.ok, t4.why);

      const t5b = await (async () => {
        await page.locator('.chat-input').fill('');
        for (let i = 0; i < 40; i++) {
          if ((await stopBtn.count()) === 1) break;
          await delay(250);
        }
        const back = (await stopBtn.count()) === 1;
        if (!back) return { ok: false, why: 'stop did not come back after clearing input' };
        await page.route('**/api/abort', (route) =>
          route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'abort probe failure' }),
          }),
        );
        await stopBtn.click({ force: true });
        let bannerText = '';
        try {
          const banner = page.locator('.chat-banner--error', { hasText: 'abort probe failure' });
          await banner.waitFor({ timeout: 5000 });
          bannerText = (await banner.textContent()) ?? '';
        } catch {}
        await page.unroute('**/api/abort');
        return { ok: bannerText.includes('abort probe failure'), why: `banner="${bannerText.trim()}"` };
      })();
      report(`${tag} a failed Stop surfaces the server error in the chat error banner`, t5b.ok, t5b.why);

      const t5 = await (async () => {
        await page.locator('.chat-input').fill('');
        for (let i = 0; i < 40; i++) {
          if ((await stopBtn.count()) === 1) break;
          await delay(250);
        }
        const back = (await stopBtn.count()) === 1;
        if (!back) return { ok: false, why: 'stop did not come back after clearing input' };
        await stopBtn.click({ force: true });
        let logged = null;
        for (let i = 0; i < 40; i++) {
          try {
            const lines = fs.readFileSync(ABORT_LOG, 'utf8').split('\n').filter(Boolean);
            logged = lines.map((l) => JSON.parse(l)).find((e) => e.agentId === F);
          } catch {}
          if (logged) break;
          await delay(250);
        }
        return { ok: !!logged, why: `abort-logged:${!!logged}` };
      })();
      report(`${tag} clicking Stop interrupts generation (abort reaches agent)`, t5.ok, t5.why);

      const t6 = await (async () => {
        stub.emit('session_status', F, { status: 'idle' });
        for (let i = 0; i < 40; i++) {
          if ((await stopBtn.count()) === 0) break;
          await delay(250);
        }
        const stopGone = (await stopBtn.count()) === 0;
        const sendBack = (await sendBtn.count()) === 1 && (await sendBtn.isDisabled());
        return { ok: stopGone && sendBack, why: `stop-gone:${stopGone} send-disabled-again:${sendBack}` };
      })();
      report(`${tag} back to idle → Stop reverts to disabled Send`, t6.ok, t6.why);

      await page.close();
    }

    report('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  } catch (e) {
    report('suite crashed', false, e.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
    cleanup();
    const exits = await waitProcsExited(procs, STACK_EXIT_BOUND_MS);
    const swept = sweepStaleStackProcesses(SUITE_STAMP, { label: 'send-stop' });
    const allExited = exits.every((e) => e.exited);
    report(
      "the suite's own stack is gone at exit (both processes exited, nothing stamped left to sweep)",
      allExited && swept === 0,
      `exited:[${exits.map((e) => `${e.pid}:${e.exited ? 'yes' : 'timeout'}`).join(', ')}] swept:${swept}`,
    );
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  }
  process.exit(isFailed() ? 1 : 0);
})();
