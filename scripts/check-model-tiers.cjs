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
  waitForFunction,
  xdgIsolationEnv,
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
const CATALOG_NAMES = ['Stub Pro', 'Stub Mini', 'Stub Flash'];

const HIGH_TIER = { model: 'stub/stub-pro', thinking: 'high' };
const MID_TIER = { model: 'stub/stub-flash', thinking: 'low' };
const LOW_TIER = { model: 'stub/stub-mini', thinking: 'off' };
const FRESH_TIERS = { tiers: { high: null, mid: null, low: null } };
const SAVED_TIERS = { tiers: { high: HIGH_TIER, mid: MID_TIER, low: LOW_TIER } };
const REFUSED_TIERS = { tiers: { high: HIGH_TIER, mid: null, low: LOW_TIER } };
const MOBILE_TIERS = {
  tiers: { high: HIGH_TIER, mid: MID_TIER, low: { model: 'stub/stub-flash', thinking: 'low' } },
};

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
  const { cleanupAndWait } = installStackCleanup({
    procs,
    stamp: STACK_STAMP,
    browserRef,
    label: 'check-model-tiers',
  });
  let browser;
  try {
    const backendPort = await freePort();
    const vitePort = await freePort();
    console.log(`stack: backend :${backendPort} vite :${vitePort}`);

    procs.push(
      spawnStackProc(
        spawn,
        STACK_STAMP,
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
            ...xdgIsolationEnv(RUN_ROOT),
            PI_STUDIO_DB_PATH: path.join(RUN_ROOT, 'studio.db'),
            PI_SDK_DIR: STUB_SDK,
            STUB_STATE_DIR: path.join(RUN_ROOT, 'stub-state'),
          },
          stdio: ['ignore', fs.openSync(BACKEND_LOG, 'a'), fs.openSync(BACKEND_LOG, 'a')],
        },
      ),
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

    const popSelector = '.sf-select-pop, .sf-select-sheet-body';
    const optionRx = (label) => new RegExp(`^${label.replace(/[.*+?${}()|[\]\\]/g, '\\$&')}$`);

    const triggerBtn = (tid) => page.locator(`button[role="combobox"]#tier-${tid}`);

    const triggerText = async (tid) => ((await triggerBtn(tid).textContent()) ?? '').trim();

    const openPop = async (tid) => {
      await triggerBtn(tid).click();
      const pop = page.locator(popSelector);
      await pop.waitFor({ state: 'visible', timeout: 5000 });
      return pop;
    };

    const shutPop = async (pop) => {
      const popId = (await pop.getAttribute('id')) ?? '';
      const trigger = page.locator(`#${popId.replace(/-listbox$/, '')}`);
      await trigger.click();
      await pop.waitFor({ state: 'detached', timeout: 5000 });
    };

    const popInfo = async (tid) => {
      const pop = await openPop(tid);
      const info = await pop.evaluate((el) => {
        const groups = [];
        const rows = [];
        const rowGroups = [];
        const rowDisabled = [];
        let current = '';
        for (const node of el.querySelectorAll('.sf-select-group, .sf-select-row')) {
          if (node.classList.contains('sf-select-group')) {
            current = (node.textContent || '').trim();
            groups.push(current);
          } else {
            const label = (node.querySelector('.sf-select-row-label') ?? node).textContent || '';
            rows.push(label.trim());
            rowGroups.push(current);
            rowDisabled.push(node.classList.contains('sf-select-row--disabled'));
          }
        }
        return { groups, rows, rowGroups, rowDisabled };
      });
      await shutPop(pop);
      return info;
    };

    const pickOption = async (tid, label) => {
      try {
        const pop = await openPop(tid);
        const row = pop.locator('.sf-select-row', { hasText: optionRx(label) }).first();
        if ((await row.count()) === 0) {
          await shutPop(pop);
          return false;
        }
        await row.click();
        await pop.waitFor({ state: 'detached', timeout: 5000 });
        return true;
      } catch {
        return false;
      }
    };

    const waitFor = async (fn, timeoutMs = 10000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() <= end) {
        if (await fn()) return true;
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

    const catalogBtn = (label) => page.locator(`.model-catalog button:text-is("${label}")`).first();
    const dialogBtn = (label) => page.locator('.sf-dialog-foot button', { hasText: label }).first();
    const dialogGone = () =>
      waitForFunction(page, () => !document.querySelector('.sf-dialog'), null, { timeout: 10000 })
        .then(() => true)
        .catch(() => false);

    const fresh = await pageGet();
    report(
      'fresh GET returns three nulls (nothing auto-filled)',
      fresh.status === 200 && deepEqual(fresh.body, FRESH_TIERS),
      JSON.stringify(fresh),
    );

    await page.locator('.sf-menu-item', { hasText: 'Chat' }).click();
    await page.locator('.sf-menu-row', { hasText: 'Model Catalog…' }).waitFor({ timeout: 10000 });
    await page.locator('.sf-menu-row', { hasText: 'Model Catalog…' }).click();
    await page.waitForSelector('.model-catalog', { timeout: 20000 });

    const toolbar = await page.evaluate(() => {
      const bar = document.querySelector('.model-catalog .sf-tbl-search');
      if (!bar) return null;
      const label = (b) => (b.textContent ?? '').trim();
      const btns = [...bar.querySelectorAll('button')];
      const plus = btns.filter((b) => label(b) === '+');
      const configs = btns.filter((b) => label(b) === 'Config');
      const refreshes = btns.filter((b) => label(b) === 'Refresh');
      const legacy = btns.filter((b) => ['Add', 'All models', 'Available only'].includes(label(b)));
      const lead = bar.querySelector('.sf-tbl-search-side:not(.sf-tbl-search-side--end)');
      const end = bar.querySelector('.sf-tbl-search-side--end');
      const input = bar.querySelector('.sf-tbl-search-input');
      const count = bar.querySelector('[data-testid="model-catalog-count"]');
      const config = configs[0] ?? null;
      const refresh = refreshes[0] ?? null;
      const center = (el) => (el.getBoundingClientRect().top + el.getBoundingClientRect().bottom) / 2;
      const plusInLead = plus.length === 1 && !!lead && lead.contains(plus[0]);
      const plusLeftOfSearch =
        plus.length === 1 &&
        !!input &&
        plus[0].getBoundingClientRect().right <= input.getBoundingClientRect().left + 0.5;
      const plusOnBarRow = plus.length === 1 && !!input && Math.abs(center(plus[0]) - center(input)) < 3;
      const endOwns = !!end && !!config && !!refresh && end.contains(config) && end.contains(refresh);
      const countFirst =
        !!count && !!config && !!(count.compareDocumentPosition(config) & Node.DOCUMENT_POSITION_FOLLOWING);
      const adjacent = !!config && !!refresh && config.nextElementSibling === refresh;
      const a = config?.getBoundingClientRect();
      const b = refresh?.getBoundingClientRect();
      const geometry = !!a && !!b && Math.abs(a.top - b.top) < 2 && a.right <= b.left + 0.5;
      return {
        counts: {
          plus: plus.length,
          configs: configs.length,
          refreshes: refreshes.length,
          legacy: legacy.length,
        },
        plusInLead,
        plusLeftOfSearch,
        plusOnBarRow,
        endOwns,
        countFirst,
        adjacent,
        geometry,
        present: plus.length === 1 && configs.length === 1 && refreshes.length === 1 && legacy.length === 0,
      };
    });
    report(
      "catalog toolbar renders exactly one '+' and one 'Config' and one 'Refresh' — the availability toggle is gone",
      !!toolbar && toolbar.present && toolbar.plusInLead && toolbar.endOwns && toolbar.countFirst,
      JSON.stringify(toolbar),
    );
    report(
      "'+' sits LEFT of the search box on the toolbar row; count → Config → Refresh keep DOM order and adjacency in the end slot (Config the immediate LEFT sibling of Refresh, same row, no gap)",
      !!toolbar && toolbar.plusLeftOfSearch && toolbar.plusOnBarRow && toolbar.adjacent && toolbar.geometry,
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
      "Config opens a 'Model Configs' dialog",
      dialogTitle.includes('Model Configs'),
      `title="${dialogTitle}"`,
    );

    const headings = await page.evaluate(() => {
      const labels = [...document.querySelectorAll('.sf-dialog .sf-subsection-label')].map((el) =>
        (el.textContent ?? '').trim(),
      );
      return {
        section: labels.filter((t) => t === 'Model Tier for Sub-agents').length,
        tiers: labels.filter((t) => t !== 'Model Tier for Sub-agents'),
      };
    });
    report(
      "heading 'Model Tier for Sub-agents' with High/Mid/Low subsections",
      headings.section === 1 && headings.tiers.join(',') === 'High,Mid,Low',
      JSON.stringify(headings),
    );

    const fieldPresence = {};
    for (const key of FIELD_KEYS) {
      fieldPresence[key] = await page.evaluate(
        (t) => !!document.querySelector(`button[role="combobox"]#tier-${t}`),
        key,
      );
    }
    report(
      'dialog exposes the six tier fields (high/mid/low × model/thinking comboboxes)',
      FIELD_KEYS.every((k) => fieldPresence[k]),
      JSON.stringify(fieldPresence),
    );

    const rowLayout = await page.evaluate(() => {
      const a = document.querySelector('button[role="combobox"]#tier-high-model')?.getBoundingClientRect();
      const b = document.querySelector('button[role="combobox"]#tier-high-thinking')?.getBoundingClientRect();
      if (!a || !b) return null;
      return { sameRow: Math.abs(a.top - b.top) < 2, sideBySide: a.right <= b.left + 0.5 };
    });
    report(
      'high tier model and thinking sit on the same row (side by side)',
      !!rowLayout && rowLayout.sameRow && rowLayout.sideBySide,
      JSON.stringify(rowLayout),
    );

    const saveCount = await page.locator('.sf-dialog-foot button', { hasText: 'Save' }).count();
    const cancelCount = await page.locator('.sf-dialog-foot button', { hasText: 'Cancel' }).count();
    report(
      'dialog has Save and Cancel buttons',
      saveCount === 1 && cancelCount === 1,
      `save=${saveCount} cancel=${cancelCount}`,
    );

    const groupChecks = {};
    for (const key of MODEL_FIELDS) {
      const info = await popInfo(key);
      const groupOf = new Map(info.rows.map((r, i) => [r, info.rowGroups[i]]));
      const placeholderAt = info.rows.indexOf('(select a model)');
      groupChecks[key] = {
        groups: info.groups.join(','),
        noInherit: !info.groups.includes('Inherit') && !info.rows.includes('(inherit session)'),
        placeholderPresent: placeholderAt >= 0,
        placeholderDisabled: placeholderAt >= 0 && info.rowDisabled[placeholderAt] === true,
        catalogUnderStub:
          info.groups.includes('stub') && CATALOG_NAMES.every((n) => groupOf.get(n) === 'stub'),
      };
    }
    report(
      'model comboboxes group options by provider (placeholder + stub) and list the stub catalog models',
      MODEL_FIELDS.every((k) => groupChecks[k].catalogUnderStub),
      JSON.stringify(groupChecks),
    );
    report(
      'the dialog has no clear option (no inherit entry) and the placeholder is not selectable',
      MODEL_FIELDS.every((k) => groupChecks[k].noInherit && groupChecks[k].placeholderPresent),
      JSON.stringify(groupChecks),
    );

    const dialogNotice = () =>
      page.evaluate(() => {
        const hint = document.querySelector('.sf-dialog .sf-form-hint:not(.sf-form-hint--error)');
        return hint ? (hint.textContent ?? '').trim() : '';
      });
    const noticeText = await dialogNotice();
    report(
      'the warning names the fix (set Model Configs in the Models panel)',
      noticeText.startsWith('Model Configs incomplete: ') &&
        noticeText.includes("tier 'high' is not set") &&
        noticeText.includes("tier 'mid' is not set") &&
        noticeText.includes("tier 'low' is not set") &&
        noticeText.endsWith('— set Model Configs in the Models panel'),
      noticeText,
    );

    const putsBeforeRefusal = tierPuts.length;
    await dialogBtn('Save').click();
    const refusalSeen = await waitFor(async () => {
      const hint = page.locator('.sf-dialog .sf-form-hint--error');
      if ((await hint.count()) === 0) return false;
      return ((await hint.first().textContent()) || '').trim().includes('tiers.high must be set');
    }, 5000);
    await delay(400);
    const refusalOpen = await page.locator('.sf-dialog').count();
    report(
      'Save with an empty tier is refused locally, no PUT, dialog stays open with the field error',
      refusalSeen && refusalOpen === 1 && tierPuts.length === putsBeforeRefusal,
      `hint=${refusalSeen} open=${refusalOpen} puts=${tierPuts.length - putsBeforeRefusal}`,
    );

    const highInfo = await popInfo('high-model');
    const pickedHighModel = await pickOption('high-model', 'Stub Pro');
    const highLadder = (await popInfo('high-thinking')).rows.includes(HIGH_TIER.thinking);
    const pickedHighLevel = highLadder ? await pickOption('high-thinking', HIGH_TIER.thinking) : false;
    report(
      'Stub Pro ladder exposes high, picked for the high tier',
      highInfo.rows.includes('Stub Pro') && pickedHighModel && highLadder && pickedHighLevel,
      `listed=${highInfo.rows.includes('Stub Pro')} model=${pickedHighModel} ladder=${highLadder} level=${pickedHighLevel}`,
    );

    const pickedMidModel = await pickOption('mid-model', 'Stub Flash');
    const midLadder = (await popInfo('mid-thinking')).rows.includes(MID_TIER.thinking);
    const pickedMidLevel = midLadder ? await pickOption('mid-thinking', MID_TIER.thinking) : false;
    report(
      'Stub Flash ladder exposes low, picked for the mid tier',
      pickedMidModel && midLadder && pickedMidLevel,
      `model=${pickedMidModel} ladder=${midLadder} level=${pickedMidLevel}`,
    );

    const pickedLowModel = await pickOption('low-model', 'Stub Mini');
    const lowLadder = (await popInfo('low-thinking')).rows.includes(LOW_TIER.thinking);
    const pickedLowLevel = lowLadder ? await pickOption('low-thinking', LOW_TIER.thinking) : false;
    report(
      'Stub Mini ladder exposes off, picked for the low tier',
      pickedLowModel && lowLadder && pickedLowLevel,
      `model=${pickedLowModel} ladder=${lowLadder} level=${pickedLowLevel}`,
    );
    report(
      'the warning clears once every tier is set to a catalog model',
      (await dialogNotice()) === '',
      await dialogNotice(),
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

    const fileSaved = await waitFileTiers(SAVED_TIERS.tiers);
    report(
      'tiers file next to the studio.db journal matches the exact JSON shape',
      fileSaved,
      fileSaved
        ? ''
        : `file=${fs.existsSync(TIERS_PATH) ? fs.readFileSync(TIERS_PATH, 'utf8').slice(0, 300) : '<missing>'}`,
    );

    await catalogBtn('Config').click();
    await page.waitForSelector('.sf-dialog', { timeout: 10000 });
    const prefill = {};
    prefill['high-model'] = (await triggerText('high-model')) === 'Stub Pro';
    prefill['high-thinking'] = (await triggerText('high-thinking')) === HIGH_TIER.thinking;
    prefill['mid-model'] = (await triggerText('mid-model')) === 'Stub Flash';
    prefill['mid-thinking'] = (await triggerText('mid-thinking')) === MID_TIER.thinking;
    prefill['low-model'] = (await triggerText('low-model')) === 'Stub Mini';
    prefill['low-thinking'] = (await triggerText('low-thinking')) === LOW_TIER.thinking;
    report(
      'reopened dialog prefills saved tiers (high=stub/stub-pro+high, mid=stub/stub-flash+low, low=stub/stub-mini+off)',
      Object.values(prefill).every(Boolean),
      JSON.stringify(prefill),
    );

    await dialogBtn('Cancel').click();
    await dialogGone();

    const invalidCases = [
      {
        name: 'PUT with a null high tier is refused with the cannot-be-empty message',
        body: { tiers: { high: null, mid: MID_TIER, low: LOW_TIER } },
        error: 'tiers.high must be set — a tier cannot be empty (choose a model)',
      },
      {
        name: 'PUT with a null mid tier is refused with the cannot-be-empty message',
        body: REFUSED_TIERS,
        error: 'tiers.mid must be set — a tier cannot be empty (choose a model)',
      },
      {
        name: 'PUT with a null low tier is refused with the cannot-be-empty message',
        body: { tiers: { high: HIGH_TIER, mid: MID_TIER, low: null } },
        error: 'tiers.low must be set — a tier cannot be empty (choose a model)',
      },
      {
        name: 'PUT with a bare model id (no provider) is rejected with 400',
        body: { tiers: { high: { model: 'stub-pro', thinking: 'high' }, mid: MID_TIER, low: LOW_TIER } },
      },
      {
        name: 'PUT with an unknown model is rejected with 400',
        body: {
          tiers: { high: { model: 'stub/does-not-exist', thinking: 'high' }, mid: MID_TIER, low: LOW_TIER },
        },
      },
      {
        name: 'PUT with a thinking level off the model ladder is rejected with 400',
        body: {
          tiers: { high: { model: 'stub/stub-mini', thinking: 'high' }, mid: MID_TIER, low: LOW_TIER },
        },
      },
      {
        name: 'PUT with an extra tier key is rejected with 400',
        body: { tiers: { high: HIGH_TIER, mid: MID_TIER, low: LOW_TIER, ultra: null } },
      },
    ];
    const rawBefore = fs.readFileSync(TIERS_PATH, 'utf8');
    for (const c of invalidCases) {
      const res = await pagePut(c.body);
      report(
        c.name,
        res.status === 400 &&
          typeof res.body?.error === 'string' &&
          res.body.error.length > 0 &&
          (c.error ? res.body.error === c.error : true),
        JSON.stringify(res),
      );
    }
    await delay(800);
    report(
      'invalid PUTs leave the tiers file byte-identical',
      fs.readFileSync(TIERS_PATH, 'utf8') === rawBefore,
    );

    const upperPut = await pagePut({
      tiers: { high: { model: 'STUB/STUB-PRO', thinking: 'high' }, mid: MID_TIER, low: LOW_TIER },
    });
    report(
      'PUT with non-canonical model casing is accepted and stored canonical',
      upperPut.status === 200 && deepEqual(upperPut.body, SAVED_TIERS),
      JSON.stringify(upperPut),
    );

    await catalogBtn('Config').click();
    await page.waitForSelector('.sf-dialog', { timeout: 10000 });
    await pickOption('low-model', 'Stub Flash');
    const putsBeforeHint = tierPuts.length;
    await dialogBtn('Save').click();
    const hintSeen = await waitFor(async () => {
      const hint = page.locator('.sf-dialog .sf-form-hint--error');
      if ((await hint.count()) === 0) return false;
      return ((await hint.first().textContent()) || '').trim().includes('tiers.low');
    }, 5000);
    await delay(800);
    const dialogCount = await page.locator('.sf-dialog').count();
    report(
      'missing thinking level surfaces a visible error and keeps the dialog open',
      hintSeen && dialogCount === 1 && tierPuts.length === putsBeforeHint + 1,
      `hint=${hintSeen} open=${dialogCount} puts=${tierPuts.length - putsBeforeHint}`,
    );

    await pickOption('low-model', 'Stub Mini');
    await pickOption('low-thinking', LOW_TIER.thinking);
    await dialogBtn('Save').click();
    const repaired = await dialogGone();
    report(
      'repaired tiers persist through Save and close the dialog',
      repaired && deepEqual(readFileTiers(), SAVED_TIERS.tiers),
      `closed=${repaired} file=${JSON.stringify(readFileTiers())}`,
    );

    await catalogBtn('Config').click();
    await page.waitForSelector('.sf-dialog', { timeout: 10000 });
    await dialogBtn('Cancel').click();
    const cancelClosed = await dialogGone();
    report(
      'Cancel closes the dialog without persisting changes',
      cancelClosed && deepEqual(readFileTiers(), SAVED_TIERS.tiers),
      `closed=${cancelClosed}`,
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector('.model-catalog', { timeout: 10000 });
    const mobileToolbar = await page.evaluate(() => {
      const bar = document.querySelector('.model-catalog .sf-tbl-search');
      const btns = [...(bar?.querySelectorAll('button') ?? [])];
      const config = btns.find((b) => (b.textContent ?? '').trim() === 'Config');
      const refresh = btns.find((b) => (b.textContent ?? '').trim() === 'Refresh');
      if (!config || !refresh) return { present: false };
      const a = config.getBoundingClientRect();
      const b = refresh.getBoundingClientRect();
      return {
        present: true,
        visible: a.width > 0 && b.width > 0,
        order: a.right <= b.left + 0.5 || a.top < b.top,
      };
    });
    report(
      'mobile: Config stays visible beside Refresh (same row or wrapped above)',
      mobileToolbar.present && mobileToolbar.visible && mobileToolbar.order,
      JSON.stringify(mobileToolbar),
    );

    await catalogBtn('Config').click();
    await page.waitForSelector('.sf-dialog', { timeout: 10000 });
    const mobileMissing = await page.evaluate(() =>
      ['high', 'mid', 'low']
        .flatMap((t) => [`${t}-model`, `${t}-thinking`])
        .filter((k) => !document.querySelector(`button[role="combobox"]#tier-${k}`)),
    );
    report(
      'mobile: dialog exposes all six tier comboboxes',
      mobileMissing.length === 0,
      JSON.stringify(mobileMissing),
    );

    await triggerBtn('low-model').click();
    const sheetOpen = (await page.locator('.sf-select-sheet').count()) === 1;
    const sheet = page.locator(popSelector).first();
    await sheet
      .locator('.sf-select-row', { hasText: optionRx('Stub Flash') })
      .first()
      .click();
    await sheet.waitFor({ state: 'detached', timeout: 5000 });
    report('mobile: model picker opens the bottom sheet', sheetOpen, `sheet=${sheetOpen}`);

    const pickedMobileLevel = await pickOption('low-thinking', 'low');
    const putsBeforeMobile = tierPuts.length;
    await dialogBtn('Save').click();
    const mobileSaved = await waitFor(
      () => tierPuts.length > putsBeforeMobile && deepEqual(readFileTiers(), MOBILE_TIERS.tiers),
    );
    report(
      'mobile: sheet-picked tiers persist through Save',
      pickedMobileLevel && mobileSaved,
      `picked=${pickedMobileLevel} file=${JSON.stringify(readFileTiers())}`,
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForSelector('.model-catalog', { timeout: 10000 });
    await page.route('**/api/model-tiers', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          tiers: { high: HIGH_TIER, mid: { model: 'stub/ghost-model', thinking: 'low' }, low: LOW_TIER },
        }),
      }),
    );
    await catalogBtn('Config').click();
    await page.waitForSelector('.sf-dialog', { timeout: 10000 });
    const staleTrigger = (await triggerText('mid-model')) === 'stub/ghost-model';
    const staleNotice = await dialogNotice();
    report(
      'a stale tier shows the warning naming the tier and its saved id',
      staleTrigger &&
        staleNotice.startsWith('Model Configs incomplete: ') &&
        staleNotice.includes("tier 'mid' model 'stub/ghost-model' is not available") &&
        staleNotice.endsWith('— set Model Configs in the Models panel'),
      `trigger=${staleTrigger} notice=${staleNotice}`,
    );
    await dialogBtn('Cancel').click();
    await dialogGone();
    await page.unroute('**/api/model-tiers');

    report('no console/page errors', errors.length === 0, errors.join(' | ').slice(0, 300));
  } catch (e) {
    console.error('check-model-tiers crashed:', e);
    process.exitCode = 1;
  } finally {
    if (browserRef.current) {
      await Promise.race([browserRef.current.close().catch(() => {}), delay(3000)]);
    }
    await cleanupAndWait();
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  }
  process.exit(isFailed() || process.exitCode === 1 ? 1 : 0);
})();
