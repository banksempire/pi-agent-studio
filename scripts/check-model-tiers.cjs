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
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'model-tiers-check-'));
const SESSIONS_ROOT = path.join(RUN_ROOT, 'sessions');
const TIERS_PATH = path.join(RUN_ROOT, 'model-tiers.json');
const STACK_STAMP = 'check-model-tiers:stack';
const BACKEND_LOG = '/tmp/model-tiers-check-backend.log';
const VITE_LOG = '/tmp/model-tiers-check-vite.log';

const FIELD_KEYS = ['high-model', 'high-thinking', 'mid-model', 'mid-thinking', 'low-model', 'low-thinking'];
const MODEL_FIELDS = ['high-model', 'mid-model', 'low-model'];
const CATALOG_IDS = ['stub/stub-pro', 'stub/stub-mini', 'stub/stub-flash'];

const HIGH_TIER = { model: 'stub/stub-pro', thinking: 'high' };
const MID_TIER = { model: 'stub/stub-flash', thinking: 'low' };
const FRESH_TIERS = { tiers: { high: null, mid: null, low: null } };
const SAVED_TIERS = { tiers: { high: HIGH_TIER, mid: MID_TIER, low: null } };
const CLEARED_TIERS = { tiers: { high: HIGH_TIER, mid: null, low: null } };

fs.mkdirSync(SESSIONS_ROOT, { recursive: true });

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

function killProc(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {}
}

async function waitHttp(url, label, tries = 40) {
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
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
    );
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  return false;
}

(async () => {
  const { report, isFailed } = makeReporter();
  assertMemoryHeadroom({ label: 'check-model-tiers' });
  sweepStaleStackProcesses(STACK_STAMP);
  const procs = [];
  const browserRef = { current: null };
  installStackCleanup({ procs, stamp: STACK_STAMP, browserRef, label: 'check-model-tiers' });
  let browser;
  try {
    const backendPort = await freePort();
    const vitePort = await freePort();
    console.log(`stack: backend :${backendPort} vite :${vitePort}`);

    procs.push(
      spawnStackProc(spawn, STACK_STAMP, 'node', ['src/pi-studio/server/index.mjs'], {
        cwd: PRODUCT_ROOT,
        env: {
          ...process.env,
          PI_STUDIO_PORT: String(backendPort),
          PI_STUDIO_SESSIONS: SESSIONS_ROOT,
          PI_STUDIO_DB_PATH: path.join(RUN_ROOT, 'studio.db'),
          PI_STUDIO_STATES_PATH: path.join(RUN_ROOT, 'states.json'),
          PI_STUDIO_CWD: RUN_ROOT,
          PI_SDK_DIR: STUB_SDK,
          STUB_STATE_DIR: path.join(RUN_ROOT, 'stub-state'),
          PI_STUDIO_MODEL_TIERS_PATH: TIERS_PATH,
        },
        stdio: ['ignore', fs.openSync(BACKEND_LOG, 'a'), fs.openSync(BACKEND_LOG, 'a')],
      }),
    );
    await waitHttp(`http://127.0.0.1:${backendPort}/api/health`, 'backend');

    procs.push(
      spawnStackProc(
        spawn,
        STACK_STAMP,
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
    const errors = [];
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) {
        errors.push(`console: ${m.text()}`);
      }
    });
    const tierPuts = [];
    page.on('request', (req) => {
      let pathname = '';
      try {
        pathname = new URL(req.url()).pathname;
      } catch {}
      if (req.method() === 'PUT' && pathname === '/api/model-tiers') {
        let body = null;
        try {
          body = req.postDataJSON();
        } catch {}
        tierPuts.push(body);
      }
    });

    await page.goto(`http://127.0.0.1:${vitePort}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.sf-docker', { timeout: 60000 });

    const pageGet = () =>
      page.evaluate(async () => {
        const res = await fetch('/api/model-tiers');
        let body = null;
        try {
          body = await res.json();
        } catch {}
        return { status: res.status, body };
      });

    const pagePut = (payload) =>
      page.evaluate(async (body) => {
        const res = await fetch('/api/model-tiers', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        let out = null;
        try {
          out = await res.json();
        } catch {}
        return { status: res.status, body: out };
      }, payload);

    const selectLoc = (tid) =>
      page.locator(`select[data-testid="${tid}"], [data-testid="${tid}"] select`).first();

    const optionsOf = (tid) =>
      page.evaluate((t) => {
        const sel =
          document.querySelector(`select[data-testid="${t}"]`) ??
          document.querySelector(`[data-testid="${t}"] select`);
        if (!sel) return null;
        return [...sel.options].map((o) => ({
          value: o.value,
          text: (o.textContent ?? '').trim(),
          group: (o.closest('optgroup')?.label ?? '').trim(),
        }));
      }, tid);

    const groupsOf = (tid) =>
      page.evaluate((t) => {
        const sel =
          document.querySelector(`select[data-testid="${t}"]`) ??
          document.querySelector(`[data-testid="${t}"] select`);
        if (!sel) return null;
        return {
          groups: [...sel.querySelectorAll('optgroup')].map((g) => (g.label ?? '').trim()),
          options: [...sel.options].map((o) => ({
            value: o.value,
            text: (o.textContent ?? '').trim(),
            group: (o.closest('optgroup')?.label ?? '').trim(),
          })),
        };
      }, tid);

    const pickOption = async (tid, want) => {
      try {
        const value = await selectLoc(tid).evaluate((sel, target) => {
          const norm = (o) => ({
            value: o.value,
            text: (o.textContent ?? '').trim(),
            group: (o.closest('optgroup')?.label ?? '').trim().toLowerCase(),
          });
          const infos = [...sel.options].map(norm);
          const provider = target.includes('/') ? target.split('/')[0] : '';
          const bare = target.includes('/') ? target.split('/').slice(1).join('/') : target;
          const hit =
            infos.find((i) => i.value === target) ??
            infos.find((i) => i.text === target) ??
            (provider ? infos.find((i) => i.value === bare && i.group === provider) : undefined);
          if (hit) return hit.value;
          if (target === '') {
            const blank =
              infos.find((i) => i.value === '') ??
              infos.find((i) => i.text === '' || /^(none|\(none\)|—|-)$/i.test(i.text));
            return blank ? blank.value : null;
          }
          return null;
        }, want);
        if (value === null || value === undefined) return false;
        await selectLoc(tid).selectOption(value);
        return true;
      } catch {
        return false;
      }
    };

    const optionsInclude = async (tid, want, timeoutMs = 4000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() <= end) {
        const opts = await optionsOf(tid);
        if (opts?.some((o) => o.value === want || o.text === want)) return true;
        await delay(150);
      }
      return false;
    };

    const selectedInfo = (tid) =>
      page.evaluate((t) => {
        const sel =
          document.querySelector(`select[data-testid="${t}"]`) ??
          document.querySelector(`[data-testid="${t}"] select`);
        if (!sel) return null;
        const opt = sel.selectedOptions[0] ?? null;
        if (!opt) return null;
        return {
          value: opt.value,
          text: (opt.textContent ?? '').trim(),
          group: (opt.closest('optgroup')?.label ?? '').trim(),
        };
      }, tid);

    const matchesQualified = (info, qualified) => {
      if (!info) return false;
      if (info.value === qualified || info.text === qualified) return true;
      const [provider, bare] = qualified.split('/');
      return info.value === bare && info.group.trim().toLowerCase() === provider;
    };

    const matchesPlain = (info, want) => !!info && (info.value === want || info.text === want);

    const matchesBlank = (info) =>
      !info || info.value === '' || ['none', '(none)', '—', '-'].includes(info.text.toLowerCase());

    const matchesOption = (opts, qualified) => {
      if (!opts) return false;
      const [provider, bare] = qualified.split('/');
      return opts.some(
        (o) =>
          o.value === qualified ||
          o.text === qualified ||
          (o.value === bare && o.group.trim().toLowerCase() === provider),
      );
    };

    const waitFor = async (fn, timeoutMs = 10000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() <= end) {
        if (fn()) return true;
        await delay(150);
      }
      return false;
    };

    const readFileTiers = () => {
      try {
        return JSON.parse(fs.readFileSync(TIERS_PATH, 'utf8'));
      } catch {
        return null;
      }
    };

    const waitFileTiers = async (expected, timeoutMs = 5000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() <= end) {
        const parsed = readFileTiers();
        if (parsed && deepEqual(parsed, expected)) return true;
        await delay(150);
      }
      return false;
    };

    const catalogBtn = (label) => page.locator(`.model-catalog-bar button:text-is("${label}")`).first();
    const dialogBtn = (label) => page.locator(`.sf-dialog button:text-is("${label}")`).first();
    const dialogGone = () =>
      page
        .waitForFunction(() => !document.querySelector('.sf-dialog'), null, { timeout: 10000 })
        .then(() => true)
        .catch(() => false);

    const fresh = await pageGet();
    report(
      'fresh GET /api/model-tiers returns all three tiers null',
      fresh.status === 200 && deepEqual(fresh.body, FRESH_TIERS),
      JSON.stringify(fresh),
    );

    await page.locator('.sf-menu-item', { hasText: 'Chat' }).click();
    await page.locator('.sf-menu-row', { hasText: 'Model Catalog…' }).waitFor({ timeout: 10000 });
    await page.locator('.sf-menu-row', { hasText: 'Model Catalog…' }).click();
    await page.waitForSelector('.model-catalog', { timeout: 20000 });

    const toolbar = await page.evaluate(() => {
      const bar = document.querySelector('.model-catalog-bar');
      if (!bar) return null;
      const btns = [...bar.querySelectorAll('button')];
      const configs = btns.filter((b) => (b.textContent ?? '').trim() === 'Config');
      const refreshes = btns.filter((b) => (b.textContent ?? '').trim() === 'Refresh');
      if (configs.length !== 1 || refreshes.length !== 1) {
        return { present: false, configs: configs.length, refreshes: refreshes.length };
      }
      const config = configs[0];
      const refresh = refreshes[0];
      const order = btns.indexOf(config) < btns.indexOf(refresh);
      const adjacent =
        config.nextElementSibling === refresh || btns.indexOf(refresh) === btns.indexOf(config) + 1;
      const a = config.getBoundingClientRect();
      const b = refresh.getBoundingClientRect();
      const geometry = Math.abs(a.top - b.top) < 2 && a.right <= b.left + 0.5;
      return { present: true, order, adjacent, geometry };
    });
    report(
      "catalog toolbar renders exactly one 'Config' and one 'Refresh' button",
      !!toolbar && toolbar.present,
      JSON.stringify(toolbar),
    );
    report(
      'Config button is the immediate LEFT sibling of Refresh (DOM order first, same row, no gap)',
      !!toolbar && toolbar.present && toolbar.order && toolbar.adjacent && toolbar.geometry,
      JSON.stringify(toolbar),
    );

    await catalogBtn('Config').click();
    await page.waitForSelector('.sf-dialog', { timeout: 10000 });
    const dialogTitle = await page.evaluate(() => {
      const dlg = document.querySelector('.sf-dialog');
      if (!dlg) return '';
      const t = dlg.querySelector('.sf-dialog-title') ?? dlg.querySelector('h1, h2, h3');
      return (t?.textContent ?? '').trim();
    });
    report(
      "Config opens a 'Model Tiers' dialog",
      dialogTitle.includes('Model Tiers'),
      `title="${dialogTitle}"`,
    );

    const fieldPresence = {};
    for (const key of FIELD_KEYS) {
      fieldPresence[key] = await page.evaluate((t) => {
        const el = document.querySelector(`[data-testid="${t}"]`);
        if (!el) return false;
        if (el.tagName === 'SELECT') return true;
        return !!el.querySelector('select');
      }, key);
    }
    report(
      'dialog exposes the six tier fields (high/mid/low × model/thinking data-testids)',
      FIELD_KEYS.every((k) => fieldPresence[k]),
      JSON.stringify(fieldPresence),
    );

    const saveCount = await page.locator('.sf-dialog button:text-is("Save")').count();
    const cancelCount = await page.locator('.sf-dialog button:text-is("Cancel")').count();
    report(
      'dialog has Save and Cancel buttons',
      saveCount >= 1 && cancelCount >= 1,
      `save=${saveCount} cancel=${cancelCount}`,
    );

    const groupChecks = {};
    for (const key of MODEL_FIELDS) {
      const info = await groupsOf(key);
      groupChecks[key] =
        !!info && info.groups.includes('stub') && CATALOG_IDS.every((id) => matchesOption(info.options, id));
    }
    report(
      'model selects group options by provider and list the stub catalog ids',
      MODEL_FIELDS.every((k) => groupChecks[k]),
      JSON.stringify(groupChecks),
    );

    const pickedHighModel = await pickOption('high-model', HIGH_TIER.model);
    const highLadder = await optionsInclude('high-thinking', HIGH_TIER.thinking);
    const pickedHighLevel = highLadder ? await pickOption('high-thinking', HIGH_TIER.thinking) : false;
    report(
      'stub/stub-pro ladder exposes high, picked for the high tier',
      pickedHighModel && highLadder && pickedHighLevel,
      `model=${pickedHighModel} ladder=${highLadder} level=${pickedHighLevel}`,
    );

    const pickedMidModel = await pickOption('mid-model', MID_TIER.model);
    const midLadder = await optionsInclude('mid-thinking', MID_TIER.thinking);
    const pickedMidLevel = midLadder ? await pickOption('mid-thinking', MID_TIER.thinking) : false;
    report(
      'stub/stub-flash ladder exposes low, picked for the mid tier',
      pickedMidModel && midLadder && pickedMidLevel,
      `model=${pickedMidModel} ladder=${midLadder} level=${pickedMidLevel}`,
    );

    const putsBeforeSave = tierPuts.length;
    await dialogBtn('Save').click();
    const putSeen = await waitFor(() => tierPuts.length > putsBeforeSave);
    const putBody = putSeen ? tierPuts[tierPuts.length - 1] : null;
    report(
      'Save PUTs provider-qualified ids and chosen levels (exact full-replace payload)',
      !!putBody && deepEqual(Object.keys(putBody), ['tiers']) && deepEqual(putBody.tiers, SAVED_TIERS.tiers),
      JSON.stringify(tierPuts.slice(putsBeforeSave)),
    );

    report('Save closes the dialog on success', await dialogGone());

    const savedGet = await pageGet();
    report(
      'GET /api/model-tiers reflects the saved tiers',
      savedGet.status === 200 && deepEqual(savedGet.body, SAVED_TIERS),
      JSON.stringify(savedGet),
    );

    const fileSaved = await waitFileTiers(SAVED_TIERS);
    report(
      'tiers file at PI_STUDIO_MODEL_TIERS_PATH matches the exact JSON shape',
      fileSaved,
      fileSaved
        ? ''
        : `file=${fs.existsSync(TIERS_PATH) ? fs.readFileSync(TIERS_PATH, 'utf8').slice(0, 300) : '<missing>'}`,
    );

    await catalogBtn('Config').click();
    await page.waitForSelector('.sf-dialog', { timeout: 10000 });
    const prefill = {};
    prefill['high-model'] = matchesQualified(await selectedInfo('high-model'), HIGH_TIER.model);
    prefill['high-thinking'] = matchesPlain(await selectedInfo('high-thinking'), HIGH_TIER.thinking);
    prefill['mid-model'] = matchesQualified(await selectedInfo('mid-model'), MID_TIER.model);
    prefill['mid-thinking'] = matchesPlain(await selectedInfo('mid-thinking'), MID_TIER.thinking);
    prefill['low-model'] = matchesBlank(await selectedInfo('low-model'));
    report(
      'reopened dialog prefills saved tiers (high=stub/stub-pro+high, mid=stub/stub-flash+low, low empty)',
      Object.values(prefill).every(Boolean),
      JSON.stringify(prefill),
    );

    const clearedField = await pickOption('mid-model', '');
    report('empty model option available to clear a tier', clearedField, `cleared=${clearedField}`);

    const putsBeforeClear = tierPuts.length;
    await dialogBtn('Save').click();
    const clearSeen = await waitFor(() => tierPuts.length > putsBeforeClear);
    const clearBody = clearSeen ? tierPuts[tierPuts.length - 1] : null;
    report(
      'Save after clearing PUTs null for that tier (exact full-replace payload)',
      !!clearBody &&
        deepEqual(Object.keys(clearBody), ['tiers']) &&
        deepEqual(clearBody.tiers, CLEARED_TIERS.tiers),
      JSON.stringify(tierPuts.slice(putsBeforeClear)),
    );

    const clearedGet = await pageGet();
    report(
      'GET reflects the cleared tier',
      clearedGet.status === 200 && deepEqual(clearedGet.body, CLEARED_TIERS),
      JSON.stringify(clearedGet),
    );

    const fileCleared = await waitFileTiers(CLEARED_TIERS);
    report(
      'tiers file reflects the cleared tier',
      fileCleared,
      fileCleared
        ? ''
        : `file=${fs.existsSync(TIERS_PATH) ? fs.readFileSync(TIERS_PATH, 'utf8').slice(0, 300) : '<missing>'}`,
    );

    const invalidCases = [
      {
        name: 'PUT with a bare model id (no provider) is rejected with 400',
        body: { tiers: { high: { model: 'stub-pro', thinking: 'high' }, mid: null, low: null } },
      },
      {
        name: 'PUT with an unknown model is rejected with 400',
        body: { tiers: { high: { model: 'stub/does-not-exist', thinking: 'high' }, mid: null, low: null } },
      },
      {
        name: 'PUT with a thinking level off the model ladder is rejected with 400',
        body: { tiers: { high: { model: 'stub/stub-mini', thinking: 'high' }, mid: null, low: null } },
      },
      {
        name: 'PUT with an extra tier key is rejected with 400',
        body: { tiers: { high: null, mid: null, low: null, ultra: null } },
      },
    ];
    const rawBefore = fs.readFileSync(TIERS_PATH, 'utf8');
    for (const c of invalidCases) {
      const res = await pagePut(c.body);
      report(
        c.name,
        res.status === 400 && typeof res.body?.error === 'string' && res.body.error.length > 0,
        JSON.stringify(res),
      );
    }
    await delay(800);
    report(
      'invalid PUTs leave the tiers file byte-identical',
      fs.readFileSync(TIERS_PATH, 'utf8') === rawBefore,
    );

    await catalogBtn('Config').click();
    await page.waitForSelector('.sf-dialog', { timeout: 10000 });
    await dialogBtn('Cancel').click();
    const cancelClosed = await dialogGone();
    report(
      'Cancel closes the dialog without persisting changes',
      cancelClosed && deepEqual(readFileTiers(), CLEARED_TIERS),
      `closed=${cancelClosed}`,
    );

    report('no console/page errors', errors.length === 0, errors.join(' | ').slice(0, 300));
  } catch (e) {
    console.error('check-model-tiers crashed:', e);
    process.exitCode = 1;
  } finally {
    if (browserRef.current) {
      await Promise.race([browserRef.current.close().catch(() => {}), delay(3000)]);
    }
    for (const p of procs) killProc(p);
    await delay(1500);
    for (const p of procs) {
      try {
        if (p.exitCode === null) p.kill('SIGKILL');
      } catch {}
    }
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  }
  process.exit(isFailed() || process.exitCode === 1 ? 1 : 0);
})();
