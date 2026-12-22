const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'model-pref-'));
Object.assign(process.env, xdgIsolationEnv(TMP));
delete process.env.PI_SDK_DIR;
delete process.env.PI_REAL_SDK_DIR;

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeout = 20000) {
  const end = Date.now() + timeout;
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch {
      v = null;
    }
    if (v) return v;
    if (Date.now() > end) return null;
    await delay(50);
  }
}
setTimeout(() => {
  console.log('check:modelpref FAILED (watchdog: the suite did not settle within 150s)');
  process.exit(1);
}, 150000);

function entriesOf(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const modelChangesOf = (file) =>
  entriesOf(file)
    .filter((e) => e.type === 'model_change')
    .map((e) => `${e.provider}/${e.modelId}`);
const lastAssistantOf = (file) =>
  entriesOf(file)
    .filter((e) => e.type === 'message' && e.message?.role === 'assistant')
    .map((e) => e.message)
    .at(-1);
const lastThinkingOf = (file) =>
  entriesOf(file)
    .filter((e) => e.type === 'thinking_level_change')
    .map((e) => e.thinkingLevel)
    .at(-1);

function mkcwd(name) {
  const dir = path.join(TMP, 'cwds', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function main() {
  const bridge = await import(pathToFileURL(path.join(NEST, 'sdk-bridge.mjs')).href);
  const { sdk, piAi } = bridge;
  const { RequestPool } = await import(pathToFileURL(path.join(NEST, 'request-pool.mjs')).href);
  const { AgentRegistry } = await import(pathToFileURL(path.join(NEST, 'registry.mjs')).href);
  const { openJournal } = await import(pathToFileURL(path.join(NEST, 'journal.mjs')).href);

  const agentDir = path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio', 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  const runtime = await sdk.ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    refreshOnCreate: false,
  });
  const faux = piAi.fauxProvider({
    provider: 'faux',
    api: 'faux-api',
    models: [
      { id: 'faux-1', reasoning: true },
      { id: 'faux-2', reasoning: true },
    ],
  });
  runtime.registerNativeProvider(faux.provider);
  const configured = await waitFor(() => runtime.hasConfiguredAuth('faux'));
  report('the real engine boots in-process with a configured faux provider', !!configured);
  const pool = new RequestPool({});
  pool.attach(runtime);
  const journal = openJournal(path.join(TMP, 'studio.db'));
  bridge.configureSessionPaths({
    sessionsRoot: path.join(TMP, 'sessions'),
    newChatCwd: path.join(TMP, 'new'),
  });
  const registry = new AgentRegistry({ journal, requestPool: pool });
  const prefRow = (file) => journal.sessionsWithPrefs().find((p) => p.file === file) ?? null;

  console.log('pending model pref: one shape');
  const { file: A } = await registry.createSession(mkcwd('a'));
  registry.setPendingModel(A, { provider: 'faux', id: 'faux-2' }, null);
  let row = prefRow(A);
  report(
    'an object pref is stored as provider/id text in the journal',
    row?.model === 'faux/faux-2',
    JSON.stringify(row),
  );
  report(
    'the pending info carries the text form',
    registry.pendingInfo(A)?.model === 'faux/faux-2',
    JSON.stringify(registry.pendingInfo(A)),
  );
  const { file: B } = await registry.createSession(mkcwd('b'));
  registry.setPendingModel(B, 'faux/faux-2', 'low');
  row = prefRow(B);
  report(
    'a text pref round-trips through the journal with its thinking level',
    row?.model === 'faux/faux-2' && row?.thinkLevel === 'low',
    JSON.stringify(row),
  );
  registry.setPendingModel(B, { provider: 'faux' }, null);
  registry.setPendingModel(B, 'no-slash', null);
  report(
    'a value without the provider/id shape is refused and changes nothing',
    registry.pendingInfo(B)?.model === 'faux/faux-2' && prefRow(B)?.model === 'faux/faux-2',
  );

  console.log('pending model pref: applied by the real engine');
  faux.setResponses([
    piAi.fauxAssistantMessage('done b'),
    piAi.fauxAssistantMessage('done a'),
    piAi.fauxAssistantMessage('done c'),
  ]);
  await registry.prompt(B, 'hi');
  const changesB = modelChangesOf(B);
  report(
    'a text pref names the model the session runs on',
    changesB.at(-1) === 'faux/faux-2' && changesB[0] !== 'faux/faux-2',
    JSON.stringify(changesB),
  );
  const replyB = lastAssistantOf(B);
  report(
    'the reply came from the preferred model',
    replyB?.model === 'faux-2' && replyB?.stopReason === 'stop',
    JSON.stringify({ model: replyB?.model, stopReason: replyB?.stopReason }),
  );
  report('the thinking level pref applies', lastThinkingOf(B) === 'low', String(lastThinkingOf(B)));
  report('the journal row is cleared once the session has opened', prefRow(B) === null);

  await registry.prompt(A, 'hi');
  const changesA = modelChangesOf(A);
  report(
    'an object pref (the never-sent-chat path) is applied and persisted as text',
    changesA.at(-1) === 'faux/faux-2' && lastAssistantOf(A)?.model === 'faux-2',
    JSON.stringify(changesA),
  );

  const { file: C } = await registry.createSession(mkcwd('c'));
  registry.setPendingModel(C, 'faux/nope', null);
  const logged = [];
  const origError = console.error;
  console.error = (...args) => logged.push(args.map(String).join(' '));
  try {
    await registry.prompt(C, 'hi');
  } finally {
    console.error = origError;
  }
  const changesC = modelChangesOf(C);
  report(
    'an unknown pref model is not applied; the session opens on its default',
    changesC.at(-1) === 'faux/faux-1',
    JSON.stringify(changesC),
  );
  report(
    'the unknown pref is logged loud, naming the model',
    logged.some((l) => /not in the catalog/.test(l) && /faux\/nope/.test(l)),
    JSON.stringify(logged),
  );

  for (const live of [A, B, C]) {
    try {
      await registry.close(live);
    } catch {}
  }
  try {
    pool.idle && (await pool.idle());
  } catch {}
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? 'check:modelpref FAILED' : 'check:modelpref OK');
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
