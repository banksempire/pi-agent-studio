// check:subagents — workflow runner contract: model/thinking resolution (session
// inheritance, provider-qualified overrides), seconds timeouts (unbounded default), provider-error
// surfacing, teardown sweep, feed, governor lanes, gc, http surface.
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

function postJson(port, p, body, timeoutMs = 0) {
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
    let timedOut = false;
    req.on('error', () => {
      if (!timedOut) reject(new Error('request failed'));
    });
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        timedOut = true;
        req.destroy();
        resolve({ status: 0, json: null });
      });
    }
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
      { id: 'a', prompt: 'do a', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'b', needs: ['a'], prompt: 'use {{a}}', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'c', needs: ['a'], prompt: 'also {{a}}', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'd', needs: ['b', 'c'], prompt: 'final {{b}} {{c}}', model: 'stub/stub-pro', thinking: 'off' },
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
          { id: 'a', prompt: 'x', model: 'prov/m', thinking: 'off' },
          { id: 'a', prompt: 'y', model: 'prov/m', thinking: 'off' },
        ],
      },
      'duplicate',
    ],
    [
      'unknown need',
      { nodes: [{ id: 'a', prompt: 'x', needs: ['zz'], model: 'prov/m', thinking: 'off' }] },
      "unknown node 'zz'",
    ],
    [
      'cycle',
      {
        nodes: [
          { id: 'a', prompt: 'x', needs: ['b'], model: 'prov/m', thinking: 'off' },
          { id: 'b', prompt: 'y', needs: ['a'], model: 'prov/m', thinking: 'off' },
        ],
      },
      'cycle',
    ],
    [
      'unknown ref',
      { nodes: [{ id: 'a', prompt: 'see {{ghost}}', model: 'prov/m', thinking: 'off' }] },
      "unknown node '{{ghost}}'",
    ],
    [
      'ref without needs',
      {
        nodes: [
          { id: 'a', prompt: 'x', model: 'prov/m', thinking: 'off' },
          { id: 'b', prompt: 'use {{a}}', model: 'prov/m', thinking: 'off' },
        ],
      },
      'does not list it in needs',
    ],
    [
      'item without forEach',
      { nodes: [{ id: 'a', prompt: 'item {{item}}', model: 'prov/m', thinking: 'off' }] },
      'without forEach',
    ],
    [
      'forEach not in needs',
      {
        nodes: [
          { id: 'a', prompt: 'x', model: 'prov/m', thinking: 'off' },
          { id: 'b', forEach: 'a', prompt: 'go {{item}}', model: 'prov/m', thinking: 'off' },
        ],
      },
      'must also be listed in needs',
    ],
    [
      'bad output',
      { nodes: [{ id: 'a', prompt: 'x', model: 'prov/m', thinking: 'off' }], output: 'zz' },
      'unknown',
    ],
    [
      'self need',
      { nodes: [{ id: 'a', prompt: 'x', needs: ['a'], model: 'prov/m', thinking: 'off' }] },
      'cannot need itself',
    ],
    [
      'bad thinking level',
      { nodes: [{ id: 'a', prompt: 'x', model: 'prov/m', thinking: 'banana' }] },
      'thinking must be one of',
    ],
    [
      'model override without thinking',
      { nodes: [{ id: 'a', prompt: 'x', model: 'prov/m' }] },
      'thinking is required when overriding the model',
    ],
  ];
  for (const [name, spec, expect] of cases) {
    const r = engine.validateSpec(spec);
    report(`rejects: ${name}`, !r.ok && r.error.includes(expect), r.error ?? 'accepted');
  }
  const vThink = engine.validateSpec({
    nodes: [{ id: 'a', prompt: 'x', model: 'prov/m', thinking: 'high' }],
  });
  report(
    'thinking level normalized to node',
    vThink.ok && vThink.normalized.nodes[0].thinking === 'high',
    JSON.stringify(vThink.normalized?.nodes?.[0]?.thinking),
  );
  const vPlain = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'bare node valid: session inheritance is the default',
    vPlain.ok && vPlain.normalized.nodes[0].model === null,
    vPlain.error ?? '',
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
  const refBlockText = engine.interpolatePrompt(
    'see {{a}}',
    new Map([['a', { status: 'completed', text: 'RESULT-A' }]]),
    new Map([['a', 41]]),
  );
  report(
    'interpolation with post ids inlines the compact reference block',
    refBlockText === "see [forum post #41 — node 'a' completed — preview: RESULT-A]",
    refBlockText,
  );
  const previewBlockText = engine.interpolatePrompt(
    '{{a}}',
    new Map([['a', { status: 'failed', text: 'x'.repeat(600) }]]),
    new Map([['a', 42]]),
  );
  report(
    'reference block previews truncate near 500 chars with ellipsis',
    previewBlockText.startsWith("[forum post #42 — node 'a' failed — preview: ") &&
      previewBlockText.endsWith('…]') &&
      previewBlockText.length < 560,
    String(previewBlockText.length),
  );
  const vThread = engine.validateSpec({ thread: 41, nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.thread positive integer normalizes',
    vThread.ok && vThread.normalized.thread === 41,
    vThread.error ?? JSON.stringify(vThread.normalized?.thread),
  );
  const vThreadStr = engine.validateSpec({ thread: '41', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.thread numeric string accepted',
    vThreadStr.ok && vThreadStr.normalized.thread === 41,
    vThreadStr.error ?? '',
  );
  const vThreadBad = engine.validateSpec({ thread: 'abc', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.thread non-integer rejected',
    !vThreadBad.ok && vThreadBad.error.includes('positive integer'),
    vThreadBad.error ?? 'accepted',
  );
  const vThreadZero = engine.validateSpec({ thread: 0, nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.thread zero rejected',
    !vThreadZero.ok && vThreadZero.error.includes('positive integer'),
    vThreadZero.error ?? 'accepted',
  );
  const vThreadAbsent = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.thread absent normalizes to null',
    vThreadAbsent.ok && vThreadAbsent.normalized.thread === null,
    JSON.stringify(vThreadAbsent.normalized?.thread),
  );
  const vFailBad = engine.validateSpec({ failure: 'boom', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.failure invalid mode rejected',
    !vFailBad.ok && vFailBad.error.includes('spec.failure must be one of isolate|abort-all'),
    vFailBad.error ?? 'accepted',
  );
  const vFailDefault = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.failure defaults to isolate',
    vFailDefault.ok && vFailDefault.normalized.failure === 'isolate',
    JSON.stringify(vFailDefault.normalized?.failure),
  );
  const vFailAbort = engine.validateSpec({ failure: 'abort-all', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.failure abort-all normalizes',
    vFailAbort.ok && vFailAbort.normalized.failure === 'abort-all',
    vFailAbort.error ?? '',
  );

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

  console.log('spec contract (qualified overrides, session inheritance, seconds timeouts)');
  const vInherit = engine.validateSpec({ name: 'inh', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'node without model/thinking validates (session inheritance is the default)',
    vInherit.ok &&
      vInherit.normalized.nodes[0].model === null &&
      vInherit.normalized.nodes[0].thinking === null,
    JSON.stringify(vInherit.normalized?.nodes?.[0]),
  );
  const vQualified = engine.validateSpec({
    nodes: [{ id: 'a', prompt: 'x', model: 'prov/model-x', thinking: 'low' }],
  });
  report(
    'qualified override + thinking flows through normalization',
    vQualified.ok &&
      vQualified.normalized.nodes[0].model === 'prov/model-x' &&
      vQualified.normalized.nodes[0].thinking === 'low',
    vQualified.error ?? '',
  );
  const vBare = engine.validateSpec({
    nodes: [{ id: 'a', prompt: 'x', model: 'bare-model', thinking: 'low' }],
  });
  report(
    'bare model id rejected as ambiguous',
    !vBare.ok &&
      vBare.error.includes("must be provider-qualified 'provider/model'") &&
      vBare.error.includes('bare-model'),
    vBare.error,
  );
  const vNoThink = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', model: 'prov/model-x' }] });
  report(
    'model override without thinking rejected',
    !vNoThink.ok && vNoThink.error.includes('thinking is required when overriding the model'),
    vNoThink.error,
  );
  const vThinkOnly = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', thinking: 'high' }] });
  report(
    'thinking alone valid (session model + explicit thinking)',
    vThinkOnly.ok &&
      vThinkOnly.normalized.nodes[0].model === null &&
      vThinkOnly.normalized.nodes[0].thinking === 'high',
    vThinkOnly.error ?? '',
  );
  const vTo = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', timeout: 5 }] });
  report(
    'timeout in seconds flows to node',
    vTo.ok && vTo.normalized.nodes[0].timeout === 5,
    vTo.error ?? '',
  );
  const vToAbsent = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'timeout absent means unbounded (null)',
    vToAbsent.ok && vToAbsent.normalized.nodes[0].timeout === null,
  );
  const vToZero = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', timeout: 0 }] });
  report(
    'timeout zero rejected',
    !vToZero.ok && vToZero.error.includes('positive number of seconds'),
    vToZero.error,
  );
  const vToNeg = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', timeout: -2 }] });
  report(
    'timeout negative rejected',
    !vToNeg.ok && vToNeg.error.includes('positive number of seconds'),
    vToNeg.error,
  );
  const vToNone = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', timeout: 'none' }] });
  report(
    "timeout 'none' no longer part of the contract",
    !vToNone.ok && vToNone.error.includes('positive number of seconds'),
    vToNone.error,
  );
  const vDefaults = engine.validateSpec({ defaults: { model: 'prov/m' }, nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.defaults block rejected',
    !vDefaults.ok && vDefaults.error.includes('spec.defaults is not supported'),
    vDefaults.error,
  );

  console.log('model resolution (qualified only)');
  const { resolveModel } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const zaiModel = {
    provider: 'zai-coding-cn',
    id: 'glm-5.3-flash',
    reasoning: true,
    thinkingLevelMap: { low: 'low', high: 'high' },
  };
  const ocModel = {
    provider: 'opencode',
    id: 'glm-5.3-flash',
    reasoning: true,
    thinkingLevelMap: { low: 'low', high: 'high' },
  };
  const modelParent = { model: zaiModel, modelRuntime: { getAvailableSnapshot: () => [ocModel, zaiModel] } };
  report(
    'bare id never resolves (caller teaches the qualified form)',
    resolveModel(modelParent, 'glm-5.3-flash') === undefined,
  );
  report(
    'qualified id resolves exactly',
    resolveModel(modelParent, 'opencode/glm-5.3-flash') === ocModel &&
      resolveModel(modelParent, 'zai-coding-cn/glm-5.3-flash') === zaiModel,
  );
  report('qualified id is case-insensitive', resolveModel(modelParent, 'OpenCode/GLM-5.3-Flash') === ocModel);
  report('unknown qualified id stays undefined', resolveModel(modelParent, 'nope/missing') === undefined);
  report('no wanted returns the session model', resolveModel(modelParent) === zaiModel);
  const { resolveModelAndThinking } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const inherit = resolveModelAndThinking({ model: zaiModel, thinkingLevel: 'low' }, undefined, undefined);
  report(
    'omitted model+thinking inherit the session pair',
    inherit.model === zaiModel && inherit.thinking?.level === 'low' && !inherit.thinking.mapped,
    JSON.stringify([inherit.model?.id, inherit.thinking]),
  );
  const overrideNoThink = resolveModelAndThinking(modelParent, 'opencode/glm-5.3-flash', undefined);
  report(
    'override without thinking rejected',
    overrideNoThink.error?.includes('thinking is required when overriding the model'),
    overrideNoThink.error,
  );
  const bareOverride = resolveModelAndThinking(modelParent, 'glm-5.3-flash', 'low');
  report(
    'bare override rejected with qualified-form guidance',
    bareOverride.error?.includes("must be provider-qualified 'provider/model'"),
    bareOverride.error,
  );
}

async function compatTests() {
  console.log('subagent-compat display mapping');
  const { toDisplayMessage } = await import(pathToFileURL(path.join(NEST, 'sdk-bridge.mjs')).href);
  const stable = (v) => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, stable(v[k])]),
      );
    return v;
  };
  const rendered = toDisplayMessage({
    role: 'assistant',
    content: [
      {
        type: 'toolCall',
        id: 'c1',
        name: 'subagent',
        arguments: {
          tasks: [
            { prompt: 'scan the routes', mode: 'read' },
            { prompt: 'write the thing', mode: 'write', label: 'w1', branch: 'feat/x', cwd: '/tmp/x' },
          ],
        },
      },
    ],
  });
  const call = rendered.toolCalls[0];
  report('subagent toolCall renders as workflow', call.name === 'workflow', call.name);
  const spec = JSON.parse(call.args);
  report(
    'subagent tasks map to flat workflow spec nodes',
    JSON.stringify(stable(spec)) ===
      JSON.stringify(
        stable({
          spec: {
            name: 'subagent',
            nodes: [
              { id: 'task-1', prompt: 'scan the routes', mode: 'read' },
              { id: 'w1', prompt: 'write the thing', mode: 'write', branch: 'feat/x', cwd: '/tmp/x' },
            ],
          },
        }),
      ),
    call.args,
  );
  const passthrough = toDisplayMessage({
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'ls' } }],
  }).toolCalls[0];
  report(
    'non-subagent toolCall passes through unchanged',
    passthrough.name === 'bash' && passthrough.args === JSON.stringify({ command: 'ls' }, null, 1),
    JSON.stringify([passthrough.name, passthrough.args]),
  );
  const noArgs = toDisplayMessage({
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'c3', name: 'subagent' }],
  }).toolCalls[0];
  report(
    'subagent toolCall without arguments renders empty args',
    noArgs.name === 'workflow' && noArgs.args === '',
    JSON.stringify([noArgs.name, noArgs.args]),
  );
  const toolResult = toDisplayMessage({
    role: 'toolResult',
    content: [{ type: 'text', text: 'done' }],
    toolCallId: 'c1',
    toolName: 'subagent',
    isError: false,
  });
  report('subagent toolResult renders as workflow', toolResult.toolName === 'workflow', toolResult.toolName);
}

async function managerTests() {
  console.log('sub-agent manager (stub sdk)');
  const { createSubagentManager, SUBAGENTS_DIRNAME, FORUM_MAINTAINER_CAPABILITY } = await import(
    pathToFileURL(path.join(NEST, 'subagents.mjs')).href
  );
  const stub = await import(pathToFileURL(path.join(STUB_SDK, 'dist', 'index.js')).href);
  report('SUBAGENTS_DIRNAME', SUBAGENTS_DIRNAME === '_subagents');

  const parent = 'parent-1.jsonl';
  const parentId = path.join(SESSIONS_ROOT, '--tmp--', parent);
  const parentSession = {
    model: stub.STUB_RUNTIME_MODELS[0],
    thinkingLevel: 'low',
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
  report(
    'tool: workflow + forum tools registered',
    tools.map((t) => t.name).join(',') === 'workflow,forum-read,forum-write',
  );
  const commandUnion = (t) => (t?.parameters?.properties?.command?.anyOf ?? []).map((l) => l.const).join(',');
  const writeTool = tools.find((t) => t.name === 'forum-write');
  const readTool = tools.find((t) => t.name === 'forum-read');
  report(
    'main forum-write exposes board + run commands without maintainer ops',
    commandUnion(writeTool) === 'post,reply,start-run,promote' &&
      !writeTool.description.includes('forum-maintainer capability'),
    commandUnion(writeTool),
  );
  const capWrite = manager
    .toolsFor(parentId, { capability: FORUM_MAINTAINER_CAPABILITY })
    .find((t) => t.name === 'forum-write');
  report(
    'forum-maintainer capability adds status + archive to the write surface',
    commandUnion(capWrite) === 'post,reply,start-run,promote,status,archive' &&
      capWrite.description.includes('forum-maintainer capability'),
    commandUnion(capWrite),
  );
  report(
    'non-maintainer capability leaves the write surface untouched',
    commandUnion(
      manager.toolsFor(parentId, { capability: 'other-cap' }).find((t) => t.name === 'forum-write'),
    ) === 'post,reply,start-run,promote',
  );
  report(
    'forum-read exposes the unrestricted read surface',
    commandUnion(readTool) === 'show,search,run,list,digest,topics',
    commandUnion(readTool),
  );
  report(
    'degraded forum-read reports the unconfigured store',
    String((await readTool.execute('deg-1', { command: 'topics' }))?.content?.[0]?.text ?? '').includes(
      'forum store is not configured',
    ),
  );
  report(
    'degraded forum-write reports the unconfigured store',
    String(
      (
        await writeTool.execute('deg-2', {
          command: 'post',
          topic: 'misc',
          kind: 'note',
          title: 't',
          body: 'b',
        })
      )?.content?.[0]?.text ?? '',
    ).includes('forum store is not configured'),
  );

  const wfDef = tools.find((t) => t.name === 'workflow');
  report(
    'workflow guidelines tell the model not to mirror its own thinking level',
    wfDef.promptGuidelines.some((g) => /omitting model and thinking inherits/.test(g)),
  );
  report(
    'workflow description states blocking semantics',
    /synchronous and blocking/.test(wfDef.description),
  );
  report(
    'workflow description documents readiness scheduling',
    /launches the moment all of its needs are terminal/.test(wfDef.description),
  );
  report(
    'workflow description documents failure isolation and abort-all',
    wfDef.description.includes('skips its transitive dependents') && wfDef.description.includes('abort-all'),
  );
  report(
    'workflow schema documents spec.failure',
    wfDef.parameters.properties.spec.description.includes('failure?') &&
      wfDef.parameters.properties.spec.description.includes('isolate') &&
      wfDef.parameters.properties.spec.description.includes('abort-all'),
  );
  report(
    'workflow guidelines describe natural-completion blocking semantics',
    wfDef.promptGuidelines.some((g) => /runs to natural completion/.test(g)),
  );

  appendChildRule({ match: 'list the routes', reply: 'src/a.ts\nsrc/b.ts' });
  const par = await manager.runWorkflow(parentId, {
    name: 'parallel',
    nodes: [
      { id: 'routes', prompt: 'list the routes' },
      { id: 'audit', prompt: 'audit the config file' },
    ],
  });
  report(
    'both nodes completed',
    par.ok && par.nodes.every((l) => l.startsWith('completed')),
    JSON.stringify(par.nodes),
  );
  report(
    'node result = stub reply',
    readChildResults('parent-1').find((r) => r.prompt === 'audit the config file')?.result ===
      'stub sub-agent result: audit the config file',
  );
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
  const repairWf = await manager.runWorkflow(parentId, {
    name: 'repair',
    nodes: [{ id: 'a', prompt: 'repair me' }],
  });
  report(
    'repair re-prompt recovers result',
    repairWf.ok && repairWf.output.startsWith('stub sub-agent result'),
    `${repairWf.ok}:${repairWf.error}`,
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
  const failWf = await manager.runWorkflow(parentId, {
    name: 'failwf',
    nodes: [{ id: 'a', prompt: 'explode now' }],
  });
  report(
    'failing workflow reports the node error',
    !failWf.ok && failWf.error.includes('a: stub child failure'),
    failWf.error,
  );
  report(
    'failing child surfaces error on disk',
    readChildResults('parent-1').some(
      (r) => r.prompt === 'explode now' && r.status === 'failed' && r.error === 'stub child failure',
    ),
  );

  const childSessionRecords = () => {
    const file = path.join(STUB_STATE_DIR, 'subagent-sessions.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  };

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

  console.log('governor fifo pool (skip-when-blocked, per-caller share)');
  report(
    'perCallerMax defaults to half the global cap',
    new SlotGovernor({ globalMax: 4 }).limits.perCallerMax === 2,
  );
  report(
    'perCallerMax floors at 1 for tiny global caps',
    new SlotGovernor({ globalMax: 1 }).limits.perCallerMax === 1,
  );
  report(
    'perCallerMax override is kept',
    new SlotGovernor({ globalMax: 4, perCallerMax: 3 }).limits.perCallerMax === 3,
  );
  report(
    'invalid perCallerMax falls back to the derived default',
    new SlotGovernor({ globalMax: 4, perCallerMax: 0 }).limits.perCallerMax === 2,
  );
  {
    const fifo = new SlotGovernor({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const fifoKey = { provider: 'fifo', model: 'fifo/one' };
    const heldSlot = await fifo.waitForSlot(fifoKey);
    const admissionOrder = [];
    let firstSlot = null;
    let secondSlot = null;
    const first = fifo.waitForSlot(fifoKey, null, 'caller-1').then((s) => {
      firstSlot = s;
      admissionOrder.push('first');
    });
    const second = fifo.waitForSlot(fifoKey, null, 'caller-2').then((s) => {
      secondSlot = s;
      admissionOrder.push('second');
    });
    await delay(40);
    report(
      'fifo pool parks both waiters while the global cap holds',
      admissionOrder.length === 0 && fifo.size === 1,
      JSON.stringify([admissionOrder, fifo.size]),
    );
    fifo.release(heldSlot);
    await first;
    report(
      'fifo pool admits the first-arrival waiter first',
      admissionOrder.join(',') === 'first',
      JSON.stringify(admissionOrder),
    );
    report(
      'fifo pool keeps the later waiter parked until the next release',
      fifo.size === 1 && admissionOrder.length === 1,
      JSON.stringify([fifo.size, admissionOrder]),
    );
    fifo.release(firstSlot);
    await second;
    report(
      'fifo pool admits the second waiter after the first releases',
      admissionOrder.join(',') === 'first,second',
      JSON.stringify(admissionOrder),
    );
    fifo.release(secondSlot);
    report('fifo pool drains to empty', fifo.size === 0, String(fifo.size));
  }
  {
    const skip = new SlotGovernor({ globalMax: 2, providerMax: 9, modelMax: 9, writePerCwd: 1 });
    const skipKey = { provider: 'skip', model: 'skip/one' };
    const laneHolder = await skip.waitForSlot(skipKey, '/lane');
    const poolHolder = await skip.waitForSlot(skipKey);
    let writerSlot = null;
    let readerSlot = null;
    const writer = skip.waitForSlot(skipKey, '/lane').then((s) => {
      writerSlot = s;
    });
    const reader = skip.waitForSlot(skipKey, null).then((s) => {
      readerSlot = s;
    });
    await delay(40);
    report(
      'skip-when-blocked: blocked writer and later reader both park on a full pool',
      writerSlot === null && readerSlot === null && skip.size === 2,
      JSON.stringify([writerSlot !== null, readerSlot !== null, skip.size]),
    );
    skip.release(poolHolder);
    await reader;
    report(
      'skip-when-blocked: lane-blocked head does not block the later reader',
      readerSlot !== null && writerSlot === null && skip.size === 2,
      JSON.stringify([writerSlot !== null, readerSlot !== null, skip.size]),
    );
    skip.release(laneHolder);
    await writer;
    report('skip-when-blocked: writer admitted once its lane frees', writerSlot !== null && skip.size === 2);
    skip.release(readerSlot);
    skip.release(writerSlot);
    report('skip-when-blocked drains to empty', skip.size === 0, String(skip.size));
  }
  {
    const solo = new SlotGovernor({ globalMax: 4, providerMax: 9, modelMax: 9 });
    const soloKey = { provider: 'solo', model: 'solo/one' };
    const soloSlots = [];
    for (let i = 0; i < 4; i++) soloSlots.push(await solo.waitForSlot(soloKey, null, 'solo'));
    report('single caller alone fills the whole pool uncapped', solo.size === 4, String(solo.size));
    for (const s of soloSlots) solo.release(s);
  }
  {
    const fair = new SlotGovernor({ globalMax: 4, providerMax: 9, modelMax: 9 });
    const fairKey = { provider: 'fair', model: 'fair/one' };
    const big1 = await fair.waitForSlot(fairKey, null, 'big');
    const big2 = await fair.waitForSlot(fairKey, null, 'big');
    report('big caller grows to 2 while alone', fair.size === 2, String(fair.size));
    const smallSlots = [];
    let smallCount = 0;
    const small1 = fair.waitForSlot(fairKey, null, 'small').then((s) => {
      smallSlots.push(s);
      smallCount++;
    });
    const small2 = fair.waitForSlot(fairKey, null, 'small').then((s) => {
      smallSlots.push(s);
      smallCount++;
    });
    await small1;
    await small2;
    report(
      'small caller admitted up to its share while the big caller is inflight',
      smallCount === 2 && fair.size === 4,
      JSON.stringify([smallCount, fair.size]),
    );
    let bigThirdSlot = null;
    let smallThirdSlot = null;
    const big3 = fair.waitForSlot(fairKey, null, 'big').then((s) => {
      bigThirdSlot = s;
    });
    fair.waitForSlot(fairKey, null, 'small').then((s) => {
      smallThirdSlot = s;
    });
    await delay(40);
    report(
      'big caller share-capped at 2 while the small caller is inflight',
      bigThirdSlot === null && fair.size === 4,
      JSON.stringify([bigThirdSlot !== null, fair.size]),
    );
    fair.release(smallSlots[0]);
    await delay(40);
    report(
      'freed slot goes to the parked small waiter, not the share-blocked big head',
      smallThirdSlot !== null && bigThirdSlot === null && fair.size === 4,
      JSON.stringify([smallThirdSlot !== null, bigThirdSlot !== null, fair.size]),
    );
    fair.release(smallSlots[1]);
    await delay(40);
    report(
      'big caller stays capped while the small caller still holds a slot',
      bigThirdSlot === null,
      String(bigThirdSlot !== null),
    );
    fair.release(smallThirdSlot);
    await big3;
    report(
      'big caller uncapped again once the small caller goes quiet',
      bigThirdSlot !== null && fair.size === 3,
      String(fair.size),
    );
    fair.release(big1);
    fair.release(big2);
    fair.release(bigThirdSlot);
    report('fairness block drains to empty', fair.size === 0, String(fair.size));
  }

  console.log('cross-caller fairness (two live callers share one pool)');
  {
    const fair1Id = parentId.replace('parent-1', 'parent-fair-1');
    const fair2Id = parentId.replace('parent-1', 'parent-fair-2');
    const fairManager = createSubagentManager({
      sessionsRoot: SESSIONS_ROOT,
      getSession: (id) => (id === fair1Id || id === fair2Id ? parentSession : null),
      limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    });
    appendChildRule({ match: 'fair slow one', behavior: 'slow', ms: 300, reply: 'fair one settled' });
    appendChildRule({ match: 'fair slow two', behavior: 'slow', ms: 300, reply: 'fair two settled' });
    const peakConcurrent = (rows) => {
      const events = rows.flatMap((r) => [
        [r.startedAt, 1],
        [r.finishedAt, -1],
      ]);
      events.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
      let cur = 0;
      let peak = 0;
      for (const [, d] of events) {
        cur += d;
        peak = Math.max(peak, cur);
      }
      return peak;
    };
    const fairStart = Date.now();
    const fair1Promise = fairManager.runWorkflow(fair1Id, {
      name: 'fair1',
      nodes: [
        { id: 'a', prompt: 'fair slow one' },
        { id: 'b', prompt: 'fair slow one' },
        { id: 'c', needs: ['a'], prompt: 'fair slow one' },
      ],
    });
    await delay(80);
    const fair2Promise = fairManager.runWorkflow(fair2Id, {
      name: 'fair2',
      nodes: [
        { id: 'a', prompt: 'fair slow two' },
        { id: 'b', prompt: 'fair slow two' },
        { id: 'c', prompt: 'fair slow two' },
      ],
    });
    const [fair1, fair2] = await Promise.all([fair1Promise, fair2Promise]);
    const fairMs = Date.now() - fairStart;
    const fairRowsOf = (dir, prefix) =>
      readChildResults(dir).filter(
        (r) => r.label?.startsWith(prefix) && r.startedAt != null && r.finishedAt != null,
      );
    const rows1 = fairRowsOf('parent-fair-1', 'fair1:');
    const rows2 = fairRowsOf('parent-fair-2', 'fair2:');
    report(
      'both fair workflows completed with three children each',
      fair1.ok && fair2.ok && rows1.length === 3 && rows2.length === 3,
      JSON.stringify([fair1.ok, fair2.ok, fair1.error, fair2.error, rows1.length, rows2.length]),
    );
    report(
      'perCallerMax holds each caller to 2 concurrent children while the other caller is live',
      peakConcurrent(rows1) <= 2 && peakConcurrent(rows2) <= 2,
      JSON.stringify([peakConcurrent(rows1), peakConcurrent(rows2)]),
    );
    const spanOf = (rows) => [
      Math.min(...rows.map((r) => r.startedAt)),
      Math.max(...rows.map((r) => r.finishedAt)),
    ];
    const span1 = spanOf(rows1);
    const span2 = spanOf(rows2);
    report(
      'the two callers run concurrently, not as sequential drains',
      span1[0] < span2[1] && span2[0] < span1[1] && fairMs < 1600,
      JSON.stringify([span1, span2, fairMs]),
    );
    fairManager.gc({ session: fair1Id });
    fairManager.gc({ session: fair2Id });
  }

  appendChildRule({ match: 'slow write', behavior: 'slow', ms: 200, reply: 'slow done' });
  const slowStart = Date.now();
  const sameCwd = await manager.runWorkflow(parentId, {
    name: 'samewriter',
    nodes: [
      { id: 'wa', prompt: 'slow write a', mode: 'write', cwd: TMP },
      { id: 'wb', prompt: 'slow write b', mode: 'write', cwd: TMP },
    ],
  });
  const sameCwdMs = Date.now() - slowStart;
  report('same-cwd write nodes serialize', sameCwd.ok && sameCwdMs >= 380, `${sameCwdMs}ms`);
  const parStart = Date.now();
  const diffCwd = await manager.runWorkflow(parentId, {
    name: 'diffwriter',
    nodes: [
      { id: 'wc', prompt: 'slow write c', mode: 'write', cwd: path.join(TMP, 'wt-a') },
      { id: 'wd', prompt: 'slow write d', mode: 'write', cwd: path.join(TMP, 'wt-b') },
    ],
  });
  const diffCwdMs = Date.now() - parStart;
  report('different-cwd write nodes run in parallel', diffCwd.ok && diffCwdMs < 380, `${diffCwdMs}ms`);

  const badModeSessions = childSessionRecords().length;
  const badModeDirs = subagentDirs('parent-1').length;
  let badSpecErr = '';
  try {
    await manager.runWorkflow(parentId, {
      name: 'badmode',
      nodes: [{ id: 'a', prompt: 'p', model: 'stub/stub-pro', thinking: 'off', mode: 'portal' }],
    });
  } catch (e) {
    badSpecErr = String(e?.message ?? e);
  }
  report(
    'workflow rejects invalid node mode without spawning or writing',
    /mode must be/.test(badSpecErr) &&
      childSessionRecords().length === badModeSessions &&
      subagentDirs('parent-1').length === badModeDirs,
    badSpecErr,
  );

  console.log('write mode (hands)');
  appendChildRule({ match: 'wf write task', behavior: 'reply', reply: 'wrote things' });
  const wfWrite = await manager.runWorkflow(parentId, {
    name: 'hands',
    nodes: [
      {
        id: 'imp',
        prompt: 'wf write task',
        model: 'stub/stub-pro',
        thinking: 'off',
        mode: 'write',
        branch: 'feat-x/task-2',
      },
    ],
  });
  report('workflow write node runs', wfWrite.ok, wfWrite.error);
  const wfRec = childSessionRecords().at(-1);
  report(
    'write child receives hands tools',
    Array.isArray(wfRec?.tools) &&
      wfRec.tools.join(',') === 'read,grep,find,ls,forum-read,forum-write,edit,write,bash',
    JSON.stringify(wfRec?.tools),
  );
  report(
    'read child carries the forum tools in its allowlist',
    childSessionRecords().some(
      (s) => Array.isArray(s.tools) && s.tools.join(',') === 'read,grep,find,ls,forum-read,forum-write',
    ),
    JSON.stringify(childSessionRecords().map((s) => s.tools)),
  );
  report(
    'write child gets hands-on contract (no commits)',
    typeof wfRec?.contract === 'string' &&
      wfRec.contract.includes('hands-on') &&
      wfRec.contract.includes('Never git commit'),
  );
  report(
    'write child contract carries the read-cap + grep glob warnings',
    typeof wfRec?.contract === 'string' &&
      wfRec.contract.includes('you have only part of the file') &&
      wfRec.contract.includes('grep resolves glob against the session root'),
  );
  report(
    'read child contract stays read-only',
    childSessionRecords().some(
      (s) => typeof s.contract === 'string' && s.contract.includes('You are read-only'),
    ),
  );
  report(
    'child contracts carry the read-cap partial-read warning',
    childSessionRecords().some((s) => s.contract?.includes('you have only part of the file')),
  );
  report(
    'child contracts carry the grep glob-root warning',
    childSessionRecords().some((s) => s.contract?.includes('grep resolves glob against the session root')),
  );
  const wfMeta = readChildResults('parent-1').find((r) => r.prompt === 'wf write task');
  report(
    'workflow write node records mode + branch',
    wfMeta?.mode === 'write' && wfMeta?.branch === 'feat-x/task-2',
    JSON.stringify([wfMeta?.mode, wfMeta?.branch]),
  );

  console.log('subagent live feed');
  const feedUpdates = [];
  appendChildRule({ match: 'feed probe stream', behavior: 'stream', reply: 'streamed final answer' });
  const feedWf = await manager.runWorkflow(
    parentId,
    { name: 'feed', nodes: [{ id: 'a', prompt: 'feed probe stream' }] },
    {
      onUpdate: (u) => {
        const t = u?.content?.[0]?.text;
        if (t) feedUpdates.push(t);
      },
    },
  );
  report(
    'feed child completes without feed leaking into answer',
    feedWf.ok && feedWf.output === 'streamed final answer',
    `${feedWf.ok}:${feedWf.error}:${feedWf.output}`,
  );
  report(
    'feed carries status transitions',
    feedUpdates.some((t) => t.startsWith('[feed:a] queued')) &&
      feedUpdates.some((t) => t.startsWith('[feed:a] running')) &&
      feedUpdates.some((t) => t.startsWith('[feed:a] completed')),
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

  appendChildRule({ match: 'explode quietly', behavior: 'fail' });
  const wfFail = await wfDef
    .execute('exec-4', {
      spec: {
        name: 'failspec',
        nodes: [{ id: 'a', prompt: 'explode quietly', model: 'stub/stub-pro', thinking: 'off' }],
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
      { id: 'scan', prompt: 'list the routes', model: 'stub/stub-pro', thinking: 'off' },
      {
        id: 'audit',
        needs: ['scan'],
        forEach: 'scan',
        prompt: 'audit {{item}} closely',
        model: 'stub/stub-pro',
        thinking: 'off',
      },
      {
        id: 'verify',
        needs: ['audit'],
        prompt: 'verify these findings: {{audit}}',
        model: 'stub/stub-pro',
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

  console.log('tool result disk paths');
  appendChildRule({ match: 'truncate probe', behavior: 'reply', reply: 'x'.repeat(6000) });
  const truncCall = await wfDef.execute('trunc-1', {
    spec: { name: 'truncate', nodes: [{ id: 'a', prompt: 'truncate probe' }] },
  });
  const truncText = truncCall?.content?.[0]?.text ?? '';
  const truncMetas = readChildResults('parent-1');
  const truncDirs = subagentDirs('parent-1');
  const truncIdx = truncMetas.findIndex((r) => r.prompt === 'truncate probe');
  const truncMeta = truncIdx >= 0 ? truncMetas[truncIdx] : null;
  const truncPath = truncDirs[truncIdx]
    ? path.join(SESSIONS_ROOT, '_subagents', 'parent-1', truncDirs[truncIdx], 'result.json')
    : '';
  const truncMarker = truncText.match(/\[truncated - full result: ([^\]]+)\]/);
  report(
    'oversized tool result text carries truncation marker',
    truncText.includes('\n… [truncated - full result: ') && truncMarker !== null,
    truncText.slice(-90),
  );
  report(
    'truncation marker names the absolute result.json path',
    truncMarker !== null && path.isAbsolute(truncMarker[1]) && truncMarker[1] === truncPath,
    JSON.stringify([truncMarker?.[1], truncPath]),
  );
  report(
    'full result persists on disk while tool text truncates',
    truncMeta?.result === 'x'.repeat(6000) &&
      truncText.includes('x'.repeat(4000)) &&
      !truncText.includes('x'.repeat(5000)),
    String(truncMeta?.result?.length),
  );

  let threw = '';
  try {
    await manager.runWorkflow(
      parentId,
      { nodes: [{ id: 'a', prompt: 'x', needs: ['a'], model: 'stub/stub-pro', thinking: 'off' }] },
      {},
    );
  } catch (e) {
    threw = String(e?.message ?? e);
  }
  report('invalid workflow spec rejected before spawn', threw.includes('cannot need itself'), threw);

  appendChildRule({ match: 'hang tight', behavior: 'hang' });
  const hangPromise = manager.runWorkflow(parentId, {
    name: 'hang',
    nodes: [{ id: 'a', prompt: 'hang tight forever' }],
  });
  await delay(300);
  const liveList = manager.list({});
  report(
    'running child visible in list',
    liveList.some((r) => r.label === 'hang:a' && r.status === 'running'),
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
  const hangResult = await hangPromise;
  report(
    'abort marks child aborted',
    !hangResult.ok && hangResult.nodes.some((l) => l.startsWith('failed') && l.includes('parent aborted')),
    JSON.stringify(hangResult.nodes),
  );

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
  const parent2Id = parentId.replace('parent-1', 'parent-2');
  const queuedManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId || id === parent2Id ? parentSession : null),
    limits: { globalMax: 1, providerMax: 1, modelMax: 1 },
  });
  appendChildRule({ match: 'hang tight', behavior: 'hang' });
  const twoSlow = queuedManager.runWorkflow(parent2Id, {
    name: 'queued',
    nodes: [
      { id: 'slow', prompt: 'hang tight forever' },
      { id: 'quick', prompt: 'quick reply please' },
    ],
  });
  await delay(300);
  const queuedList = queuedManager.list({});
  report(
    'second child queued behind governor cap',
    queuedList.some((r) => r.label === 'queued:quick' && r.status === 'queued'),
    JSON.stringify(queuedList.map((r) => [r.label, r.status])),
  );
  queuedManager.abortForParent(parent2Id);
  const queuedResult = await twoSlow;
  const queuedDisk = readChildResults('parent-2');
  report(
    'running child aborted',
    !queuedResult.ok &&
      queuedResult.nodes.some((l) => l.includes('queued:slow') && l.includes('parent aborted')) &&
      queuedDisk.find((r) => r.label === 'queued:slow')?.status === 'aborted',
    JSON.stringify(queuedResult.nodes),
  );
  report(
    'queued child aborted without spawning',
    queuedResult.nodes.some((l) => l.includes('queued:quick')) && queuedDisk.length === 1,
    JSON.stringify(queuedDisk.map((r) => [r.label, r.status])),
  );
  const promptsForParent2 = childPrompts().filter((p) => p.file.includes('parent-2'));
  report(
    'queued child consumed zero model prompts',
    promptsForParent2.length === 1,
    String(promptsForParent2.length),
  );

  appendChildRule({ match: 'unknown model probe', behavior: 'reply' });
  const unknownWf = await manager.runWorkflow(parentId, {
    name: 'unknownmodel',
    nodes: [{ id: 'a', prompt: 'unknown model probe', model: 'nope/missing', thinking: 'off' }],
  });
  report(
    'unknown model fails fast without child',
    !unknownWf.ok &&
      unknownWf.error.includes("unknown model 'nope/missing'") &&
      readChildResults('parent-1').every((r) => r.prompt !== 'unknown model probe'),
    unknownWf.error,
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
    nodes: [{ id: 'a', prompt: 'think hard', model: 'stub/stub-pro', thinking: 'high' }],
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
    nodes: [{ id: 'a', prompt: 'never runs', model: 'stub/stub-pro', thinking: 'xhigh' }],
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

  const miniLowWf = await manager.runWorkflow(parentId, {
    name: 'minilow',
    nodes: [{ id: 'a', prompt: 'mini low probe', model: 'stub/stub-mini', thinking: 'low' }],
  });
  report(
    'non-reasoning model rejects low',
    !miniLowWf.ok &&
      miniLowWf.error.includes("unsupported thinking level 'low' for model stub-mini (supported: off)"),
    miniLowWf.error,
  );
  const miniOffWf = await manager.runWorkflow(parentId, {
    name: 'minioff',
    nodes: [{ id: 'a', prompt: 'mini off probe', model: 'stub/stub-mini', thinking: 'off' }],
  });
  report('explicit off accepted on non-reasoning model', miniOffWf.ok, miniOffWf.error);

  report(
    'no child ever created at unsupported level',
    childSessions().length > 0 && childSessions().every((s) => s.thinkingLevel !== 'xhigh'),
  );

  manager.gc({ session: parentId });
  report('thinking test runs cleaned up', !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1')));

  console.log('model tiers');
  const engine = await import(pathToFileURL(path.join(NEST, 'workflow-engine.mjs')).href);
  const tierFixture = () => ({
    high: { model: 'stub/stub-pro', thinking: 'high' },
    mid: null,
    low: { model: 'stub/stub-flash', thinking: 'low' },
  });
  const vSpecTier = engine.validateSpec({
    name: 'tiers',
    tier: 'high',
    nodes: [
      { id: 'a', prompt: 'x', tier: 'low' },
      { id: 'b', prompt: 'y' },
    ],
  });
  report(
    'spec.tier + node tier normalize into the spec',
    vSpecTier.ok &&
      vSpecTier.normalized.tier === 'high' &&
      vSpecTier.normalized.nodes[0].tier === 'low' &&
      vSpecTier.normalized.nodes[1].tier === null,
    JSON.stringify([
      vSpecTier.ok,
      vSpecTier.normalized?.tier,
      vSpecTier.normalized?.nodes?.map((n) => n.tier),
    ]),
  );
  const vBadTier = engine.validateSpec({ tier: 'ultra', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'unknown spec tier rejected',
    !vBadTier.ok && vBadTier.error.includes('spec.tier must be one of'),
    vBadTier.error,
  );
  const vBadNodeTier = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', tier: 'ultra' }] });
  report(
    'unknown node tier rejected',
    !vBadNodeTier.ok && vBadNodeTier.error.includes("node 'a': tier must be one of"),
    vBadNodeTier.error,
  );
  const vTierModel = engine.validateSpec({
    nodes: [{ id: 'a', prompt: 'x', tier: 'high', model: 'stub/stub-pro' }],
  });
  report(
    'node tier + model rejected',
    !vTierModel.ok && vTierModel.error.includes('set either tier or model/thinking'),
    vTierModel.error,
  );
  const vTierThink = engine.validateSpec({
    nodes: [{ id: 'a', prompt: 'x', tier: 'high', thinking: 'low' }],
  });
  report(
    'node tier + thinking rejected',
    !vTierThink.ok && vTierThink.error.includes('set either tier or model/thinking'),
    vTierThink.error,
  );
  report(
    'resolveTier with no tier request inherits',
    engine.resolveTier(null, null, tierFixture).tier === null,
  );
  report(
    'resolveTier maps a configured tier to model+thinking',
    engine.resolveTier('high', null, tierFixture).model === 'stub/stub-pro' &&
      engine.resolveTier('high', null, tierFixture).thinking === 'high',
  );
  report(
    'resolveTier node tier wins over spec tier',
    engine.resolveTier('high', 'low', tierFixture).model === 'stub/stub-flash',
  );
  report(
    'resolveTier rejects an unconfigured slot',
    engine.resolveTier('mid', null, tierFixture).error ===
      "tier 'mid' is not configured (set it in Model Configs)",
    engine.resolveTier('mid', null, tierFixture).error,
  );
  report(
    'resolveTier without a config source reports unconfigured',
    engine.resolveTier(null, 'high', null).error ===
      "tier 'high' is not configured (set it in Model Configs)",
    engine.resolveTier(null, 'high', null).error,
  );
  report(
    'resolveTier rejects unknown tier names',
    engine.resolveTier('ultra', null, tierFixture).error.includes('tier must be one of'),
    engine.resolveTier('ultra', null, tierFixture).error,
  );
  report(
    'workflow description documents tier routing',
    /spec\.tier or per-node tier/.test(wfDef.description) && wfDef.description.includes('Model Configs'),
  );
  report(
    'workflow guidelines document tier routing',
    wfDef.promptGuidelines.some((g) => /Quick model routing: spec\.tier or per-node tier/.test(g)),
  );

  const tierManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    limits: { globalMax: 4, providerMax: 4, modelMax: 2 },
    resolveTierConfig: tierFixture,
  });
  appendChildRule({ match: 'tier probe', behavior: 'reply', reply: 'tiered' });
  const rTierSpec = await tierManager.runWorkflow(parentId, {
    name: 'tier-spec',
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'tier probe' }],
  });
  report('workflow spec.tier runs the node', rTierSpec.ok, rTierSpec.error);
  const tierSpecMeta = readChildResults('parent-1').find((r) => r.label === 'tier-spec:a');
  report(
    'spec.tier child runs the configured model+thinking and records tier',
    tierSpecMeta?.modelApplied === 'stub/stub-pro' &&
      tierSpecMeta?.thinkingApplied === 'high' &&
      tierSpecMeta?.tier === 'high',
    JSON.stringify([tierSpecMeta?.modelApplied, tierSpecMeta?.thinkingApplied, tierSpecMeta?.tier]),
  );
  const rTierNode = await tierManager.runWorkflow(parentId, {
    name: 'tier-node',
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'tier probe', tier: 'low' }],
  });
  const tierNodeMeta = readChildResults('parent-1').find((r) => r.label === 'tier-node:a');
  report(
    'node tier overrides the workflow tier',
    rTierNode.ok &&
      tierNodeMeta?.modelApplied === 'stub/stub-flash' &&
      tierNodeMeta?.thinkingApplied === 'low',
    JSON.stringify([rTierNode.error, tierNodeMeta?.modelApplied, tierNodeMeta?.thinkingApplied]),
  );
  const rExplicit = await tierManager.runWorkflow(parentId, {
    name: 'tier-explicit',
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'tier probe', model: 'stub/stub-mini', thinking: 'off' }],
  });
  const explicitMeta = readChildResults('parent-1').find((r) => r.label === 'tier-explicit:a');
  report(
    'explicit node model wins over the workflow tier',
    rExplicit.ok &&
      explicitMeta?.modelApplied === 'stub/stub-mini' &&
      explicitMeta?.thinkingApplied === 'off' &&
      explicitMeta?.tier === null,
    JSON.stringify([rExplicit.error, explicitMeta?.modelApplied, explicitMeta?.tier]),
  );
  const rUnset = await tierManager.runWorkflow(parentId, {
    name: 'tier-unset',
    tier: 'mid',
    nodes: [{ id: 'a', prompt: 'never runs' }],
  });
  report(
    'unconfigured tier fails the workflow loudly',
    !rUnset.ok && rUnset.error.includes("tier 'mid' is not configured"),
    rUnset.error,
  );
  const rNoConfig = await manager.runWorkflow(parentId, {
    name: 'tier-noconfig',
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'never runs' }],
  });
  report(
    'workflow tier without a config source fails loudly',
    !rNoConfig.ok && rNoConfig.error.includes("tier 'high' is not configured"),
    rNoConfig.error,
  );
  tierManager.gc({ session: parentId });
  report('tier test runs cleaned up', !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1')));

  console.log('provider error surfacing');
  appendChildRule({
    match: 'provider dies',
    behavior: 'provider-error',
    reply: '401 authentication_error api_key_expired (provider opencode)',
  });
  const promptsBeforeErr = childPrompts().length;
  const errWf = await manager.runWorkflow(parentId, {
    name: 'providererr',
    nodes: [{ id: 'a', prompt: 'provider dies now', model: 'stub/stub-flash', thinking: 'low' }],
  });
  report(
    'provider error fails the run with the provider message',
    !errWf.ok && errWf.error.includes('provider error:') && errWf.error.includes('401'),
    errWf.error,
  );
  const errPrompts = childPrompts()
    .slice(promptsBeforeErr)
    .map((p) => p.message);
  report('no repair nudge after provider error', errPrompts.length === 1, JSON.stringify(errPrompts));
  const errMeta = readChildResults('parent-1').find((r) => r.prompt === 'provider dies now');
  report(
    'result.json carries errorDetail + transcript path',
    String(errMeta?.errorDetail ?? '').includes('401') &&
      typeof errMeta?.transcript === 'string' &&
      fs.existsSync(errMeta.transcript),
    JSON.stringify([errMeta?.errorDetail, errMeta?.transcript]),
  );

  console.log('thinking floor mapping');
  appendChildRule({ match: 'flash probe', behavior: 'reply', reply: 'flash done' });
  const flashWf = await manager.runWorkflow(parentId, {
    name: 'floormap',
    nodes: [{ id: 'a', prompt: 'flash probe off', model: 'stub/stub-flash', thinking: 'off' }],
  });
  report('off maps to model floor on ladder without off', flashWf.ok, flashWf.error);
  const flashMeta = readChildResults('parent-1').find((r) => r.label === 'floormap:a');
  report(
    'result.json records requested + applied thinking',
    flashMeta?.thinking === 'off' && flashMeta?.thinkingApplied === 'low',
    JSON.stringify([flashMeta?.thinking, flashMeta?.thinkingApplied]),
  );
  report(
    'child session ran at the mapped floor',
    childSessions().some((s) => s.file.includes(flashMeta.id) && s.thinkingLevel === 'low'),
    JSON.stringify(childSessions().map((s) => [s.file.split('/').pop(), s.thinkingLevel])),
  );
  const flashMinWf = await manager.runWorkflow(parentId, {
    name: 'floormin',
    nodes: [{ id: 'a', prompt: 'flash probe minimal', model: 'stub/stub-flash', thinking: 'minimal' }],
  });
  report('minimal maps to the floor too', flashMinWf.ok, flashMinWf.error);
  const flashBadWf = await manager.runWorkflow(parentId, {
    name: 'floorbad',
    nodes: [{ id: 'a', prompt: 'flash probe unsupported', model: 'stub/stub-flash', thinking: 'medium' }],
  });
  report(
    'genuinely unsupported level still fails',
    !flashBadWf.ok && flashBadWf.error.includes("unsupported thinking level 'medium' for model stub-flash"),
    flashBadWf.error,
  );
  appendChildRule({ match: 'inherit probe', behavior: 'reply', reply: 'inherited config' });
  const wfInherit = await manager.runWorkflow(parentId, {
    name: 'inherit',
    nodes: [{ id: 'a', prompt: 'inherit probe' }],
  });
  report('node without model/thinking runs on session config', wfInherit.ok, wfInherit.error);
  const inheritMeta = readChildResults('parent-1').find((r) => r.label === 'inherit:a');
  report(
    'result.json records inherited model + session thinking (requested null, applied low)',
    inheritMeta?.model === null &&
      inheritMeta?.modelApplied === 'stub/stub-pro' &&
      inheritMeta?.thinking === null &&
      inheritMeta?.thinkingApplied === 'low',
    JSON.stringify([
      inheritMeta?.model,
      inheritMeta?.modelApplied,
      inheritMeta?.thinking,
      inheritMeta?.thinkingApplied,
    ]),
  );
  report(
    'child session ran at the inherited session thinking level',
    childSessions().some((s) => s.file.includes(inheritMeta.id) && s.thinkingLevel === 'low'),
    JSON.stringify(childSessions().map((s) => [s.file.split('/').pop(), s.thinkingLevel])),
  );
  const thinkOnlyWf = await manager.runWorkflow(parentId, {
    name: 'thinkonly',
    nodes: [{ id: 'a', prompt: 'thinking alone probe', thinking: 'high' }],
  });
  const thinkOnlyMeta = readChildResults('parent-1').find((r) => r.label === 'thinkonly:a');
  report(
    'thinking alone keeps the session model at the explicit level',
    thinkOnlyWf.ok &&
      thinkOnlyMeta?.modelApplied === 'stub/stub-pro' &&
      thinkOnlyMeta?.thinkingApplied === 'high',
    thinkOnlyWf.error,
  );
  const wfBare = await manager
    .runWorkflow(parentId, {
      name: 'barespec',
      nodes: [{ id: 'a', prompt: 'x', model: 'stub-pro', thinking: 'off' }],
    })
    .then(
      (v) => v,
      (e) => e,
    );
  report(
    'workflow spec with bare model id rejected before spawn',
    wfBare instanceof Error && String(wfBare.message).includes("must be provider-qualified 'provider/model'"),
    String(wfBare.message).slice(0, 120),
  );
  manager.gc({ session: parentId });

  console.log('per-node timeout (seconds; default unbounded)');
  appendChildRule({ match: 'hang tight', behavior: 'hang' });
  const killStart = Date.now();
  const wfTimeout = await manager.runWorkflow(parentId, {
    name: 'quickkill',
    nodes: [
      { id: 'a', prompt: 'hang tight but bounded', model: 'stub/stub-pro', thinking: 'off', timeout: 0.3 },
    ],
  });
  const killMs = Date.now() - killStart;
  report(
    'explicit timeout in seconds kills a hung child quickly',
    !wfTimeout.ok && wfTimeout.error.includes('a: timed out') && killMs < 2000,
    `${wfTimeout.error} (${killMs}ms)`,
  );
  const toMeta = readChildResults('parent-1').find((r) => r.label === 'quickkill:a');
  report(
    'result.json flags timedOut + requested seconds + effective ms',
    toMeta?.timedOut === true && toMeta?.timeoutSec === 0.3 && toMeta?.timeoutMs === 300,
    JSON.stringify([toMeta?.timedOut, toMeta?.timeoutSec, toMeta?.timeoutMs]),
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
  const wfUnbounded = await manager.runWorkflow(parentId, {
    name: 'unbounded',
    nodes: [{ id: 'a', prompt: 'hang tight but released', model: 'stub/stub-pro', thinking: 'off' }],
  });
  clearTimeout(releaseTimer);
  try {
    fs.rmSync(path.join(STUB_STATE_DIR, 'release'));
  } catch {}
  const noneMs = Date.now() - noneStart;
  const unbMeta = readChildResults('parent-1').find((r) => r.label === 'unbounded:a');
  report(
    'no timeout means no kill timer (child settles on its own)',
    wfUnbounded.ok && noneMs >= 380 && unbMeta?.timeoutMs === null && unbMeta?.timedOut === false,
    `${wfUnbounded.error} (${noneMs}ms) ${JSON.stringify([unbMeta?.timeoutMs, unbMeta?.timedOut])}`,
  );
  const badTo = await manager
    .runWorkflow(parentId, {
      name: 'badto',
      nodes: [{ id: 'a', prompt: 'x', model: 'stub/stub-pro', thinking: 'off', timeout: -1 }],
    })
    .then(
      (v) => v,
      (e) => e,
    );
  report(
    'invalid timeout rejected',
    badTo instanceof Error && String(badTo.message).includes('positive number of seconds'),
    String(badTo.message).slice(0, 100),
  );
  {
    const pidsDir = path.join(TMP, '.studio', 'state', 'instances', 'tk', 'pids');
    fs.mkdirSync(pidsDir, { recursive: true });
    const sh = spawn('sh', ['-c', 'sleep 30 & echo $!'], {
      cwd: TMP,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    sh.stdout.on('data', (c) => (out += c));
    const orphanPid = await new Promise((resolve) => sh.on('exit', () => resolve(Number(out.trim()))));
    await delay(150);
    const orphanPidFile = path.join(pidsDir, 'backend.json');
    fs.writeFileSync(
      orphanPidFile,
      `${JSON.stringify({ pid: orphanPid, pgid: sh.pid, service: 'backend', instance: 'tk', cwd: TMP })}\n`,
    );
    appendChildRule({ match: 'hang tight', behavior: 'hang' });
    const wfSweep = await manager.runWorkflow(parentId, {
      name: 'quickkill2',
      nodes: [
        { id: 'a', prompt: 'hang tight with orphan', model: 'stub/stub-pro', thinking: 'off', timeout: 0.3 },
      ],
    });
    report(
      'timeout kill sweeps orphaned services under the run cwd',
      !wfSweep.ok && wfSweep.error.includes('teardown killed 1 orphaned service process(es)'),
      wfSweep.error,
    );
    report('orphan pidfile cleaned by the sweep', !fs.existsSync(orphanPidFile));
    const { isProcessAlive: zombieAware } = await import(pathToFileURL(path.join(NEST, 'teardown.mjs')).href);
    report(
      'orphan service is dead after the sweep',
      !zombieAware(orphanPid),
      `pid ${orphanPid} alive=${zombieAware(orphanPid)}`,
    );
  }

  console.log('abort signal wiring');
  appendChildRule({ match: 'hang tight', behavior: 'hang' });
  {
    const midCtrl = new AbortController();
    const midPromise = manager.runWorkflow(
      parentId,
      { name: 'abortmid', nodes: [{ id: 'a', prompt: 'hang tight signal-mid' }] },
      { signal: midCtrl.signal },
    );
    await delay(300);
    midCtrl.abort();
    const midResult = await midPromise;
    report(
      'mid-run signal abort cancels the running child',
      !midResult.ok && midResult.nodes.some((l) => l.includes('abortmid:a') && l.includes('parent aborted')),
      JSON.stringify(midResult.nodes),
    );
    report(
      'mid-run abort error names the abort instead of the output node',
      midResult.error.includes('parent aborted'),
      JSON.stringify(midResult.error),
    );
    const wfPreSessions = childSessionRecords().length;
    const wfCtrl = new AbortController();
    wfCtrl.abort();
    const wfAborted = await manager
      .runWorkflow(
        parentId,
        { name: 'abortspec', nodes: [{ id: 'a', prompt: 'x' }] },
        { signal: wfCtrl.signal },
      )
      .then(
        (v) => v,
        (e) => e,
      );
    report(
      'pre-aborted signal fails the workflow without spawning',
      !(wfAborted instanceof Error) &&
        wfAborted.ok === false &&
        wfAborted.nodes.some((l) => l.includes('failed') && l.includes('parent aborted')) &&
        childSessionRecords().length === wfPreSessions,
      JSON.stringify(wfAborted?.nodes ?? String(wfAborted?.message ?? '').slice(0, 80)),
    );
  }
  manager.gc({ session: parentId });

  console.log('dynamic readiness (event-driven scheduling)');
  const promptTsOf = (prefix) =>
    childPrompts().find((p) => p.file.includes('parent-1') && p.message.startsWith(prefix))?.ts ?? 0;
  appendChildRule({ match: 'dyn slow a1', behavior: 'slow', ms: 2000, reply: 'slow a1 settled' });
  const dynStart = Date.now();
  const dyn = await manager.runWorkflow(parentId, {
    name: 'dyn',
    nodes: [
      { id: 'a1', prompt: 'dyn slow a1' },
      { id: 'a2', needs: ['a1'], prompt: 'dyn a2 waits a1' },
      { id: 'b1', prompt: 'dyn b1 quick' },
      { id: 'b2', needs: ['b1'], prompt: 'dyn b2 follows b1' },
    ],
  });
  const dynMs = Date.now() - dynStart;
  const a1Row = readChildResults('parent-1').find((r) => r.label === 'dyn:a1');
  const b2StartedAt = promptTsOf('dyn b2 follows b1');
  const a2StartedAt = promptTsOf('dyn a2 waits a1');
  report(
    'both dyn chains complete',
    dyn.ok &&
      dyn.nodes.some((l) => l.startsWith('completed\ta2')) &&
      dyn.nodes.some((l) => l.startsWith('completed\tb2')),
    JSON.stringify([dyn.ok, dyn.error, dyn.nodes]),
  );
  report(
    'no cross-branch wait: b2 starts long before the slow a1 branch finishes',
    b2StartedAt > 0 && a1Row?.finishedAt != null && b2StartedAt + 1500 < a1Row.finishedAt,
    JSON.stringify([b2StartedAt, a1Row?.finishedAt]),
  );
  report(
    'a2 still waits for its own slow upstream',
    a2StartedAt > 0 && a2StartedAt >= (a1Row?.finishedAt ?? Infinity),
    JSON.stringify([a2StartedAt, a1Row?.finishedAt]),
  );
  report('dynamic run finishes in gross time', dyn.ok && dynMs >= 1900 && dynMs < 4000, `${dynMs}ms`);

  console.log('failure isolation (default spec.failure isolate)');
  appendChildRule({ match: 'dyn fail a1', behavior: 'fail' });
  const iso = await manager.runWorkflow(parentId, {
    name: 'isolate',
    nodes: [
      { id: 'a1', prompt: 'dyn fail a1' },
      { id: 'a2', needs: ['a1'], prompt: 'dyn a2 never runs' },
      { id: 'b1', prompt: 'dyn b1 quick' },
      { id: 'b2', needs: ['b1'], prompt: 'dyn b2 follows b1' },
    ],
  });
  report(
    'isolated failure fails the run naming the first counted failure',
    !iso.ok && iso.error.includes('a1:') && iso.error.includes('stub child failure'),
    JSON.stringify([iso.ok, iso.error]),
  );
  report(
    'node lines stay in spec order with the skipped rendering',
    JSON.stringify(iso.nodes) ===
      JSON.stringify([
        'failed\ta1 (isolate:a1: stub child failure)',
        "skipped\ta2 (skipped: upstream 'a1' failed)",
        'completed\tb1',
        'completed\tb2',
      ]),
    JSON.stringify(iso.nodes),
  );
  report(
    'skipped dependent never launched and never interpolated',
    !childPrompts().some((p) => p.message.startsWith('dyn a2 never runs')) &&
      !readChildResults('parent-1').some((r) => r.label === 'isolate:a2'),
    JSON.stringify(readChildResults('parent-1').map((r) => r.label)),
  );

  console.log('spec.failure abort-all');
  appendChildRule({ match: 'dyn slow b1', behavior: 'slow', ms: 2000, reply: 'slow b1 settled' });
  const abortAllWf = await manager.runWorkflow(parentId, {
    name: 'abortall',
    failure: 'abort-all',
    nodes: [
      { id: 'a1', prompt: 'dyn fail a1' },
      { id: 'a2', needs: ['a1'], prompt: 'dyn a2 never runs' },
      { id: 'b1', prompt: 'dyn slow b1' },
      { id: 'b2', needs: ['b1'], prompt: 'dyn b2 never runs' },
    ],
  });
  report(
    'abort-all fails the run naming the first failure',
    !abortAllWf.ok && abortAllWf.error.includes('a1:') && abortAllWf.error.includes('stub child failure'),
    JSON.stringify([abortAllWf.ok, abortAllWf.error]),
  );
  report(
    'abort-all aborts the running unrelated branch',
    abortAllWf.nodes.some((l) => l.startsWith('failed\tb1') && l.includes('parent aborted')),
    JSON.stringify(abortAllWf.nodes),
  );
  report(
    'abort-all never launches the remaining nodes (rendered bare skipped)',
    abortAllWf.nodes.filter((l) => l.startsWith('skipped')).length === 2 &&
      abortAllWf.nodes.some((l) => l === 'skipped\tb2') &&
      !childPrompts().some((p) => p.message.startsWith('dyn b2 never runs')) &&
      !readChildResults('parent-1').some((r) => r.label === 'abortall:b2'),
    JSON.stringify(abortAllWf.nodes),
  );

  console.log('onFailure continue');
  const cont = await manager.runWorkflow(parentId, {
    name: 'cont',
    output: 'out',
    nodes: [
      { id: 'a1', prompt: 'dyn fail a1', onFailure: 'continue' },
      { id: 'a2', needs: ['a1'], prompt: 'dyn a2 never runs' },
      { id: 'out', prompt: 'dyn out node ok' },
    ],
  });
  report(
    'onFailure continue: independent output completes and ok stays true',
    cont.ok && cont.error === '' && cont.output.includes('dyn out node ok'),
    JSON.stringify([cont.ok, cont.error, cont.output.slice(0, 60)]),
  );
  report(
    'onFailure continue still skips the dependents of the failed node',
    cont.nodes.some((l) => l.startsWith('skipped\ta2') && l.includes("upstream 'a1' failed")) &&
      cont.nodes.some((l) => l.startsWith('failed\ta1')),
    JSON.stringify(cont.nodes),
  );

  console.log('forEach over a failed upstream');
  const fan = await manager.runWorkflow(parentId, {
    name: 'fanfail',
    nodes: [
      { id: 'up', prompt: 'dyn fail a1' },
      { id: 'fan', needs: ['up'], forEach: 'up', prompt: 'dyn fan item {{item}}' },
    ],
  });
  report(
    'forEach over a failed upstream names the upstream failure',
    !fan.ok &&
      fan.error.includes('stub child failure') &&
      fan.nodes.some((l) => l.startsWith('failed\tfan') && l.includes("forEach upstream 'up' failed")),
    JSON.stringify([fan.ok, fan.error, fan.nodes]),
  );
  report(
    'forEach never launches over a failed upstream',
    !childPrompts().some((p) => p.message.startsWith('dyn fan item')) &&
      !readChildResults('parent-1').some((r) => r.label === 'fanfail:fan'),
    JSON.stringify(fan.nodes),
  );

  console.log('forEach early-exit failure accounting');
  appendChildRule({ match: 'acct slow side', behavior: 'slow', ms: 800, reply: 'acct side settled' });
  const fanCounted = await manager.runWorkflow(parentId, {
    name: 'fancount',
    failure: 'abort-all',
    nodes: [
      { id: 'up', prompt: 'dyn fail a1', onFailure: 'continue' },
      { id: 'fan', needs: ['up'], forEach: 'up', prompt: 'dyn fan item {{item}}' },
      { id: 'side', prompt: 'acct slow side' },
    ],
  });
  report(
    'forEach early-exit failure counts and triggers abort-all',
    !fanCounted.ok &&
      fanCounted.error.includes("fan: forEach upstream 'up' failed") &&
      fanCounted.nodes.some(
        (l) => l.startsWith('failed\tfan') && l.includes("forEach upstream 'up' failed"),
      ) &&
      fanCounted.nodes.some((l) => l.startsWith('failed\tside') && l.includes('parent aborted')),
    JSON.stringify([fanCounted.ok, fanCounted.error, fanCounted.nodes]),
  );
  const fanSpared = await manager.runWorkflow(parentId, {
    name: 'fanspare',
    output: 'out',
    nodes: [
      { id: 'up', prompt: 'dyn fail a1', onFailure: 'continue' },
      { id: 'fan', needs: ['up'], forEach: 'up', prompt: 'dyn fan item {{item}}', onFailure: 'continue' },
      { id: 'out', prompt: 'dyn out node ok' },
    ],
  });
  report(
    'forEach early-exit failure with onFailure continue does not count',
    fanSpared.ok &&
      fanSpared.error === '' &&
      fanSpared.nodes.some(
        (l) => l.startsWith('failed\tfan') && l.includes("forEach upstream 'up' failed"),
      ) &&
      fanSpared.nodes.some((l) => l.startsWith('completed\tout')),
    JSON.stringify([fanSpared.ok, fanSpared.error, fanSpared.nodes]),
  );

  {
    process.env.PI_STUDIO_SUBAGENT_TIMEOUT_MS = '250';
    const fresh = await import(`${pathToFileURL(path.join(NEST, 'subagents.mjs')).href}?cap-test`);
    report(
      'env cap parsed at module scope (null when unset, ms when set)',
      fresh.CHILD_TIMEOUT_MS === 250 && fresh.CHILD_WRITE_TIMEOUT_MS === null,
      JSON.stringify([fresh.CHILD_TIMEOUT_MS, fresh.CHILD_WRITE_TIMEOUT_MS]),
    );
    const cappedManager = fresh.createSubagentManager({
      sessionsRoot: SESSIONS_ROOT,
      getSession: (id) => (id === parentId ? parentSession : null),
      limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    });
    const capStart = Date.now();
    const cappedWf = await cappedManager.runWorkflow(parentId, {
      name: 'envcap',
      nodes: [{ id: 'a', prompt: 'hang tight under env cap' }],
    });
    const capMs = Date.now() - capStart;
    report(
      'env cap bounds a run without explicit timeout',
      !cappedWf.ok && cappedWf.error.startsWith('a: envcap:a: timed out') && capMs < 2000,
      `${cappedWf.error} (${capMs}ms)`,
    );
    delete process.env.PI_STUDIO_SUBAGENT_TIMEOUT_MS;
  }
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

  console.log('run threads (forum store)');
  const { createForumStore } = await import(pathToFileURL(path.join(NEST, 'forum-store.mjs')).href);
  const forumDir = path.join(TMP, 'forum');
  const prevGitFlag = process.env.FORUM_GIT;
  process.env.FORUM_GIT = '0';
  let threadManager = null;
  let noTierManager = null;
  try {
    const forumStore = createForumStore({ dir: forumDir });
    threadManager = createSubagentManager({
      sessionsRoot: SESSIONS_ROOT,
      getSession: (id) => (id === parentId ? parentSession : null),
      limits: { globalMax: 4, providerMax: 4, modelMax: 2 },
      resolveTierConfig: tierFixture,
      forumStore,
    });
    appendChildRule({ match: 'thread probe', behavior: 'reply', reply: 'thread node done' });
    appendChildRule({
      match: 'audit [forum post',
      behavior: 'call-tool',
      tool: 'forum-write',
      args: {
        command: 'note',
        kind: 'blocker',
        title: 'scan preview insufficient',
        body: 'the scan reference block truncates the full result; fetching with forum-read before auditing',
        topic: 'workspace-conventions',
      },
      reply: 'audit done; posted a blocker note into the run thread',
    });
    appendChildRule({
      match: 'run summarizer',
      behavior: 'call-tool',
      tool: 'forum-read',
      args: { command: 'run', kind: 'all' },
      reply: 'run summary: all nodes completed, zero open questions, zero blockers',
    });
    const threaded = await threadManager.runWorkflow(parentId, {
      name: 'threaded',
      tier: 'high',
      nodes: [
        { id: 'scan', prompt: 'thread probe scan' },
        { id: 'audit', needs: ['scan'], prompt: 'audit {{scan}} now' },
      ],
    });
    report(
      'threaded workflow returns thread + post map + summary',
      threaded.ok &&
        Number.isInteger(threaded.thread) &&
        Number.isInteger(threaded.posts.scan) &&
        Number.isInteger(threaded.posts.audit) &&
        threaded.summary.includes('run summary'),
      JSON.stringify([threaded.ok, threaded.error, threaded.thread, threaded.posts]),
    );
    const threadRead = await forumStore.runThread(threaded.thread);
    const kinds = threadRead.entries.map((e) => e.kind);
    report(
      'run thread holds plan root + roster/prompt per child + per-node results + summary',
      threadRead.root.kind === 'plan' &&
        kinds.filter((k) => k === 'roster').length === 3 &&
        kinds.filter((k) => k === 'prompt').length === 3 &&
        kinds.filter((k) => k === 'result').length === 2 &&
        kinds.filter((k) => k === 'summary').length === 1,
      JSON.stringify(kinds),
    );
    report(
      'run thread archived after the summary post',
      threadRead.archived === true &&
        fs.existsSync(path.join(forumDir, 'runs', 'archive', `run-${threaded.thread}.jsonl`)),
      threadRead.slug,
    );
    report(
      'summarizer child spawned under the tier fixture and completed',
      readChildResults('parent-1').some((r) => r.label === 'threaded:summarizer' && r.status === 'completed'),
      JSON.stringify(readChildResults('parent-1').map((r) => [r.label, r.status])),
    );
    const summaryEntry = threadRead.entries.find((e) => e.kind === 'summary');
    report(
      'summarizer output posted as the summary entry',
      typeof summaryEntry?.body === 'string' &&
        summaryEntry.body.includes('all nodes completed') &&
        summaryEntry.body.includes('zero blockers'),
      String(summaryEntry?.body ?? '').slice(0, 80),
    );
    const auditPrompt = childPrompts().find(
      (p) => p.message.includes("node 'scan' completed — preview:") && p.message.includes('Upstream posts'),
    );
    report(
      'child prompt carries reference block + upstream manifest with post ids',
      Boolean(auditPrompt) &&
        auditPrompt.message.includes('forum post #') &&
        auditPrompt.message.includes('forum-read'),
      (auditPrompt?.message ?? '').slice(0, 120),
    );
    noTierManager = createSubagentManager({
      sessionsRoot: SESSIONS_ROOT,
      getSession: (id) => (id === parentId ? parentSession : null),
      limits: { globalMax: 4, providerMax: 4, modelMax: 2 },
      forumStore,
    });
    appendChildRule({ match: 'thread probe plain', behavior: 'reply', reply: 'plain node done' });
    const skipped = await noTierManager.runWorkflow(parentId, {
      name: 'plainthread',
      nodes: [{ id: 'a', prompt: 'thread probe plain' }],
    });
    report(
      'summarizer skipped gracefully without a tier fixture',
      skipped.ok &&
        skipped.summary === '' &&
        !readChildResults('parent-1').some((r) => r.label === 'plainthread:summarizer'),
      JSON.stringify([skipped.ok, skipped.error]),
    );
    const skippedThread = await forumStore.runThread(skipped.thread);
    report(
      'skipped-summarizer run still journals results and archives without a summary entry',
      skippedThread.archived === true &&
        skippedThread.entries.some((e) => e.kind === 'result') &&
        !skippedThread.entries.some((e) => e.kind === 'summary'),
      JSON.stringify(skippedThread.entries.map((e) => e.kind)),
    );
    console.log('run thread isolation (store-backed)');
    appendChildRule({ match: 'iso fail a', behavior: 'fail' });
    appendChildRule({ match: 'iso c ok', behavior: 'reply', reply: 'iso c completed' });
    appendChildRule({
      match: "run summarizer for workflow 'iso'",
      behavior: 'call-tool',
      tool: 'forum-read',
      args: { command: 'run', kind: 'all' },
      reply: 'iso summary: a failed, b skipped, c completed',
    });
    const isoStore = await threadManager.runWorkflow(parentId, {
      name: 'iso',
      nodes: [
        { id: 'a', prompt: 'iso fail a' },
        { id: 'b', needs: ['a'], prompt: 'iso b never runs' },
        { id: 'c', prompt: 'iso c ok' },
      ],
    });
    const isoRead = await forumStore.runThread(isoStore.thread);
    const isoResultOf = (nodeId) =>
      isoRead.entries.find((e) => e.kind === 'result' && e.title.startsWith(`${nodeId}:`));
    report(
      'store-backed isolation posts each node result with its reason',
      isoResultOf('a')?.body.includes('stub child failure') &&
        isoResultOf('b')?.body.includes("skipped: upstream 'a' failed") &&
        isoResultOf('c')?.body.includes('iso c completed'),
      JSON.stringify(
        isoRead.entries.filter((e) => e.kind === 'result').map((e) => [e.title, e.body.slice(0, 60)]),
      ),
    );
    const isoSummary = isoRead.entries.find((e) => e.kind === 'summary');
    report(
      'summarizer still runs after a counted isolate failure (parity)',
      !isoStore.ok &&
        isoStore.error.includes('stub child failure') &&
        isoSummary?.body.includes('iso summary'),
      JSON.stringify([isoStore.ok, isoStore.error, isoSummary?.body?.slice(0, 40)]),
    );
    report(
      'degraded manager returns null thread with empty posts/notes/summary',
      par.thread === null &&
        Object.keys(par.posts ?? {}).length === 0 &&
        Array.isArray(par.notes) &&
        par.notes.length === 0 &&
        par.summary === '',
      JSON.stringify([par.thread, par.posts, par.notes, par.summary]),
    );
    console.log('run threads (child forum tools)');
    const childCustomTools = () =>
      childSessionRecords().filter((s) => Array.isArray(s.customTools) && s.customTools.length > 0);
    report(
      'store-backed children receive the built forum tools',
      childCustomTools().some((s) => s.customTools.map((t) => t.name).join(',') === 'forum-read,forum-write'),
      JSON.stringify(childCustomTools().map((s) => s.customTools.map((t) => t.name))),
    );
    const childWriteTool = () =>
      childCustomTools()
        .flatMap((s) => s.customTools)
        .find((t) => t.name === 'forum-write');
    report(
      'child forum-write description offers only the own-thread note',
      typeof childWriteTool()?.description === 'string' &&
        childWriteTool().description.includes('your own workflow run thread') &&
        childWriteTool().description.includes('the only write you have') &&
        !childWriteTool().description.includes('start-run') &&
        !childWriteTool().description.includes('promote'),
      String(childWriteTool()?.description ?? '').slice(0, 80),
    );
    report(
      'write-mode child without a store carries no custom tools',
      childSessionRecords().some(
        (s) =>
          Array.isArray(s.tools) &&
          s.tools.includes('forum-write') &&
          Array.isArray(s.customTools) &&
          s.customTools.length === 0,
      ),
    );
    const note = threadRead.entries.find((e) => e.kind === 'blocker');
    report(
      'child note lands in its own run thread with child author_info',
      note?.run === threaded.thread &&
        note?.topic === `run-${threaded.thread}` &&
        note?.parent_id === threaded.thread &&
        note?.author === 'node:audit' &&
        note?.author_info?.role === 'child' &&
        note?.author_info?.node === 'audit' &&
        note?.title === 'scan preview insufficient' &&
        note?.body.includes('forum-read before auditing'),
      JSON.stringify([note?.author, note?.author_info, note?.topic]),
    );
    const auditRow = readChildResults('parent-1').find((r) => r.label === 'threaded:audit');
    const auditTranscript = auditRow?.transcript ? fs.readFileSync(auditRow.transcript, 'utf8') : '';
    report(
      'forum-write note result flows back into the child transcript',
      auditTranscript.includes('"name":"forum-write"') &&
        auditTranscript.includes('"toolName":"forum-write"') &&
        auditTranscript.includes('note posted as run post #'),
      auditTranscript.slice(-80),
    );
    report(
      'child forum-write command union schema is exactly note',
      commandUnion(childWriteTool()) === 'note',
      commandUnion(childWriteTool()),
    );
    report(
      'child note cannot reach a board topic (topic param ignored)',
      !fs.existsSync(path.join(forumDir, 'topics', 'workspace-conventions.jsonl')),
    );
    report(
      'run thread author_info splits engine posts from the child note',
      threadRead.entries.every((e) =>
        e.kind === 'blocker' ? e.author_info?.role === 'child' : e.author_info?.role === 'engine',
      ),
      JSON.stringify(threadRead.entries.map((e) => [e.kind, e.author_info?.role])),
    );
    const manifestRef = Number((auditPrompt?.message ?? '').match(/- post #(\d+)/)?.[1] ?? 0);
    const manifestEntry = manifestRef > 0 ? await forumStore.getEntry(manifestRef) : null;
    report(
      'manifest post id resolves to the scan result entry in the store',
      manifestRef === threaded.posts.scan &&
        manifestEntry?.run === true &&
        manifestEntry?.entry?.kind === 'result' &&
        manifestEntry?.entry?.author_info?.role === 'engine' &&
        manifestEntry?.entry?.author_info?.node === 'scan' &&
        manifestEntry?.entry?.body.includes('thread node done'),
      JSON.stringify([manifestRef, threaded.posts.scan, manifestEntry?.entry?.kind]),
    );
    const scanResultEntry = threadRead.entries.find(
      (e) => e.kind === 'result' && e.author_info?.node === 'scan',
    );
    const auditRosterEntry = threadRead.entries.find(
      (e) => e.kind === 'roster' && e.author_info?.node === 'audit',
    );
    report(
      'dependent launches only after its upstream result post exists',
      Number(scanResultEntry?.id ?? 0) > 0 &&
        Number(auditRosterEntry?.id ?? 0) > Number(scanResultEntry?.id ?? 0),
      JSON.stringify([scanResultEntry?.id, auditRosterEntry?.id]),
    );
    report(
      'run root plan post carries the spec and engine author_info',
      threadRead.root.author_info?.role === 'engine' &&
        threadRead.root.author_info?.session === parentId &&
        threadRead.root.run === threaded.thread &&
        threadRead.root.body.includes('thread probe scan') &&
        threadRead.root.body.includes('"tier": "high"'),
      JSON.stringify(threadRead.root.author_info),
    );
    report(
      'prompt entry carries the exact interpolated child prompt',
      threadRead.entries.some(
        (e) =>
          e.kind === 'prompt' &&
          e.author_info?.node === 'audit' &&
          typeof auditPrompt?.message === 'string' &&
          e.body.includes(auditPrompt.message),
      ),
      String(
        threadRead.entries.find((e) => e.kind === 'prompt' && e.author_info?.node === 'audit')?.body ?? '',
      ).slice(0, 80),
    );
    const sumRow = readChildResults('parent-1').find((r) => r.label === 'threaded:summarizer');
    const sumTranscript = sumRow?.transcript ? fs.readFileSync(sumRow.transcript, 'utf8') : '';
    report(
      'summarizer reads the run thread through forum-read end-to-end',
      sumTranscript.includes('"toolName":"forum-read"') &&
        sumTranscript.includes('== run thread run-') &&
        sumTranscript.includes('[result]') &&
        sumTranscript.includes('thread node done'),
      String(sumTranscript.length),
    );
    appendChildRule({
      match: 'note kind probe',
      behavior: 'call-tool',
      tool: 'forum-write',
      args: { command: 'note', kind: 'banana', body: 'bad kind' },
      reply: 'noted anyway',
    });
    const noteProbe = await threadManager.runWorkflow(parentId, {
      name: 'noteprobe',
      nodes: [{ id: 'a', prompt: 'note kind probe' }],
    });
    const noteProbeRow = readChildResults('parent-1').find((r) => r.label === 'noteprobe:a');
    const noteProbeTranscript = noteProbeRow?.transcript
      ? fs.readFileSync(noteProbeRow.transcript, 'utf8')
      : '';
    report(
      'child note kind validation runs in the tool layer',
      noteProbe.ok &&
        noteProbeTranscript.includes('note kind must be one of question|blocker|friction|decision|fyi'),
      noteProbeTranscript.slice(-90),
    );
    console.log('run threads (maintainer surface, start-run, spec.thread)');
    const plainWrite = threadManager.toolsFor(parentId).find((t) => t.name === 'forum-write');
    const storeCapWrite = threadManager
      .toolsFor(parentId, { capability: FORUM_MAINTAINER_CAPABILITY })
      .find((t) => t.name === 'forum-write');
    const posted = await plainWrite.execute('board-1', {
      command: 'post',
      topic: 'probe-topic',
      kind: 'note',
      title: 'board probe',
      body: 'board body',
    });
    const boardId = Number(String(posted?.content?.[0]?.text ?? '').match(/posted #(\d+)/)?.[1] ?? 0);
    report('main forum-write posts to a board topic', boardId > 0, String(posted?.content?.[0]?.text ?? ''));
    const boardEntry = boardId > 0 ? (await forumStore.getEntry(boardId)).entry : null;
    report(
      'board post carries main role + session author_info',
      boardEntry?.author_info?.role === 'main' && boardEntry?.author_info?.session === parentId,
      JSON.stringify(boardEntry?.author_info),
    );
    let capErr = '';
    try {
      await plainWrite.execute('st-1', { command: 'status', id: boardId, status: 'confirmed' });
    } catch (e) {
      capErr = String(e?.message ?? e);
    }
    report(
      'status without the capability is refused in the tool layer',
      capErr.includes('requires the forum-maintainer capability'),
      capErr,
    );
    const st = await storeCapWrite.execute('st-2', { command: 'status', id: boardId, status: 'confirmed' });
    report(
      'status with the capability lands in the store',
      String(st?.content?.[0]?.text ?? '').includes('status -> confirmed') &&
        (await forumStore.getEntry(boardId)).entry.status === 'confirmed',
      String(st?.content?.[0]?.text ?? ''),
    );
    await storeCapWrite.execute('ar-1', { command: 'archive', topic: 'probe-topic' });
    report(
      'archive with the capability moves the topic file',
      !fs.existsSync(path.join(forumDir, 'topics', 'probe-topic.jsonl')) &&
        fs.existsSync(path.join(forumDir, 'archive', 'probe-topic.jsonl')),
    );
    const promoted = await plainWrite.execute('pr-1', {
      command: 'promote',
      id: note.id,
      topic: 'probe-topic-2',
    });
    const promotedText = String(promoted?.content?.[0]?.text ?? '');
    const promotedId = Number(promotedText.match(/board post #(\d+)/)?.[1] ?? 0);
    const promotedEntry = promotedId > 0 ? (await forumStore.getEntry(promotedId)).entry : null;
    report(
      'promote copies the run note to the board with provenance',
      promotedText.includes(`promoted run post #${note.id}`) &&
        promotedEntry?.topic === 'probe-topic-2' &&
        promotedEntry?.body.includes(`promoted from run post #${note.id} (run thread #${threaded.thread})`) &&
        promotedEntry?.body.includes('forum-read before auditing'),
      promotedText,
    );
    let promoteErr = '';
    try {
      await plainWrite.execute('pr-2', { command: 'promote', id: boardId, topic: 'probe-topic-3' });
    } catch (e) {
      promoteErr = String(e?.message ?? e);
    }
    report(
      'promote refuses a board post id',
      promoteErr.includes('is a board post, not a run-thread post'),
      promoteErr,
    );
    appendChildRule({
      match: 'unlisted tool probe',
      behavior: 'call-tool',
      tool: 'edit',
      args: { path: 'x.txt', oldText: 'a', newText: 'b' },
      reply: 'should not get here',
    });
    const unlisted = await threadManager.runWorkflow(parentId, {
      name: 'unlisted-tool',
      nodes: [{ id: 'solo', prompt: 'unlisted tool probe' }],
    });
    report(
      'unlisted custom tool is unavailable to a read child (allowlist filter)',
      !unlisted.ok && String(unlisted.error).includes("no custom tool 'edit'"),
      JSON.stringify([unlisted.ok, unlisted.error]),
    );
    const bigReply = 'x'.repeat(300 * 1024);
    appendChildRule({ match: 'big result probe', behavior: 'reply', reply: bigReply });
    const bigWf = await threadManager.runWorkflow(parentId, {
      name: 'bigpost',
      nodes: [{ id: 'big', prompt: 'big result probe' }],
    });
    const bigRead = await forumStore.runThread(bigWf.thread);
    const bigEntry = bigRead.entries.find((e) => e.kind === 'result' && e.title.startsWith('big:'));
    report(
      'oversized node result truncates with a pointer to the result file',
      !!bigEntry &&
        bigEntry.body.includes('[truncated — full text:') &&
        bigEntry.body.includes('result.json'),
      JSON.stringify([bigWf.ok, bigEntry?.body.length]),
    );
    const started = await plainWrite.execute('sr-1', {
      command: 'start-run',
      title: 'manual thread',
      body: 'plan-first entry point',
    });
    const manualThread = Number(
      String(started?.content?.[0]?.text ?? '').match(/run thread #(\d+)/)?.[1] ?? 0,
    );
    report(
      'forum-write start-run returns the run root post id',
      manualThread > 0,
      String(started?.content?.[0]?.text ?? ''),
    );
    const mainRead = threadManager.toolsFor(parentId).find((t) => t.name === 'forum-read');
    const pagedShow = await mainRead.execute('fr-1', {
      command: 'show',
      id: threaded.thread,
      offset: 1,
      limit: 2,
    });
    const pagedText = String(pagedShow?.content?.[0]?.text ?? '');
    report(
      'forum-read show id pages a single post with the lines header',
      /^lines 2-3 of \d+\n/.test(pagedText),
      pagedText.split('\n')[0],
    );
    appendChildRule({ match: 'attach probe', behavior: 'reply', reply: 'attached node done' });
    const attachWf = await threadManager.runWorkflow(parentId, {
      name: 'attached',
      thread: manualThread,
      nodes: [{ id: 'a', prompt: 'attach probe' }],
    });
    const attachRead = await forumStore.runThread(manualThread);
    report(
      'spec.thread attaches the workflow to the existing run thread',
      attachWf.ok &&
        attachWf.thread === manualThread &&
        Number.isInteger(attachWf.posts.a) &&
        attachRead.root.title === 'manual thread' &&
        attachRead.root.body.includes('plan-first entry point') &&
        attachRead.entries.filter((e) => e.kind === 'plan').length === 1,
      JSON.stringify([attachWf.ok, attachWf.error, attachWf.thread, attachRead.root.title]),
    );
    report(
      'attached run journals into the existing thread and archives it',
      attachRead.archived === true &&
        attachRead.entries.some((e) => e.kind === 'roster' && e.author_info?.node === 'a') &&
        attachRead.entries.some((e) => e.kind === 'result' && e.body.includes('attached node done')) &&
        attachRead.entries.some((e) => e.kind === 'summary'),
      JSON.stringify(attachRead.entries.map((e) => e.kind)),
    );
    let ghostErr = '';
    try {
      await threadManager.runWorkflow(parentId, {
        name: 'ghost',
        thread: 424242,
        nodes: [{ id: 'a', prompt: 'never runs' }],
      });
    } catch (e) {
      ghostErr = String(e?.message ?? e);
    }
    report('unknown spec.thread fails before spawn', ghostErr.includes('no run thread'), ghostErr);
    let notRunErr = '';
    try {
      await threadManager.runWorkflow(parentId, {
        name: 'notrun',
        thread: note.id,
        nodes: [{ id: 'a', prompt: 'never runs' }],
      });
    } catch (e) {
      notRunErr = String(e?.message ?? e);
    }
    report(
      'run-thread reply id as spec.thread rejected (not a run root)',
      notRunErr.includes('is not a run root'),
      notRunErr,
    );
    let boardErr = '';
    try {
      await threadManager.runWorkflow(parentId, {
        name: 'boardthread',
        thread: promotedId,
        nodes: [{ id: 'a', prompt: 'never runs' }],
      });
    } catch (e) {
      boardErr = String(e?.message ?? e);
    }
    report(
      'board post id as spec.thread rejected before spawn',
      boardErr.includes(`no run thread #${promotedId}`),
      boardErr,
    );
    const abortCtrl = new AbortController();
    appendChildRule({ match: 'hang tight store', behavior: 'hang' });
    const abortStorePromise = threadManager.runWorkflow(
      parentId,
      { name: 'abortstore', nodes: [{ id: 'a', prompt: 'hang tight store' }] },
      { signal: abortCtrl.signal },
    );
    await delay(300);
    abortCtrl.abort();
    const abortStore = await abortStorePromise;
    const abortRead = await forumStore.runThread(abortStore.thread);
    report(
      'aborted run posts failed results, skips the summarizer, and archives',
      !abortStore.ok &&
        abortStore.summary === '' &&
        abortRead.archived === true &&
        abortRead.entries.some((e) => e.kind === 'result' && e.body.includes('parent aborted')) &&
        !abortRead.entries.some((e) => e.kind === 'summary') &&
        !childPrompts().some((p) => p.message.includes("'abortstore'")),
      JSON.stringify([abortStore.error, abortRead.entries.map((e) => e.kind)]),
    );
    console.log('forum-read screening, budgets, and notes inlining');
    report(
      'workflow return carries the run-thread notes inline with bodies',
      Array.isArray(threaded.notes) &&
        threaded.notes.some(
          (n) =>
            Number.isInteger(n.id) &&
            n.kind === 'blocker' &&
            n.author === 'node:audit' &&
            n.body.includes('the scan reference block truncates the full result'),
        ),
      JSON.stringify((threaded.notes ?? []).map((n) => [n.id, n.kind, n.author])),
    );
    let runKindErr = '';
    try {
      await mainRead.execute('rk-1', { command: 'run', root: threaded.thread });
    } catch (e) {
      runKindErr = String(e?.message ?? e);
    }
    report(
      'run without kind errors naming the remedy and the valid kinds',
      runKindErr.includes('kind is required') &&
        runKindErr.includes('plan|roster|prompt|result|summary|note'),
      runKindErr,
    );
    let runBadKindErr = '';
    try {
      await mainRead.execute('rk-1b', { command: 'run', root: threaded.thread, kind: 'banana' });
    } catch (e) {
      runBadKindErr = String(e?.message ?? e);
    }
    report(
      'run with an invalid kind errors listing the valid kinds',
      runBadKindErr.includes("invalid kind 'banana'") &&
        runBadKindErr.includes('plan|roster|prompt|result|summary|note'),
      runBadKindErr,
    );
    const commaKinds = await mainRead.execute('rk-2', {
      command: 'run',
      root: threaded.thread,
      kind: 'result,note',
    });
    const commaText = String(commaKinds?.content?.[0]?.text ?? '');
    report(
      'run kind=result,note filters both kinds and renders the root header-only',
      commaText.includes('[result]') &&
        commaText.includes('[blocker]') &&
        commaText.includes('scan preview insufficient') &&
        !commaText.includes('"tier": "high"') &&
        !commaText.includes('[prompt]') &&
        !commaText.includes('[roster]') &&
        commaText.includes('== run thread run-'),
      commaText.split('\n').slice(0, 2).join(' | '),
    );
    const runPaged = await mainRead.execute('rk-3', {
      command: 'run',
      root: threaded.thread,
      kind: 'all',
      offset: 1,
      limit: 2,
    });
    const runPagedText = String(runPaged?.content?.[0]?.text ?? '');
    report(
      'run honors offset/limit with the lines header',
      /^lines 2-3 of \d+\n/.test(runPagedText) && runPagedText.includes('[plan]'),
      runPagedText.split('\n')[0],
    );
    let showStatusErr = '';
    try {
      await mainRead.execute('sh-1', { command: 'show', topic: 'probe-topic' });
    } catch (e) {
      showStatusErr = String(e?.message ?? e);
    }
    report(
      'show of a topic without status errors naming the remedy',
      showStatusErr.includes('status is required') &&
        showStatusErr.includes('open|confirmed|addressed|wontfix|unresolved|all'),
      showStatusErr,
    );
    const toolOpenRoot = await forumStore.post({
      topic: 'toolread',
      kind: 'note',
      title: 'toolread open root',
      body: 'toolread open body',
    });
    await forumStore.reply({ id: toolOpenRoot.id, body: 'toolread open reply' });
    const toolAddrRoot = await forumStore.post({
      topic: 'toolread',
      kind: 'note',
      title: 'toolread addressed root',
      body: 'toolread addressed body',
    });
    await forumStore.setStatus(toolAddrRoot.id, 'addressed', { maintainer: true });
    const showOpen = await mainRead.execute('sh-2', { command: 'show', topic: 'toolread', status: 'open' });
    const showOpenText = String(showOpen?.content?.[0]?.text ?? '');
    report(
      'show topic status=open filters through the tool',
      showOpenText.includes('toolread open root') &&
        showOpenText.includes('toolread open reply') &&
        !showOpenText.includes('toolread addressed root'),
      showOpenText.split('\n').slice(0, 2).join(' | '),
    );
    const depthRoot = await forumStore.startRun({ title: 'depth probe', body: 'depth probe root' });
    const depthChild = await forumStore.runPost({ run: depthRoot.id, kind: 'fyi', body: 'depth level one' });
    await forumStore.runPost({
      run: depthRoot.id,
      replyTo: depthChild.id,
      kind: 'fyi',
      body: 'depth level two',
    });
    const depthShow = await mainRead.execute('sh-3', { command: 'show', id: depthChild.id, depth: 2 });
    const depthText = String(depthShow?.content?.[0]?.text ?? '');
    const depthAlone = await mainRead.execute('sh-3b', { command: 'show', id: depthChild.id });
    const depthAloneText = String(depthAlone?.content?.[0]?.text ?? '');
    report(
      'show id depth=2 renders the neighborhood while the default stays post-only',
      depthText.includes('depth level one') &&
        depthText.includes('depth level two') &&
        depthText.includes('depth probe root') &&
        !depthAloneText.includes('depth level two'),
      depthText.split('\n').slice(0, 2).join(' | '),
    );
    const mbPost = await forumStore.post({
      topic: 'budget-topic',
      kind: 'note',
      title: 'multibyte probe',
      body: `${'é'.repeat(60000)}mb-tail-marker`,
    });
    const mbShow = await mainRead.execute('sh-7', { command: 'show', id: mbPost.id, offset: 2 });
    const mbText = String(mbShow?.content?.[0]?.text ?? '');
    report(
      'show single-line cap is byte-accurate with a budget-naming remedy',
      !mbText.includes('mb-tail-marker') &&
        Buffer.byteLength(mbText, 'utf8') < 52000 &&
        mbText.includes('51200-byte budget') &&
        mbText.includes('limit/offset'),
      `${Buffer.byteLength(mbText, 'utf8')} bytes`,
    );
    const bigPost = await forumStore.post({
      topic: 'budget-topic',
      kind: 'note',
      title: 'budget probe',
      body: `${'y'.repeat(6000)}tail-marker`,
    });
    const bigShow = await mainRead.execute('sh-4', { command: 'show', id: bigPost.id });
    const bigText = String(bigShow?.content?.[0]?.text ?? '');
    report(
      'show id returns a 6KB body in full under the read-tool budget (no 4000-char cut)',
      bigText.includes('tail-marker') && bigText.length > 6000,
      String(bigText.length),
    );
    const longPost = await forumStore.post({
      topic: 'budget-topic',
      kind: 'note',
      title: 'long probe',
      body: Array.from({ length: 2400 }, (_, i) => `row-${i}`).join('\n'),
    });
    const longShow = await mainRead.execute('sh-5', { command: 'show', id: longPost.id });
    const longText = String(longShow?.content?.[0]?.text ?? '');
    report(
      'show caps long renders at 2000 lines with an offset remedy',
      longText.startsWith('lines 1-2000 of ') && longText.includes('use offset=2000 to continue'),
      longText.split('\n')[0],
    );
    const hugePost = await forumStore.post({
      topic: 'budget-topic',
      kind: 'note',
      title: 'huge probe',
      body: `${'q'.repeat(60000)}huge-tail-marker`,
    });
    const hugeShow = await mainRead.execute('sh-6', { command: 'show', id: hugePost.id });
    const hugeText = String(hugeShow?.content?.[0]?.text ?? '');
    report(
      'show caps a >50KB single-line body with a remedy footer',
      !hugeText.includes('huge-tail-marker') &&
        hugeText.includes('use offset=2 to continue') &&
        hugeText.length < 52000,
      String(hugeText.length),
    );
    const capRoot = await forumStore.startRun({ title: 'cap probe', body: 'cap probe root' });
    for (let i = 0; i < 8; i++) {
      await forumStore.runPost({
        run: capRoot.id,
        kind: 'result',
        title: `cap result ${i}`,
        body: 'z'.repeat(1200),
      });
    }
    const capRun = await mainRead.execute('rk-4', { command: 'run', root: capRoot.id, kind: 'all' });
    const capText = String(capRun?.content?.[0]?.text ?? '');
    report(
      'run output over 4000 chars stays capped with an honest footer',
      capText.length < 4500 &&
        /truncated - \d+ of \d+ matching run entries cut/.test(capText) &&
        capText.includes('kind=') &&
        capText.includes('show id='),
      String(capText.length),
    );
    let listErr = '';
    try {
      await mainRead.execute('ls-1', { command: 'list' });
    } catch (e) {
      listErr = String(e?.message ?? e);
    }
    report(
      'list without status errors naming the remedy',
      listErr.includes('status is required') &&
        listErr.includes('open|confirmed|addressed|wontfix|unresolved|all'),
      listErr,
    );
    const listUnresolved = await mainRead.execute('ls-2', { command: 'list', status: 'unresolved' });
    const listUnresolvedText = String(listUnresolved?.content?.[0]?.text ?? '');
    report(
      'list status=unresolved keeps open+confirmed roots and drops addressed',
      listUnresolvedText.includes('toolread open root') &&
        !listUnresolvedText.includes('toolread addressed root'),
      listUnresolvedText.split('\n').slice(0, 2).join(' | '),
    );
    const listOpen = await mainRead.execute('ls-3', { command: 'list', status: 'open' });
    const listOpenText = String(listOpen?.content?.[0]?.text ?? '');
    report(
      'list status=open filters to open roots; the schema keeps no open boolean',
      listOpenText.includes('toolread open root') &&
        !listOpenText.includes('toolread addressed root') &&
        mainRead.parameters?.properties?.open === undefined,
      listOpenText.split('\n').slice(0, 2).join(' | '),
    );
    let searchErr = '';
    try {
      await mainRead.execute('se-1', { command: 'search', query: 'toolread' });
    } catch (e) {
      searchErr = String(e?.message ?? e);
    }
    report(
      'search without status errors naming the remedy',
      searchErr.includes('status is required') &&
        searchErr.includes('open|confirmed|addressed|wontfix|unresolved|all'),
      searchErr,
    );
    const searchOpen = await mainRead.execute('se-2', {
      command: 'search',
      query: 'toolread',
      status: 'open',
    });
    const searchOpenText = String(searchOpen?.content?.[0]?.text ?? '');
    report(
      'search status=open keeps hits in open threads only',
      searchOpenText.includes('toolread open root') && !searchOpenText.includes('toolread addressed root'),
      searchOpenText.split('\n').slice(0, 2).join(' | '),
    );
    const archToken = 'archprobe-marker-xyzzy';
    await forumStore.post({
      topic: `archprobenote-${archToken}`,
      kind: 'note',
      title: 'archived probe root',
      body: `archived body mentions ${archToken}`,
    });
    await forumStore.archiveTopic(`archprobenote-${archToken}`, { maintainer: true });
    const searchArchOff = await mainRead.execute('se-3', {
      command: 'search',
      query: archToken,
      status: 'all',
    });
    const searchArchOn = await mainRead.execute('se-4', {
      command: 'search',
      query: archToken,
      status: 'all',
      includeArchived: true,
    });
    report(
      'search includeArchived surfaces archived-topic hits the default omits; schema has includeArchived, no all boolean',
      !String(searchArchOff?.content?.[0]?.text ?? '').includes(archToken) &&
        String(searchArchOn?.content?.[0]?.text ?? '').includes(archToken) &&
        mainRead.parameters?.properties?.includeArchived !== undefined &&
        mainRead.parameters?.properties?.all === undefined,
      String(searchArchOn?.content?.[0]?.text ?? '').split('\n')[0],
    );
    const digestAll = await mainRead.execute('dg-1', { command: 'digest', status: 'all' });
    const digestAllText = String(digestAll?.content?.[0]?.text ?? '');
    const digestOpen = await mainRead.execute('dg-2', {
      command: 'digest',
      status: 'open',
      topic: 'toolread',
      days: '30',
    });
    const digestOpenText = String(digestOpen?.content?.[0]?.text ?? '');
    let digestErr = '';
    try {
      await mainRead.execute('dg-3', { command: 'digest' });
    } catch (e) {
      digestErr = String(e?.message ?? e);
    }
    report(
      'digest executes against the fixture store and honors status',
      digestAllText.includes('==') &&
        digestOpenText.includes('toolread open root') &&
        !digestOpenText.includes('toolread addressed root') &&
        digestErr.includes('status is required') &&
        digestErr.includes('open|confirmed|addressed|wontfix|all'),
      digestOpenText.split('\n').slice(0, 2).join(' | '),
    );
    let digestBadErr = '';
    try {
      await mainRead.execute('dg-4', { command: 'digest', status: 'nope' });
    } catch (e) {
      digestBadErr = String(e?.message ?? e);
    }
    report(
      'digest with an invalid status errors naming the valid values',
      digestBadErr.includes("invalid status 'nope'") &&
        digestBadErr.includes('open|confirmed|addressed|wontfix|all'),
      digestBadErr,
    );
    for (let i = 0; i < 8; i++) {
      await forumStore.post({
        topic: 'footerprobe',
        kind: 'note',
        title: `footer pad ${i} ${'T'.repeat(500)} seekfooter`,
        body: 'footer probe body',
      });
    }
    for (let i = 0; i < 40; i++) {
      await forumStore.post({
        topic: `footerprobe topic ${i} ${'x'.repeat(70)}`,
        kind: 'note',
        title: 'topics footer pad',
        body: 'topics footer probe body',
      });
    }
    const capSearch = await mainRead.execute('cap-s', {
      command: 'search',
      query: 'seekfooter',
      status: 'all',
    });
    const capSearchText = String(capSearch?.content?.[0]?.text ?? '');
    const capList = await mainRead.execute('cap-l', { command: 'list', status: 'all' });
    const capListText = String(capList?.content?.[0]?.text ?? '');
    const capDigest = await mainRead.execute('cap-d', { command: 'digest', status: 'all' });
    const capDigestText = String(capDigest?.content?.[0]?.text ?? '');
    const capTopics = await mainRead.execute('cap-t', { command: 'topics' });
    const capTopicsText = String(capTopics?.content?.[0]?.text ?? '');
    report(
      'board caps carry per-command honest footers',
      capSearchText.includes('refine the query or the status= filter') &&
        capListText.includes('refine the status=/kind= filters') &&
        capDigestText.includes('refine the status=/since=/topic= filters') &&
        capTopicsText.includes('topics is a bounded overview with no filters') &&
        !capTopicsText.includes('refine'),
      [capSearchText, capListText, capDigestText, capTopicsText].map((t) => t.split('\n').pop()).join(' | '),
    );
    appendChildRule({
      match: 'big note probe',
      behavior: 'call-tool',
      tool: 'forum-write',
      args: {
        command: 'note',
        kind: 'fyi',
        title: 'big note',
        body: `${'bigbody-'.repeat(300)}END-MARKER`,
      },
      reply: 'big note node done',
    });
    const bigNoteWf = await threadManager.runWorkflow(parentId, {
      name: 'bignote',
      nodes: [{ id: 'a', prompt: 'big note probe' }],
    });
    const bigNote = (bigNoteWf.notes ?? []).find((n) => n.kind === 'fyi');
    report(
      'notes bodies cap at 2000 chars with a pointer to the run post',
      bigNoteWf.ok &&
        Number.isInteger(bigNote?.id) &&
        bigNote?.author === 'node:a' &&
        String(bigNote?.body ?? '').startsWith('bigbody-') &&
        !String(bigNote?.body ?? '').includes('END-MARKER') &&
        String(bigNote?.body ?? '').includes('forum-read show id=') &&
        String(bigNote?.body ?? '').length < 2100,
      JSON.stringify([bigNoteWf.ok, bigNote?.body?.length]),
    );
    appendChildRule({
      match: 'notes composer probe',
      behavior: 'call-tool',
      tool: 'forum-write',
      args: {
        command: 'note',
        kind: 'friction',
        title: 'composer note',
        body: 'friction marker body',
      },
      reply: 'composer node done',
    });
    const wfTool = threadManager.toolsFor(parentId).find((t) => t.name === 'workflow');
    const composerRun = await wfTool.execute('wf-1', {
      spec: { name: 'notecomposer', nodes: [{ id: 'a', prompt: 'notes composer probe' }] },
    });
    const composerText = String(composerRun?.content?.[0]?.text ?? '');
    report(
      'workflow result text renders a notes section after the posts lines',
      composerText.includes('posts: a=#') &&
        composerText.includes('notes:') &&
        composerText.includes('[friction] node:a (#') &&
        composerText.includes('friction marker body'),
      composerText.split('\n').slice(0, 8).join(' | '),
    );
    appendChildRule({
      match: 'notes order a',
      behavior: 'call-tool',
      tool: 'forum-write',
      args: { command: 'note', kind: 'question', title: 'first note', body: 'question order marker body' },
      reply: 'noted a',
    });
    appendChildRule({
      match: 'notes order b',
      behavior: 'call-tool',
      tool: 'forum-write',
      args: { command: 'note', kind: 'friction', title: 'second note', body: 'friction order marker body' },
      reply: 'noted b',
    });
    const orderNodes = [
      { id: 'a', prompt: 'notes order a' },
      { id: 'b', needs: ['a'], prompt: 'notes order b' },
    ];
    const orderWf = await threadManager.runWorkflow(parentId, { name: 'notesorder', nodes: orderNodes });
    const orderNotes = orderWf.notes ?? [];
    report(
      'workflow notes array is sorted by post id with both bodies',
      orderWf.ok &&
        orderNotes.length === 2 &&
        orderNotes[0].id < orderNotes[1].id &&
        orderNotes[0].kind === 'question' &&
        orderNotes[0].body.includes('question order marker body') &&
        orderNotes[1].kind === 'friction' &&
        orderNotes[1].body.includes('friction order marker body'),
      JSON.stringify(orderNotes.map((n) => [n.id, n.kind])),
    );
    const orderRun = await wfTool.execute('wf-2', {
      spec: { name: 'notesordertext', nodes: orderNodes.map((n) => ({ ...n })) },
    });
    const orderText = String(orderRun?.content?.[0]?.text ?? '');
    report(
      'result text renders both note bodies in post-id order',
      orderText.indexOf('question order marker body') >= 0 &&
        orderText.indexOf('friction order marker body') > orderText.indexOf('question order marker body'),
      orderText
        .split('\n')
        .filter((l) => l.includes('order marker body'))
        .join(' | '),
    );
    const notesOutageStore = {
      ...forumStore,
      runThread: () => Promise.reject(new Error('simulated store outage')),
    };
    const outageManager = createSubagentManager({
      sessionsRoot: SESSIONS_ROOT,
      getSession: (id) => (id === parentId ? parentSession : null),
      limits: { globalMax: 4, providerMax: 4, modelMax: 2 },
      forumStore: notesOutageStore,
    });
    appendChildRule({ match: 'notes outage probe', behavior: 'reply', reply: 'outage node done' });
    const outageWf = await outageManager.runWorkflow(parentId, {
      name: 'notesoutage',
      nodes: [{ id: 'a', prompt: 'notes outage probe' }],
    });
    report(
      'store failure at the notes read-back degrades to empty notes, never fails the run',
      outageWf.ok &&
        Number.isInteger(outageWf.thread) &&
        Array.isArray(outageWf.notes) &&
        outageWf.notes.length === 0 &&
        outageWf.summary === '',
      JSON.stringify([outageWf.ok, outageWf.error, outageWf.thread, outageWf.notes]),
    );
    outageManager.gc({ session: parentId });
  } finally {
    if (prevGitFlag === undefined) delete process.env.FORUM_GIT;
    else process.env.FORUM_GIT = prevGitFlag;
    threadManager?.gc({ session: parentId });
    noTierManager?.gc({ session: parentId });
  }

  console.log('job input');
  const { payloadFromInput } = await import(
    pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'pi-studio', 'server', 'job-input.mjs')).href
  );
  report(
    'payloadFromInput carries maintainer true and false',
    payloadFromInput({ maintainer: true }).maintainer === true &&
      payloadFromInput({ maintainer: false }).maintainer === false,
    JSON.stringify([payloadFromInput({ maintainer: true }), payloadFromInput({ maintainer: false })]),
  );

  console.log('registry capability roundtrip');
  {
    const { AgentRegistry } = await import(pathToFileURL(path.join(NEST, 'registry.mjs')).href);
    const { openJournal } = await import(pathToFileURL(path.join(NEST, 'journal.mjs')).href);
    const capDb = path.join(TMP, 'capability-roundtrip.db');
    const capCwd = path.join(TMP, 'capability-cwd');
    fs.mkdirSync(capCwd, { recursive: true });
    const j1 = openJournal(capDb);
    const regA = new AgentRegistry({ journal: j1 });
    const { file } = regA.createSession(capCwd);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: 'session', id: 'capability-roundtrip', timestamp: new Date().toISOString(), cwd: capCwd })}\n`,
    );
    report(
      'setPendingCapability stores the capability on the pending session',
      regA.setPendingCapability(file, FORUM_MAINTAINER_CAPABILITY)?.capability ===
        FORUM_MAINTAINER_CAPABILITY,
      JSON.stringify(regA.pendingInfo(file)),
    );
    j1.close();
    const j2 = openJournal(capDb);
    const toolsForCalls = [];
    const regB = new AgentRegistry({ journal: j2 });
    regB.setSubagents({
      toolsFor: (agentId, opts) => {
        toolsForCalls.push({ agentId, ...opts });
        return [];
      },
    });
    await regB.recover();
    report(
      'capability restores from the journal into pending after boot',
      regB.pendingInfo(file)?.capability === FORUM_MAINTAINER_CAPABILITY,
      JSON.stringify(regB.pendingInfo(file)),
    );
    await regB.open(file);
    report(
      'restored capability reaches toolsFor on session open',
      toolsForCalls.some((c) => c.agentId === file && c.capability === FORUM_MAINTAINER_CAPABILITY),
      JSON.stringify(toolsForCalls),
    );
    j2.close();
  }

  return { manager, parentId };
}

function patchJson(port, p, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body ?? {});
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: p,
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(out) });
          } catch {
            resolve({ status: res.statusCode, body: out });
          }
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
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
    const created = await postJson(port, '/api/jobs', {
      name: 'probe-job',
      scheduleType: 'once',
      runAt: Date.now() + 3600_000,
      message: 'probe',
      targetMode: 'new',
      cwd: TMP,
    });
    const jobId = created?.json?.job?.id;
    const patched = await patchJson(port, `/api/jobs/${jobId}`, { maintainer: true });
    const listed = await getJson(port, '/api/jobs');
    const probeJob = (listed?.jobs ?? []).find((j) => j.id === jobId);
    report(
      'jobs PATCH carries maintainer into the payload',
      patched?.status === 200 && probeJob?.payload?.maintainer === true,
      JSON.stringify([created?.status, patched?.status, probeJob?.payload]),
    );

    const fireStart = Date.now();
    const fired = await postJson(port, `/api/jobs/${jobId}/run`, {}, 15000);
    const fireMs = Date.now() - fireStart;
    report(
      'jobs run returns immediately with a run id (does not await delivery)',
      fired.status === 200 && Number.isInteger(fired.json?.runId) && fireMs < 12000,
      JSON.stringify([fired.status, fired.json, `${fireMs}ms`]),
    );
    const queuedNow = await getJson(port, `/api/jobs/${jobId}/runs?limit=5`);
    const queuedRow = (queuedNow?.runs ?? []).find((r) => r.id === fired.json?.runId);
    report(
      'fired run sits in queued while the prompt is still running',
      queuedRow?.status === 'queued' && !queuedRow?.finishedAt,
      JSON.stringify(queuedNow?.runs),
    );
    fs.mkdirSync(STUB_STATE_DIR, { recursive: true });
    fs.writeFileSync(path.join(STUB_STATE_DIR, 'release'), '');
    let settledRow = null;
    for (let i = 0; i < 150 && !settledRow; i++) {
      await delay(200);
      const rr = await getJson(port, `/api/jobs/${jobId}/runs?limit=5`);
      settledRow = (rr?.runs ?? []).find((r) => r.id === fired.json?.runId && r.status === 'ok') ?? null;
    }
    report(
      'detached run settles ok once the prompt releases',
      settledRow?.status === 'ok',
      JSON.stringify(settledRow),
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
  await compatTests();
  await managerTests();
  await httpTests();
  console.log(failed ? 'check:subagents FAILED' : 'check:subagents OK');
  process.exit(failed ? 1 : 0);
})();
