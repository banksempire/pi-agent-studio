const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const PRODUCT_ROOT = path.join(__dirname, '..');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-'));
const SESSIONS_ROOT = path.join(TMP, 'sessions');
const STUB_STATE_DIR = path.join(TMP, 'stub-state');
const DB_PATH = path.join(TMP, 'studio.db');

process.env.PI_SDK_DIR = STUB_SDK;
process.env.PI_STUDIO_SESSIONS = SESSIONS_ROOT;
process.env.STUB_STATE_DIR = STUB_STATE_DIR;

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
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
    const payload = JSON.stringify(body ?? {});
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: p,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(out) });
          } catch {
            resolve({ status: res.statusCode, json: null });
          }
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function appendChildRule(rule) {
  fs.mkdirSync(STUB_STATE_DIR, { recursive: true });
  fs.appendFileSync(path.join(STUB_STATE_DIR, 'subagent-script.jsonl'), `${JSON.stringify(rule)}\n`);
}

function childPrompts() {
  const file = path.join(STUB_STATE_DIR, 'subagent-prompts.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function subagentDirs(parent) {
  const dir = path.join(SESSIONS_ROOT, '_subagents', parent);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((e) => fs.existsSync(path.join(dir, e, 'result.json')));
}

function existsSyncSafe(parent, childId) {
  return fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', parent, childId, 'result.json'));
}

function readChildResults(parent) {
  const dir = path.join(SESSIONS_ROOT, '_subagents', parent);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir)) {
    const f = path.join(dir, e, 'result.json');
    if (!fs.existsSync(f)) continue;
    try {
      out.push(JSON.parse(fs.readFileSync(f, 'utf8')));
    } catch {}
  }
  return out;
}

async function engineTests() {
  console.log('workflow engine (pure)');
  const engine = await import(pathToFileURL(path.join(NEST, 'workflow-engine.mjs')).href);
  const good = {
    name: 't',
    nodes: [
      { id: 'a', prompt: 'do a', model: 'stub-pro', thinking: 'off' },
      { id: 'b', needs: ['a'], prompt: 'use {{a}}', model: 'stub-pro', thinking: 'off' },
      { id: 'c', needs: ['a'], prompt: 'also {{a}}', model: 'stub-pro', thinking: 'off' },
      { id: 'd', needs: ['b', 'c'], prompt: 'final {{b}} {{c}}', model: 'stub-pro', thinking: 'off' },
    ],
  };
  const v = engine.validateSpec(good);
  report('valid spec accepted', v.ok, v.error ?? '');
  if (v.ok) {
    const waves = engine.wavesFor(v.normalized);
    report(
      'waves respect needs',
      JSON.stringify(waves) === JSON.stringify([['a'], ['b', 'c'], ['d']]),
      JSON.stringify(waves),
    );
    report('output defaults to final node', v.normalized.output === 'd', v.normalized.output);
  }
  const cases = [
    [
      'duplicate id',
      {
        nodes: [
          { id: 'a', prompt: 'x', model: 'm', thinking: 'off' },
          { id: 'a', prompt: 'y', model: 'm', thinking: 'off' },
        ],
      },
      'duplicate',
    ],
    [
      'unknown need',
      { nodes: [{ id: 'a', prompt: 'x', needs: ['zz'], model: 'm', thinking: 'off' }] },
      "unknown node 'zz'",
    ],
    [
      'cycle',
      {
        nodes: [
          { id: 'a', prompt: 'x', needs: ['b'], model: 'm', thinking: 'off' },
          { id: 'b', prompt: 'y', needs: ['a'], model: 'm', thinking: 'off' },
        ],
      },
      'cycle',
    ],
    [
      'unknown ref',
      { nodes: [{ id: 'a', prompt: 'see {{ghost}}', model: 'm', thinking: 'off' }] },
      "unknown node '{{ghost}}'",
    ],
    [
      'ref without needs',
      {
        nodes: [
          { id: 'a', prompt: 'x', model: 'm', thinking: 'off' },
          { id: 'b', prompt: 'use {{a}}', model: 'm', thinking: 'off' },
        ],
      },
      'does not list it in needs',
    ],
    [
      'item without forEach',
      { nodes: [{ id: 'a', prompt: 'item {{item}}', model: 'm', thinking: 'off' }] },
      'without forEach',
    ],
    [
      'forEach not in needs',
      {
        nodes: [
          { id: 'a', prompt: 'x', model: 'm', thinking: 'off' },
          { id: 'b', forEach: 'a', prompt: 'go {{item}}', model: 'm', thinking: 'off' },
        ],
      },
      'must also be listed in needs',
    ],
    [
      'bad output',
      { nodes: [{ id: 'a', prompt: 'x', model: 'm', thinking: 'off' }], output: 'zz' },
      'unknown',
    ],
    [
      'self need',
      { nodes: [{ id: 'a', prompt: 'x', needs: ['a'], model: 'm', thinking: 'off' }] },
      'cannot need itself',
    ],
    [
      'bad thinking level',
      { nodes: [{ id: 'a', prompt: 'x', model: 'm', thinking: 'banana' }] },
      'thinking must be one of',
    ],
    ['missing model', { nodes: [{ id: 'a', prompt: 'x', thinking: 'off' }] }, 'model is required'],
    ['missing thinking', { nodes: [{ id: 'a', prompt: 'x', model: 'm' }] }, 'thinking is required'],
  ];
  for (const [name, spec, expect] of cases) {
    const r = engine.validateSpec(spec);
    report(`rejects: ${name}`, !r.ok && r.error.includes(expect), r.error ?? 'accepted');
  }
  const vThink = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', model: 'm', thinking: 'high' }] });
  report(
    'thinking level normalized to node',
    vThink.ok && vThink.normalized.nodes[0].thinking === 'high',
    JSON.stringify(vThink.normalized?.nodes?.[0]?.thinking),
  );
  const vPlain = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'bare node rejected: no defaults',
    !vPlain.ok && vPlain.error.includes('model is required'),
    vPlain.error ?? 'accepted',
  );
  const split = engine.splitForEachEntries('a.ts\n- b.ts\n2. c.ts\n\na.ts');
  report(
    'forEach split: lines, markers, dedupe',
    JSON.stringify(split) === JSON.stringify(['a.ts', 'b.ts', 'c.ts']),
    JSON.stringify(split),
  );
  const splitJson = engine.splitForEachEntries('["x","y"]');
  report(
    'forEach split: json array',
    JSON.stringify(splitJson) === JSON.stringify(['x', 'y']),
    JSON.stringify(splitJson),
  );
  const long = engine.splitForEachEntries(Array.from({ length: 30 }, (_, i) => `n${i}`).join('\n'));
  report('forEach split: capped at 16', long.length === 16, String(long.length));

  const results = new Map([['a', { status: 'completed', text: 'RESULT-A' }]]);
  report(
    'interpolation replaces refs',
    engine.interpolatePrompt('before {{a}} after', results) === 'before RESULT-A after',
  );
  report(
    'interpolation keeps {{item}} for later',
    engine.interpolatePrompt('item {{item}} ref {{a}}', results) === 'item {{item}} ref RESULT-A',
  );
  report(
    'missing ref yields placeholder',
    engine.interpolatePrompt('{{zz}}', results) === '[no result from zz]',
  );
  report('applyItem', engine.applyItem('audit {{item}} now', 'f.ts') === 'audit f.ts now');

  const { finalAnswerFromTurns } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const fa = finalAnswerFromTurns([
    { text: 'thinking out loud', hasToolCalls: false },
    { text: '', hasToolCalls: true },
    { text: 'partial', hasToolCalls: false },
    { text: 'final answer', hasToolCalls: false },
  ]);
  report('final answer = text after last tool call', fa === 'partial\nfinal answer', JSON.stringify(fa));
  const faNoTools = finalAnswerFromTurns([{ text: 'direct', hasToolCalls: false }]);
  report('final answer without tool calls', faNoTools === 'direct');
  const faEmpty = finalAnswerFromTurns([{ text: '', hasToolCalls: true }]);
  report('empty after tool call -> empty', faEmpty === '');

  const { createAnswerCollector } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const coll = createAnswerCollector();
  coll.push({ role: 'assistant', content: [{ type: 'text', text: 'pre-tool thinking' }] });
  coll.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }] });
  coll.push({ role: 'assistant', content: [{ type: 'text', text: 'post-tool' }] });
  report('collector drops pre-tool-call text', coll.answer() === 'post-tool', JSON.stringify(coll.answer()));
  coll.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'read', arguments: {} }] });
  coll.push({ role: 'assistant', content: [{ type: 'text', text: 'recovered' }] });
  report('collector resets on every tool call', coll.answer() === 'recovered');
  coll.push({ role: 'user', content: [{ type: 'text', text: 'ignore me' }] });
  report('collector ignores non-assistant messages', coll.answer() === 'recovered');
  const errColl = createAnswerCollector();
  errColl.push({ role: 'assistant', content: [], stopReason: 'error', errorMessage: '401 boom' });
  report(
    'collector records provider error stop',
    errColl.error() === '401 boom' && errColl.answer() === '',
    JSON.stringify([errColl.error(), errColl.answer()]),
  );
  const okColl = createAnswerCollector();
  okColl.push({ role: 'assistant', content: [{ type: 'text', text: 'fine' }], stopReason: 'stop' });
  report('collector clean when no error stop', okColl.error() === null, String(okColl.error()));

  console.log('spec defaults + timeouts');
  const vDefaults = engine.validateSpec({
    name: 'defs',
    defaults: { model: 'm', thinking: 'low' },
    nodes: [
      { id: 'a', prompt: 'x' },
      { id: 'b', needs: ['a'], prompt: 'y', model: 'm2', thinking: 'off' },
    ],
  });
  report(
    'defaults fill model + thinking, node value wins',
    vDefaults.ok &&
      vDefaults.normalized.nodes[0].model === 'm' &&
      vDefaults.normalized.nodes[0].thinking === 'low' &&
      vDefaults.normalized.nodes[1].model === 'm2' &&
      vDefaults.normalized.nodes[1].thinking === 'off',
    JSON.stringify(vDefaults.normalized?.nodes?.map((n) => [n.model, n.thinking])),
  );
  const vTimeoutDefault = engine.validateSpec({
    defaults: { timeout: 'none' },
    nodes: [{ id: 'a', prompt: 'x', model: 'm', thinking: 'off' }],
  });
  report(
    'defaults.timeout none flows to node',
    vTimeoutDefault.ok && vTimeoutDefault.normalized.nodes[0].timeout === null,
    JSON.stringify(vTimeoutDefault.normalized?.nodes?.[0]?.timeout),
  );
  const vTimeoutNode = engine.validateSpec({
    defaults: { timeout: 'none' },
    nodes: [{ id: 'a', prompt: 'x', model: 'm', thinking: 'off', timeout: 1200 }],
  });
  report(
    'node timeout overrides default',
    vTimeoutNode.ok && vTimeoutNode.normalized.nodes[0].timeout === 1200,
    JSON.stringify(vTimeoutNode.normalized?.nodes?.[0]?.timeout),
  );
  const badDefaults = engine.validateSpec({ defaults: 'nope', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'defaults must be an object',
    !badDefaults.ok && badDefaults.error.includes('spec.defaults must be an object'),
    badDefaults.error,
  );
  const badDefTimeout = engine.validateSpec({
    defaults: { timeout: 0 },
    nodes: [{ id: 'a', prompt: 'x', model: 'm', thinking: 'off' }],
  });
  report(
    'defaults.timeout zero rejected',
    !badDefTimeout.ok && badDefTimeout.error.includes("must be a positive number of milliseconds or 'none'"),
    badDefTimeout.error,
  );
  const zeroNode = engine.validateSpec({
    nodes: [{ id: 'a', prompt: 'x', model: 'm', thinking: 'off', timeout: 0 }],
  });
  report(
    'node timeout zero rejected, points at none',
    !zeroNode.ok && zeroNode.error.includes("positive number of milliseconds or 'none'"),
    zeroNode.error,
  );
  const negNode = engine.validateSpec({
    nodes: [{ id: 'a', prompt: 'x', model: 'm', thinking: 'off', timeout: -5 }],
  });
  report('node timeout negative rejected', !negNode.ok && negNode.error.includes("'none'"), negNode.error);
  const badThinkingDefault = engine.validateSpec({
    defaults: { thinking: 'banana' },
    nodes: [{ id: 'a', prompt: 'x' }],
  });
  report(
    'defaults.thinking validated',
    !badThinkingDefault.ok && badThinkingDefault.error.includes('spec.defaults.thinking'),
    badThinkingDefault.error,
  );

  console.log('model resolution order');
  const { resolveModel } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const zaiModel = { provider: 'zai-coding-cn', id: 'glm-5.3-flash' };
  const ocModel = { provider: 'opencode', id: 'glm-5.3-flash' };
  const modelParent = { model: zaiModel, modelRuntime: { getAvailableSnapshot: () => [ocModel, zaiModel] } };
  report(
    'unprefixed id resolves to the session provider first',
    resolveModel(modelParent, 'glm-5.3-flash') === zaiModel,
  );
  report(
    'prefixed id resolves to the named provider',
    resolveModel(modelParent, 'opencode/glm-5.3-flash') === ocModel,
  );
  report(
    'prefixed session-provider id still resolves',
    resolveModel(modelParent, 'zai-coding-cn/glm-5.3-flash') === zaiModel,
  );
  report('unknown id stays undefined', resolveModel(modelParent, 'nope/missing') === undefined);
  report('no wanted returns the session model', resolveModel(modelParent) === zaiModel);
}

async function managerTests() {
  console.log('sub-agent manager (stub sdk)');
  const { createSubagentManager, SUBAGENTS_DIRNAME } = await import(
    pathToFileURL(path.join(NEST, 'subagents.mjs')).href
  );
  const stub = await import(pathToFileURL(path.join(STUB_SDK, 'dist', 'index.js')).href);
  report('SUBAGENTS_DIRNAME', SUBAGENTS_DIRNAME === '_subagents');

  const parent = 'parent-1.jsonl';
  const parentId = path.join(SESSIONS_ROOT, '--tmp--', parent);
  const parentSession = {
    model: stub.STUB_RUNTIME_MODELS[0],
    thinkingLevel: 'off',
    modelRuntime: {
      getAvailableSnapshot: () => stub.STUB_RUNTIME_MODELS,
      getAvailable: async () => stub.STUB_RUNTIME_MODELS,
    },
    sessionManager: { getCwd: () => TMP },
  };
  const manager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    limits: { globalMax: 4, providerMax: 4, modelMax: 2 },
  });

  const tools = manager.toolsFor(parentId);
  report('tools: subagent + workflow registered', tools.map((t) => t.name).join(',') === 'subagent,workflow');

  const subDef = tools.find((t) => t.name === 'subagent');
  const wfDef = tools.find((t) => t.name === 'workflow');
  report(
    'subagent description states blocking semantics',
    /synchronous and blocking/.test(subDef.description) && /never with you/.test(subDef.description),
  );
  report(
    'subagent guidelines forbid working while the call runs',
    subDef.promptGuidelines.some((g) => /blocks until every task settles/.test(g)) &&
      subDef.promptGuidelines.some((g) => /Never plan to keep working while a subagent call runs/.test(g)),
  );
  report(
    'subagent guidelines tell the model not to mirror its own thinking level',
    subDef.promptGuidelines.some((g) => /Do not copy your own thinking level/.test(g)),
  );
  report(
    'workflow guidelines tell the model not to mirror its own thinking level',
    wfDef.promptGuidelines.some((g) => /do not mirror your own level/.test(g)),
  );
  report(
    'workflow description states blocking semantics',
    /synchronous and blocking/.test(wfDef.description),
  );
  report(
    'workflow guidelines forbid working while the call runs',
    wfDef.promptGuidelines.some((g) => /blocks until the whole DAG finishes/.test(g)),
  );

  appendChildRule({ match: 'list the routes', reply: 'src/a.ts\nsrc/b.ts' });
  const runs = await manager.runTasks(parentId, [
    { prompt: 'list the routes' },
    { prompt: 'audit the config file' },
  ]);
  report(
    'both tasks completed',
    runs.every((r) => r.status === 'completed'),
    JSON.stringify(runs.map((r) => [r.label, r.status, r.error])),
  );
  report('task result = stub reply', runs[1].result === 'stub sub-agent result: audit the config file');
  const dirs = subagentDirs('parent-1');
  report('result.json written per child', dirs.length === 2, String(dirs.length));
  const transcriptOk = dirs.every((d) =>
    fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1', d, 'transcript.jsonl')),
  );
  report('transcript.jsonl written per child', transcriptOk);
  const listed = manager.list({});
  report('list() finds runs', listed.length === 2, String(listed.length));
  report(
    'list() status completed',
    listed.every((r) => r.status === 'completed'),
  );

  appendChildRule({ match: 'repair me', behavior: 'tool-then-empty' });
  const [repairRun] = await manager.runTasks(parentId, [{ prompt: 'repair me' }]);
  report(
    'repair re-prompt recovers result',
    repairRun.status === 'completed' && repairRun.result.startsWith('stub sub-agent result'),
    `${repairRun.status}:${repairRun.error}`,
  );
  const repairChildPrompts = childPrompts().filter(
    (p) => p.message.includes('repair me') || p.message.includes('final answer'),
  );
  report(
    'child was prompted twice (task + repair)',
    repairChildPrompts.length === 2,
    String(repairChildPrompts.length),
  );

  appendChildRule({ match: 'explode', behavior: 'fail' });
  const [failRun] = await manager.runTasks(parentId, [{ prompt: 'explode now' }]);
  report(
    'failing child surfaces error',
    failRun.status === 'failed' && failRun.error === 'stub child failure',
  );

  console.log('write mode (hands)');
  const childSessionRecords = () => {
    const file = path.join(STUB_STATE_DIR, 'subagent-sessions.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  };
  appendChildRule({ match: 'implement the widget', behavior: 'reply', reply: 'done: src/w.ts' });
  const [writeRun] = await manager.runTasks(parentId, [
    { prompt: 'implement the widget', mode: 'write', branch: 'feat-x/task-1' },
  ]);
  report('write task completes', writeRun.status === 'completed', `${writeRun.status}:${writeRun.error}`);
  const writeRec = childSessionRecords().at(-1);
  report(
    'write child receives hands tools',
    Array.isArray(writeRec?.tools) && writeRec.tools.join(',') === 'read,grep,find,ls,edit,write,bash',
    JSON.stringify(writeRec?.tools),
  );
  report(
    'write child gets hands-on contract (no commits)',
    typeof writeRec?.contract === 'string' &&
      writeRec.contract.includes('hands-on') &&
      writeRec.contract.includes('Never git commit'),
  );
  report(
    'read child contract stays read-only',
    childSessionRecords().some(
      (s) => typeof s.contract === 'string' && s.contract.includes('You are read-only'),
    ),
  );
  const writeMeta = readChildResults('parent-1').find((r) => r.prompt === 'implement the widget');
  report(
    'result.json records mode + branch',
    writeMeta?.mode === 'write' && writeMeta?.branch === 'feat-x/task-1',
    JSON.stringify([writeMeta?.mode, writeMeta?.branch]),
  );
  const preBad = childSessionRecords().length;
  const [badMode] = await manager.runTasks(parentId, [{ prompt: 'nope', mode: 'portal' }]);
  report(
    'invalid mode fails fast without child',
    badMode.status === 'failed' &&
      /invalid mode/.test(badMode.error) &&
      childSessionRecords().length === preBad,
    badMode.error,
  );
  report(
    'subagent description offers write mode',
    /mode "write" children get edit\/write\/bash/.test(subDef.description ?? ''),
  );
  report(
    'subagent schema exposes mode + branch',
    ['mode', 'branch'].every((k) => JSON.stringify(subDef.parameters).includes(k)),
  );

  console.log('write lane (per-cwd serialization)');
  const { SlotGovernor } = await import(pathToFileURL(path.join(NEST, 'governor.mjs')).href);
  const gov = new SlotGovernor({ globalMax: 4, providerMax: 4, modelMax: 4, writePerCwd: 1 });
  const govKey = { provider: 'stub', model: 'stub/pro' };
  const govSlot1 = await gov.waitForSlot(govKey, '/wt-a');
  report('governor blocks second writer in same lane', gov.tryAcquire(govKey, '/wt-a') === null);
  report('governor allows writer in another lane', gov.tryAcquire(govKey, '/wt-b') !== null);
  report('governor allows readers alongside writers', gov.tryAcquire(govKey, null) !== null);
  gov.release(govSlot1);
  report('governor frees lane on release', gov.tryAcquire(govKey, '/wt-a') !== null);
  report('limits expose writePerCwd', gov.limits.writePerCwd === 1, JSON.stringify(gov.limits));

  appendChildRule({ match: 'slow write', behavior: 'slow', ms: 200, reply: 'slow done' });
  const slowStart = Date.now();
  const sameCwd = await manager.runTasks(parentId, [
    { prompt: 'slow write a', mode: 'write', cwd: TMP },
    { prompt: 'slow write b', mode: 'write', cwd: TMP },
  ]);
  const sameCwdMs = Date.now() - slowStart;
  report(
    'same-cwd write tasks serialize',
    sameCwd.every((r) => r.status === 'completed') && sameCwdMs >= 380,
    `${sameCwdMs}ms`,
  );
  const parStart = Date.now();
  const diffCwd = await manager.runTasks(parentId, [
    { prompt: 'slow write c', mode: 'write', cwd: path.join(TMP, 'wt-a') },
    { prompt: 'slow write d', mode: 'write', cwd: path.join(TMP, 'wt-b') },
  ]);
  const diffCwdMs = Date.now() - parStart;
  report(
    'different-cwd write tasks run in parallel',
    diffCwd.every((r) => r.status === 'completed') && diffCwdMs < 380,
    `${diffCwdMs}ms`,
  );

  let badSpecErr = '';
  try {
    await manager.runWorkflow(parentId, {
      name: 'badmode',
      nodes: [{ id: 'a', prompt: 'p', model: 'stub-pro', thinking: 'off', mode: 'portal' }],
    });
  } catch (e) {
    badSpecErr = String(e?.message ?? e);
  }
  report('workflow rejects invalid node mode', /mode must be/.test(badSpecErr), badSpecErr);

  appendChildRule({ match: 'wf write task', behavior: 'reply', reply: 'wrote things' });
  const wfWrite = await manager.runWorkflow(parentId, {
    name: 'hands',
    nodes: [
      {
        id: 'imp',
        prompt: 'wf write task',
        model: 'stub-pro',
        thinking: 'off',
        mode: 'write',
        branch: 'feat-x/task-2',
      },
    ],
  });
  report('workflow write node runs', wfWrite.ok, wfWrite.error);
  const wfRec = childSessionRecords().at(-1);
  report(
    'workflow write node gets hands tools',
    Array.isArray(wfRec?.tools) && wfRec.tools.includes('write'),
    JSON.stringify(wfRec?.tools),
  );
  const wfMeta = readChildResults('parent-1').find((r) => r.prompt === 'wf write task');
  report(
    'workflow write node records mode + branch',
    wfMeta?.mode === 'write' && wfMeta?.branch === 'feat-x/task-2',
    JSON.stringify([wfMeta?.mode, wfMeta?.branch]),
  );

  console.log('tool result disk paths');
  const subTool = tools.find((t) => t.name === 'subagent');
  const shortExec = await subTool.execute('exec-1', { tasks: [{ prompt: 'path probe short' }] });
  const shortText = shortExec.content[0].text;
  const shortMeta = readChildResults('parent-1').find((r) => r.prompt === 'path probe short');
  const shortPath = path.join(SESSIONS_ROOT, '_subagents', 'parent-1', shortMeta.id, 'result.json');
  report('tool result names absolute result path', shortText.includes(shortPath), shortPath);
  report('named path exists on disk', fs.existsSync(shortPath));

  appendChildRule({ match: 'path probe long', reply: 'x'.repeat(6000) });
  const longExec = await subTool.execute('exec-2', { tasks: [{ prompt: 'path probe long' }] });
  const longText = longExec.content[0].text;
  const longMeta = readChildResults('parent-1').find((r) => r.prompt === 'path probe long');
  const longPath = path.join(SESSIONS_ROOT, '_subagents', 'parent-1', longMeta.id, 'result.json');
  report(
    'truncation marker carries the path',
    longText.includes(`[truncated - full result: ${longPath}]`),
    `len=${longText.length}`,
  );
  report(
    'full result persisted beyond cap',
    fs.existsSync(longPath) && (JSON.parse(fs.readFileSync(longPath, 'utf8')).result ?? '').length > 4000,
  );

  const unknownExec = await subTool
    .execute('exec-3', {
      tasks: [{ prompt: 'path probe unknown-model', model: 'nope/missing' }],
    })
    .then(
      (v) => v,
      (e) => e,
    );
  const unknownText = String(unknownExec.message ?? unknownExec?.content?.[0]?.text ?? '');
  report(
    'total failure throws error result for red display',
    unknownExec instanceof Error && unknownText.includes("[task-1] failed: unknown model 'nope/missing'"),
    unknownText.slice(0, 80),
  );
  report(
    'run without disk artifact omits phantom path',
    !unknownText.includes('result.json'),
    unknownText.slice(0, 80),
  );
  report('completed runs do not throw', shortExec && !shortExec.isError, '');

  console.log('subagent live feed');
  const feedUpdates = [];
  appendChildRule({ match: 'feed probe stream', behavior: 'stream', reply: 'streamed final answer' });
  const [feedRun] = await manager.runTasks(parentId, [{ prompt: 'feed probe stream' }], {
    onUpdate: (u) => {
      const t = u?.content?.[0]?.text;
      if (t) feedUpdates.push(t);
    },
  });
  report(
    'feed child completes without feed leaking into answer',
    feedRun.status === 'completed' && feedRun.result === 'streamed final answer',
    `${feedRun.status}:${feedRun.error}:${feedRun.result}`,
  );
  report(
    'feed carries status transitions',
    feedUpdates.some((t) => t.startsWith('[task-1] queued')) &&
      feedUpdates.some((t) => t.startsWith('[task-1] running')) &&
      feedUpdates.some((t) => t.startsWith('[task-1] completed')),
    JSON.stringify(feedUpdates.map((t) => t.split('\n')[0])),
  );
  report(
    'feed streams live child thinking',
    feedUpdates.some((t) => t.includes('thinking: thinking part')),
    (feedUpdates.find((t) => t.includes('thinking')) ?? '').split('\n').slice(0, 2).join(' | '),
  );
  const lastFeed = feedUpdates[feedUpdates.length - 1] ?? '';
  report(
    'feed commits child activity lines cumulatively',
    lastFeed.includes('thinking: thinking part two longer') &&
      lastFeed.includes('text: streamed final answer'),
    lastFeed.slice(-140),
  );

  const wfTool = tools.find((t) => t.name === 'workflow');
  appendChildRule({ match: 'explode quietly', behavior: 'fail' });
  const wfFail = await wfTool
    .execute('exec-4', {
      spec: {
        name: 'failspec',
        nodes: [{ id: 'a', prompt: 'explode quietly', model: 'stub-pro', thinking: 'off' }],
      },
    })
    .then(
      (v) => v,
      (e) => e,
    );
  const wfFailText = String(wfFail.message ?? wfFail?.content?.[0]?.text ?? '');
  report(
    'failed workflow throws error result for red display',
    wfFail instanceof Error && wfFailText.includes("workflow 'failspec' did not complete"),
    wfFailText.slice(0, 80),
  );

  const wf = {
    name: 'audit',
    nodes: [
      { id: 'scan', prompt: 'list the routes', model: 'stub-pro', thinking: 'off' },
      {
        id: 'audit',
        needs: ['scan'],
        forEach: 'scan',
        prompt: 'audit {{item}} closely',
        model: 'stub-pro',
        thinking: 'off',
      },
      {
        id: 'verify',
        needs: ['audit'],
        prompt: 'verify these findings: {{audit}}',
        model: 'stub-pro',
        thinking: 'off',
      },
    ],
  };
  const result = await manager.runWorkflow(parentId, wf, {});
  report('workflow completes', result.ok, result.error);
  report(
    'workflow output is the verify node result',
    result.output.includes('verify these findings'),
    result.output.slice(0, 80),
  );
  report('workflow node lines', result.nodes.length === 3, JSON.stringify(result.nodes));
  report(
    'workflow reports output file on disk',
    (result.outputFiles ?? []).length === 1 && fs.existsSync(result.outputFiles[0]),
    JSON.stringify(result.outputFiles),
  );
  const wfResults = readChildResults('parent-1');
  const auditResults = wfResults.filter((r) => String(r.label).startsWith('audit:audit#'));
  report(
    'forEach fanned out to 2 audit children',
    auditResults.length === 2,
    JSON.stringify(auditResults.map((r) => r.label)),
  );
  report(
    'audit children carried {{item}} from scan',
    auditResults.some((r) => r.result.includes('src/a.ts')) &&
      auditResults.some((r) => r.result.includes('src/b.ts')),
    JSON.stringify(auditResults.map((r) => r.result)),
  );

  let threw = '';
  try {
    await manager.runWorkflow(
      parentId,
      { nodes: [{ id: 'a', prompt: 'x', needs: ['a'], model: 'stub-pro', thinking: 'off' }] },
      {},
    );
  } catch (e) {
    threw = String(e?.message ?? e);
  }
  report('invalid workflow spec rejected before spawn', threw.includes('cannot need itself'), threw);

  appendChildRule({ match: 'hang tight', behavior: 'hang' });
  const hangPromise = manager.runTasks(parentId, [{ prompt: 'hang tight forever' }]);
  await delay(300);
  const liveList = manager.list({});
  report(
    'running child visible in list',
    liveList.some((r) => r.label === 'task-1' && r.status === 'running'),
    JSON.stringify(liveList.map((r) => [r.label, r.status])),
  );
  const runningIds = liveList.filter((r) => r.status === 'running').map((r) => r.id);
  report('exactly one running child', runningIds.length === 1, JSON.stringify(runningIds));
  const gcRunning = manager.gc({ all: true, dryRun: true });
  report(
    'gc skips running children',
    gcRunning.removed.every((r) => !runningIds.includes(r.id)),
    JSON.stringify(gcRunning.removed.map((r) => r.id)),
  );
  manager.abortForParent(parentId);
  const [hangRun] = await hangPromise;
  report('abort marks child aborted', hangRun.status === 'aborted', `${hangRun.status}:${hangRun.error}`);

  const dry = manager.gc({ session: parentId, dryRun: true });
  const totalDisk = subagentDirs('parent-1').length;
  report(
    'gc dry-run counts all terminal runs',
    dry.ok && dry.removed.length === totalDisk,
    `${dry.removed.length}/${totalDisk}`,
  );
  report('gc dry-run leaves files', subagentDirs('parent-1').length === totalDisk);
  const wipe = manager.gc({ session: parentId });
  report('gc removes session subtree', wipe.ok && wipe.removed.length === dry.removed.length);
  report(
    'gc actually freed the dirs',
    subagentDirs('parent-1').length === 0,
    String(subagentDirs('parent-1').length),
  );
  report('journal-free list after gc', manager.list({}).length === 0);

  const noTarget = manager.gc({});
  report('gc without target refused', !noTarget.ok);

  console.log('optimization hardening');
  const queuedManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId || id === parent2Id ? parentSession : null),
    limits: { globalMax: 1, providerMax: 1, modelMax: 1 },
  });
  appendChildRule({ match: 'hang tight', behavior: 'hang' });
  const parent2Id = parentId.replace('parent-1', 'parent-2');
  const twoSlow = queuedManager.runTasks(parent2Id, [
    { prompt: 'hang tight forever' },
    { prompt: 'quick reply please' },
  ]);
  await delay(300);
  const queuedList = queuedManager.list({});
  report(
    'second child queued behind governor cap',
    queuedList.some((r) => r.label === 'task-2' && r.status === 'queued'),
    JSON.stringify(queuedList.map((r) => [r.label, r.status])),
  );
  queuedManager.abortForParent(parent2Id);
  const [hangSlow, queuedRun] = await twoSlow;
  report('running child aborted', hangSlow.status === 'aborted', hangSlow.status);
  report(
    'queued child aborted without spawning',
    queuedRun.status === 'aborted' && !existsSyncSafe(parent2Id, queuedRun.id),
    `${queuedRun.status} dir=${existsSyncSafe(parent2Id, queuedRun.id)}`,
  );
  const promptsForParent2 = childPrompts().filter((p) => p.file.includes('parent-2'));
  report(
    'queued child consumed zero model prompts',
    promptsForParent2.length === 1,
    String(promptsForParent2.length),
  );

  appendChildRule({ match: 'unknown model probe', behavior: 'reply' });
  const [badModel] = await manager.runTasks(parentId, [
    { prompt: 'unknown model probe', model: 'nope/missing' },
  ]);
  report(
    'unknown model fails fast without child',
    badModel.status === 'failed' && badModel.error.includes('unknown model'),
    badModel.error,
  );

  const wipe2 = queuedManager.gc({ session: parent2Id });
  report(
    'gc prunes empty parent dir',
    wipe2.removed.length === 1 && !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-2')),
    JSON.stringify(wipe2.removed.map((r) => r.id)),
  );

  console.log('thinking levels');
  const childSessions = () => {
    const file = path.join(STUB_STATE_DIR, 'subagent-sessions.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  };
  appendChildRule({ match: 'think hard', behavior: 'reply', reply: 'thought about it' });
  const rHigh = await manager.runWorkflow(parentId, {
    name: 'think',
    nodes: [{ id: 'a', prompt: 'think hard', model: 'stub-pro', thinking: 'high' }],
  });
  report('node thinking=high runs', rHigh.ok, rHigh.error);
  report(
    'child session created with thinking high',
    childSessions().some((s) => s.thinkingLevel === 'high'),
    JSON.stringify(childSessions().map((s) => s.thinkingLevel)),
  );
  const highMeta = readChildResults('parent-1').find((r) => r.label === 'think:a');
  report('result.json records thinking level', highMeta?.thinking === 'high', String(highMeta?.thinking));

  const rXhigh = await manager.runWorkflow(parentId, {
    name: 'tx',
    nodes: [{ id: 'a', prompt: 'never runs', model: 'stub-pro', thinking: 'xhigh' }],
  });
  report(
    'unsupported level fails with model id in error',
    !rXhigh.ok && rXhigh.error.includes("unsupported thinking level 'xhigh' for model stub-pro"),
    rXhigh.error,
  );
  report(
    'unsupported level error lists the supported levels',
    !rXhigh.ok && /\(supported: .+\)/.test(rXhigh.error),
    rXhigh.error,
  );
  report(
    'unsupported level spawned zero sessions',
    !childSessions().some((s) => s.thinkingLevel === 'xhigh'),
  );

  const [miniLow] = await manager.runTasks(parentId, [
    { prompt: 'mini low probe', model: 'stub/stub-mini', thinking: 'low' },
  ]);
  report(
    'non-reasoning model rejects low',
    miniLow.status === 'failed' &&
      miniLow.error === "unsupported thinking level 'low' for model stub-mini (supported: off)",
    miniLow.error,
  );
  const [miniOff] = await manager.runTasks(parentId, [
    { prompt: 'mini off probe', model: 'stub/stub-mini', thinking: 'off' },
  ]);
  report('explicit off accepted on non-reasoning model', miniOff.status === 'completed', miniOff.error);

  const [defaultTask] = await manager.runTasks(parentId, [{ prompt: 'default thinking probe' }]);
  const defaultMeta = readChildResults('parent-1').find((r) => r.id === defaultTask.id);
  report('thinking unset records null', defaultMeta?.thinking === null, String(defaultMeta?.thinking));
  report(
    'no child ever created at unsupported level',
    childSessions().length > 0 && childSessions().every((s) => s.thinkingLevel !== 'xhigh'),
  );

  manager.gc({ session: parentId });
  report('thinking test runs cleaned up', !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1')));

  console.log('provider error surfacing');
  appendChildRule({
    match: 'provider dies',
    behavior: 'provider-error',
    reply: '401 authentication_error api_key_expired (provider opencode)',
  });
  const promptsBeforeErr = childPrompts().length;
  const [errRun] = await manager.runTasks(parentId, [
    { prompt: 'provider dies now', model: 'stub/stub-flash', thinking: 'low' },
  ]);
  report(
    'provider error fails the run with the provider message',
    errRun.status === 'failed' && errRun.error.includes('provider error:') && errRun.error.includes('401'),
    errRun.error,
  );
  const errPrompts = childPrompts()
    .slice(promptsBeforeErr)
    .map((p) => p.message);
  report('no repair nudge after provider error', errPrompts.length === 1, JSON.stringify(errPrompts));
  const errMeta = readChildResults('parent-1').find((r) => r.id === errRun.id);
  report(
    'result.json carries errorDetail + transcript path',
    String(errMeta?.errorDetail ?? '').includes('401') &&
      typeof errMeta?.transcript === 'string' &&
      fs.existsSync(errMeta.transcript),
    JSON.stringify([errMeta?.errorDetail, errMeta?.transcript]),
  );

  console.log('thinking floor mapping');
  appendChildRule({ match: 'flash probe', behavior: 'reply', reply: 'flash done' });
  const [flashRun] = await manager.runTasks(parentId, [
    { prompt: 'flash probe off', model: 'stub/stub-flash', thinking: 'off' },
  ]);
  report(
    'off maps to model floor on ladder without off',
    flashRun.status === 'completed',
    `${flashRun.status}:${flashRun.error}`,
  );
  const flashMeta = readChildResults('parent-1').find((r) => r.id === flashRun.id);
  report(
    'result.json records requested + applied thinking',
    flashMeta?.thinking === 'off' && flashMeta?.thinkingApplied === 'low',
    JSON.stringify([flashMeta?.thinking, flashMeta?.thinkingApplied]),
  );
  report(
    'child session ran at the mapped floor',
    childSessions().some((s) => s.file.includes(flashRun.id) && s.thinkingLevel === 'low'),
    JSON.stringify(childSessions().map((s) => [s.file.split('/').pop(), s.thinkingLevel])),
  );
  const [flashMin] = await manager.runTasks(parentId, [
    { prompt: 'flash probe minimal', model: 'stub/stub-flash', thinking: 'minimal' },
  ]);
  report('minimal maps to the floor too', flashMin.status === 'completed', flashMin.error);
  const [flashBad] = await manager.runTasks(parentId, [
    { prompt: 'flash probe unsupported', model: 'stub/stub-flash', thinking: 'medium' },
  ]);
  report(
    'genuinely unsupported level still fails',
    flashBad.status === 'failed' &&
      flashBad.error.includes("unsupported thinking level 'medium' for model stub-flash"),
    flashBad.error,
  );
  appendChildRule({ match: 'flash defaults', behavior: 'reply', reply: 'defaults done' });
  const wfFloor = await manager.runWorkflow(parentId, {
    name: 'floorspec',
    defaults: { model: 'stub/stub-flash', thinking: 'off', timeout: 'none' },
    nodes: [{ id: 'a', prompt: 'flash defaults work' }],
  });
  report('workflow defaults fill model + thinking', wfFloor.ok, wfFloor.error);
  const floorMeta = readChildResults('parent-1').find((r) => r.label === 'floorspec:a');
  report(
    'workflow defaults node ran at floor with none timeout',
    floorMeta?.thinkingApplied === 'low' && floorMeta?.timeoutMs === null,
    JSON.stringify([floorMeta?.thinking, floorMeta?.thinkingApplied, floorMeta?.timeoutMs]),
  );
  manager.gc({ session: parentId });

  console.log('per-node timeout');
  appendChildRule({ match: 'hang tight', behavior: 'hang' });
  const killStart = Date.now();
  const wfTimeout = await manager.runWorkflow(parentId, {
    name: 'quickkill',
    nodes: [{ id: 'a', prompt: 'hang tight but bounded', model: 'stub-pro', thinking: 'off', timeout: 300 }],
  });
  const killMs = Date.now() - killStart;
  report(
    'node timeout kills a hung child quickly',
    !wfTimeout.ok && wfTimeout.error.includes('a: timed out') && killMs < 2000,
    `${wfTimeout.error} (${killMs}ms)`,
  );
  const toMeta = readChildResults('parent-1').find((r) => r.label === 'quickkill:a');
  report(
    'result.json flags timedOut + timeoutMs',
    toMeta?.timedOut === true && toMeta?.timeoutMs === 300,
    JSON.stringify([toMeta?.timedOut, toMeta?.timeoutMs]),
  );
  report(
    'timed-out node carries the transcript path',
    typeof toMeta?.transcript === 'string' && fs.existsSync(toMeta.transcript),
    String(toMeta?.transcript),
  );
  const noneStart = Date.now();
  const releaseTimer = setTimeout(() => {
    fs.writeFileSync(path.join(STUB_STATE_DIR, 'release'), 'go');
  }, 400);
  const wfNone = await manager.runWorkflow(parentId, {
    name: 'unbounded',
    defaults: { timeout: 'none' },
    nodes: [{ id: 'a', prompt: 'hang tight but released', model: 'stub-pro', thinking: 'off' }],
  });
  clearTimeout(releaseTimer);
  try {
    fs.rmSync(path.join(STUB_STATE_DIR, 'release'));
  } catch {}
  const noneMs = Date.now() - noneStart;
  report(
    "timeout 'none' lets the child settle instead of killing it",
    wfNone.ok && noneMs >= 380,
    `${wfNone.error} (${noneMs}ms)`,
  );
  manager.gc({ session: parentId });

  console.log('orphan service teardown sweep');
  const { sweepRunServices, isProcessAlive } = await import(
    pathToFileURL(path.join(NEST, 'teardown.mjs')).href
  );
  const spawnOrphan = (cwd) =>
    new Promise((resolve) => {
      const sh = spawn('sh', ['-c', 'sleep 30 & echo $!'], {
        cwd,
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      sh.stdout.on('data', (c) => (out += c));
      sh.on('exit', () => resolve({ pid: Number(out.trim()), pgid: sh.pid }));
    });
  const svcRoot = path.join(TMP, 'svc-root');
  const pidsDir = path.join(svcRoot, '.studio', 'state', 'instances', 'inst', 'pids');
  fs.mkdirSync(pidsDir, { recursive: true });
  const orphan = await spawnOrphan(svcRoot);
  await delay(150);
  const orphanPidFile = path.join(pidsDir, 'backend.json');
  fs.writeFileSync(
    orphanPidFile,
    `${JSON.stringify({ pid: orphan.pid, pgid: orphan.pgid, service: 'backend', instance: 'inst', cwd: svcRoot })}\n`,
  );
  const foreignPidFile = path.join(pidsDir, 'foreign.json');
  fs.writeFileSync(
    foreignPidFile,
    `${JSON.stringify({ pid: process.pid, pgid: process.pid, service: 'web', instance: 'inst', cwd: PRODUCT_ROOT })}\n`,
  );
  const sweep = await sweepRunServices(svcRoot);
  report(
    'sweep kills the orphaned service and cleans its pidfile',
    sweep.killed.length === 1 && sweep.killed[0].pid === orphan.pid && !fs.existsSync(orphanPidFile),
    JSON.stringify(sweep.killed),
  );
  await delay(100);
  report('orphan process is dead', !isProcessAlive(orphan.pid), `pid ${orphan.pid}`);
  report(
    'sweep spares the foreign-cwd process and keeps its pidfile',
    sweep.skipped.some((s) => s.pid === process.pid) && fs.existsSync(foreignPidFile),
    JSON.stringify(sweep.skipped),
  );
  const orphan2 = await spawnOrphan(svcRoot);
  await delay(150);
  fs.writeFileSync(
    orphanPidFile,
    `${JSON.stringify({ pid: orphan2.pid, pgid: orphan2.pid, service: 'backend', instance: 'inst', cwd: svcRoot })}\n`,
  );
  const prevCwdEnv = process.env.PI_STUDIO_CWD;
  process.env.PI_STUDIO_CWD = svcRoot;
  const guarded = await sweepRunServices(svcRoot);
  report(
    'sweep never touches the shared workspace root instances',
    guarded.killed.length === 0 && fs.existsSync(orphanPidFile),
    JSON.stringify(guarded.killed),
  );
  process.env.PI_STUDIO_CWD = prevCwdEnv;
  const sweep2 = await sweepRunServices(svcRoot);
  report('guard lifted: sweep kills the remaining orphan', sweep2.killed.length === 1);
  report(
    'sweep on a root without pidfiles is a no-op',
    (await sweepRunServices(path.join(TMP, 'nothing-here'))).killed.length === 0,
  );

  return { manager, parentId };
}

async function httpTests() {
  console.log('backend http surface');
  const port = await freePort();
  const child = spawn('node', ['src/pi-studio/server/index.mjs'], {
    cwd: PRODUCT_ROOT,
    env: {
      ...process.env,
      PI_STUDIO_PORT: String(port),
      PI_STUDIO_HOST: '127.0.0.1',
      PI_STUDIO_SESSIONS: SESSIONS_ROOT,
      PI_STUDIO_CWD: TMP,
      PI_STUDIO_DB_PATH: DB_PATH,
      PI_SDK_DIR: STUB_SDK,
      STUB_STATE_DIR,
    },
    stdio: [
      'ignore',
      fs.openSync(path.join(TMP, 'http-backend.log'), 'a'),
      fs.openSync(path.join(TMP, 'http-backend.log'), 'a'),
    ],
  });
  try {
    let up = false;
    for (let i = 0; i < 90 && !up; i++) {
      try {
        const h = await getJson(port, '/api/health');
        up = h?.ok === true;
      } catch {}
      if (!up) await delay(250);
    }
    report('backend healthy', up);
    if (!up) return;
    fs.mkdirSync(path.join(SESSIONS_ROOT, '--tmp--'), { recursive: true });
    fs.writeFileSync(
      path.join(SESSIONS_ROOT, '--tmp--', '2025-real-session.jsonl'),
      `${JSON.stringify({ type: 'session', id: 's', timestamp: new Date().toISOString(), cwd: TMP })}\n`,
    );
    fs.mkdirSync(path.join(SESSIONS_ROOT, '_subagents', 'hidden', 'child-1'), { recursive: true });
    fs.writeFileSync(path.join(SESSIONS_ROOT, '_subagents', 'hidden', 'child-1', 'transcript.jsonl'), '{}\n');
    fs.writeFileSync(
      path.join(SESSIONS_ROOT, '_subagents', 'hidden', 'child-1', 'result.json'),
      `${JSON.stringify({ id: 'child-1', status: 'completed', label: 'hidden-run', result: 'secret', prompt: 'p', startedAt: Date.now(), finishedAt: Date.now() })}\n`,
    );

    const sessions = await getJson(port, '/api/sessions');
    const files = (sessions?.sessions ?? []).map((s) => s.file ?? '');
    report(
      'chat list hides _subagents, shows real sessions',
      files.some((f) => f.includes('2025-real-session')) && files.every((f) => !f.includes('_subagents')),
      JSON.stringify(files),
    );

    const runs = await getJson(port, '/api/subagents');
    report(
      'GET /api/subagents lists disk runs',
      runs?.runs?.length === 1 && runs.runs[0].label === 'hidden-run',
      JSON.stringify(runs?.runs?.map((r) => r.label)),
    );

    const filtered = await getJson(port, '/api/subagents?session=--tmp--%2Fnone.jsonl');
    report('GET /api/subagents?session filters', filtered?.runs?.length === 0);

    const refused = await postJson(port, '/api/subagents/gc', {});
    report('gc without target → 400', refused.status === 400, String(refused.status));

    const dry = await postJson(port, '/api/subagents/gc', { all: true, dryRun: true });
    report(
      'gc dry-run via http',
      dry.status === 200 && dry.json.removed.length === 1,
      JSON.stringify(dry.json?.removed),
    );
    report(
      'dry run did not delete',
      fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'hidden', 'child-1', 'result.json')),
    );

    const wiped = await postJson(port, '/api/subagents/gc', { all: true });
    report('gc via http deletes', wiped.status === 200 && wiped.json.removed.length === 1);
    report(
      'subagents dir empty after gc',
      !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'hidden', 'child-1')),
    );
  } finally {
    child.kill('SIGTERM');
    await delay(300);
    if (!child.killed) child.kill('SIGKILL');
  }
}

(async () => {
  console.log('check:subagents');
  await engineTests();
  await managerTests();
  await httpTests();
  console.log(failed ? 'check:subagents FAILED' : 'check:subagents OK');
  process.exit(failed ? 1 : 0);
})();
