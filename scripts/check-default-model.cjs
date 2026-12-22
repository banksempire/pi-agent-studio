const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'default-model-'));
Object.assign(process.env, xdgIsolationEnv(TMP));
process.env.STUB_STATE_DIR = path.join(TMP, 'stub-state');
fs.mkdirSync(process.env.STUB_STATE_DIR, { recursive: true });
const STUB_INDEX_URL = pathToFileURL(
  path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk', 'dist', 'index.js'),
).href;
const WRAPPER_SDK = path.join(TMP, 'wrapper-sdk');
fs.mkdirSync(path.join(WRAPPER_SDK, 'dist'), { recursive: true });
fs.writeFileSync(
  path.join(WRAPPER_SDK, 'dist', 'index.js'),
  [
    `import * as stub from ${JSON.stringify(STUB_INDEX_URL)};`,
    'export async function createAgentSession(options = {}) {',
    '  const created = await stub.createAgentSession(options);',
    '  if (options.modelRuntime != null && created?.session) created.session.modelRuntime = options.modelRuntime;',
    '  return created;',
    '}',
    `export * from ${JSON.stringify(STUB_INDEX_URL)};`,
    '',
  ].join('\n'),
);
process.env.PI_SDK_DIR = WRAPPER_SDK;
delete process.env.PI_REAL_SDK_DIR;

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
const delay = () => new Promise((r) => setTimeout(r, 50));

setTimeout(() => {
  console.log('check:defaults FAILED (watchdog: the suite did not settle within 90s)');
  process.exit(1);
}, 90000);

const SETTINGS_FILE = path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio', 'agent', 'settings.json');
const STUB_STATE = process.env.STUB_STATE_DIR;
const PROMPTS_LOG = path.join(STUB_STATE, 'prompts.jsonl');

function resetSettings() {
  fs.rmSync(SETTINGS_FILE, { force: true });
}

function settingsOnDisk() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function promptEntries() {
  try {
    return fs
      .readFileSync(PROMPTS_LOG, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

const RAW_MODELS = [
  {
    provider: 'stub',
    id: 'stub-pro',
    reasoning: true,
    thinkingLevelMap: { off: 'off', low: 'low', medium: 'medium', high: 'high' },
  },
  { provider: 'stub', id: 'stub-mini', reasoning: false },
];

async function main() {
  const {
    CATALOG_UNAVAILABLE_MESSAGE,
    NO_DEFAULT_MESSAGE,
    NoUsableDefaultError,
    configuredDefault,
    defaultStatus,
    ensureDefault,
    pickDefault,
    usableDefault,
    writeDefault,
  } = await import(pathToFileURL(path.join(NEST, 'default-model.mjs')).href);
  const bridge = await import(pathToFileURL(path.join(NEST, 'sdk-bridge.mjs')).href);
  const { sdk } = bridge;
  const { RequestPool } = await import(pathToFileURL(path.join(NEST, 'request-pool.mjs')).href);
  const { AgentRegistry } = await import(pathToFileURL(path.join(NEST, 'registry.mjs')).href);
  const { Scheduler } = await import(pathToFileURL(path.join(NEST, 'scheduler.mjs')).href);
  const { openJournal } = await import(pathToFileURL(path.join(NEST, 'journal.mjs')).href);
  const { catalogModels, invalidateCatalogCache } = await import(
    pathToFileURL(path.join(NEST, 'models.mjs')).href
  );

  console.log('defaultStatus');
  resetSettings();
  const metaJournal = openJournal(path.join(TMP, 'meta.db'));
  let st = defaultStatus({ models: RAW_MODELS, journal: metaJournal });
  report(
    'no default configured: invalid, origin none, warning names the fix',
    st.valid === false && st.origin === 'none' && st.warning === NO_DEFAULT_MESSAGE,
    JSON.stringify(st),
  );
  st = defaultStatus({ models: [], journal: metaJournal });
  report(
    'no default and no models: the zero-models warning',
    st.valid === false && st.warning === 'no model is available — add a provider key in Models',
    st.warning,
  );
  await writeDefault({ provider: 'stub', model: 'stub-pro', level: 'low' });
  st = defaultStatus({ models: RAW_MODELS, journal: metaJournal });
  report(
    'configured and in the catalog: valid, level carried, no warning',
    st.valid === true &&
      st.warning === null &&
      st.provider === 'stub' &&
      st.model === 'stub-pro' &&
      st.level === 'low',
    JSON.stringify(st),
  );
  report('origin reads user without a marker', st.origin === 'user', st.origin);
  metaJournal.setMeta('default_origin', 'auto:stub/stub-pro');
  st = defaultStatus({ models: RAW_MODELS, journal: metaJournal });
  report('origin follows the marker when its model matches', st.origin === 'auto', st.origin);
  await writeDefault({ provider: 'stub', model: 'ghost' });
  st = defaultStatus({ models: RAW_MODELS, journal: metaJournal });
  report(
    'a default missing from the catalog is invalid and named',
    st.valid === false && st.warning.includes('stub/ghost'),
    st.warning,
  );
  await writeDefault({ provider: 'stub', model: 'stub-pro' });
  metaJournal.setMeta('default_origin', 'user:other/x');
  st = defaultStatus({ models: RAW_MODELS, journal: metaJournal });
  report(
    'origin falls back to user when the marker names another model',
    st.valid === true && st.origin === 'user',
    `${st.origin}/${st.valid}`,
  );
  st = defaultStatus({ models: RAW_MODELS, journal: metaJournal, catalogError: 'catalog fetch failed' });
  report(
    'a catalog failure is not a missing default: the status carries the catalog warning',
    st.valid === false && st.warning === CATALOG_UNAVAILABLE_MESSAGE,
    JSON.stringify(st),
  );

  console.log('pickDefault');
  let pick = pickDefault(RAW_MODELS);
  report(
    'the first available model is picked',
    pick.provider === 'stub' && pick.model === 'stub-pro',
    JSON.stringify(pick),
  );
  report('the lowest offered thinking level is picked', pick.level === 'off', String(pick.level));
  pick = pickDefault([{ provider: 'stub', id: 'stub-mini', reasoning: false }, RAW_MODELS[0]]);
  report(
    'a non-reasoning first model picks off',
    pick.model === 'stub-mini' && pick.level === 'off',
    JSON.stringify(pick),
  );
  pick = pickDefault([{ provider: 'stub', id: 'x', reasoning: true, thinkingLevels: ['minimal', 'low'] }]);
  report('a serialized level list is honored', pick.level === 'minimal', String(pick.level));
  report('an empty catalog picks nothing', pickDefault([]) === null);

  console.log('ensureDefault');
  resetSettings();
  const mig = openJournal(path.join(TMP, 'migrate.db'));
  let r = await ensureDefault({
    journal: mig,
    models: RAW_MODELS,
    latestChatModel: { provider: 'stub', model: 'stub-mini' },
    catalogDefault: { provider: 'stub', id: 'stub-pro' },
  });
  report(
    'a latest-chat hit is persisted once as the migrated default',
    r.action === 'migrated' && r.model.provider === 'stub' && r.model.model === 'stub-mini',
    JSON.stringify(r),
  );
  let disk = settingsOnDisk();
  report(
    'the migrated default carries no thinking level',
    disk.defaultProvider === 'stub' &&
      disk.defaultModel === 'stub-mini' &&
      disk.defaultThinkingLevel === undefined,
    JSON.stringify(disk),
  );
  report(
    'the migrated origin is recorded',
    mig.getMeta('default_origin') === 'migrated:stub/stub-mini',
    mig.getMeta('default_origin'),
  );
  report(
    'the migration marker is set',
    mig.getMeta('defaults_migrated') === '1',
    String(mig.getMeta('defaults_migrated')),
  );
  r = await ensureDefault({
    journal: mig,
    models: RAW_MODELS,
    latestChatModel: { provider: 'stub', model: 'stub-mini' },
    catalogDefault: null,
  });
  report('a second call changes nothing', r.action === 'none' && r.model === null, JSON.stringify(r));

  resetSettings();
  const fresh = openJournal(path.join(TMP, 'fresh.db'));
  r = await ensureDefault({ journal: fresh, models: [], latestChatModel: null, catalogDefault: null });
  report(
    'a first boot with no model records only the marker',
    r.action === 'none' && fresh.getMeta('defaults_migrated') === '1' && configuredDefault() === null,
    JSON.stringify(r),
  );
  r = await ensureDefault({
    journal: fresh,
    models: RAW_MODELS,
    latestChatModel: null,
    catalogDefault: null,
  });
  report(
    'a later call auto-picks the first model with its lowest level',
    r.action === 'auto' && r.model.model === 'stub-pro' && r.model.level === 'off',
    JSON.stringify(r),
  );
  disk = settingsOnDisk();
  report(
    'the auto default is persisted with the level',
    disk.defaultModel === 'stub-pro' && disk.defaultThinkingLevel === 'off',
    JSON.stringify(disk),
  );
  report(
    'the auto origin is recorded',
    fresh.getMeta('default_origin') === 'auto:stub/stub-pro',
    fresh.getMeta('default_origin'),
  );

  resetSettings();
  const keep = openJournal(path.join(TMP, 'keep.db'));
  await writeDefault({ provider: 'stub', model: 'ghost' });
  r = await ensureDefault({
    journal: keep,
    models: RAW_MODELS,
    latestChatModel: { provider: 'stub', model: 'stub-mini' },
    catalogDefault: { provider: 'stub', id: 'stub-pro' },
  });
  report(
    'a configured default is never overwritten by migration or auto-pick',
    r.action === 'none' && settingsOnDisk().defaultModel === 'ghost',
    JSON.stringify(r),
  );
  report('the marker is still set on that first call', keep.getMeta('defaults_migrated') === '1');

  console.log('registry gate');
  bridge.configureSessionPaths({
    sessionsRoot: path.join(TMP, 'sessions'),
    newChatCwd: path.join(TMP, 'new'),
  });
  const pool = new RequestPool({});
  pool.attach({
    getModel: (provider, id) =>
      sdk.STUB_RUNTIME_MODELS.find((m) => m.provider === provider && m.id === id) ?? null,
    getModels: () => sdk.STUB_RUNTIME_MODELS,
    getAvailable: async () => sdk.STUB_RUNTIME_MODELS,
  });
  const regJournal = openJournal(path.join(TMP, 'registry.db'));
  const registry = new AgentRegistry({ journal: regJournal, requestPool: pool });
  registry.setDefaultGate(() => usableDefault({ models: sdk.STUB_RUNTIME_MODELS, journal: regJournal }));
  fs.writeFileSync(path.join(STUB_STATE, 'release'), '');

  resetSettings();
  await writeDefault({ provider: 'stub', model: 'ghost' });
  const gatedCwd = path.join(TMP, 'cwd-gated');
  fs.mkdirSync(gatedCwd, { recursive: true });
  const { file: gatedFile } = registry.createSession(gatedCwd);
  let refused = null;
  try {
    await registry.prompt(gatedFile, 'hi');
  } catch (e) {
    refused = e;
  }
  report(
    'a never-sent chat with no usable default is refused',
    refused instanceof NoUsableDefaultError && refused.message === NO_DEFAULT_MESSAGE,
    String(refused),
  );
  report(
    'the refused chat opened no session and delivered no prompt',
    !fs.existsSync(gatedFile) && !promptEntries().some((p) => p.file === gatedFile),
  );

  const overrideCwd = path.join(TMP, 'cwd-override');
  fs.mkdirSync(overrideCwd, { recursive: true });
  const { file: overrideFile } = registry.createSession(overrideCwd);
  registry.setPendingModel(overrideFile, 'stub/stub-pro', null);
  await registry.prompt(overrideFile, 'hi');
  await delay();
  report(
    'a never-sent chat with its own resolvable override proceeds',
    promptEntries().some((p) => p.file === overrideFile) && fs.existsSync(overrideFile),
  );

  resetSettings();
  await writeDefault({ provider: 'stub', model: 'stub-pro', level: 'low' });
  const validCwd = path.join(TMP, 'cwd-valid');
  fs.mkdirSync(validCwd, { recursive: true });
  const { file: validFile } = registry.createSession(validCwd);
  await registry.prompt(validFile, 'hi');
  await delay();
  report(
    'a never-sent chat proceeds on a valid default',
    promptEntries().some((p) => p.file === validFile),
  );

  resetSettings();
  await writeDefault({ provider: 'stub', model: 'ghost' });
  await registry.prompt(validFile, 'again');
  await delay();
  report('a live session is never gated', promptEntries().filter((p) => p.file === validFile).length === 2);

  console.log('gate warms the catalog');
  const productionGate = async (runtime) => {
    const { models, error } = await catalogModels(runtime);
    return error
      ? { ok: false, error: CATALOG_UNAVAILABLE_MESSAGE }
      : usableDefault({ models, journal: regJournal });
  };
  invalidateCatalogCache();
  resetSettings();
  await writeDefault({ provider: 'stub', model: 'stub-pro', level: 'low' });
  const warmCwd = path.join(TMP, 'cwd-warm');
  fs.mkdirSync(warmCwd, { recursive: true });
  const { file: warmFile } = registry.createSession(warmCwd);
  registry.setDefaultGate(() => productionGate(registry));
  let warmError = null;
  try {
    await registry.prompt(warmFile, 'hi');
    await delay();
  } catch (e) {
    warmError = e;
  }
  const warmed = !warmError && promptEntries().some((p) => p.file === warmFile) && fs.existsSync(warmFile);
  report(
    'a cold catalog is warmed by the gate: a never-sent chat proceeds on a valid default',
    warmed,
    warmError ? String(warmError?.message ?? warmError) : `delivered=${warmed}`,
  );

  console.log('a catalog failure is not a missing default');
  invalidateCatalogCache();
  resetSettings();
  await writeDefault({ provider: 'stub', model: 'stub-pro', level: 'low' });
  const bareRefusal = await productionGate({ modelRuntime: {} });
  report(
    'a catalog fetch failure refuses with the catalog message, never the missing-default message',
    bareRefusal.ok === false &&
      bareRefusal.error === CATALOG_UNAVAILABLE_MESSAGE &&
      bareRefusal.error !== NO_DEFAULT_MESSAGE,
    JSON.stringify(bareRefusal),
  );

  console.log('scheduler gate');
  const schedJournal = openJournal(path.join(TMP, 'scheduler.db'));
  let seq = 0;
  const pendingModels = new Map();
  const schedPrompts = [];
  const schedReg = {
    createSession() {
      const file = path.join(TMP, 'sched', `s-${++seq}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
      pendingModels.set(file, null);
      return { file };
    },
    reuseOrCreateSession() {
      return this.createSession();
    },
    pendingInfo(file) {
      return pendingModels.has(file) ? { model: pendingModels.get(file) } : null;
    },
    setPendingModel(file, model) {
      if (pendingModels.has(file)) pendingModels.set(file, model);
    },
    async prompt(file, message) {
      schedPrompts.push({ file, message });
    },
  };
  const insertJob = (over = {}) =>
    schedJournal.insertJob({
      id: `j${Math.random().toString(36).slice(2, 8)}`,
      name: 'gate job',
      enabled: true,
      kind: 'message',
      scheduleType: 'once',
      runAt: Date.now() - 1000,
      cron: null,
      payload: { message: 'hello', target: { mode: 'new', cwd: TMP } },
      nextDue: Date.now() - 1000,
      missedPolicy: 'coalesce',
      createdBy: 'test',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...over,
    });
  const gate = () => usableDefault({ models: sdk.STUB_RUNTIME_MODELS, journal: schedJournal });

  resetSettings();
  await writeDefault({ provider: 'stub', model: 'ghost' });
  const refusedS = new Scheduler({ journal: schedJournal, registry: schedReg, defaultGate: gate });
  const j1 = insertJob();
  await refusedS.fire(schedJournal.getJob(j1.id));
  let run = schedJournal.lastRun(j1.id);
  report(
    'a job without a model on a fresh target fails with the default message',
    run?.status === 'error' && run.error === NO_DEFAULT_MESSAGE,
    JSON.stringify(run),
  );
  report('the refused job delivers no prompt', schedPrompts.length === 0);
  refusedS.stop();

  resetSettings();
  await writeDefault({ provider: 'stub', model: 'stub-pro', level: 'low' });
  const okS = new Scheduler({ journal: schedJournal, registry: schedReg, defaultGate: gate });
  const j2 = insertJob();
  await okS.fire(schedJournal.getJob(j2.id));
  run = schedJournal.lastRun(j2.id);
  report(
    'a job runs when the default is usable',
    run?.status === 'ok' && schedPrompts.length === 1,
    JSON.stringify(run),
  );
  okS.stop();

  resetSettings();
  await writeDefault({ provider: 'stub', model: 'ghost' });
  const pinnedS = new Scheduler({ journal: schedJournal, registry: schedReg, defaultGate: gate });
  const j3 = insertJob({
    payload: { message: 'p', target: { mode: 'new', cwd: TMP }, model: 'stub/stub-mini' },
  });
  await pinnedS.fire(schedJournal.getJob(j3.id));
  run = schedJournal.lastRun(j3.id);
  report(
    'a job with its own model bypasses the default gate',
    run?.status === 'ok' && schedPrompts.length === 2,
    JSON.stringify(run),
  );
  pinnedS.stop();

  for (const live of [gatedFile, overrideFile, validFile, warmFile]) {
    try {
      await registry.close(live);
    } catch {}
  }
  try {
    pool.idle && (await pool.idle());
  } catch {}
  for (const j of [metaJournal, mig, fresh, keep, regJournal, schedJournal]) {
    try {
      j.close();
    } catch {}
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? 'check:defaults FAILED' : 'check:defaults OK');
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
