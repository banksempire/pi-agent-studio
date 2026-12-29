const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');
const { transcriptFacts } = require('./lib/transcript-facts.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const TMP_ROOTS = [];
const tmpRoot = (prefix) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_ROOTS.push(root);
  return root;
};
const TMP = tmpRoot('subagents-');
const SESSIONS_ROOT = path.join(TMP, 'sessions');
const STUB_STATE_DIR = path.join(TMP, 'stub-state');
const DB_PATH = path.join(TMP, 'studio.db');

process.env.PI_SDK_DIR = STUB_SDK;
Object.assign(process.env, xdgIsolationEnv(TMP));
process.env.STUB_STATE_DIR = STUB_STATE_DIR;

let failed = false;
let skipped = 0;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
const skip = (name, why) => {
  console.log(`  - SKIP ${name} — ${why}`);
  skipped += 1;
};
function debrisDirectoryPins(manager, parentFile, parentDir, shape) {
  const dir = path.join(parentDir, shape.dirName);
  const bytes = shape.seed(dir);
  const rows = manager.list({ session: parentFile });
  report(
    shape.noRowName,
    rows.every((r) => r.id !== shape.dirName),
    JSON.stringify(rows.map((r) => r.id)),
  );
  const beforeFresh = manager.gc({ session: parentFile, before: '1h', dryRun: true });
  report(
    shape.skipFreshName,
    beforeFresh.ok && beforeFresh.removed.length === 0,
    JSON.stringify(beforeFresh.removed.map((r) => r.id)),
  );
  const dry = manager.gc({ session: parentFile, dryRun: true });
  const row = dry.removed.find((r) => r.id === shape.dirName);
  report(
    shape.dryRunName,
    dry.ok &&
      dry.removed.length === 1 &&
      row?.label === shape.dirName &&
      row?.status === 'unknown' &&
      row?.bytes === bytes &&
      dry.bytes === bytes,
    JSON.stringify([dry.removed, dry.bytes, bytes]),
  );
  const staleAt = new Date(Date.now() - 2 * 3_600_000);
  fs.utimesSync(shape.touchTarget(dir), staleAt, staleAt);
  const beforeOld = manager.gc({ session: parentFile, before: '1h', dryRun: true });
  report(
    shape.listOldName,
    beforeOld.ok && beforeOld.removed.map((r) => r.id).join(',') === shape.dirName,
    JSON.stringify(beforeOld.removed.map((r) => r.id)),
  );
  manager.gc({ session: parentFile });
  report(
    shape.removeName,
    !fs.existsSync(dir) && !fs.existsSync(parentDir),
    JSON.stringify([fs.existsSync(dir), fs.existsSync(parentDir)]),
  );
}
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

function subagentRunIds(parent) {
  const dir = path.join(SESSIONS_ROOT, '_subagents', parent);
  if (!fs.existsSync(dir)) return [];
  const ids = new Set();
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (fs.existsSync(path.join(dir, e.name, 'transcript.jsonl'))) ids.add(e.name);
    } else if (e.name.startsWith('work.') && e.name.endsWith('.jsonl')) {
      ids.add(e.name.slice(0, -6));
    }
  }
  return [...ids];
}

function transcriptEntries(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function readChildRuns(parent) {
  const dir = path.join(SESSIONS_ROOT, '_subagents', parent);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const id of subagentRunIds(parent)) {
    const flat = path.join(dir, `${id}.jsonl`);
    const legacy = path.join(dir, id, 'transcript.jsonl');
    const file = fs.existsSync(flat) ? flat : legacy;
    out.push({ id, transcript: file, ...transcriptFacts(file) });
  }
  return out;
}

function seedTranscript(
  file,
  {
    id,
    parent = null,
    label = null,
    role = null,
    node = null,
    item = null,
    prompt = 'p',
    reply = 'r',
    stopReason = 'stop',
    errorMessage = null,
    toolUse = false,
    startedAt = Date.now() - 1000,
  },
) {
  const ts = (ms) => new Date(ms).toISOString();
  const lines = [JSON.stringify({ type: 'session', id, timestamp: ts(startedAt), cwd: TMP })];
  lines.push(
    JSON.stringify({
      type: 'custom',
      id: `${id}-book`,
      parentId: null,
      timestamp: ts(startedAt + 1),
      customType: 'subagent-run',
      data: {
        kind: 'workflow',
        parent,
        label,
        node,
        item,
        role,
        tier: null,
        model: null,
        thinking: null,
        modelApplied: null,
        thinkingApplied: null,
        mode: 'read',
        branch: null,
      },
    }),
  );
  lines.push(
    JSON.stringify({
      type: 'message',
      id: `${id}-u`,
      parentId: null,
      timestamp: ts(startedAt + 2),
      message: { role: 'user', content: [{ type: 'text', text: prompt }], timestamp: startedAt + 2 },
    }),
  );
  const assistant = toolUse
    ? {
        role: 'assistant',
        content: [{ type: 'toolCall', id: `call-${startedAt}`, name: 'read', arguments: { path: 'x' } }],
        stopReason: 'toolUse',
        timestamp: startedAt + 3,
      }
    : {
        role: 'assistant',
        content: [{ type: 'text', text: reply }],
        stopReason,
        timestamp: startedAt + 3,
      };
  if (errorMessage !== null && !toolUse) assistant.errorMessage = errorMessage;
  lines.push(
    JSON.stringify({
      type: 'message',
      id: `${id}-a`,
      parentId: null,
      timestamp: ts(startedAt + 3),
      message: assistant,
    }),
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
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
    'bare node rejected: the session model is no longer an implicit fallback',
    !vPlain.ok &&
      vPlain.error.includes('must set a model (plus thinking), a tier, or a role') &&
      vPlain.error.includes('no longer an implicit fallback'),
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
    'a double-brace ref interpolates the full upstream text',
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
  const fanRef = new Map([
    [
      'a',
      {
        status: 'completed',
        text: 'FAN-A\n\nFAN-B',
        items: [
          { index: 1, status: 'completed', text: 'FAN-A', error: '' },
          { index: 2, status: 'completed', text: 'FAN-B', error: '' },
        ],
      },
    ],
  ]);
  report(
    'a double-brace ref to a forEach node interpolates the stacked items',
    engine.interpolatePrompt('see {{a}}', fanRef) === 'see #1\nFAN-A\n\n#2\nFAN-B',
    engine.interpolatePrompt('see {{a}}', fanRef),
  );
  const failedRef = new Map([['a', { status: 'failed', text: '', error: 'boom' }]]);
  report(
    'a double-brace ref to a failed node renders the status marker',
    engine.interpolatePrompt('{{a}}', failedRef) === "[node 'a' failed — boom]",
    engine.interpolatePrompt('{{a}}', failedRef),
  );
  report(
    'interpolatePrompt takes the template and the results map only',
    engine.interpolatePrompt.length === 2,
    String(engine.interpolatePrompt.length),
  );
  const threadForms = [
    ['positive integer', { thread: 41 }],
    ['numeric string', { thread: '41' }],
    ['zero', { thread: 0 }],
    ['garbage string', { thread: 'abc' }],
  ];
  for (const [form, extra] of threadForms) {
    const r = engine.validateSpec({ ...extra, nodes: [{ id: 'a', prompt: 'x' }] });
    report(
      `spec.thread rejected in ${form} form with the no-longer-supported error`,
      !r.ok &&
        r.error.includes('spec.thread is no longer supported') &&
        r.error.includes('ride the workflow result inline'),
      r.error ?? 'accepted',
    );
  }
  const vThreadAbsent = engine.validateSpec({ tier: 'high', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.thread absent stays valid and the normalized spec has no thread key',
    vThreadAbsent.ok && !('thread' in vThreadAbsent.normalized),
    vThreadAbsent.error ?? JSON.stringify(vThreadAbsent.normalized),
  );
  const vFailBad = engine.validateSpec({ failure: 'boom', tier: 'high', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.failure invalid mode rejected',
    !vFailBad.ok && vFailBad.error.includes('spec.failure must be one of isolate|abort-all'),
    vFailBad.error ?? 'accepted',
  );
  const vFailDefault = engine.validateSpec({ tier: 'high', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'spec.failure defaults to isolate',
    vFailDefault.ok && vFailDefault.normalized.failure === 'isolate',
    JSON.stringify(vFailDefault.normalized?.failure),
  );
  const vFailAbort = engine.validateSpec({
    failure: 'abort-all',
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'x' }],
  });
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

  console.log('spec contract (explicit model or tier per node, provider-qualified overrides)');
  const vSpecDefaults = engine.validateSpec({
    name: 'inh',
    model: 'prov/model-x',
    thinking: 'low',
    nodes: [{ id: 'a', prompt: 'x' }],
  });
  report(
    'spec.model+spec.thinking with a bare node accepted and normalized',
    vSpecDefaults.ok &&
      vSpecDefaults.normalized.model === 'prov/model-x' &&
      vSpecDefaults.normalized.thinking === 'low' &&
      vSpecDefaults.normalized.nodes[0].model === null,
    vSpecDefaults.error ?? JSON.stringify(vSpecDefaults.normalized),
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
    'node thinking alone rejected: no model, tier, or role to anchor it',
    !vThinkOnly.ok && vThinkOnly.error.includes('a tier, or a role'),
    vThinkOnly.error,
  );
  const vToGone = engine.validateSpec({ tier: 'high', nodes: [{ id: 'a', prompt: 'x', timeout: 5 }] });
  report(
    'timeout rejected with the no-PAS-level-timeouts contract error',
    !vToGone.ok &&
      vToGone.error ===
        "node 'a': timeout is no longer part of the contract - no PAS-level timeouts; Stop is the interrupt",
    vToGone.error ?? 'accepted',
  );
  const vToZeroGone = engine.validateSpec({ tier: 'high', nodes: [{ id: 'a', prompt: 'x', timeout: 0 }] });
  report(
    'any timeout value rejects with the same contract error',
    !vToZeroGone.ok && vToZeroGone.error === vToGone.error,
    vToZeroGone.error ?? 'accepted',
  );
  const vToNoField = engine.validateSpec({ tier: 'high', nodes: [{ id: 'a', prompt: 'x' }] });
  report(
    'timeout is gone from the contract: normalization carries no timeout field',
    vToNoField.ok && !('timeout' in vToNoField.normalized.nodes[0]),
    vToNoField.error ?? JSON.stringify(vToNoField.normalized?.nodes?.[0]),
  );
  const vDefaults = engine.validateSpec({
    defaults: { model: 'prov/m' },
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'x' }],
  });
  report(
    'spec.defaults block rejected with the explicit-defaults remedy',
    !vDefaults.ok &&
      vDefaults.error.includes('spec.defaults is not supported') &&
      vDefaults.error.includes('spec.model+spec.thinking / spec.tier as workflow defaults'),
    vDefaults.error,
  );

  console.log('spec model defaults (workflow-level model+thinking)');
  const vSpecModelNoThink = engine.validateSpec({
    model: 'prov/model-x',
    nodes: [{ id: 'a', prompt: 'x', tier: 'high' }],
  });
  report(
    'spec.model without spec.thinking rejected',
    !vSpecModelNoThink.ok &&
      vSpecModelNoThink.error.includes('spec.thinking is required when spec.model is set'),
    vSpecModelNoThink.error,
  );
  const vSpecThinkNoModel = engine.validateSpec({
    thinking: 'low',
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'x' }],
  });
  report(
    'spec.thinking without spec.model rejected',
    !vSpecThinkNoModel.ok && vSpecThinkNoModel.error.includes('spec.thinking requires spec.model'),
    vSpecThinkNoModel.error,
  );
  const vSpecModelAndTier = engine.validateSpec({
    model: 'prov/model-x',
    thinking: 'low',
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'x' }],
  });
  report(
    'spec.model + spec.tier rejected',
    !vSpecModelAndTier.ok && vSpecModelAndTier.error.includes('set either spec.model or spec.tier, not both'),
    vSpecModelAndTier.error,
  );
  const vSpecModelBare = engine.validateSpec({
    model: 'bare-model',
    thinking: 'low',
    nodes: [{ id: 'a', prompt: 'x', tier: 'high' }],
  });
  report(
    'bare spec.model rejected as ambiguous',
    !vSpecModelBare.ok &&
      vSpecModelBare.error.includes("spec.model must be provider-qualified 'provider/model'") &&
      vSpecModelBare.error.includes('bare-model'),
    vSpecModelBare.error,
  );
  const vSpecThinkingBad = engine.validateSpec({
    model: 'prov/model-x',
    thinking: 'banana',
    nodes: [{ id: 'a', prompt: 'x', tier: 'high' }],
  });
  report(
    'invalid spec.thinking level rejected',
    !vSpecThinkingBad.ok && vSpecThinkingBad.error.includes('spec.thinking must be one of'),
    vSpecThinkingBad.error,
  );
  const vNodeModelSpecTier = engine.validateSpec({
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'x', model: 'prov/model-x', thinking: 'low' }],
  });
  report(
    'node.model + spec.tier accepted (node model wins at runtime)',
    vNodeModelSpecTier.ok &&
      vNodeModelSpecTier.normalized.tier === 'high' &&
      vNodeModelSpecTier.normalized.nodes[0].model === 'prov/model-x',
    vNodeModelSpecTier.error ?? '',
  );
  const vNodeTierSpecModel = engine.validateSpec({
    model: 'prov/model-x',
    thinking: 'low',
    nodes: [{ id: 'a', prompt: 'x', tier: 'high' }],
  });
  report(
    'node.tier + spec.model accepted (node tier wins at runtime)',
    vNodeTierSpecModel.ok &&
      vNodeTierSpecModel.normalized.model === 'prov/model-x' &&
      vNodeTierSpecModel.normalized.nodes[0].tier === 'high',
    vNodeTierSpecModel.error ?? '',
  );
  const vSpecModelNodeModelNoThink = engine.validateSpec({
    model: 'prov/model-x',
    thinking: 'low',
    nodes: [{ id: 'a', prompt: 'x', model: 'prov/model-y' }],
  });
  report(
    'spec.model + node.model without node thinking still rejected (node thinking rule)',
    !vSpecModelNodeModelNoThink.ok &&
      vSpecModelNodeModelNoThink.error.includes('thinking is required when overriding the model'),
    vSpecModelNodeModelNoThink.error,
  );

  console.log('roles (in-memory fixture map: strict validation, validateSpec roles)');
  const fixtureRoles = new Map([
    [
      'probe-check',
      {
        name: 'probe-check',
        description: 'probe',
        prompt: 'PROBE-CHECK-CONTRACT-TEXT',
        tier: 'high',
        mode: 'read',
        tools: [],
        file: path.join(TMP, 'probe-check', 'roles', 'probe-check.md'),
        skill: path.join(TMP, 'probe-check', 'SKILL.md'),
      },
    ],
    [
      'probe-scan',
      {
        name: 'probe-scan',
        description: 'probe',
        prompt: 'PROBE-SCAN-CONTRACT-TEXT',
        tier: 'low',
        mode: 'read',
        tools: [],
        file: path.join(TMP, 'probe-scan', 'roles', 'probe-scan.md'),
        skill: path.join(TMP, 'probe-scan', 'SKILL.md'),
      },
    ],
  ]);
  const vRoleOnly = engine.validateSpec(
    { nodes: [{ id: 'a', prompt: 'x', role: 'probe-check' }] },
    fixtureRoles,
  );
  report(
    'a role satisfies resolution and normalizes prompt + roleTier with no roleMode/roleTools fields',
    vRoleOnly.ok &&
      vRoleOnly.normalized.nodes[0].role === 'probe-check' &&
      vRoleOnly.normalized.nodes[0].roleContract === fixtureRoles.get('probe-check').prompt &&
      vRoleOnly.normalized.nodes[0].roleTier === 'high' &&
      !('roleMode' in vRoleOnly.normalized.nodes[0]) &&
      !('roleTools' in vRoleOnly.normalized.nodes[0]),
    vRoleOnly.error ?? JSON.stringify(vRoleOnly.normalized?.nodes?.[0]),
  );
  const vCustomBare = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 'custom' }] });
  report(
    'custom alone fails validation (satisfies nothing)',
    !vCustomBare.ok && vCustomBare.error.includes('a tier, or a role'),
    vCustomBare.error ?? 'accepted',
  );
  const vCustomTier = engine.validateSpec({ tier: 'low', nodes: [{ id: 'a', prompt: 'x', role: 'custom' }] });
  report(
    'custom with a tier passes with no contract, no roleTier, and no roleMode/roleTools fields',
    vCustomTier.ok &&
      vCustomTier.normalized.nodes[0].role === 'custom' &&
      vCustomTier.normalized.nodes[0].roleContract === null &&
      vCustomTier.normalized.nodes[0].roleTier === null &&
      !('roleMode' in vCustomTier.normalized.nodes[0]) &&
      !('roleTools' in vCustomTier.normalized.nodes[0]),
    vCustomTier.error ?? '',
  );
  const vRoleType = engine.validateSpec({ tier: 'low', nodes: [{ id: 'a', prompt: 'x', role: 7 }] });
  report(
    'non-string role rejected',
    !vRoleType.ok &&
      vRoleType.error.includes('role must be a string') &&
      vRoleType.error.includes("'custom'"),
    vRoleType.error ?? 'accepted',
  );
  const vRolePad = engine.validateSpec(
    { nodes: [{ id: 'a', prompt: 'x', role: '  probe-check  ', tier: 'low' }] },
    fixtureRoles,
  );
  report(
    'whitespace-padded role resolves after trim',
    vRolePad.ok && vRolePad.normalized.nodes[0].role === 'probe-check',
    vRolePad.error ?? '',
  );
  const vRoleBlank = engine.validateSpec({
    tier: 'low',
    nodes: [{ id: 'a', prompt: 'x', role: '   ' }],
  });
  report(
    'whitespace-only role treated as absent',
    vRoleBlank.ok && vRoleBlank.normalized.nodes[0].role === null,
    vRoleBlank.error ?? '',
  );
  const vGhost = engine.validateSpec(
    { tier: 'low', nodes: [{ id: 'a', prompt: 'x', role: 'no-such-role' }] },
    fixtureRoles,
  );
  report(
    'unknown role rejected listing the roles with their files',
    !vGhost.ok &&
      vGhost.error.includes("unknown role 'no-such-role'") &&
      vGhost.error.includes(`probe-check (${path.join(TMP, 'probe-check', 'roles', 'probe-check.md')})`) &&
      vGhost.error.includes(`probe-scan (${path.join(TMP, 'probe-scan', 'roles', 'probe-scan.md')})`),
    vGhost.error ?? 'accepted',
  );
  const vGhostNoReg = engine.validateSpec({
    tier: 'low',
    nodes: [{ id: 'a', prompt: 'x', role: 'probe-check' }],
  });
  report(
    'unknown role with no roles lists none',
    !vGhostNoReg.ok && vGhostNoReg.error.includes('roles: none'),
    vGhostNoReg.error ?? 'accepted',
  );
  const vRoleAndTier = engine.validateSpec(
    { nodes: [{ id: 'a', prompt: 'x', role: 'probe-check', tier: 'low' }] },
    fixtureRoles,
  );
  report(
    'role + node tier accepted (node tier wins at runtime)',
    vRoleAndTier.ok && vRoleAndTier.normalized.nodes[0].tier === 'low',
    vRoleAndTier.error ?? '',
  );
  const vRoleAndModel = engine.validateSpec(
    { nodes: [{ id: 'a', prompt: 'x', role: 'probe-check', model: 'prov/m', thinking: 'off' }] },
    fixtureRoles,
  );
  report(
    'role + node model accepted (model wins, contract still applies)',
    vRoleAndModel.ok &&
      vRoleAndModel.normalized.nodes[0].roleContract === fixtureRoles.get('probe-check').prompt,
    vRoleAndModel.error ?? '',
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
  const {
    createSubagentManager,
    SUBAGENTS_DIRNAME,
    FORUM_MAINTAINER_CAPABILITY,
    CHILD_READ_TOOLS,
    CHILD_TOOLS,
    CHILD_TOOLS_WRITE,
  } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const stub = await import(pathToFileURL(path.join(STUB_SDK, 'dist', 'index.js')).href);
  report('SUBAGENTS_DIRNAME', SUBAGENTS_DIRNAME === '_subagents');
  report(
    'the child toolset constants carry the lane table: main-lane read without bash, box read with it, write adds edit and write on both lanes',
    CHILD_READ_TOOLS.join(',') === 'read,grep,find,ls,forum-read' &&
      CHILD_TOOLS.join(',') === 'read,grep,find,ls,forum-read,bash' &&
      CHILD_TOOLS_WRITE.join(',') === 'read,grep,find,ls,forum-read,bash,edit,write',
    `${CHILD_READ_TOOLS.join(',')} | ${CHILD_TOOLS.join(',')} | ${CHILD_TOOLS_WRITE.join(',')}`,
  );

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
  const tierFixture = () => ({
    high: { model: 'stub/stub-pro', thinking: 'high' },
    mid: { model: 'stub/stub-mini', thinking: 'off' },
    low: { model: 'stub/stub-flash', thinking: 'low' },
  });
  const manager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    resolveTierConfig: tierFixture,
  });

  const tools = manager.toolsFor(parentId);
  report(
    'tool: workflow + forum tools + ask registered',
    tools.map((t) => t.name).join(',') === 'workflow,forum-read,forum-write,url-read,ask',
  );
  const commandUnion = (t) => (t?.parameters?.properties?.command?.anyOf ?? []).map((l) => l.const).join(',');
  const writeTool = tools.find((t) => t.name === 'forum-write');
  const readTool = tools.find((t) => t.name === 'forum-read');
  report(
    'main forum-write exposes the v2 board commands',
    commandUnion(writeTool) === 'post,reply,tag,untag,group',
    commandUnion(writeTool),
  );
  report(
    'forum-write schema has no status/archive/start-run/promote/note commands and no v1 params',
    ['status', 'archive', 'start-run', 'promote', 'note'].every(
      (c) => !commandUnion(writeTool).includes(c),
    ) &&
      writeTool.parameters.properties.status === undefined &&
      writeTool.parameters.properties.kind === undefined &&
      writeTool.parameters.properties.tags !== undefined &&
      writeTool.parameters.properties.group !== undefined,
    JSON.stringify(Object.keys(writeTool.parameters.properties)),
  );
  const capWrite = manager
    .toolsFor(parentId, { capability: FORUM_MAINTAINER_CAPABILITY })
    .find((t) => t.name === 'forum-write');
  report(
    'forum-maintainer capability no longer changes the write surface (open tag ops)',
    commandUnion(capWrite) === 'post,reply,tag,untag,group' &&
      JSON.stringify(capWrite.parameters) === JSON.stringify(writeTool.parameters),
    commandUnion(capWrite),
  );
  report(
    'non-maintainer capability leaves the write surface untouched',
    commandUnion(
      manager.toolsFor(parentId, { capability: 'other-cap' }).find((t) => t.name === 'forum-write'),
    ) === 'post,reply,tag,untag,group',
  );
  report(
    'forum-read exposes the v2 board read surface (run and list are gone)',
    commandUnion(readTool) === 'topics,show,search,digest,tags',
    commandUnion(readTool),
  );
  report(
    'forum-read schema drops screening and run-thread params, gains the filter param',
    ['status', 'kind', 'root', 'author', 'tree'].every(
      (p) => readTool.parameters.properties[p] === undefined,
    ) && readTool.parameters.properties.filter !== undefined,
    JSON.stringify(Object.keys(readTool.parameters.properties)),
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
          title: 't',
          body: 'b',
          tags: ['misc'],
        })
      )?.content?.[0]?.text ?? '',
    ).includes('forum store is not configured'),
  );

  const wfDef = tools.find((t) => t.name === 'workflow');

  appendChildRule({ match: 'list the routes', reply: 'src/a.ts\nsrc/b.ts' });
  const par = await manager.runWorkflow(parentId, {
    name: 'parallel',
    nodes: [
      { id: 'routes', prompt: 'list the routes', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'audit', prompt: 'audit the config file', model: 'stub/stub-pro', thinking: 'off' },
    ],
  });
  report(
    'both nodes completed',
    par.ok && par.nodes.every((l) => l.startsWith('completed')),
    JSON.stringify(par.nodes),
  );
  report(
    'child transcript last assistant text = stub reply',
    readChildRuns('parent-1').find((r) => r.prompt === 'audit the config file')?.result ===
      'stub sub-agent result: audit the config file',
  );
  const runIds = subagentRunIds('parent-1');
  report(
    'one work.<node>.<run>.jsonl transcript per child on disk',
    runIds.length === 2 && runIds.every((id) => id.startsWith('work.')),
    String(runIds.length),
  );
  const parentRunDir = path.join(SESSIONS_ROOT, '_subagents', 'parent-1');
  report(
    'flat runs carry exactly work.<node>.<run>.jsonl with no per-run directory and no report or result files',
    runIds.every((id) => fs.existsSync(path.join(parentRunDir, `${id}.jsonl`))) &&
      fs
        .readdirSync(parentRunDir, { withFileTypes: true })
        .every((e) => e.isFile() && e.name.endsWith('.jsonl')),
    JSON.stringify(fs.readdirSync(parentRunDir).sort()),
  );
  const runBooks = () =>
    readChildRuns('parent-1').map((r) => ({ run: r, book: transcriptEntries(r.transcript)[1] ?? null }));
  report(
    'the second entry of each transcript is the subagent-run bookkeeping carrying all 14 fields',
    runBooks().every(
      ({ book }) =>
        book?.type === 'custom' &&
        book?.customType === 'subagent-run' &&
        JSON.stringify(Object.keys(book.data).sort()) ===
          JSON.stringify([
            'branch',
            'container',
            'item',
            'kind',
            'label',
            'mode',
            'model',
            'modelApplied',
            'node',
            'parent',
            'role',
            'thinking',
            'thinkingApplied',
            'tier',
          ]),
    ),
    JSON.stringify(runBooks().map(({ book }) => book?.customType)),
  );
  report(
    'the bookkeeping entries carry the run values (requested + applied model/thinking, read mode, no branch)',
    runBooks().every(
      ({ run, book }) =>
        book?.data?.kind === 'workflow' &&
        book?.data?.parent === parentId &&
        book?.data?.label === run.label &&
        book?.data?.node === run.id.split('.')[1] &&
        book?.data?.item === null &&
        book?.data?.role === null &&
        book?.data?.tier === null &&
        book?.data?.model === 'stub/stub-pro' &&
        book?.data?.thinking === 'off' &&
        book?.data?.modelApplied === 'stub/stub-pro' &&
        book?.data?.thinkingApplied === 'off' &&
        book?.data?.mode === 'read' &&
        book?.data?.branch === null,
    ),
    JSON.stringify(runBooks().map(({ book }) => book?.data)),
  );
  const listed = manager.list({});
  report('list() finds runs', listed.length === 2, String(listed.length));
  report(
    'list() status completed',
    listed.every((r) => r.status === 'completed'),
  );
  const listedRow = listed.find((r) => r.label === 'parallel:audit');
  const listedTranscript = listedRow ? path.join(parentRunDir, `${listedRow.id}.jsonl`) : '';
  report(
    'list rows derive from the transcript (model/thinking from the change entries, header and last-entry timestamps, file size, entry label, no role)',
    listedRow?.model === 'stub/stub-pro' &&
      listedRow?.thinking === 'off' &&
      listedRow?.startedAt === Date.parse(transcriptEntries(listedTranscript)[0]?.timestamp ?? '') &&
      listedRow?.finishedAt === Date.parse(transcriptEntries(listedTranscript).at(-1)?.timestamp ?? '') &&
      listedRow?.bytes === fs.statSync(listedTranscript).size &&
      listedRow?.label === 'parallel:audit' &&
      listedRow?.role === null,
    JSON.stringify(listedRow),
  );

  appendChildRule({ match: 'repair me', behavior: 'tool-then-empty' });
  const repairWf = await manager.runWorkflow(parentId, {
    name: 'repair',
    nodes: [{ id: 'a', prompt: 'repair me', model: 'stub/stub-pro', thinking: 'off' }],
  });
  report(
    'repair re-prompt recovers result',
    repairWf.ok && (repairWf.outputResult?.text ?? '').startsWith('stub sub-agent result'),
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
    nodes: [{ id: 'a', prompt: 'explode now', model: 'stub/stub-pro', thinking: 'off' }],
  });
  report(
    'failing workflow reports the node error',
    !failWf.ok && failWf.error.includes('a: stub child failure'),
    failWf.error,
  );
  report(
    'failing child transcript ends with the error assistant message and lists failed',
    readChildRuns('parent-1').some(
      (r) => r.prompt === 'explode now' && r.status === 'failed' && r.error === 'stub child failure',
    ) &&
      manager
        .list({})
        .some((r) => r.prompt === 'explode now' && r.status === 'failed' && r.error === 'stub child failure'),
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
  const { WriteLane } = await import(pathToFileURL(path.join(NEST, 'write-lane.mjs')).href);
  const lane = new WriteLane();
  const laneSlot1 = await lane.waitForSlot('/wt-a');
  report('write lane blocks second writer in same lane', lane.tryAcquire('/wt-a') === null);
  const laneSlot2 = lane.tryAcquire('/wt-b');
  report('write lane allows writer in another lane', laneSlot2 !== null);
  const laneReader = lane.tryAcquire(null);
  report(
    'write lane lets readers through alongside writers',
    laneReader !== null && lane.size === 2,
    JSON.stringify([laneReader !== null, lane.size]),
  );
  lane.release(laneSlot1);
  const laneSlot3 = lane.tryAcquire('/wt-a');
  report('write lane frees lane on release', laneSlot3 !== null);
  report('write lane exposes writePerCwd', lane.limits.writePerCwd === 1, JSON.stringify(lane.limits));
  lane.release(laneSlot2);
  lane.release(laneSlot3);
  lane.release(laneReader);

  console.log('request pool fifo (skip-when-blocked, single caller fills the pool)');
  const { RequestPool } = await import(pathToFileURL(path.join(NEST, 'request-pool.mjs')).href);
  {
    const fifo = new RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const fifoKey = { provider: 'fifo', model: 'fifo/one' };
    const releaseHeld = await fifo.acquire(fifoKey, 'main');
    const admissionOrder = [];
    let firstRelease = null;
    let secondRelease = null;
    const first = fifo.acquire(fifoKey, 'main').then((release) => {
      firstRelease = release;
      admissionOrder.push('first');
    });
    const second = fifo.acquire(fifoKey, 'main').then((release) => {
      secondRelease = release;
      admissionOrder.push('second');
    });
    await delay(40);
    report(
      'fifo pool parks both waiters while the global cap holds',
      admissionOrder.length === 0 && fifo.size === 1,
      JSON.stringify([admissionOrder, fifo.size]),
    );
    releaseHeld();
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
    firstRelease();
    await second;
    report(
      'fifo pool admits the second waiter after the first releases',
      admissionOrder.join(',') === 'first,second',
      JSON.stringify(admissionOrder),
    );
    secondRelease();
    report('fifo pool drains to empty', fifo.size === 0, String(fifo.size));
  }
  {
    const skip = new RequestPool({ globalMax: 2, providerMax: 9, modelMax: 1 });
    const skipKey = { provider: 'skip', model: 'skip/one' };
    const skipOtherKey = { provider: 'skip', model: 'skip/two' };
    const skipThirdKey = { provider: 'skip', model: 'skip/three' };
    const releaseHeldOne = await skip.acquire(skipKey, 'main');
    const releaseHeldTwo = await skip.acquire(skipOtherKey, 'main');
    let blockedRelease = null;
    let laterRelease = null;
    const blocked = skip.acquire(skipKey, 'main').then((release) => {
      blockedRelease = release;
    });
    const later = skip.acquire(skipThirdKey, 'main').then((release) => {
      laterRelease = release;
    });
    await delay(40);
    report(
      'skip-when-blocked: blocked waiter and later waiter both park on a full pool',
      blockedRelease === null && laterRelease === null && skip.size === 2,
      JSON.stringify([blockedRelease !== null, laterRelease !== null, skip.size]),
    );
    releaseHeldTwo();
    await later;
    report(
      'skip-when-blocked: model-blocked head does not block the later waiter on another model',
      laterRelease !== null && blockedRelease === null && skip.size === 2,
      JSON.stringify([blockedRelease !== null, laterRelease !== null, skip.size]),
    );
    releaseHeldOne();
    await blocked;
    report(
      'skip-when-blocked: model-blocked waiter admitted once its model frees',
      blockedRelease !== null && skip.size === 2,
    );
    laterRelease();
    blockedRelease();
    report('skip-when-blocked drains to empty', skip.size === 0, String(skip.size));
  }
  {
    const solo = new RequestPool({ globalMax: 4, providerMax: 9, modelMax: 9 });
    const soloKey = { provider: 'solo', model: 'solo/one' };
    const soloReleases = [];
    for (let i = 0; i < 4; i++) soloReleases.push(await solo.acquire(soloKey, 'main'));
    report('single caller alone fills the whole pool uncapped', solo.size === 4, String(solo.size));
    for (const release of soloReleases) release();
  }
  console.log('request pool runtime: children get the sub lane');
  {
    const gatedParentId = parentId.replace('parent-1', 'parent-gated');
    const gatedPool = new RequestPool({ globalMax: 4, providerMax: 9, modelMax: 9 });
    gatedPool.attach({});
    const gatedManager = createSubagentManager({
      sessionsRoot: SESSIONS_ROOT,
      getSession: (id) => (id === gatedParentId ? parentSession : null),
      requestPool: gatedPool,
      resolveTierConfig: tierFixture,
    });
    appendChildRule({ match: 'gated read', behavior: 'reply', reply: 'gated read done' });
    appendChildRule({ match: 'gated write', behavior: 'reply', reply: 'gated write done' });
    const gatedRead = await gatedManager.runWorkflow(gatedParentId, {
      name: 'gatedread',
      nodes: [{ id: 'a', prompt: 'gated read', model: 'stub/stub-pro', thinking: 'off' }],
    });
    const gatedWrite = await gatedManager.runWorkflow(gatedParentId, {
      name: 'gatedwrite',
      nodes: [{ id: 'a', prompt: 'gated write', model: 'stub/stub-pro', thinking: 'off', mode: 'write' }],
    });
    report('gated read child runs', gatedRead.ok, gatedRead.error);
    report('gated write child runs', gatedWrite.ok, gatedWrite.error);
    const gatedRows = childSessionRecords().filter(
      (s) => typeof s.file === 'string' && s.file.includes('parent-gated'),
    );
    report(
      'children ride the request pool: read and write child sessions both carry modelRuntimeClass sub and modelRuntime true',
      gatedRows.length === 2 &&
        gatedRows.every((s) => s.modelRuntimeClass === 'sub' && s.modelRuntime === true),
      JSON.stringify(gatedRows.map((s) => [s.modelRuntimeClass, s.modelRuntime])),
    );
    gatedManager.gc({ session: gatedParentId });
  }
  console.log("no per-caller cap: one caller's children fill the pool");
  {
    const fair1Id = parentId.replace('parent-1', 'parent-fair-1');
    const fair2Id = parentId.replace('parent-1', 'parent-fair-2');
    const fairManager = createSubagentManager({
      sessionsRoot: SESSIONS_ROOT,
      getSession: (id) => (id === fair1Id || id === fair2Id ? parentSession : null),
      resolveTierConfig: tierFixture,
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
        { id: 'a', prompt: 'fair slow one', model: 'stub/stub-pro', thinking: 'off' },
        { id: 'b', prompt: 'fair slow one', model: 'stub/stub-pro', thinking: 'off' },
        { id: 'c', prompt: 'fair slow one', model: 'stub/stub-pro', thinking: 'off' },
      ],
    });
    await delay(80);
    const fair2Promise = fairManager.runWorkflow(fair2Id, {
      name: 'fair2',
      nodes: [
        { id: 'a', prompt: 'fair slow two', model: 'stub/stub-pro', thinking: 'off' },
        { id: 'b', prompt: 'fair slow two', model: 'stub/stub-pro', thinking: 'off' },
        { id: 'c', prompt: 'fair slow two', model: 'stub/stub-pro', thinking: 'off' },
      ],
    });
    const [fair1, fair2] = await Promise.all([fair1Promise, fair2Promise]);
    const fairMs = Date.now() - fairStart;
    const fairRowsOf = (dir, prefix) =>
      readChildRuns(dir).filter(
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
      "no per-caller cap: one caller's three children all run at once",
      peakConcurrent(rows1) === 3 && peakConcurrent(rows2) === 3,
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
      { id: 'wa', prompt: 'slow write a', model: 'stub/stub-pro', thinking: 'off', mode: 'write', cwd: TMP },
      { id: 'wb', prompt: 'slow write b', model: 'stub/stub-pro', thinking: 'off', mode: 'write', cwd: TMP },
    ],
  });
  const sameCwdMs = Date.now() - slowStart;
  report('same-cwd write nodes serialize', sameCwd.ok && sameCwdMs >= 380, `${sameCwdMs}ms`);
  const parStart = Date.now();
  const diffCwd = await manager.runWorkflow(parentId, {
    name: 'diffwriter',
    nodes: [
      {
        id: 'wc',
        prompt: 'slow write c',
        model: 'stub/stub-pro',
        thinking: 'off',
        mode: 'write',
        cwd: path.join(TMP, 'wt-a'),
      },
      {
        id: 'wd',
        prompt: 'slow write d',
        model: 'stub/stub-pro',
        thinking: 'off',
        mode: 'write',
        cwd: path.join(TMP, 'wt-b'),
      },
    ],
  });
  const diffCwdMs = Date.now() - parStart;
  report('different-cwd write nodes run in parallel', diffCwd.ok && diffCwdMs < 380, `${diffCwdMs}ms`);

  const badModeSessions = childSessionRecords().length;
  const badModeDirs = subagentRunIds('parent-1').length;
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
      subagentRunIds('parent-1').length === badModeDirs,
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
    Array.isArray(wfRec?.tools) && wfRec.tools.join(',') === 'read,grep,find,ls,forum-read,bash,edit,write',
    JSON.stringify(wfRec?.tools),
  );
  report(
    'a main-lane read child allowlist carries forum-read and never bash or forum-write',
    childSessionRecords().some(
      (s) => Array.isArray(s.tools) && s.tools.join(',') === CHILD_READ_TOOLS.join(','),
    ) && childSessionRecords().every((s) => !(s.tools ?? []).includes('forum-write')),
    JSON.stringify(childSessionRecords().map((s) => s.tools)),
  );
  const wfMeta = readChildRuns('parent-1').find((r) => r.prompt === 'wf write task');
  report(
    'the subagent-run entry records write mode + branch',
    wfMeta?.mode === 'write' && wfMeta?.branch === 'feat-x/task-2',
    JSON.stringify([wfMeta?.mode, wfMeta?.branch]),
  );

  console.log('subagent live feed');
  const feedUpdates = [];
  appendChildRule({ match: 'feed probe stream', behavior: 'stream', reply: 'streamed final answer' });
  const feedWf = await manager.runWorkflow(
    parentId,
    {
      name: 'feed',
      nodes: [{ id: 'a', prompt: 'feed probe stream', model: 'stub/stub-pro', thinking: 'off' }],
    },
    {
      onUpdate: (u) => {
        const t = u?.content?.[0]?.text;
        if (t) feedUpdates.push(t);
      },
    },
  );
  report(
    'feed child completes without feed leaking into answer',
    feedWf.ok && (feedWf.outputResult?.text ?? '') === 'streamed final answer',
    `${feedWf.ok}:${feedWf.error}:${feedWf.outputResult?.text ?? ''}`,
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
      env: 'main',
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
    (result.outputResult?.text ?? '').includes('verify these findings'),
    (result.outputResult?.text ?? '').slice(0, 80),
  );
  report('workflow node lines', result.nodes.length === 3, JSON.stringify(result.nodes));
  report(
    'runWorkflow returns no outputFiles and the output result carries the verify text inline',
    result.outputFiles === undefined && (result.outputResult?.text ?? '').includes('verify these findings'),
    JSON.stringify(result.outputFiles ?? null),
  );
  const wfResults = readChildRuns('parent-1');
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
  const auditBooks = auditResults.map((r) => transcriptEntries(r.transcript)[1]?.data ?? null);
  report(
    'forEach item transcripts carry label <name>:<node>#<n> and the item in the bookkeeping entry',
    auditResults.length === 2 &&
      auditBooks.every((d) => d?.label?.startsWith('audit:audit#')) &&
      auditBooks.some((d) => d?.item === 'src/a.ts') &&
      auditBooks.some((d) => d?.item === 'src/b.ts'),
    JSON.stringify(auditBooks.map((d) => [d?.label, d?.item])),
  );

  console.log('tool result inline rendering');
  appendChildRule({ match: 'truncate probe', behavior: 'reply', reply: 'x'.repeat(6000) });
  const truncCall = await wfDef.execute('trunc-1', {
    spec: {
      name: 'truncate',
      nodes: [{ id: 'a', prompt: 'truncate probe', model: 'stub/stub-pro', thinking: 'off' }],
    },
    env: 'main',
  });
  const truncText = truncCall?.content?.[0]?.text ?? '';
  const truncMeta = readChildRuns('parent-1').find((r) => r.prompt === 'truncate probe');
  report(
    'oversized node text is carried inline in full under its output heading',
    truncText.includes(`output (truncate/ok):\n${'x'.repeat(6000)}`),
    String(truncText.length),
  );
  report(
    'oversized tool result text carries no truncation marker',
    !truncText.includes('… [truncated') && !truncText.includes('[truncated - full result'),
    String(truncText.length),
  );
  report(
    'oversized tool result text names no report or result file on disk',
    !truncText.includes('full results on disk') &&
      !truncText.includes('reports:') &&
      truncMeta?.result === 'x'.repeat(6000) &&
      !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1', `${truncMeta?.id}.result.json`)) &&
      !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1', `${truncMeta?.id}.report.txt`)),
    String(truncMeta?.result?.length),
  );
  appendChildRule({ match: 'big node probe', behavior: 'reply', reply: 'x'.repeat(6000) });
  appendChildRule({ match: 'big final probe', behavior: 'reply', reply: 'done text' });
  const bigCall = await wfDef.execute('big-1', {
    spec: {
      name: 'bigprobe',
      nodes: [
        { id: 'big', prompt: 'big node probe', model: 'stub/stub-pro', thinking: 'off' },
        { id: 'final', needs: ['big'], prompt: 'big final probe', model: 'stub/stub-pro', thinking: 'off' },
      ],
    },
    env: 'main',
  });
  const bigText = bigCall?.content?.[0]?.text ?? '';
  report(
    'a non-output node carries its full 6000-char text under its completed heading and the dependent output completes inline',
    bigText.includes(`\nbig (completed)\n${'x'.repeat(6000)}`) &&
      bigText.includes('output (bigprobe/ok):\ndone text') &&
      !bigText.includes('… [truncated') &&
      !bigText.includes('reports:'),
    JSON.stringify([bigText.length, bigText.includes('… [truncated'), bigText.slice(-60)]),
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
    nodes: [{ id: 'a', prompt: 'hang tight forever', model: 'stub/stub-pro', thinking: 'off' }],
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
  {
    const gcProbeRoot = path.join(TMP, 'gc-probe-sessions');
    const gcProbeFile = path.join(gcProbeRoot, '--tmp--', 'parent-gc.jsonl');
    const gcProbeManager = createSubagentManager({
      sessionsRoot: gcProbeRoot,
      getSession: (id) => (id === gcProbeFile ? parentSession : null),
      resolveTierConfig: tierFixture,
    });
    appendChildRule({ match: 'hang tight', behavior: 'hang' });
    const gcHangWf = gcProbeManager.runWorkflow(gcProbeFile, {
      name: 'hanggc',
      nodes: [{ id: 'a', prompt: 'hang tight forever', model: 'stub/stub-pro', thinking: 'off' }],
    });
    gcHangWf.catch(() => {});
    await delay(300);
    const gcLive = gcProbeManager.gc({ all: true });
    const gcLiveRow = gcProbeManager.list({}).find((r) => r.status === 'running');
    const gcLiveFile = gcLiveRow
      ? path.join(gcProbeRoot, '_subagents', 'parent-gc', `${gcLiveRow.id}.jsonl`)
      : '';
    report(
      'gc({ all }) mid-run removes nothing and leaves the running transcript in place',
      gcLive.ok &&
        gcLive.removed.length === 0 &&
        gcLiveRow?.status === 'running' &&
        fs.existsSync(gcLiveFile),
      JSON.stringify([gcLive.removed.length, gcLiveRow?.id]),
    );
    gcProbeManager.abortForParent(gcProbeFile);
    await gcHangWf.catch(() => {});
    report(
      'the aborted child lists failed via its aborted assistant message',
      gcProbeManager
        .list({})
        .some((r) => r.label === 'hanggc:a' && r.status === 'failed' && r.error === 'aborted'),
      JSON.stringify(gcProbeManager.list({}).map((r) => [r.label, r.status, r.error])),
    );
    gcProbeManager.gc({ all: true });
    fs.rmSync(gcProbeRoot, { recursive: true, force: true });
  }
  manager.abortForParent(parentId);
  const hangResult = await hangPromise;
  report(
    'abort marks child aborted',
    !hangResult.ok && hangResult.nodes.some((l) => l.startsWith('failed') && l.includes('parent aborted')),
    JSON.stringify(hangResult.nodes),
  );

  const dry = manager.gc({ session: parentId, dryRun: true });
  const totalDisk = subagentRunIds('parent-1').length;
  report(
    'gc dry-run counts all terminal runs',
    dry.ok && dry.removed.length === totalDisk,
    `${dry.removed.length}/${totalDisk}`,
  );
  report('gc dry-run leaves files', subagentRunIds('parent-1').length === totalDisk);
  const wipe = manager.gc({ session: parentId });
  report('gc removes session subtree', wipe.ok && wipe.removed.length === dry.removed.length);
  report(
    'gc actually freed the runs',
    subagentRunIds('parent-1').length === 0,
    String(subagentRunIds('parent-1').length),
  );
  report('journal-free list after gc', manager.list({}).length === 0);

  const noTarget = manager.gc({});
  const gcKeysOf = (r) => JSON.stringify(Object.keys(r).sort());
  const gcFailureKeys = JSON.stringify(['bytes', 'dryRun', 'error', 'failed', 'ok', 'removed']);
  report(
    'gc without target refused with the full failure shape',
    noTarget.ok === false &&
      typeof noTarget.error === 'string' &&
      noTarget.error.length > 0 &&
      gcKeysOf(noTarget) === gcFailureKeys &&
      noTarget.dryRun === false &&
      noTarget.removed.length === 0 &&
      noTarget.failed.length === 0 &&
      noTarget.bytes === 0,
    JSON.stringify(noTarget),
  );
  const badBefore = manager.gc({ before: 'yesterdayish' });
  report(
    'gc with an unparseable --before refused with the full failure shape',
    badBefore.ok === false &&
      typeof badBefore.error === 'string' &&
      badBefore.error.includes('cannot parse --before') &&
      gcKeysOf(badBefore) === gcFailureKeys &&
      badBefore.dryRun === false &&
      badBefore.removed.length === 0 &&
      badBefore.failed.length === 0 &&
      badBefore.bytes === 0,
    JSON.stringify(badBefore),
  );

  console.log('optimization hardening');
  const parent2Id = parentId.replace('parent-1', 'parent-2');
  const parent3Id = parentId.replace('parent-1', 'parent-3');
  const queuedManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId || id === parent2Id || id === parent3Id ? parentSession : null),
    resolveTierConfig: tierFixture,
  });
  appendChildRule({ match: 'hang tight', behavior: 'hang' });
  const twoWrites = queuedManager.runWorkflow(parent2Id, {
    name: 'queued',
    nodes: [
      {
        id: 'slow',
        prompt: 'hang tight forever',
        model: 'stub/stub-pro',
        thinking: 'off',
        mode: 'write',
        cwd: TMP,
      },
      {
        id: 'quick',
        prompt: 'quick reply please',
        model: 'stub/stub-pro',
        thinking: 'off',
        mode: 'write',
        cwd: TMP,
      },
    ],
  });
  await delay(300);
  const queuedList = queuedManager.list({});
  report(
    'second same-cwd write child queues behind the write lane',
    queuedList.some((r) => r.label === 'queued:quick' && r.status === 'queued'),
    JSON.stringify(queuedList.map((r) => [r.label, r.status])),
  );
  queuedManager.abortForParent(parent2Id);
  const queuedResult = await twoWrites;
  const queuedDisk = readChildRuns('parent-2');
  report(
    'running child aborted',
    !queuedResult.ok &&
      queuedResult.nodes.some((l) => l.includes('queued:slow') && l.includes('parent aborted')) &&
      queuedDisk.find((r) => r.label === 'queued:slow')?.status === 'failed' &&
      queuedDisk.find((r) => r.label === 'queued:slow')?.error === 'aborted',
    JSON.stringify(queuedResult.nodes),
  );
  report(
    'queued child aborted without spawning',
    queuedResult.nodes.some((l) => l.includes('queued:quick')) && queuedDisk.length === 1,
    JSON.stringify(queuedDisk.map((r) => [r.label, r.status])),
  );
  const queuedSlowMeta = queuedDisk.find((r) => r.label === 'queued:slow');
  report(
    'the aborted running child transcript ends with an aborted assistant message and no report or result file',
    queuedSlowMeta?.status === 'failed' &&
      queuedSlowMeta?.error === 'aborted' &&
      !fs.existsSync(
        path.join(SESSIONS_ROOT, '_subagents', 'parent-2', `${queuedSlowMeta?.id}.report.txt`),
      ) &&
      !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-2', `${queuedSlowMeta?.id}.result.json`)),
    JSON.stringify([queuedSlowMeta?.status, queuedSlowMeta?.error]),
  );
  report(
    'aborted children settle inline in the return results with no reports map',
    queuedResult.reports === undefined &&
      queuedResult.results.some(
        (r) => r.id === 'slow' && r.status === 'failed' && r.error.includes('parent aborted'),
      ) &&
      queuedResult.results.some(
        (r) => r.id === 'quick' && r.status === 'failed' && r.error.includes('parent aborted'),
      ),
    JSON.stringify(queuedResult.results?.map((r) => [r.id, r.status, r.error])),
  );
  const promptsForParent2 = childPrompts().filter((p) => p.file.includes('parent-2'));
  report(
    'queued child consumed zero model prompts',
    promptsForParent2.length === 1,
    String(promptsForParent2.length),
  );

  appendChildRule({ match: 'lane free probe', behavior: 'reply', reply: 'lane is free' });
  const laneFreeWf = queuedManager.runWorkflow(parent3Id, {
    name: 'lanefree',
    nodes: [
      {
        id: 'probe',
        prompt: 'lane free probe',
        model: 'stub/stub-pro',
        thinking: 'off',
        mode: 'write',
        cwd: TMP,
      },
    ],
  });
  const laneFreeDeadline = Date.now() + 10000;
  let laneFreeDisk = null;
  while (Date.now() < laneFreeDeadline) {
    laneFreeDisk = readChildRuns('parent-3').find(
      (r) => r.prompt === 'lane free probe' && r.status === 'completed',
    );
    if (laneFreeDisk) break;
    await delay(25);
  }
  const laneFreeResult = await Promise.race([laneFreeWf, delay(5000).then(() => null)]);
  report(
    'the write lane is free after the aborted queued child',
    !!laneFreeDisk &&
      laneFreeResult?.ok === true &&
      laneFreeResult?.results?.some((r) => r.id === 'probe' && r.status === 'completed'),
    JSON.stringify(readChildRuns('parent-3').map((r) => [r.label, r.status])),
  );
  fs.rmSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-3'), { recursive: true, force: true });

  appendChildRule({ match: 'unknown model probe', behavior: 'reply' });
  const unknownWf = await manager.runWorkflow(parentId, {
    name: 'unknownmodel',
    nodes: [{ id: 'a', prompt: 'unknown model probe', model: 'nope/missing', thinking: 'off' }],
  });
  report(
    'unknown model fails fast without child',
    !unknownWf.ok &&
      unknownWf.error.includes("unknown model 'nope/missing'") &&
      readChildRuns('parent-1').every((r) => r.prompt !== 'unknown model probe'),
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
  const highMeta = readChildRuns('parent-1').find((r) => r.label === 'think:a');
  const highRow = manager.list({}).find((r) => r.label === 'think:a');
  report(
    'the child transcript carries a thinking_level_change entry saying high and the row reads it',
    transcriptEntries(highMeta?.transcript ?? '').some(
      (e) => e?.type === 'thinking_level_change' && e?.thinkingLevel === 'high',
    ) && highRow?.thinking === 'high',
    String(highRow?.thinking),
  );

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
  const unsetTierFixture = () => ({ ...tierFixture(), mid: null });
  report(
    "resolveTier's own error names the fix",
    engine.resolveTier('mid', null, unsetTierFixture).error ===
      "tier 'mid' is not set — set Model Configs in the Models panel",
    engine.resolveTier('mid', null, unsetTierFixture).error,
  );
  report(
    'resolveTier without a config source reports the unset tier and the fix',
    engine.resolveTier(null, 'high', null).error ===
      "tier 'high' is not set — set Model Configs in the Models panel",
    engine.resolveTier(null, 'high', null).error,
  );
  report(
    'resolveTier rejects unknown tier names',
    engine.resolveTier('ultra', null, tierFixture).error.includes('tier must be one of'),
    engine.resolveTier('ultra', null, tierFixture).error,
  );
  report(
    'tiersIncomplete treats a missing config source as all three tiers unset and names the fix',
    engine.tiersIncomplete(null, null).error ===
      "Model Configs incomplete: tier 'high' is not set, tier 'mid' is not set, tier 'low' is not set — set Model Configs in the Models panel",
    engine.tiersIncomplete(null, null).error,
  );
  report(
    'tiersIncomplete names only the unset tier',
    engine.tiersIncomplete(unsetTierFixture(), stub.STUB_RUNTIME_MODELS).error ===
      "Model Configs incomplete: tier 'mid' is not set — set Model Configs in the Models panel",
    engine.tiersIncomplete(unsetTierFixture(), stub.STUB_RUNTIME_MODELS).error,
  );
  report(
    'tiersIncomplete names every tier whose model is not in the catalog',
    engine.tiersIncomplete(tierFixture(), [stub.STUB_RUNTIME_MODELS[1]]).error ===
      "Model Configs incomplete: tier 'high' model 'stub/stub-pro' is not available, tier 'low' model 'stub/stub-flash' is not available — set Model Configs in the Models panel",
    engine.tiersIncomplete(tierFixture(), [stub.STUB_RUNTIME_MODELS[1]]).error,
  );
  report(
    'tiersIncomplete is ok when all tiers are set and available, and skips availability without a catalog',
    engine.tiersIncomplete(tierFixture(), stub.STUB_RUNTIME_MODELS).ok === true &&
      engine.tiersIncomplete(tierFixture(), null).ok === true,
    JSON.stringify([
      engine.tiersIncomplete(tierFixture(), stub.STUB_RUNTIME_MODELS),
      engine.tiersIncomplete(tierFixture(), null),
    ]),
  );

  const tierManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    resolveTierConfig: tierFixture,
  });
  appendChildRule({ match: 'tier probe', behavior: 'reply', reply: 'tiered' });
  const rTierSpec = await tierManager.runWorkflow(parentId, {
    name: 'tier-spec',
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'tier probe' }],
  });
  report('workflow spec.tier runs the node', rTierSpec.ok, rTierSpec.error);
  const tierSpecMeta = readChildRuns('parent-1').find((r) => r.label === 'tier-spec:a');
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
  const tierNodeMeta = readChildRuns('parent-1').find((r) => r.label === 'tier-node:a');
  report(
    'node tier overrides the workflow tier',
    rTierNode.ok &&
      tierNodeMeta?.modelApplied === 'stub/stub-flash' &&
      tierNodeMeta?.thinkingApplied === 'low',
    JSON.stringify([rTierNode.error, tierNodeMeta?.modelApplied, tierNodeMeta?.thinkingApplied]),
  );
  const rTierThink = await tierManager.runWorkflow(parentId, {
    name: 'tier-think',
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'tier probe', thinking: 'low' }],
  });
  const tierThinkMeta = readChildRuns('parent-1').find((r) => r.label === 'tier-think:a');
  report(
    'node thinking overrides the tier thinking while keeping the tier model',
    rTierThink.ok &&
      tierThinkMeta?.modelApplied === 'stub/stub-pro' &&
      tierThinkMeta?.thinkingApplied === 'low',
    JSON.stringify([rTierThink.error, tierThinkMeta?.modelApplied, tierThinkMeta?.thinkingApplied]),
  );
  const rExplicit = await tierManager.runWorkflow(parentId, {
    name: 'tier-explicit',
    tier: 'high',
    nodes: [{ id: 'a', prompt: 'tier probe', model: 'stub/stub-mini', thinking: 'off' }],
  });
  const explicitMeta = readChildRuns('parent-1').find((r) => r.label === 'tier-explicit:a');
  report(
    'all tiers set: explicit node model still wins over the workflow tier',
    rExplicit.ok &&
      explicitMeta?.modelApplied === 'stub/stub-mini' &&
      explicitMeta?.thinkingApplied === 'off' &&
      explicitMeta?.tier === null,
    JSON.stringify([rExplicit.error, explicitMeta?.modelApplied, explicitMeta?.tier]),
  );
  const partialTierManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    resolveTierConfig: () => ({ ...tierFixture(), low: null }),
  });
  const runsBeforeGate = readChildRuns('parent-1').length;
  const promptsBeforeGate = childPrompts().length;
  let gateUnsetErr = '';
  try {
    await partialTierManager.runWorkflow(parentId, {
      name: 'tier-gate-unset',
      nodes: [{ id: 'a', prompt: 'gate probe', model: 'stub/stub-mini', thinking: 'off' }],
    });
  } catch (e) {
    gateUnsetErr = String(e?.message ?? e);
  }
  report(
    'any tier unset blocks the workflow before any node runs — zero child transcripts, error names the tier and the fix',
    gateUnsetErr ===
      "delegation blocked: Model Configs incomplete: tier 'low' is not set — set Model Configs in the Models panel" &&
      readChildRuns('parent-1').length === runsBeforeGate &&
      childPrompts().length === promptsBeforeGate,
    gateUnsetErr || 'no throw',
  );
  const partialAsk = partialTierManager.toolsFor(parentId).find((t) => t.name === 'ask');
  let askGateErr = '';
  try {
    await partialAsk.execute('gate1', { companion: 'gatekeeper', message: 'probe' });
  } catch (e) {
    askGateErr = String(e?.message ?? e);
  }
  report(
    'ask is blocked while a tier is unset',
    askGateErr ===
      "ask failed: delegation blocked: Model Configs incomplete: tier 'low' is not set — set Model Configs in the Models panel" &&
      !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1', 'comp.gatekeeper.jsonl')),
    askGateErr || 'no throw',
  );
  const gateLs = String((await partialAsk.execute('gate2', { command: 'ls' })).content?.[0]?.text ?? '');
  report(
    'ask ls and show are not delegation and stay available while a tier is unset',
    gateLs === 'companions (0)',
    gateLs,
  );
  const catalogParent = {
    ...parentSession,
    modelRuntime: { getAvailableSnapshot: () => [stub.STUB_RUNTIME_MODELS[1]] },
  };
  const slimManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? catalogParent : null),
    resolveTierConfig: tierFixture,
  });
  let gateCatalogErr = '';
  try {
    await slimManager.runWorkflow(parentId, {
      name: 'tier-gate-catalog',
      tier: 'high',
      nodes: [{ id: 'a', prompt: 'gate probe' }],
    });
  } catch (e) {
    gateCatalogErr = String(e?.message ?? e);
  }
  report(
    'a tier whose model is not in the parent catalog blocks with the is-not-available message',
    gateCatalogErr.startsWith('delegation blocked: Model Configs incomplete: ') &&
      gateCatalogErr.includes("tier 'high' model 'stub/stub-pro' is not available") &&
      gateCatalogErr.endsWith('— set Model Configs in the Models panel'),
    gateCatalogErr || 'no throw',
  );
  const noTierManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
  });
  let gateNoConfigErr = '';
  try {
    await noTierManager.runWorkflow(parentId, {
      name: 'tier-noconfig',
      tier: 'high',
      nodes: [{ id: 'a', prompt: 'never runs' }],
    });
  } catch (e) {
    gateNoConfigErr = String(e?.message ?? e);
  }
  report(
    'workflow tier without a config source fails loudly (every tier reads unset, names the fix)',
    gateNoConfigErr.startsWith('delegation blocked: Model Configs incomplete: ') &&
      gateNoConfigErr.includes("tier 'high' is not set") &&
      gateNoConfigErr.includes("tier 'low' is not set") &&
      gateNoConfigErr.endsWith('— set Model Configs in the Models panel'),
    gateNoConfigErr || 'no throw',
  );
  tierManager.gc({ session: parentId });
  report('tier test runs cleaned up', !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1')));

  console.log('workflow role contracts (loader calls, contract injection, tier precedence)');
  const roleFixture = new Map([
    [
      'probe-check',
      {
        name: 'probe-check',
        description: 'probe',
        prompt: 'ROLE-CHECK-CONTRACT-TEXT',
        tier: 'high',
        mode: 'read',
        tools: [],
        file: path.join(TMP, 'role-fixture', 'probe-check.md'),
      },
    ],
    [
      'probe-scan',
      {
        name: 'probe-scan',
        description: 'probe',
        prompt: 'ROLE-SCAN-CONTRACT-TEXT',
        tier: 'low',
        mode: 'read',
        tools: [],
        file: path.join(TMP, 'role-fixture', 'probe-scan.md'),
      },
    ],
  ]);
  let roleLoaderCalls = 0;
  const roleManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    resolveTierConfig: tierFixture,
    loadRoles: ({ cwd }) => {
      void cwd;
      roleLoaderCalls += 1;
      return { roles: roleFixture, shadowed: [], shadowedRoles: [], problems: [] };
    },
  });
  const roleRun = async (name, node, spec = {}) => {
    const wf = await roleManager.runWorkflow(parentId, {
      name,
      ...spec,
      nodes: [{ id: 'a', prompt: 'role probe', ...node }],
    });
    const meta = readChildRuns('parent-1').find((r) => r.label === `${name}:a`);
    return { wf, meta };
  };
  appendChildRule({ match: 'role probe', behavior: 'reply', reply: 'roled' });
  const roleBasic = await roleRun('role-basic', { role: 'probe-check' });
  const roleBasicSession = childSessions().find((s) => s.file.includes(roleBasic.meta.id));
  report(
    'role-only node resolves and runs',
    roleBasic.wf.ok && roleBasic.meta?.role === 'probe-check' && roleBasic.meta?.tier === 'high',
    JSON.stringify([roleBasic.wf.error, roleBasic.meta?.role, roleBasic.meta?.tier]),
  );
  report(
    'role-only child runs the role tier model+thinking',
    roleBasic.meta?.modelApplied === 'stub/stub-pro' && roleBasic.meta?.thinkingApplied === 'high',
    JSON.stringify([roleBasic.meta?.modelApplied, roleBasic.meta?.thinkingApplied]),
  );
  const { SUBAGENT_CONTRACT } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  report(
    'child system prompt carries the mode contract and then the role contract',
    typeof roleBasicSession?.contract === 'string' &&
      roleBasicSession.contract.includes(SUBAGENT_CONTRACT) &&
      roleBasicSession.contract.includes('ROLE-CHECK-CONTRACT-TEXT') &&
      roleBasicSession.contract.indexOf(SUBAGENT_CONTRACT) <
        roleBasicSession.contract.indexOf('ROLE-CHECK-CONTRACT-TEXT'),
    String(roleBasicSession?.contract ?? '').slice(0, 160),
  );
  report(
    'the subagent-run entry holds the short role name, never the contract text',
    !JSON.stringify(roleBasic.meta).includes('ROLE-CHECK-CONTRACT-TEXT'),
  );
  const roleScan = await roleRun('role-scan', { role: 'probe-scan' });
  report(
    'a second role resolves to its own tier',
    roleScan.wf.ok && roleScan.meta?.modelApplied === 'stub/stub-flash' && roleScan.meta?.tier === 'low',
    JSON.stringify([roleScan.wf.error, roleScan.meta?.modelApplied, roleScan.meta?.tier]),
  );
  const roleVsSpecTier = await roleRun('role-vs-spec-tier', { role: 'probe-check' }, { tier: 'low' });
  report(
    'role tier beats spec tier',
    roleVsSpecTier.wf.ok &&
      roleVsSpecTier.meta?.modelApplied === 'stub/stub-pro' &&
      roleVsSpecTier.meta?.thinkingApplied === 'high' &&
      roleVsSpecTier.meta?.tier === 'high',
    JSON.stringify([roleVsSpecTier.wf.error, roleVsSpecTier.meta?.modelApplied, roleVsSpecTier.meta?.tier]),
  );
  const roleVsSpecModel = await roleRun(
    'role-vs-spec-model',
    { role: 'probe-check' },
    { model: 'stub/stub-mini', thinking: 'off' },
  );
  report(
    'role tier beats the spec model default',
    roleVsSpecModel.wf.ok &&
      roleVsSpecModel.meta?.modelApplied === 'stub/stub-pro' &&
      roleVsSpecModel.meta?.tier === 'high',
    JSON.stringify([
      roleVsSpecModel.wf.error,
      roleVsSpecModel.meta?.modelApplied,
      roleVsSpecModel.meta?.tier,
    ]),
  );
  const nodeTierVsRole = await roleRun('node-tier-vs-role', { role: 'probe-check', tier: 'low' });
  report(
    'node tier beats role tier (contract still injected)',
    nodeTierVsRole.wf.ok &&
      nodeTierVsRole.meta?.modelApplied === 'stub/stub-flash' &&
      nodeTierVsRole.meta?.thinkingApplied === 'low' &&
      nodeTierVsRole.meta?.tier === 'low' &&
      childSessions().some(
        (s) =>
          s.file.includes(nodeTierVsRole.meta.id) && (s.contract ?? '').includes('ROLE-CHECK-CONTRACT-TEXT'),
      ),
    JSON.stringify([nodeTierVsRole.wf.error, nodeTierVsRole.meta?.modelApplied, nodeTierVsRole.meta?.tier]),
  );
  const nodeModelVsRole = await roleRun('node-model-vs-role', {
    role: 'probe-check',
    model: 'stub/stub-mini',
    thinking: 'off',
  });
  report(
    'node model+thinking beats the role tier (contract still injected)',
    nodeModelVsRole.wf.ok &&
      nodeModelVsRole.meta?.modelApplied === 'stub/stub-mini' &&
      nodeModelVsRole.meta?.thinkingApplied === 'off' &&
      nodeModelVsRole.meta?.tier === null,
    JSON.stringify([
      nodeModelVsRole.wf.error,
      nodeModelVsRole.meta?.modelApplied,
      nodeModelVsRole.meta?.tier,
    ]),
  );
  const nodeThinkVsRoleTier = await roleRun('node-thinking-vs-role', {
    role: 'probe-check',
    thinking: 'low',
  });
  report(
    'node thinking overrides the role-tier thinking, keeping the role model',
    nodeThinkVsRoleTier.wf.ok &&
      nodeThinkVsRoleTier.meta?.modelApplied === 'stub/stub-pro' &&
      nodeThinkVsRoleTier.meta?.thinkingApplied === 'low' &&
      nodeThinkVsRoleTier.meta?.tier === 'high',
    JSON.stringify([
      nodeThinkVsRoleTier.wf.error,
      nodeThinkVsRoleTier.meta?.modelApplied,
      nodeThinkVsRoleTier.meta?.thinkingApplied,
      nodeThinkVsRoleTier.meta?.tier,
    ]),
  );
  const customRun = await roleRun('role-custom', { role: 'custom', tier: 'low' });
  const customSession = childSessions().find((s) => s.file.includes(customRun.meta.id));
  report(
    'custom runs with no contract injected',
    customRun.wf.ok &&
      customRun.meta?.role === 'custom' &&
      !(customSession?.contract ?? '').includes('CONTRACT-TEXT'),
    JSON.stringify([customRun.wf.error, customRun.meta?.role]),
  );
  const customBare = await roleManager
    .runWorkflow(parentId, {
      name: 'role-custom-bare',
      nodes: [{ id: 'a', prompt: 'role probe', role: 'custom' }],
    })
    .then(
      (v) => v,
      (e) => e,
    );
  report(
    'custom with no model/tier/spec default fails validation before spawn',
    customBare instanceof Error &&
      String(customBare.message).includes('a tier, or a role') &&
      !readChildRuns('parent-1').some((r) => r.label === 'role-custom-bare:a'),
    String(customBare?.message ?? 'accepted').slice(0, 160),
  );
  const ghost = await roleManager
    .runWorkflow(parentId, {
      name: 'role-ghost',
      nodes: [{ id: 'a', prompt: 'never runs', role: 'probe-ghost' }],
    })
    .then(
      (v) => v,
      (e) => e,
    );
  report(
    'unknown role fails validation listing the fixture roles',
    ghost instanceof Error &&
      String(ghost.message).includes("unknown role 'probe-ghost'") &&
      String(ghost.message).includes('probe-check') &&
      String(ghost.message).includes('probe-scan'),
    String(ghost?.message ?? 'accepted').slice(0, 160),
  );
  report('unknown role spawns no child', !readChildRuns('parent-1').some((r) => r.label === 'role-ghost:a'));
  const roleRows = roleManager.list({ session: parentId });
  report(
    'list() rows show the short role name, never contract text',
    roleRows.some((r) => r.role === 'probe-check') &&
      roleRows.every((r) => !(r.role ?? '').includes('CONTRACT-TEXT')),
    JSON.stringify([...new Set(roleRows.map((r) => r.role))]),
  );
  report(
    'registry loader runs per workflow call (no cache)',
    roleLoaderCalls === 10,
    String(roleLoaderCalls),
  );
  roleManager.gc({ session: parentId });
  const diskSkillDir = path.join(TMP, '.pi', 'skills', 'disk-skill');
  fs.mkdirSync(diskSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(diskSkillDir, 'SKILL.md'),
    '---\nname: disk-skill\ndescription: "disk fixture skill for the default-loader probe"\n---\n\n# disk-skill\n',
  );
  fs.mkdirSync(path.join(diskSkillDir, 'roles'), { recursive: true });
  fs.writeFileSync(
    path.join(diskSkillDir, 'roles', 'disk-role.md'),
    '---\nname: disk-role\ndescription: "disk probe"\ntier: high\n---\n\nDISK-ROLE-CONTRACT-TEXT\n',
  );
  const diskManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    resolveTierConfig: tierFixture,
  });
  const diskWf = await diskManager.runWorkflow(parentId, {
    name: 'role-disk',
    nodes: [{ id: 'a', prompt: 'role probe', role: 'disk-role' }],
  });
  const diskMeta = readChildRuns('parent-1').find((r) => r.label === 'role-disk:a');
  report(
    "default loader reads roles from a discovered skill's roles/ markdown files (contract + tier from disk, no team file written)",
    diskWf.ok &&
      diskMeta?.role === 'disk-role' &&
      diskMeta?.tier === 'high' &&
      childSessions().some(
        (s) => s.file.includes(diskMeta.id) && (s.contract ?? '').includes('DISK-ROLE-CONTRACT-TEXT'),
      ) &&
      !fs.existsSync(path.join(TMP, 'config', 'pi-agent-studio', 'team.json')),
    JSON.stringify([diskWf.error, diskMeta?.role, diskMeta?.tier]),
  );
  diskManager.gc({ session: parentId });
  fs.rmSync(diskSkillDir, { recursive: true, force: true });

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
  const errMeta = readChildRuns('parent-1').find((r) => r.prompt === 'provider dies now');
  report(
    'the provider-error transcript carries the 401 text in its error assistant message',
    errMeta?.status === 'failed' &&
      String(errMeta?.error ?? '').includes('401') &&
      typeof errMeta?.transcript === 'string' &&
      fs.existsSync(errMeta.transcript),
    JSON.stringify([errMeta?.error, errMeta?.transcript]),
  );
  report(
    'the provider-error child lists failed with the 401 text from its transcript',
    manager
      .list({})
      .some(
        (r) => r.prompt === 'provider dies now' && r.status === 'failed' && String(r.error).includes('401'),
      ),
    JSON.stringify(manager.list({}).find((r) => r.prompt === 'provider dies now')),
  );

  console.log('thinking floor mapping');
  appendChildRule({ match: 'flash probe', behavior: 'reply', reply: 'flash done' });
  const flashWf = await manager.runWorkflow(parentId, {
    name: 'floormap',
    nodes: [{ id: 'a', prompt: 'flash probe off', model: 'stub/stub-flash', thinking: 'off' }],
  });
  report('off maps to model floor on ladder without off', flashWf.ok, flashWf.error);
  const flashMeta = readChildRuns('parent-1').find((r) => r.label === 'floormap:a');
  report(
    'the bookkeeping entry records requested + applied thinking and the change entry agrees',
    flashMeta?.thinking === 'off' &&
      flashMeta?.thinkingApplied === 'low' &&
      transcriptEntries(flashMeta?.transcript ?? '').some(
        (e) => e?.type === 'thinking_level_change' && e?.thinkingLevel === 'low',
      ),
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
  appendChildRule({ match: 'inherit probe', behavior: 'reply', reply: 'spec model config' });
  const wfSpecModel = await manager.runWorkflow(parentId, {
    name: 'specmodel',
    model: 'stub/stub-pro',
    thinking: 'off',
    nodes: [{ id: 'a', prompt: 'inherit probe' }],
  });
  report('workflow spec.model default runs the node', wfSpecModel.ok, wfSpecModel.error);
  const specModelMeta = readChildRuns('parent-1').find((r) => r.label === 'specmodel:a');
  report(
    'the bookkeeping entry records the workflow default model as applied and the model_change entry agrees (no session-model fallback)',
    specModelMeta?.model === 'stub/stub-pro' &&
      specModelMeta?.modelApplied === 'stub/stub-pro' &&
      specModelMeta?.thinking === 'off' &&
      specModelMeta?.thinkingApplied === 'off' &&
      transcriptEntries(specModelMeta?.transcript ?? '').some(
        (e) => e?.type === 'model_change' && e?.provider === 'stub' && e?.modelId === 'stub-pro',
      ),
    JSON.stringify([
      specModelMeta?.model,
      specModelMeta?.modelApplied,
      specModelMeta?.thinking,
      specModelMeta?.thinkingApplied,
    ]),
  );
  report(
    'child session ran at the spec thinking level',
    childSessions().some((s) => s.file.includes(specModelMeta.id) && s.thinkingLevel === 'off'),
    JSON.stringify(childSessions().map((s) => [s.file.split('/').pop(), s.thinkingLevel])),
  );
  const thinkOnlyWf = await manager.runWorkflow(parentId, {
    name: 'thinkonly',
    nodes: [{ id: 'a', prompt: 'thinking alone probe', model: 'stub/stub-pro', thinking: 'high' }],
  });
  const thinkOnlyMeta = readChildRuns('parent-1').find((r) => r.label === 'thinkonly:a');
  report(
    'node model + explicit high thinking applies both',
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

  console.log('abort signal wiring');
  appendChildRule({ match: 'hang tight', behavior: 'hang' });
  {
    const midCtrl = new AbortController();
    const midPromise = manager.runWorkflow(
      parentId,
      {
        name: 'abortmid',
        nodes: [{ id: 'a', prompt: 'hang tight signal-mid', model: 'stub/stub-pro', thinking: 'off' }],
      },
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
        { name: 'abortspec', nodes: [{ id: 'a', prompt: 'x', model: 'stub/stub-pro', thinking: 'off' }] },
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
  console.log('abort path (forEach report slots)');
  {
    const abortManager = createSubagentManager({
      sessionsRoot: SESSIONS_ROOT,
      getSession: (id) => (id === parentId ? parentSession : null),
      resolveTierConfig: tierFixture,
    });
    appendChildRule({ match: 'abortfan list probe', behavior: 'reply', reply: 'af-one\naf-two\naf-three' });
    appendChildRule({ match: 'abortfan item probe', behavior: 'hang' });
    const abortFanSpec = {
      name: 'abortfan',
      nodes: [
        { id: 'list', prompt: 'abortfan list probe', model: 'stub/stub-pro', thinking: 'off' },
        {
          id: 'fan',
          needs: ['list'],
          forEach: 'list',
          prompt: 'abortfan item probe {{item}}',
          model: 'stub/stub-pro',
          thinking: 'off',
        },
        {
          id: 'gather',
          needs: ['fan'],
          prompt: 'abortfan gather never runs',
          model: 'stub/stub-pro',
          thinking: 'off',
        },
      ],
    };
    const abortFanCtrl = new AbortController();
    const abortFanTool = abortManager.toolsFor(parentId).find((t) => t.name === 'workflow');
    const abortFanRun = abortFanTool
      .execute('wf-abortfan', { spec: abortFanSpec, env: 'main' }, abortFanCtrl.signal)
      .then(
        (v) => v,
        (e) => e,
      );
    await delay(300);
    abortFanCtrl.abort();
    const abortFanResult = await abortFanRun;
    const abortFanText = String(abortFanResult?.message ?? '');
    report(
      'aborted forEach items stack inline with their errors in launch order',
      abortFanResult instanceof Error &&
        /^fan \(failed\)$/m.test(abortFanText) &&
        abortFanText.includes('#1 (aborted): parent aborted') &&
        abortFanText.includes('#2 (aborted): parent aborted') &&
        abortFanText.includes('#3 (aborted): parent aborted') &&
        abortFanText.indexOf('#1 (aborted)') < abortFanText.indexOf('#2 (aborted)') &&
        abortFanText.indexOf('#2 (aborted)') < abortFanText.indexOf('#3 (aborted)'),
      abortFanText.split('\n').slice(0, 10).join(' | '),
    );
    report(
      'the aborted-run dependent renders its abort reason inline',
      abortFanResult instanceof Error &&
        abortFanText.includes('failed\tgather (parent aborted)') &&
        abortFanText.includes("workflow 'abortfan' did not complete: parent aborted"),
      abortFanText.split('\n').slice(0, 5).join(' | '),
    );
    const abortFanMetas = readChildRuns('parent-1').filter((r) =>
      String(r.label).startsWith('abortfan:fan#'),
    );
    report(
      'every fan item spawns and each aborted child transcript ends with an aborted assistant message and no report or result file',
      abortFanMetas.length === 3 &&
        abortFanMetas.every((m) => m.status === 'failed' && m.error === 'aborted') &&
        abortFanMetas.every(
          (m) =>
            !fs.existsSync(`${m.transcript.slice(0, -'.jsonl'.length)}.report.txt`) &&
            !fs.existsSync(`${m.transcript.slice(0, -'.jsonl'.length)}.result.json`),
        ),
      JSON.stringify(abortFanMetas.map((m) => [m.label, m.status, m.error])),
    );
  }
  manager.gc({ session: parentId });

  console.log('forEach items carry each per-item error once');
  appendChildRule({ match: 'once list probe', behavior: 'reply', reply: 'once one\nonce two\nonce three' });
  appendChildRule({ match: 'once two', behavior: 'fail' });
  const onceItemRef = '{' + '{item}' + '}';
  const onceRun = await manager
    .toolsFor(parentId)
    .find((t) => t.name === 'workflow')
    .execute('wf-once', {
      env: 'main',
      spec: {
        name: 'once',
        nodes: [
          { id: 'list', prompt: 'once list probe', model: 'stub/stub-pro', thinking: 'off' },
          {
            id: 'fan',
            needs: ['list'],
            forEach: 'list',
            prompt: `fan once item ${onceItemRef} probe`,
            model: 'stub/stub-pro',
            thinking: 'off',
          },
          {
            id: 'gather',
            needs: ['fan'],
            prompt: 'once gather probe',
            model: 'stub/stub-pro',
            thinking: 'off',
          },
        ],
      },
    })
    .then(
      (v) => v,
      (e) => e,
    );
  const onceText = String(onceRun?.message ?? '');
  const onceTail = onceText.slice(onceText.indexOf('\n') + 1);
  report(
    'a failed forEach item names its error exactly once across the nodes lines and the fan section',
    onceRun instanceof Error &&
      /^ {2}failed\tfan$/m.test(onceText) &&
      /^fan \(failed\)$/m.test(onceText) &&
      (onceTail.match(/stub child failure/g) ?? []).length === 1 &&
      onceText.includes('#2 (failed): stub child failure'),
    JSON.stringify(onceText.split('\n').slice(0, 8)),
  );

  console.log('dynamic readiness (event-driven scheduling)');
  const promptTsOf = (prefix) =>
    childPrompts().find((p) => p.file.includes('parent-1') && p.message.startsWith(prefix))?.ts ?? 0;
  appendChildRule({ match: 'dyn slow a1', behavior: 'slow', ms: 2000, reply: 'slow a1 settled' });
  const dynStart = Date.now();
  const dyn = await manager.runWorkflow(parentId, {
    name: 'dyn',
    nodes: [
      { id: 'a1', prompt: 'dyn slow a1', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'a2', needs: ['a1'], prompt: 'dyn a2 waits a1', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'b1', prompt: 'dyn b1 quick', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'b2', needs: ['b1'], prompt: 'dyn b2 follows b1', model: 'stub/stub-pro', thinking: 'off' },
    ],
  });
  const dynMs = Date.now() - dynStart;
  const a1Row = readChildRuns('parent-1').find((r) => r.label === 'dyn:a1');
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
      { id: 'a1', prompt: 'dyn fail a1', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'a2', needs: ['a1'], prompt: 'dyn a2 never runs', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'b1', prompt: 'dyn b1 quick', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'b2', needs: ['b1'], prompt: 'dyn b2 follows b1', model: 'stub/stub-pro', thinking: 'off' },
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
      !readChildRuns('parent-1').some((r) => r.label === 'isolate:a2'),
    JSON.stringify(readChildRuns('parent-1').map((r) => r.label)),
  );

  console.log('spec.failure abort-all');
  appendChildRule({ match: 'dyn slow b1', behavior: 'slow', ms: 2000, reply: 'slow b1 settled' });
  const abortAllWf = await manager.runWorkflow(parentId, {
    name: 'abortall',
    failure: 'abort-all',
    nodes: [
      { id: 'a1', prompt: 'dyn fail a1', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'a2', needs: ['a1'], prompt: 'dyn a2 never runs', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'b1', prompt: 'dyn slow b1', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'b2', needs: ['b1'], prompt: 'dyn b2 never runs', model: 'stub/stub-pro', thinking: 'off' },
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
      !readChildRuns('parent-1').some((r) => r.label === 'abortall:b2'),
    JSON.stringify(abortAllWf.nodes),
  );

  console.log('onFailure continue');
  const cont = await manager.runWorkflow(parentId, {
    name: 'cont',
    output: 'out',
    nodes: [
      { id: 'a1', prompt: 'dyn fail a1', model: 'stub/stub-pro', thinking: 'off', onFailure: 'continue' },
      { id: 'a2', needs: ['a1'], prompt: 'dyn a2 never runs', model: 'stub/stub-pro', thinking: 'off' },
      { id: 'out', prompt: 'dyn out node ok', model: 'stub/stub-pro', thinking: 'off' },
    ],
  });
  report(
    'onFailure continue: independent output completes and ok stays true',
    cont.ok && cont.error === '' && (cont.outputResult?.text ?? '').includes('dyn out node ok'),
    JSON.stringify([cont.ok, cont.error, (cont.outputResult?.text ?? '').slice(0, 60)]),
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
      { id: 'up', prompt: 'dyn fail a1', model: 'stub/stub-pro', thinking: 'off' },
      {
        id: 'fan',
        needs: ['up'],
        forEach: 'up',
        prompt: 'dyn fan item {{item}}',
        model: 'stub/stub-pro',
        thinking: 'off',
      },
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
      !readChildRuns('parent-1').some((r) => r.label === 'fanfail:fan'),
    JSON.stringify(fan.nodes),
  );

  console.log('forEach early-exit failure accounting');
  appendChildRule({ match: 'acct slow side', behavior: 'slow', ms: 800, reply: 'acct side settled' });
  const fanCounted = await manager.runWorkflow(parentId, {
    name: 'fancount',
    failure: 'abort-all',
    nodes: [
      { id: 'up', prompt: 'dyn fail a1', model: 'stub/stub-pro', thinking: 'off', onFailure: 'continue' },
      {
        id: 'fan',
        needs: ['up'],
        forEach: 'up',
        prompt: 'dyn fan item {{item}}',
        model: 'stub/stub-pro',
        thinking: 'off',
      },
      { id: 'side', prompt: 'acct slow side', model: 'stub/stub-pro', thinking: 'off' },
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
      { id: 'up', prompt: 'dyn fail a1', model: 'stub/stub-pro', thinking: 'off', onFailure: 'continue' },
      {
        id: 'fan',
        needs: ['up'],
        forEach: 'up',
        prompt: 'dyn fan item {{item}}',
        model: 'stub/stub-pro',
        thinking: 'off',
        onFailure: 'continue',
      },
      { id: 'out', prompt: 'dyn out node ok', model: 'stub/stub-pro', thinking: 'off' },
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

  manager.gc({ session: parentId });

  console.log('flat storage (work.<node>.<run> files under one parent folder, legacy dirs stay listable)');
  const flatParentFile = path.join(SESSIONS_ROOT, '--tmp--', 'parent-flat.jsonl');
  fs.mkdirSync(path.dirname(flatParentFile), { recursive: true });
  fs.writeFileSync(
    flatParentFile,
    `${JSON.stringify({ type: 'session', id: 'flatparent-header', timestamp: new Date().toISOString(), cwd: TMP })}\n`,
  );
  const flatManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === flatParentFile ? parentSession : null),
    resolveTierConfig: tierFixture,
  });
  appendChildRule({ match: 'flat storage probe', behavior: 'reply', reply: 'flat done' });
  const flatWf = await flatManager.runWorkflow(flatParentFile, {
    name: 'flatwf',
    nodes: [{ id: 'a', prompt: 'flat storage probe', model: 'stub/stub-pro', thinking: 'off' }],
  });
  const flatDir = path.join(SESSIONS_ROOT, '_subagents', 'flatparent-header');
  const flatEntries = fs.readdirSync(flatDir, { withFileTypes: true });
  const flatNames = flatEntries.map((e) => e.name).sort();
  const flatStem =
    flatNames.find((n) => n.startsWith('work.') && n.endsWith('.jsonl'))?.slice(0, -'.jsonl'.length) ?? '';
  const flatBook = flatStem
    ? (transcriptEntries(path.join(flatDir, `${flatStem}.jsonl`))[1]?.data ?? null)
    : null;
  report(
    'a run from a header-id parent writes exactly work.<node>.<run>.jsonl flat under _subagents/<parentSessionId> (no per-run directory, no report or result files)',
    flatWf.ok &&
      fs.existsSync(flatDir) &&
      flatEntries.every((e) => e.isFile() && e.name.endsWith('.jsonl')) &&
      flatStem.startsWith('work.a.') &&
      flatNames.join(',') === `${flatStem}.jsonl`,
    flatNames.join(','),
  );
  report(
    'the header-id parent run bookkeeping carries kind, parent, label, node and the applied model',
    flatBook?.kind === 'workflow' &&
      flatBook?.parent === flatParentFile &&
      flatBook?.label === 'flatwf:a' &&
      flatBook?.node === 'a' &&
      flatBook?.item === null &&
      flatBook?.mode === 'read' &&
      flatBook?.model === 'stub/stub-pro' &&
      flatBook?.modelApplied === 'stub/stub-pro',
    JSON.stringify(flatBook),
  );
  seedTranscript(path.join(flatDir, 'legacy-child', 'transcript.jsonl'), {
    id: 'legacy-child',
    parent: 'flatparent-header',
    label: 'legacy-run',
    role: 'legacy-role',
    prompt: 'p',
    reply: 'legacy result',
    startedAt: Date.now() - 5000,
  });
  const compFile = path.join(flatDir, 'comp.demo.jsonl');
  fs.writeFileSync(compFile, '{}\n');
  const flatRows = flatManager.list({ session: flatParentFile });
  const rowOf = (id) => flatRows.find((r) => r.id === id);
  report(
    'list({ session }) matches the header-id folder and shows the flat run and the legacy directory run',
    rowOf(flatStem)?.kind === 'subagent' &&
      rowOf(flatStem)?.status === 'completed' &&
      rowOf('legacy-child')?.label === 'legacy-run' &&
      rowOf('legacy-child')?.status === 'completed' &&
      rowOf('legacy-child')?.role === 'legacy-role',
    JSON.stringify(flatRows.map((r) => [r.id, r.kind, r.status])),
  );
  report(
    'a comp.<name>.jsonl file lists as an idle companion row sized to the file',
    rowOf('comp.demo')?.kind === 'companion' &&
      rowOf('comp.demo')?.label === 'demo' &&
      rowOf('comp.demo')?.status === 'idle' &&
      rowOf('comp.demo')?.role === null &&
      rowOf('comp.demo')?.bytes === fs.statSync(compFile).size,
    JSON.stringify(rowOf('comp.demo')),
  );
  const dryFlat = flatManager.gc({ session: flatParentFile, dryRun: true });
  report(
    'gc dry-run counts the flat run, the legacy dir and the companion',
    dryFlat.ok && dryFlat.removed.length === 3,
    JSON.stringify(dryFlat.removed.map((r) => r.id)),
  );
  fs.writeFileSync(path.join(flatDir, `${flatStem}.result.json`), '{}\n');
  fs.writeFileSync(path.join(flatDir, `${flatStem}.report.txt`), 'legacy debris\n');
  fs.writeFileSync(path.join(flatDir, 'untracked.txt'), 'keep');
  const dryDebris = flatManager.gc({ session: flatParentFile, dryRun: true });
  const debrisStemRow = dryDebris.removed.find((r) => r.id === flatStem);
  const debrisStemBytes =
    fs.statSync(path.join(flatDir, `${flatStem}.jsonl`)).size +
    fs.statSync(path.join(flatDir, `${flatStem}.result.json`)).size +
    fs.statSync(path.join(flatDir, `${flatStem}.report.txt`)).size;
  report(
    'gc dry-run counts a transcript stem with legacy debris siblings exactly once with bytes = transcript + siblings',
    dryDebris.ok && dryDebris.removed.length === 3 && debrisStemRow?.bytes === debrisStemBytes,
    JSON.stringify([dryDebris.removed.map((r) => [r.id, r.bytes]), debrisStemBytes]),
  );
  flatManager.gc({ session: flatParentFile });
  report(
    'gc removes the transcript + the seeded legacy siblings + the legacy dir + the companion file and keeps the folder while a foreign file remains',
    fs.existsSync(flatDir) &&
      fs.existsSync(path.join(flatDir, 'untracked.txt')) &&
      !fs.existsSync(path.join(flatDir, `${flatStem}.jsonl`)) &&
      !fs.existsSync(path.join(flatDir, `${flatStem}.result.json`)) &&
      !fs.existsSync(path.join(flatDir, `${flatStem}.report.txt`)) &&
      !fs.existsSync(compFile) &&
      !fs.existsSync(path.join(flatDir, 'legacy-child')),
    JSON.stringify(fs.existsSync(flatDir) ? fs.readdirSync(flatDir) : null),
  );
  fs.rmSync(path.join(flatDir, 'untracked.txt'));
  const orphanResultFile = path.join(flatDir, 'work.z.orphan.result.json');
  const orphanReportFile = path.join(flatDir, 'work.z.orphan.report.txt');
  fs.writeFileSync(orphanResultFile, '{"legacy":true}\n');
  fs.writeFileSync(orphanReportFile, 'orphan debris\n');
  const orphanBytes = fs.statSync(orphanResultFile).size + fs.statSync(orphanReportFile).size;
  const orphanRows = flatManager.list({ session: flatParentFile });
  report(
    'an orphan legacy stem (result and report files without a transcript) lists no row',
    orphanRows.every((r) => r.id !== 'work.z.orphan'),
    JSON.stringify(orphanRows.map((r) => r.id)),
  );
  const dryOrphan = flatManager.gc({ session: flatParentFile, dryRun: true });
  report(
    'gc dry-run counts the orphan stem as unknown with the two files bytes',
    dryOrphan.ok &&
      dryOrphan.removed.length === 1 &&
      dryOrphan.removed[0].id === 'work.z.orphan' &&
      dryOrphan.removed[0].label === 'work.z.orphan' &&
      dryOrphan.removed[0].status === 'unknown' &&
      dryOrphan.bytes === orphanBytes,
    JSON.stringify([dryOrphan.removed, dryOrphan.bytes, orphanBytes]),
  );
  const beforeOrphan = flatManager.gc({ session: flatParentFile, before: '1h', dryRun: true });
  report(
    'gc --before 1h skips a fresh orphan stem (the cutoff applies to the debris mtime)',
    beforeOrphan.ok && beforeOrphan.removed.length === 0,
    JSON.stringify(beforeOrphan.removed.map((r) => r.id)),
  );
  const oldOrphanResult = path.join(flatDir, 'work.z.old.result.json');
  const oldOrphanReport = path.join(flatDir, 'work.z.old.report.txt');
  fs.writeFileSync(oldOrphanResult, '{"old":true}\n');
  fs.writeFileSync(oldOrphanReport, 'old debris\n');
  const oldOrphanAt = new Date(Date.now() - 2 * 3_600_000);
  fs.utimesSync(oldOrphanResult, oldOrphanAt, oldOrphanAt);
  fs.utimesSync(oldOrphanReport, oldOrphanAt, oldOrphanAt);
  const beforeOldOrphan = flatManager.gc({ session: flatParentFile, before: '1h', dryRun: true });
  report(
    'gc --before 1h lists an orphan whose debris mtime is two hours old (the fresh one stays)',
    beforeOldOrphan.ok && beforeOldOrphan.removed.map((r) => r.id).join(',') === 'work.z.old',
    JSON.stringify(beforeOldOrphan.removed.map((r) => r.id)),
  );
  flatManager.gc({ session: flatParentFile });
  report(
    'gc removes the orphan stem result and report files',
    !fs.existsSync(orphanResultFile) && !fs.existsSync(orphanReportFile),
    JSON.stringify(fs.existsSync(flatDir) ? fs.readdirSync(flatDir) : null),
  );
  const legacyDebrisDir = path.join(flatDir, 'legacy-debris');
  fs.mkdirSync(legacyDebrisDir, { recursive: true });
  const legacyDebrisFile = path.join(legacyDebrisDir, 'result.json');
  fs.writeFileSync(legacyDebrisFile, '{"abandoned":true}\n');
  const legacyDebrisBytes = fs.statSync(legacyDebrisFile).size;
  const legacyDebrisRows = flatManager.list({ session: flatParentFile });
  report(
    'a legacy directory holding only result.json lists no row',
    legacyDebrisRows.every((r) => r.id !== 'legacy-debris'),
    JSON.stringify(legacyDebrisRows.map((r) => r.id)),
  );
  const dryLegacyDebris = flatManager.gc({ session: flatParentFile, dryRun: true });
  report(
    'gc dry-run counts the transcript-less legacy dir as unknown with its result.json bytes',
    dryLegacyDebris.ok &&
      dryLegacyDebris.removed.length === 1 &&
      dryLegacyDebris.removed[0].id === 'legacy-debris' &&
      dryLegacyDebris.removed[0].label === 'legacy-debris' &&
      dryLegacyDebris.removed[0].status === 'unknown' &&
      dryLegacyDebris.bytes === legacyDebrisBytes,
    JSON.stringify([dryLegacyDebris.removed, dryLegacyDebris.bytes, legacyDebrisBytes]),
  );
  flatManager.gc({ session: flatParentFile });
  report(
    'gc removes the transcript-less legacy directory',
    !fs.existsSync(legacyDebrisDir),
    JSON.stringify(fs.existsSync(flatDir) ? fs.readdirSync(flatDir) : null),
  );
  const linkSource = path.join(TMP, 'legacy-link-source.jsonl');
  seedTranscript(linkSource, {
    id: 'legacy-link',
    parent: 'flatparent-header',
    label: 'linked-run',
    prompt: 'p',
    reply: 'linked result',
    startedAt: Date.now() - 5000,
  });
  fs.mkdirSync(path.join(flatDir, 'legacy-link'), { recursive: true });
  fs.symlinkSync(linkSource, path.join(flatDir, 'legacy-link', 'transcript.jsonl'));
  const linkRow = flatManager.list({ session: flatParentFile }).find((r) => r.id === 'legacy-link');
  report(
    'a legacy directory whose transcript.jsonl is a symlink lists as a completed row derived through the link',
    linkRow?.kind === 'subagent' &&
      linkRow?.status === 'completed' &&
      linkRow?.label === 'linked-run' &&
      linkRow?.bytes === fs.statSync(linkSource).size,
    JSON.stringify(linkRow),
  );
  flatManager.gc({ session: flatParentFile });
  report(
    'gc removes the symlinked legacy directory whole and keeps the symlink target file',
    !fs.existsSync(path.join(flatDir, 'legacy-link')) && fs.existsSync(linkSource),
    JSON.stringify([fs.existsSync(path.join(flatDir, 'legacy-link')), fs.existsSync(linkSource)]),
  );
  fs.rmSync(linkSource);
  const danglingDir = path.join(flatDir, 'legacy-dangling');
  fs.mkdirSync(danglingDir, { recursive: true });
  fs.symlinkSync(path.join(TMP, 'missing-target.jsonl'), path.join(danglingDir, 'transcript.jsonl'));
  const danglingRows = flatManager.list({ session: flatParentFile });
  report(
    'a legacy directory whose transcript.jsonl is a dangling symlink lists no row',
    danglingRows.every((r) => r.id !== 'legacy-dangling'),
    JSON.stringify(danglingRows.map((r) => r.id)),
  );
  const dryDangling = flatManager.gc({ session: flatParentFile, dryRun: true });
  report(
    'gc dry-run counts the dangling-symlink legacy dir as unknown with the symlink bytes',
    dryDangling.ok &&
      dryDangling.removed.length === 1 &&
      dryDangling.removed[0].id === 'legacy-dangling' &&
      dryDangling.removed[0].label === 'legacy-dangling' &&
      dryDangling.removed[0].status === 'unknown' &&
      dryDangling.removed[0].bytes > 0 &&
      dryDangling.bytes === dryDangling.removed[0].bytes,
    JSON.stringify([dryDangling.removed, dryDangling.bytes]),
  );
  flatManager.gc({ session: flatParentFile });
  report(
    'gc removes the dangling-symlink legacy directory whole and the empty parent folder goes with it',
    !fs.existsSync(danglingDir) && !fs.existsSync(flatDir),
    JSON.stringify([fs.existsSync(danglingDir), fs.existsSync(flatDir)]),
  );
  debrisDirectoryPins(flatManager, flatParentFile, flatDir, {
    dirName: 'empty-legacy',
    seed: (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return 0;
    },
    touchTarget: (dir) => dir,
    noRowName: 'an empty legacy directory (no transcript, no entries) lists no row',
    skipFreshName:
      'gc --before 1h skips the fresh empty legacy directory (listed only once its own mtime is older than the cutoff)',
    dryRunName: 'gc dry-run counts an empty legacy directory as unknown with exactly 0 bytes',
    listOldName: 'gc --before 1h lists the empty legacy directory once its own mtime is two hours old',
    removeName: 'gc removes an empty legacy directory and the empty parent folder goes with it',
  });
  debrisDirectoryPins(flatManager, flatParentFile, flatDir, {
    dirName: 'nested-legacy',
    seed: (dir) => {
      fs.mkdirSync(path.join(dir, 'inner'), { recursive: true });
      const bin = path.join(dir, 'inner', 'big.bin');
      fs.writeFileSync(bin, 'x'.repeat(4567));
      return fs.statSync(bin).size;
    },
    touchTarget: (dir) => path.join(dir, 'inner', 'big.bin'),
    noRowName: 'a nested-only legacy directory (holding only a sub-directory) lists no row',
    skipFreshName:
      'gc --before 1h skips the fresh nested-only legacy directory (listed only once its nested file mtime is older than the cutoff)',
    dryRunName:
      'gc dry-run counts a nested-only legacy directory as unknown with exactly the nested file bytes',
    listOldName:
      'gc --before 1h lists the nested-only legacy directory once its nested file mtime is two hours old',
    removeName: 'gc removes a nested-only legacy directory whole and the empty parent folder goes with it',
  });
  if (process.getuid() !== 0) {
    const unreadDir = path.join(flatDir, 'unreadable-dir');
    fs.mkdirSync(unreadDir, { recursive: true });
    fs.writeFileSync(path.join(unreadDir, 'mystery.bin'), 'x');
    fs.chmodSync(unreadDir, 0o000);
    try {
      const unreadRow = flatManager.list({ session: flatParentFile }).find((r) => r.id === 'unreadable-dir');
      report(
        'an unreadable legacy directory lists as one unknown row with the unreadable error and empty/null fields',
        Boolean(unreadRow) &&
          unreadRow.parent === 'flatparent-header' &&
          unreadRow.kind === 'subagent' &&
          unreadRow.label === 'unreadable-dir' &&
          unreadRow.status === 'unknown' &&
          unreadRow.error.startsWith('unreadable directory: ') &&
          unreadRow.error.includes('unreadable-dir') &&
          unreadRow.prompt === '' &&
          unreadRow.resultPreview === '' &&
          unreadRow.startedAt === null &&
          unreadRow.finishedAt === null &&
          unreadRow.bytes === 0 &&
          unreadRow.role === null &&
          unreadRow.model === null &&
          unreadRow.thinking === null,
        JSON.stringify(unreadRow),
      );
      const dryUnread = flatManager.gc({ session: flatParentFile, dryRun: true });
      report(
        'gc dry-run reports the unreadable directory under failed with ok false and removes nothing',
        dryUnread.ok === false &&
          /1 run\(s\) could not be removed/.test(dryUnread.error ?? '') &&
          dryUnread.failed.length === 1 &&
          dryUnread.failed[0].parent === 'flatparent-header' &&
          dryUnread.failed[0].id === 'unreadable-dir' &&
          dryUnread.failed[0].error.startsWith('unreadable directory: ') &&
          dryUnread.removed.length === 0 &&
          dryUnread.bytes === 0 &&
          fs.existsSync(unreadDir),
        JSON.stringify([dryUnread.ok, dryUnread.error, dryUnread.failed, dryUnread.removed, dryUnread.bytes]),
      );
    } finally {
      fs.chmodSync(unreadDir, 0o755);
      fs.rmSync(unreadDir, { recursive: true, force: true });
    }
  } else {
    skip(
      'an unreadable legacy directory lists as one unknown row with the unreadable error and empty/null fields',
      'running as root',
    );
    skip(
      'gc dry-run reports the unreadable directory under failed with ok false and removes nothing',
      'running as root',
    );
  }
  if (process.getuid() !== 0) {
    const lockedDir = path.join(flatDir, 'locked-legacy');
    seedTranscript(path.join(lockedDir, 'transcript.jsonl'), {
      id: 'locked-legacy',
      parent: 'flatparent-header',
      label: 'locked-run',
      prompt: 'p',
      reply: 'locked result',
      startedAt: Date.now() - 5000,
    });
    const freeFile = path.join(flatDir, 'work.free.jsonl');
    seedTranscript(freeFile, {
      id: 'work.free',
      parent: 'flatparent-header',
      label: 'free-run',
      prompt: 'p',
      reply: 'free result',
      startedAt: Date.now() - 4000,
    });
    const freeBytes = fs.statSync(freeFile).size;
    fs.chmodSync(lockedDir, 0o555);
    try {
      const lockedGc = flatManager.gc({ session: flatParentFile });
      report(
        'gc reports a failed removal with ok false and counts bytes only for the removed runs',
        lockedGc.ok === false &&
          /1 run\(s\) could not be removed/.test(lockedGc.error ?? '') &&
          lockedGc.failed.length === 1 &&
          lockedGc.failed[0].parent === 'flatparent-header' &&
          lockedGc.failed[0].id === 'locked-legacy' &&
          typeof lockedGc.failed[0].error === 'string' &&
          lockedGc.failed[0].error.length > 0 &&
          lockedGc.removed.length === 1 &&
          lockedGc.removed[0].id === 'work.free' &&
          lockedGc.bytes === freeBytes &&
          fs.existsSync(path.join(lockedDir, 'transcript.jsonl')) &&
          !fs.existsSync(freeFile),
        JSON.stringify([
          lockedGc.ok,
          lockedGc.error,
          lockedGc.failed,
          lockedGc.removed,
          lockedGc.bytes,
          freeBytes,
        ]),
      );
    } finally {
      fs.chmodSync(lockedDir, 0o755);
    }
    const retryGc = flatManager.gc({ session: flatParentFile });
    report(
      'a follow-up gc after restoring permissions removes the previously locked run',
      retryGc.ok === true &&
        retryGc.failed.length === 0 &&
        retryGc.removed.length === 1 &&
        retryGc.removed[0].id === 'locked-legacy' &&
        !fs.existsSync(lockedDir),
      JSON.stringify([retryGc.ok, retryGc.failed, retryGc.removed.map((r) => r.id)]),
    );
  } else {
    skip(
      'gc reports a failed removal with ok false and counts bytes only for the removed runs',
      'running as root',
    );
    skip('a follow-up gc after restoring permissions removes the previously locked run', 'running as root');
  }
  const danglingAt = Date.now() - 2 * 3_600_000;
  const dangling = { prompt: 'p', reply: '', startedAt: danglingAt, toolUse: true };
  seedTranscript(path.join(flatDir, 'work.b.sweep.jsonl'), {
    id: 'work.b.sweep',
    parent: 'flatparent-header',
    label: 'sweep-run',
    ...dangling,
  });
  seedTranscript(path.join(flatDir, 'work.c.orphan.jsonl'), {
    id: 'work.c.orphan',
    parent: 'flatparent-header',
    label: 'orphan-run',
    ...dangling,
  });
  seedTranscript(path.join(flatDir, 'legacy-orphan', 'transcript.jsonl'), {
    id: 'legacy-orphan',
    parent: 'flatparent-header',
    label: 'legacy-orphan-run',
    ...dangling,
  });
  seedTranscript(path.join(flatDir, 'work.keepdone.jsonl'), {
    id: 'work.keepdone',
    parent: 'flatparent-header',
    label: 'keep-done',
    prompt: 'p',
    reply: 'done text',
    startedAt: Date.now() - 1000,
  });
  seedTranscript(path.join(flatDir, 'work.keepfail.jsonl'), {
    id: 'work.keepfail',
    parent: 'flatparent-header',
    label: 'keep-fail',
    prompt: 'p',
    reply: '',
    stopReason: 'error',
    errorMessage: 'boom at provider',
    startedAt: Date.now() - 1000,
  });
  fs.writeFileSync(path.join(flatDir, 'comp.demo.jsonl'), '{}\n');
  appendChildRule({ match: 'sweep live hang probe', behavior: 'hang' });
  const sweepLiveWf = flatManager.runWorkflow(flatParentFile, {
    name: 'sweeplive',
    nodes: [{ id: 'hang-node', prompt: 'sweep live hang probe', model: 'stub/stub-pro', thinking: 'off' }],
  });
  sweepLiveWf.catch(() => {});
  await delay(300);
  const sweepRowOf = (id) => flatManager.list({ session: flatParentFile }).find((r) => r.id === id);
  const preSweepRow = sweepRowOf('work.b.sweep');
  report(
    'a dangling toolUse transcript lists as interrupted before the sweep',
    preSweepRow?.status === 'interrupted' && preSweepRow?.error === 'interrupted before completion',
    JSON.stringify([preSweepRow?.status, preSweepRow?.error]),
  );
  const liveStem = flatManager
    .list({ session: flatParentFile })
    .find((r) => r.status === 'running' && r.id.startsWith('work.'));
  const liveStemFile = liveStem ? path.join(flatDir, `${liveStem.id}.jsonl`) : '';
  const nohdrFile = path.join(flatDir, 'work.nohdr.jsonl');
  const nohdrTs = Date.now() - 60_000;
  fs.writeFileSync(
    nohdrFile,
    `${JSON.stringify({
      type: 'message',
      id: 'nohdr-u',
      parentId: null,
      timestamp: new Date(nohdrTs).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: 'nohdr probe' }], timestamp: nohdrTs },
    })}\n${JSON.stringify({
      type: 'message',
      id: 'nohdr-a',
      parentId: null,
      timestamp: new Date(nohdrTs + 1000).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-nohdr', name: 'read', arguments: { path: 'x' } }],
        stopReason: 'toolUse',
        timestamp: nohdrTs + 1000,
      },
    })}\n`,
  );
  const emptyTranscriptFile = path.join(flatDir, 'work.empty.jsonl');
  fs.writeFileSync(emptyTranscriptFile, '');
  const nohdrBytes = fs.readFileSync(nohdrFile);
  const nohdrNames = fs.readdirSync(flatDir).sort();
  const sweepConsoleErrors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => {
    sweepConsoleErrors.push(args);
  };
  let swept;
  try {
    swept = flatManager.sweepInterrupted();
  } finally {
    console.error = originalConsoleError;
  }
  report(
    'sweepInterrupted appends the restart entry to the dangling transcripts (flat and legacy dir)',
    swept === 3,
    String(swept),
  );
  const nohdrRow = sweepRowOf('work.nohdr');
  report(
    'a header-less transcript lists like any transcript with startedAt null and interrupted status',
    nohdrRow?.id === 'work.nohdr' && nohdrRow?.status === 'interrupted' && nohdrRow?.startedAt === null,
    JSON.stringify([nohdrRow?.status, nohdrRow?.startedAt, nohdrRow?.label]),
  );
  report(
    'the sweep stays silent on a header-less transcript (no console.error during the sweep)',
    sweepConsoleErrors.length === 0,
    JSON.stringify(sweepConsoleErrors.map((args) => args.map(String).join(' '))),
  );
  report(
    'the sweep leaves a header-less transcript untouched (same file names, same bytes, no count)',
    swept === 3 &&
      fs.readFileSync(nohdrFile).equals(nohdrBytes) &&
      JSON.stringify(fs.readdirSync(flatDir).sort()) === JSON.stringify(nohdrNames),
    JSON.stringify([swept, fs.readdirSync(flatDir).sort().join(',')]),
  );
  const openProbeDir = path.join(TMP, 'open-probes');
  fs.mkdirSync(openProbeDir, { recursive: true });
  let nohdrOpenError = null;
  try {
    stub.SessionManager.open(nohdrFile);
  } catch (e) {
    nohdrOpenError = e;
  }
  report(
    "stub SessionManager.open refuses a header-less transcript with the SDK's exact message and writes nothing",
    nohdrOpenError instanceof Error &&
      nohdrOpenError.message === `Session file is not a valid pi session: ${nohdrFile}` &&
      fs.readFileSync(nohdrFile).equals(nohdrBytes),
    JSON.stringify([nohdrOpenError?.message, fs.readFileSync(nohdrFile).equals(nohdrBytes)]),
  );
  const emptyProbeFile = path.join(openProbeDir, 'empty.jsonl');
  fs.copyFileSync(emptyTranscriptFile, emptyProbeFile);
  let emptyManager = null;
  let emptyOpenError = null;
  try {
    emptyManager = stub.SessionManager.open(emptyProbeFile);
  } catch (e) {
    emptyOpenError = e;
  }
  const emptyHeader = JSON.parse(fs.readFileSync(emptyProbeFile, 'utf8').split('\n', 1)[0]);
  report(
    'stub SessionManager.open rewrites a 0-byte transcript in place with a fresh header',
    emptyOpenError === null &&
      Boolean(emptyManager) &&
      emptyHeader?.type === 'session' &&
      typeof emptyHeader?.id === 'string' &&
      emptyManager.getSessionId() === emptyHeader.id,
    JSON.stringify([
      emptyOpenError?.message,
      emptyHeader?.type,
      typeof emptyHeader?.id,
      emptyManager?.getSessionId() === emptyHeader.id,
    ]),
  );
  const numericIdFile = path.join(openProbeDir, 'numeric-id.jsonl');
  fs.writeFileSync(numericIdFile, `${JSON.stringify({ type: 'session', id: 7 })}\n`);
  const numericIdBytes = fs.readFileSync(numericIdFile);
  let numericIdError = null;
  try {
    stub.SessionManager.open(numericIdFile);
  } catch (e) {
    numericIdError = e;
  }
  report(
    'stub SessionManager.open refuses a session header without a string id and writes nothing',
    numericIdError instanceof Error &&
      numericIdError.message === `Session file is not a valid pi session: ${numericIdFile}` &&
      fs.readFileSync(numericIdFile).equals(numericIdBytes),
    JSON.stringify([numericIdError?.message, fs.readFileSync(numericIdFile).equals(numericIdBytes)]),
  );
  fs.rmSync(openProbeDir, { recursive: true, force: true });
  report(
    'the sweep leaves a 0-byte transcript untouched (0 bytes, same file names, no count)',
    swept === 3 &&
      fs.statSync(emptyTranscriptFile).size === 0 &&
      JSON.stringify(fs.readdirSync(flatDir).sort()) === JSON.stringify(nohdrNames),
    JSON.stringify([swept, fs.statSync(emptyTranscriptFile).size, fs.readdirSync(flatDir).sort().join(',')]),
  );
  report(
    'a second sweep counts nothing (idempotent)',
    flatManager.sweepInterrupted() === 0,
    String(flatManager.sweepInterrupted()),
  );
  report(
    'the sweep never touches a live stem (still running, no interrupted entry after two sweeps)',
    Boolean(liveStem) &&
      flatManager
        .list({ session: flatParentFile })
        .some((r) => r.id === liveStem.id && r.status === 'running') &&
      fs.existsSync(liveStemFile) &&
      !transcriptEntries(liveStemFile).some((e) => e?.customType === 'interrupted'),
    liveStem?.id ?? 'none',
  );
  const sweptIds = ['work.b.sweep', 'work.c.orphan', 'legacy-orphan'];
  report(
    'swept rows show interrupted with the backend-restart error',
    sweptIds.every(
      (id) =>
        sweepRowOf(id)?.status === 'interrupted' &&
        sweepRowOf(id)?.error === 'backend restarted while the sub-agent was running',
    ),
    JSON.stringify(sweptIds.map((id) => [sweepRowOf(id)?.status, sweepRowOf(id)?.error])),
  );
  report(
    'the sweep leaves completed and failed transcripts and comp files untouched',
    !transcriptEntries(path.join(flatDir, 'work.keepdone.jsonl')).some(
      (e) => e?.customType === 'interrupted',
    ) &&
      !transcriptEntries(path.join(flatDir, 'work.keepfail.jsonl')).some(
        (e) => e?.customType === 'interrupted',
      ) &&
      sweepRowOf('work.keepdone')?.status === 'completed' &&
      sweepRowOf('work.keepfail')?.status === 'failed' &&
      !transcriptEntries(path.join(flatDir, 'comp.demo.jsonl')).some((e) => e?.customType === 'interrupted'),
    JSON.stringify([sweepRowOf('work.keepdone')?.status, sweepRowOf('work.keepfail')?.status]),
  );
  report(
    'the sweep writes no result or report file anywhere',
    fs
      .readdirSync(flatDir, { recursive: true })
      .every((f) => !f.endsWith('.result.json') && !f.endsWith('.report.txt')),
    JSON.stringify(fs.readdirSync(flatDir, { recursive: true })),
  );
  const beforeGc = flatManager.gc({ session: flatParentFile, before: '1h', dryRun: true });
  report(
    'gc --before 1h lists exactly the swept ids (the recent completed and failed runs and the live stem stay)',
    beforeGc.ok &&
      JSON.stringify(beforeGc.removed.map((r) => r.id).sort()) ===
        JSON.stringify(['legacy-orphan', 'work.b.sweep', 'work.c.orphan']),
    JSON.stringify(beforeGc.removed.map((r) => r.id)),
  );
  report(
    'a swept row keeps its real end time (finishedAt predates the sweep entry)',
    sweptIds.every((id) => {
      const ts = sweepRowOf(id)?.finishedAt;
      return typeof ts === 'number' && ts < Date.now() - 60_000;
    }),
    JSON.stringify(sweptIds.map((id) => sweepRowOf(id)?.finishedAt)),
  );
  flatManager.abortForParent(flatParentFile);
  await sweepLiveWf.catch(() => {});
  const sweepGc = flatManager.gc({ session: flatParentFile });
  report(
    'the interrupted rows are gc-able',
    sweepGc.removed.some((r) => r.id === 'work.c.orphan') &&
      sweepGc.removed.some((r) => r.id === 'legacy-orphan') &&
      sweepGc.removed.some((r) => r.id === 'work.b.sweep'),
    JSON.stringify(sweepGc.removed.map((r) => r.id)),
  );
  report('flat storage fixtures cleaned up (empty parent folder pruned)', !fs.existsSync(flatDir));
  fs.rmSync(flatParentFile);

  console.log('inline results (workflow reports in the tool result)');
  const { createForumStore } = await import(pathToFileURL(path.join(NEST, 'forum-store.mjs')).href);
  const forumDir = path.join(TMP, 'forum');
  const prevGitFlag = process.env.FORUM_GIT;
  process.env.FORUM_GIT = '0';
  let reportManager = null;
  let parityManager = null;
  try {
    const forumStore = createForumStore({ dir: forumDir });
    reportManager = createSubagentManager({
      sessionsRoot: SESSIONS_ROOT,
      getSession: (id) => (id === parentId ? parentSession : null),
      resolveTierConfig: tierFixture,
      forumStore,
    });
    appendChildRule({ match: 'report scan probe', behavior: 'reply', reply: 'src/a.ts\nsrc/b.ts' });
    appendChildRule({
      match: 'report audit probe',
      behavior: 'reply',
      reply: 'audit settled: all routes clean',
    });
    const scanAudit = await reportManager.runWorkflow(parentId, {
      name: 'scanaudit',
      tier: 'high',
      nodes: [
        { id: 'scan', prompt: 'report scan probe' },
        { id: 'audit', needs: ['scan'], prompt: 'report audit probe: {{scan}}' },
      ],
    });
    report('two-node workflow completes', scanAudit.ok, scanAudit.error);
    report(
      'workflow return carries results with every node full text and no reports map',
      scanAudit.reports === undefined &&
        Array.isArray(scanAudit.results) &&
        scanAudit.results.length === 2 &&
        scanAudit.results.find((r) => r.id === 'scan')?.text === 'src/a.ts\nsrc/b.ts' &&
        scanAudit.results.find((r) => r.id === 'audit')?.text === 'audit settled: all routes clean',
      JSON.stringify(scanAudit.reports ?? scanAudit.results),
    );
    report(
      'runWorkflow returns exactly the inline shape keys',
      JSON.stringify(Object.keys(scanAudit).sort()) ===
        JSON.stringify(['error', 'name', 'nodes', 'ok', 'outputResult', 'results']) &&
        !('reports' in scanAudit) &&
        !('outputFiles' in scanAudit) &&
        !('output' in scanAudit),
      JSON.stringify(Object.keys(scanAudit).sort()),
    );
    const scanAuditRuns = readChildRuns('parent-1').filter((r) => String(r.label).startsWith('scanaudit:'));
    report(
      'no report or result file is written; the transcript is the only artifact',
      scanAuditRuns.length === 2 &&
        scanAuditRuns.every((r) => fs.existsSync(r.transcript)) &&
        fs
          .readdirSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1'), { withFileTypes: true })
          .every((e) => e.isFile() && e.name.endsWith('.jsonl')),
      JSON.stringify(
        fs
          .readdirSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1'))
          .filter((f) => !f.endsWith('.jsonl')),
      ),
    );
    report(
      'the child transcripts hold the final answers verbatim',
      scanAuditRuns.find((r) => r.label === 'scanaudit:scan')?.result === 'src/a.ts\nsrc/b.ts' &&
        scanAuditRuns.find((r) => r.label === 'scanaudit:audit')?.result ===
          'audit settled: all routes clean',
      JSON.stringify(scanAuditRuns.map((r) => [r.label, r.result])),
    );
    const scanMeta = scanAuditRuns.find((r) => r.label === 'scanaudit:scan');
    report(
      'the run facts carry no thread fields and the child leaves no artifact besides its transcript',
      ['forumThread', 'forumHandle', 'forumPosts'].every((k) => !(k in (scanMeta ?? {}))) &&
        Boolean(scanMeta?.transcript) &&
        fs.existsSync(scanMeta.transcript),
      JSON.stringify(scanMeta ?? null),
    );
    report(
      'no run thread is created: the configured store dir stays untouched (no runs/ directory)',
      !fs.existsSync(forumDir) && !fs.existsSync(path.join(forumDir, 'runs')),
      String(fs.existsSync(forumDir)),
    );
    report(
      'no summarizer child spawns',
      !readChildRuns('parent-1').some((r) => String(r.label).includes(':summarizer')),
      JSON.stringify(readChildRuns('parent-1').map((r) => r.label)),
    );
    const auditPrompt = childPrompts().find((p) => p.message.startsWith('report audit probe:'));
    report(
      'dependent prompt carries the full upstream text plus the status-line manifest and no fetch/preview/path sentence',
      Boolean(auditPrompt) &&
        auditPrompt.message.includes('report audit probe: src/a.ts\nsrc/b.ts') &&
        auditPrompt.message.includes("Upstream results:\n- 'scan' completed") &&
        !auditPrompt.message.includes('fetch') &&
        !auditPrompt.message.includes('preview') &&
        !auditPrompt.message.includes('.txt'),
      (auditPrompt?.message ?? '').slice(0, 200),
    );
    appendChildRule({ match: 'unref upstream probe', behavior: 'reply', reply: 'UPSTREAM-FULL-TEXT' });
    const unrefWf = await reportManager.runWorkflow(parentId, {
      name: 'unref',
      tier: 'high',
      nodes: [
        { id: 'up', prompt: 'unref upstream probe' },
        { id: 'down', needs: ['up'], prompt: 'unref downstream probe' },
      ],
    });
    const unrefPrompt = childPrompts().find((p) => p.message.startsWith('unref downstream probe'));
    report(
      'an unreferenced need rides the prompt as a status line plus its full inline block',
      unrefWf.ok &&
        Boolean(unrefPrompt) &&
        unrefPrompt.message.includes("Upstream results:\n- 'up' completed") &&
        unrefPrompt.message.includes("'up' (completed):\nUPSTREAM-FULL-TEXT") &&
        !unrefPrompt.message.includes('fetch') &&
        !unrefPrompt.message.includes('preview'),
      (unrefPrompt?.message ?? '').slice(-200),
    );
    const fanout = await reportManager.runWorkflow(parentId, {
      name: 'fanout',
      tier: 'high',
      nodes: [
        { id: 'list', prompt: 'report scan probe' },
        { id: 'fan', needs: ['list'], forEach: 'list', prompt: 'report fan audit {{item}} closely' },
      ],
    });
    const fanPrompt = childPrompts().find((p) => p.message.startsWith('report fan audit src/a.ts'));
    report(
      'a forEach node prompt carries the upstream status line but not the stacked text (it rides {{item}})',
      Boolean(fanPrompt) &&
        fanout.ok &&
        fanPrompt.message.includes("- 'list' completed") &&
        !fanPrompt.message.includes("'list' (completed):") &&
        fanPrompt.message.includes('src/a.ts'),
      (fanPrompt?.message ?? '').slice(-160),
    );
    const fanResult = fanout.results.find((r) => r.id === 'fan');
    report(
      'forEach node results carry item-order texts inline',
      fanout.ok &&
        Array.isArray(fanResult?.items) &&
        fanResult.items.length === 2 &&
        fanResult.items[0]?.text.includes('src/a.ts') &&
        !fanResult.items[0]?.text.includes('src/b.ts') &&
        fanResult.items[1]?.text.includes('src/b.ts'),
      JSON.stringify(fanResult?.items?.map((i) => i.text)),
    );
    report(
      'single-instance upstream node carries its text in the same results array',
      fanout.results.find((r) => r.id === 'list')?.text === 'src/a.ts\nsrc/b.ts',
      JSON.stringify(fanout.results.find((r) => r.id === 'list')?.text),
    );
    appendChildRule({ match: 'fan3 list probe', behavior: 'reply', reply: 'f3-alpha\nf3-beta\nf3-gamma' });
    appendChildRule({
      match: 'fan3 item probe',
      behavior: 'reply',
      reply: `FAN3-HEAD ${'z'.repeat(3000)} FAN3-TAIL`,
    });
    const fan3 = await reportManager.runWorkflow(parentId, {
      name: 'fan3need',
      tier: 'high',
      nodes: [
        { id: 'list', prompt: 'fan3 list probe' },
        { id: 'fan', needs: ['list'], forEach: 'list', prompt: 'fan3 item probe {{item}} deeply' },
        { id: 'gather', needs: ['fan'], prompt: 'fan3 gather probe: {{fan}} then stop' },
      ],
    });
    const fan3Result = fan3.results.find((r) => r.id === 'fan');
    const fan3Gather = childPrompts().find((p) => p.message.startsWith('fan3 gather probe:'));
    report(
      'a dependent on a forEach upstream gets the stacked item texts including the tails',
      fan3.ok &&
        Boolean(fan3Gather) &&
        fan3Gather.message.includes('#1') &&
        fan3Gather.message.includes('FAN3-TAIL') &&
        (fan3Gather.message.match(/#/g) ?? []).length >= 3,
      `${fan3Gather?.message.length ?? 0} chars`,
    );
    report(
      'the forEach results stay the 3 stacked items in item order',
      Array.isArray(fan3Result?.items) &&
        fan3Result.items.length === 3 &&
        fan3Result.items.every((i, idx) => i.index === idx + 1) &&
        fan3Result.items.every((i) => String(i.text).includes('FAN3-TAIL')),
      JSON.stringify(fan3Result?.items?.map((i) => i.index)),
    );
    report(
      'nothing but transcripts lives on disk after the fan workflow',
      fs
        .readdirSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1'), { withFileTypes: true })
        .every((e) => e.isFile() && e.name.endsWith('.jsonl')),
      JSON.stringify(
        fs
          .readdirSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1'))
          .filter((f) => !f.endsWith('.jsonl')),
      ),
    );
    appendChildRule({ match: 'report fail probe', behavior: 'fail' });
    const failRep = await reportManager.runWorkflow(parentId, {
      name: 'failrep',
      tier: 'high',
      nodes: [
        { id: 'boom', prompt: 'report fail probe' },
        { id: 'after', needs: ['boom'], prompt: 'never runs after boom' },
      ],
    });
    report(
      'failing node workflow is not ok and the dependent is skipped as today',
      !failRep.ok &&
        failRep.error.includes('boom: stub child failure') &&
        failRep.nodes.some((l) => l.startsWith('skipped\tafter') && l.includes("upstream 'boom' failed")),
      JSON.stringify([failRep.ok, failRep.error, failRep.nodes]),
    );
    const boomRun = readChildRuns('parent-1').find((r) => r.label === 'failrep:boom');
    report(
      'the failed child transcript ends with the error message and the return carries the failure inline',
      boomRun?.status === 'failed' &&
        boomRun?.error === 'stub child failure' &&
        failRep.results.find((r) => r.id === 'boom')?.status === 'failed' &&
        String(failRep.results.find((r) => r.id === 'boom')?.error ?? '').includes('stub child failure'),
      JSON.stringify([boomRun?.status, boomRun?.error]),
    );
    report(
      'the skipped dependent carries its skip reason inline',
      failRep.results.find((r) => r.id === 'after')?.status === 'skipped' &&
        failRep.results.find((r) => r.id === 'after')?.error === "skipped: upstream 'boom' failed",
      JSON.stringify(failRep.results.find((r) => r.id === 'after')),
    );
    parityManager = createSubagentManager({
      sessionsRoot: SESSIONS_ROOT,
      getSession: (id) => (id === parentId ? parentSession : null),
      resolveTierConfig: tierFixture,
    });
    const paritySpec = {
      name: 'parity',
      tier: 'high',
      nodes: [
        { id: 'scan', prompt: 'report scan probe' },
        { id: 'audit', needs: ['scan'], prompt: 'report audit probe: {{scan}}' },
      ],
    };
    const parityTextOf = async (tool, callId) =>
      String(
        await tool.execute(callId, { spec: paritySpec, env: 'main' }).then(
          (v) => v?.content?.[0]?.text ?? '',
          (e) => String(e?.message ?? e),
        ),
      );
    const storeParityText = await parityTextOf(
      reportManager.toolsFor(parentId).find((t) => t.name === 'workflow'),
      'wf-parity-store',
    );
    const plainParityText = await parityTextOf(
      parityManager.toolsFor(parentId).find((t) => t.name === 'workflow'),
      'wf-parity-plain',
    );
    report(
      'degraded parity: no forum store produces the identical tool result text',
      storeParityText.length > 0 && storeParityText === plainParityText,
      JSON.stringify([storeParityText.length, plainParityText.length]),
    );
    console.log('child tool surface');
    const childCustomTools = () =>
      childSessionRecords().filter((s) => Array.isArray(s.customTools) && s.customTools.length > 0);
    report(
      'store-backed read children carry exactly the main-shaped forum-read as their custom tool and no bash anywhere',
      childCustomTools().length > 0 &&
        childCustomTools().every((s) => s.customTools.map((t) => t.name).join(',') === 'forum-read') &&
        childCustomTools().every((s) => !(s.tools ?? []).includes('bash')),
      JSON.stringify(childCustomTools().map((s) => [s.tools, s.customTools.map((t) => t.name)])),
    );
    report(
      'child forum-read is the main-shaped board tool (no run-thread params)',
      childCustomTools()
        .filter((s) => s.customTools[0]?.name === 'forum-read')
        .every((s) => commandUnion(s.customTools[0]) === 'topics,show,search,digest,tags'),
      JSON.stringify(childCustomTools().map((s) => commandUnion(s.customTools[0]))),
    );
    report(
      'a main-lane write child keeps the builtin bash and carries no custom bash',
      childSessionRecords().some(
        (s) =>
          Array.isArray(s.tools) &&
          s.tools.join(',') === CHILD_TOOLS_WRITE.join(',') &&
          Array.isArray(s.customTools) &&
          s.customTools.length === 0,
      ),
    );
    const reportTranscripts = readChildRuns('parent-1').map((r) =>
      r.transcript ? fs.readFileSync(r.transcript, 'utf8') : '',
    );
    report(
      'no child transcript contains a forum-write tool call',
      reportTranscripts.length > 0 && reportTranscripts.every((t) => !t.includes('forum-write')),
      String(reportTranscripts.length),
    );
    appendChildRule({
      match: 'child write probe',
      behavior: 'call-tool',
      tool: 'forum-write',
      args: { command: 'note', kind: 'friction', body: 'should be unavailable to children' },
      reply: 'probe done',
    });
    const childWriteWf = await reportManager.runWorkflow(parentId, {
      name: 'childwrite',
      tier: 'high',
      nodes: [{ id: 'a', prompt: 'child write probe' }],
    });
    report(
      'a child attempting forum-write fails: the tool is absent from its toolset',
      !childWriteWf.ok && String(childWriteWf.error).includes("no custom tool 'forum-write'"),
      JSON.stringify([childWriteWf.ok, childWriteWf.error]),
    );
    console.log('workflow tool rendering');
    const wfTool = reportManager.toolsFor(parentId).find((t) => t.name === 'workflow');
    const rendered = await wfTool.execute('wf-render', {
      spec: {
        name: 'renderprobe',
        tier: 'high',
        nodes: [{ id: 'solo', prompt: 'render probe' }],
      },
      env: 'main',
    });
    const renderText = String(rendered?.content?.[0]?.text ?? '');
    report(
      'the result text renders head, node lines and the full inline output with no reports section',
      renderText.startsWith("workflow 'renderprobe' completed") &&
        renderText.includes('nodes:\n  completed\tsolo') &&
        renderText.includes('output (renderprobe/ok):\nstub sub-agent result: render probe') &&
        !renderText.includes('reports:'),
      renderText.split('\n').slice(0, 8).join(' | '),
    );
    report(
      'the result text drops the summary/thread/posts/notes/reports sections',
      !renderText.includes('summary:') &&
        !renderText.includes('run thread:') &&
        !renderText.includes('posts:') &&
        !renderText.includes('notes:') &&
        !renderText.includes('reports:'),
      renderText.split('\n').slice(0, 8).join(' | '),
    );
    let threadErr = '';
    const preThreadChildren = subagentRunIds('parent-1').length;
    try {
      await reportManager.runWorkflow(parentId, {
        name: 'ghostthread',
        thread: 424242,
        tier: 'high',
        nodes: [{ id: 'a', prompt: 'never runs' }],
      });
    } catch (e) {
      threadErr = String(e?.message ?? e);
    }
    report(
      'spec.thread is rejected before spawn with the no-longer-supported error',
      threadErr.includes('spec.thread is no longer supported') &&
        subagentRunIds('parent-1').length === preThreadChildren,
      threadErr,
    );
    const renderedFan = await wfTool.execute('wf-render-2', {
      spec: {
        name: 'renderfan',
        tier: 'high',
        nodes: [
          { id: 'list', prompt: 'report scan probe' },
          { id: 'fan', needs: ['list'], forEach: 'list', prompt: 'report fan audit {{item}} closely' },
        ],
      },
      env: 'main',
    });
    const renderFanText = String(renderedFan?.content?.[0]?.text ?? '');
    report(
      'the fan section stacks #1 and #2 in order with full texts and the list node stays inline',
      renderFanText.includes(
        'output (renderfan/ok):\n#1\nstub sub-agent result: report fan audit src/a.ts closely',
      ) &&
        renderFanText.includes('#2\nstub sub-agent result: report fan audit src/b.ts closely') &&
        renderFanText.indexOf('#1') < renderFanText.indexOf('#2') &&
        renderFanText.includes('list (completed)\nsrc/a.ts\nsrc/b.ts'),
      renderFanText.split('\n').slice(0, 12).join(' | '),
    );
    const renderNull = await wfTool
      .execute('wf-render-3', {
        spec: {
          name: 'rendernull',
          tier: 'high',
          nodes: [
            { id: 'boom', prompt: 'report fail probe' },
            { id: 'good', prompt: 'report render good probe' },
            { id: 'after', needs: ['boom'], prompt: 'never runs after boom' },
            { id: 'tail', needs: ['good'], prompt: 'report render tail probe' },
          ],
        },
        env: 'main',
      })
      .then(
        (v) => v,
        (e) => e,
      );
    const renderNullText = String(renderNull?.message ?? '');
    report(
      'the failed node and the skipped dependent render their error and skip reason inline',
      renderNull instanceof Error &&
        /^boom \(failed\): .*stub child failure$/m.test(renderNullText) &&
        renderNullText.includes("after (skipped): skipped: upstream 'boom' failed") &&
        !renderNullText.includes('reports:'),
      renderNullText.split('\n').slice(1, 6).join(' | '),
    );
    const renderEmpty = await wfTool
      .execute('wf-render-4', {
        spec: {
          name: 'renderempty',
          tier: 'high',
          nodes: [
            { id: 'up', prompt: 'report fail probe' },
            { id: 'fan', needs: ['up'], forEach: 'up', prompt: 'never fan item {{item}}' },
          ],
        },
        env: 'main',
      })
      .then(
        (v) => v,
        (e) => e,
      );
    const renderEmptyText = String(renderEmpty?.message ?? '');
    report(
      'a forEach node over a failed upstream renders its own failure inline without spawning fan items',
      renderEmpty instanceof Error &&
        renderEmptyText.includes('did not complete: up: renderempty:up: stub child failure') &&
        renderEmptyText.includes("failed\tfan (forEach upstream 'up' failed)") &&
        /^up \(failed\): .*stub child failure$/m.test(renderEmptyText),
      renderEmptyText.split('\n').slice(0, 6).join(' | '),
    );
    console.log('forum board surface (main tools over the v2 store)');
    const plainWrite = reportManager.toolsFor(parentId).find((t) => t.name === 'forum-write');
    const storeCapWrite = reportManager
      .toolsFor(parentId, { capability: FORUM_MAINTAINER_CAPABILITY })
      .find((t) => t.name === 'forum-write');
    report(
      'store-backed main forum-write carries the v2 board commands regardless of capability',
      commandUnion(plainWrite) === 'post,reply,tag,untag,group' &&
        commandUnion(storeCapWrite) === 'post,reply,tag,untag,group',
      `${commandUnion(plainWrite)} | ${commandUnion(storeCapWrite)}`,
    );
    let groundErr = '';
    try {
      await plainWrite.execute('gr-0', {
        command: 'post',
        title: 'grounding probe',
        body: 'b',
        tags: ['tool:banana'],
      });
    } catch (e) {
      groundErr = String(e?.message ?? e);
    }
    report(
      'post with a tool: tag but no excerpt is rejected with the grounding error',
      groundErr.includes('forum-write post failed') && groundErr.includes('grounding required'),
      groundErr,
    );
    const posted = await plainWrite.execute('board-1', {
      command: 'post',
      title: 'board probe',
      body: 'board body',
      tags: ['probe', 'tool:workflow'],
      excerpt: 'board probe excerpt',
      ref: 'b9eaa4c',
    });
    const postedText = String(posted?.content?.[0]?.text ?? '');
    const boardId = Number(postedText.match(/posted #(\d+)/)?.[1] ?? 0);
    const boardSlug = boardId > 0 ? `${boardId}-board-probe` : '';
    const boardFile = path.join(forumDir, 'topics', `${boardSlug}.jsonl`);
    const rootLine = () =>
      fs.existsSync(boardFile) ? JSON.parse(fs.readFileSync(boardFile, 'utf8').split('\n')[0]) : null;
    const boardLines = () =>
      fs.existsSync(boardFile)
        ? fs
            .readFileSync(boardFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];
    const dbTags = (topicId) => {
      const db = new DatabaseSync(path.join(forumDir, 'meta.db'), { readOnly: true });
      try {
        return db
          .prepare('SELECT tag AS tag FROM topic_tags WHERE topic_id = ? ORDER BY tag')
          .all(topicId)
          .map((r) => r.tag);
      } finally {
        db.close();
      }
    };
    report(
      'main forum-write posts a tagged topic and reports id, slug and tags',
      boardId > 0 && postedText.includes(boardSlug) && postedText.includes('probe, tool:workflow'),
      postedText,
    );
    report(
      'the board post lands as the jsonl root line with tags, grounding, author_info and ref',
      rootLine()?.tags?.join(',') === 'probe,tool:workflow' &&
        rootLine()?.author_info?.role === 'main' &&
        rootLine()?.author_info?.session === parentId &&
        rootLine()?.grounding?.excerpt === 'board probe excerpt' &&
        rootLine()?.ref === 'b9eaa4c',
      JSON.stringify(rootLine()),
    );
    report(
      'meta.db mirrors the topic tags',
      dbTags(boardId).join(',') === 'probe,tool:workflow',
      dbTags(boardId).join(','),
    );
    const headerSessionFile = path.join(SESSIONS_ROOT, '--tmp--', 'header-id-session.jsonl');
    fs.mkdirSync(path.dirname(headerSessionFile), { recursive: true });
    fs.writeFileSync(
      headerSessionFile,
      `${JSON.stringify({ type: 'session', id: 'header-id-1', timestamp: new Date().toISOString(), cwd: TMP })}\n`,
    );
    const headerWrite = reportManager.toolsFor(headerSessionFile).find((t) => t.name === 'forum-write');
    const headerPosted = await headerWrite.execute('hdr-1', {
      command: 'post',
      title: 'header id probe',
      body: 'b',
      tags: ['probe'],
    });
    const headerTopicId = Number(
      String(headerPosted?.content?.[0]?.text ?? '').match(/posted #(\d+)/)?.[1] ?? 0,
    );
    const headerTopicFile =
      headerTopicId > 0 ? path.join(forumDir, 'topics', `${headerTopicId}-header-id-probe.jsonl`) : '';
    const headerRoot =
      headerTopicFile && fs.existsSync(headerTopicFile)
        ? JSON.parse(fs.readFileSync(headerTopicFile, 'utf8').split('\n')[0])
        : null;
    report(
      'forum-write author resolves the parent session header id (main:<header id>)',
      headerRoot?.author === 'main:header-id-1' && headerRoot?.author_info?.role === 'main',
      JSON.stringify([headerRoot?.author, headerRoot?.author_info]),
    );
    const lateHeaderFile = path.join(SESSIONS_ROOT, '--tmp--', 'late-header-session.jsonl');
    const lateWrite = reportManager.toolsFor(lateHeaderFile).find((t) => t.name === 'forum-write');
    await lateWrite.execute('hdr-pre', {
      command: 'post',
      title: 'late header pre',
      body: 'b',
      tags: ['probe'],
    });
    fs.writeFileSync(
      lateHeaderFile,
      `${JSON.stringify({ type: 'session', id: 'late-header-1', timestamp: new Date().toISOString(), cwd: TMP })}\n`,
    );
    const latePosted = await lateWrite.execute('hdr-late', {
      command: 'post',
      title: 'late header probe',
      body: 'b',
      tags: ['probe'],
    });
    const lateTopicId = Number(String(latePosted?.content?.[0]?.text ?? '').match(/posted #(\d+)/)?.[1] ?? 0);
    const lateTopicFile =
      lateTopicId > 0 ? path.join(forumDir, 'topics', `${lateTopicId}-late-header-probe.jsonl`) : '';
    const lateRoot =
      lateTopicFile && fs.existsSync(lateTopicFile)
        ? JSON.parse(fs.readFileSync(lateTopicFile, 'utf8').split('\n')[0])
        : null;
    report(
      'forum-write author resolves at execute time: a tool built before the parent header exists posts main:<header id>',
      lateRoot?.author === 'main:late-header-1' && lateRoot?.author_info?.session === lateHeaderFile,
      JSON.stringify(lateRoot?.author),
    );
    const replied = await plainWrite.execute('rp-1', {
      command: 'reply',
      id: boardId,
      body: 'board reply body',
      excerpt: 'reply cite',
    });
    const repliedText = String(replied?.content?.[0]?.text ?? '');
    const replyId = Number(repliedText.match(/replied #(\d+)/)?.[1] ?? 0);
    report(
      'reply lands under the topic root and reports both ids',
      replyId > 0 &&
        repliedText.includes(`to #${boardId}`) &&
        repliedText.includes(boardSlug) &&
        boardLines()[1]?.id === replyId &&
        boardLines()[1]?.parent_id === boardId,
      `${repliedText} | ${JSON.stringify(boardLines().map((l) => [l.id, l.parent_id]))}`,
    );
    report(
      'reply lines carry no tags',
      boardLines()[1]?.tags === undefined,
      JSON.stringify(boardLines()[1]?.tags ?? null),
    );
    const tagged = await plainWrite.execute('tg-1', {
      command: 'tag',
      topic: String(boardId),
      tags: ['open'],
    });
    const taggedText = String(tagged?.content?.[0]?.text ?? '');
    report(
      'tag via the tool echoes the resulting tags',
      taggedText.includes(`#${boardId} ${boardSlug}`) && taggedText.includes('open'),
      taggedText,
    );
    report(
      'the tag lands in the jsonl root line and meta.db',
      rootLine().tags.includes('open') && dbTags(boardId).includes('open'),
      JSON.stringify([rootLine()?.tags, dbTags(boardId)]),
    );
    await plainWrite.execute('gp-1', { command: 'group', group: 'status', tags: ['open', 'done', 'wip'] });
    const swapped = await plainWrite.execute('tg-2', {
      command: 'tag',
      topic: boardSlug,
      tags: ['done'],
    });
    const swappedText = String(swapped?.content?.[0]?.text ?? '');
    report(
      'tagging an exclusive-group member swaps siblings through the tool',
      swappedText.includes('replaced: open') &&
        rootLine().tags.includes('done') &&
        !rootLine().tags.includes('open') &&
        !dbTags(boardId).includes('open'),
      `${swappedText} | ${JSON.stringify(rootLine()?.tags)}`,
    );
    const untagged = await plainWrite.execute('ut-1', {
      command: 'untag',
      topic: boardSlug,
      tags: ['done'],
    });
    const untaggedText = String(untagged?.content?.[0]?.text ?? '');
    report(
      'untag via the tool echoes the resulting tags and clears jsonl + meta.db',
      untaggedText.includes(`#${boardId} ${boardSlug}`) &&
        !rootLine().tags.includes('done') &&
        !dbTags(boardId).includes('done'),
      `${untaggedText} | ${JSON.stringify(rootLine()?.tags)}`,
    );
    await plainWrite.execute('gp-2', {
      command: 'post',
      title: 'group conflict probe',
      body: 'b',
      tags: ['xgroup', 'ygroup'],
    });
    let groupErr = '';
    try {
      await plainWrite.execute('gp-3', { command: 'group', group: 'conflicter', tags: ['xgroup', 'ygroup'] });
    } catch (e) {
      groupErr = String(e?.message ?? e);
    }
    report(
      'declaring a group over conflicting topics fails loud through the tool',
      groupErr.includes('forum-write group failed') &&
        groupErr.includes('conflicts with existing topics') &&
        groupErr.includes('untag first'),
      groupErr,
    );
    const dissolved = await plainWrite.execute('gp-4', { command: 'group', group: 'status', dissolve: true });
    report(
      'group dissolve reports through the tool',
      String(dissolved?.content?.[0]?.text ?? '').includes('dissolved group status'),
      String(dissolved?.content?.[0]?.text ?? ''),
    );
    const capTagged = await storeCapWrite.execute('tg-3', {
      command: 'tag',
      topic: boardSlug,
      tags: ['probed'],
    });
    report(
      'tag ops need no capability: the capability-carrying surface is the same open tool',
      String(capTagged?.content?.[0]?.text ?? '').includes('probed') && rootLine().tags.includes('probed'),
      String(capTagged?.content?.[0]?.text ?? ''),
    );
    appendChildRule({
      match: 'unlisted tool probe',
      behavior: 'call-tool',
      tool: 'edit',
      args: { path: 'x.txt', oldText: 'a', newText: 'b' },
      reply: 'should not get here',
    });
    const unlisted = await reportManager.runWorkflow(parentId, {
      name: 'unlisted-tool',
      tier: 'high',
      nodes: [{ id: 'solo', prompt: 'unlisted tool probe' }],
    });
    report(
      'unlisted custom tool is unavailable to a read child (allowlist filter)',
      !unlisted.ok && String(unlisted.error).includes("no custom tool 'edit'"),
      JSON.stringify([unlisted.ok, unlisted.error]),
    );
    console.log('forum-read v2: filters, search, digest, tags census, show, budgets');
    const mainRead = reportManager.toolsFor(parentId).find((t) => t.name === 'forum-read');
    const wfTopic = await forumStore.post({
      title: 'wf friction',
      body: 'workflow friction body seekmarker',
      tags: ['tool:workflow', 'maintainer'],
      excerpt: 'wf friction cite',
    });
    await forumStore.post({
      title: 'ff done',
      body: 'ff done body',
      tags: ['tool:forum', 'maintainer', 'done'],
      excerpt: 'ff done cite',
    });
    await forumStore.post({
      title: 'ff open',
      body: 'ff open body seekmarker',
      tags: ['tool:forum'],
      excerpt: 'ff open cite',
    });
    const userFilter = "('tool:workflow' OR 'tool:forum') AND 'maintainer' AND NOT ('done' OR 'wip')";
    const filtered = await mainRead.execute('fr-1', { command: 'topics', filter: userFilter });
    const filteredText = String(filtered?.content?.[0]?.text ?? '');
    report(
      'topics runs the user example filter through the tool with the echo header',
      filteredText.includes('wf friction') &&
        !filteredText.includes('ff done') &&
        !filteredText.includes('ff open') &&
        filteredText.includes(`filter: ${userFilter}`) &&
        filteredText.includes('archived excluded'),
      filteredText.split('\n')[0],
    );
    report(
      'topics needs no screening param and lists every non-archived topic',
      String((await mainRead.execute('fr-2', { command: 'topics' }))?.content?.[0]?.text ?? '').includes(
        'ff open',
      ),
    );
    let filterErr = '';
    try {
      await mainRead.execute('fr-3', { command: 'topics', filter: "('foo'" });
    } catch (e) {
      filterErr = String(e?.message ?? e);
    }
    report(
      'a malformed filter surfaces wrapped with position info',
      filterErr.includes('forum-read topics failed') && filterErr.includes('filter parse error at position'),
      filterErr,
    );
    const warned = await mainRead.execute('fr-4', {
      command: 'topics',
      filter: "'tool:lforum' OR 'tool:workflow'",
    });
    const warnedText = String(warned?.content?.[0]?.text ?? '');
    report(
      'zero-match atoms warn with the closest-tag hint through the tool',
      warnedText.includes("warn: atom 'tool:lforum' matches 0 topics - closest: tool:forum"),
      warnedText.split('\n')[1] ?? '',
    );
    const pagedTopics = await mainRead.execute('fr-5', { command: 'topics', offset: 1, limit: 2 });
    const pagedTopicsText = String(pagedTopics?.content?.[0]?.text ?? '');
    report(
      'topics pages rows via offset/limit with the store continuation footer',
      pagedTopicsText.startsWith('topics: ') && pagedTopicsText.includes('more topics (topics offset=3)'),
      pagedTopicsText.split('\n').slice(0, 2).join(' | '),
    );
    const searched = await mainRead.execute('fr-6', {
      command: 'search',
      query: 'seekmarker',
      filter: 'tool:workflow',
    });
    const searchedText = String(searched?.content?.[0]?.text ?? '');
    report(
      'search scopes text hits to the tag filter',
      searchedText.includes('wf friction') && !searchedText.includes('ff open'),
      searchedText.split('\n').slice(0, 2).join(' | '),
    );
    await forumStore.post({
      title: 'archived probe',
      body: 'archived body archtokenxyz',
      tags: ['archived'],
    });
    const archOff = await mainRead.execute('fr-7', { command: 'search', query: 'archtokenxyz' });
    const archOn = await mainRead.execute('fr-8', {
      command: 'search',
      query: 'archtokenxyz',
      includeArchived: true,
    });
    report(
      'search hides archived-tagged topics unless includeArchived is set',
      !String(archOff?.content?.[0]?.text ?? '').includes('archived probe') &&
        String(archOn?.content?.[0]?.text ?? '').includes('archived probe'),
      String(archOn?.content?.[0]?.text ?? '').split('\n')[0],
    );
    const digested = await mainRead.execute('fr-9', {
      command: 'digest',
      filter: "tool:workflow OR 'tool:forum'",
      since: '1d',
    });
    const digestedText = String(digested?.content?.[0]?.text ?? '');
    report(
      'digest honors filter + since through the tool',
      digestedText.startsWith('digest: ') &&
        digestedText.includes("filter: tool:workflow OR 'tool:forum'") &&
        digestedText.includes('since 1d') &&
        digestedText.includes('wf friction') &&
        digestedText.includes('ff done'),
      digestedText.split('\n')[0],
    );
    await forumStore.group({ group: 'status', tags: ['open', 'done', 'wip'] });
    const census = await mainRead.execute('fr-10', { command: 'tags' });
    const censusText = String(census?.content?.[0]?.text ?? '');
    report(
      'tags census lists the live vocabulary and the exclusive groups',
      censusText.includes('tags in use') &&
        censusText.includes('tool:workflow × 2') &&
        censusText.includes('maintainer × 2') &&
        censusText.includes('exclusive groups') &&
        censusText.includes('status: done | open | wip'),
      censusText.split('\n').slice(0, 4).join(' | '),
    );
    const showBySlug = await mainRead.execute('fr-11', {
      command: 'show',
      topic: `${wfTopic.id}-wf-friction`,
    });
    const showBySlugText = String(showBySlug?.content?.[0]?.text ?? '');
    report(
      'show by slug renders the topic header, tags and grounding',
      showBySlugText.includes(`== ${wfTopic.id}-wf-friction ==`) &&
        showBySlugText.includes('tags: tool:workflow, maintainer') &&
        showBySlugText.includes('cite: wf friction cite'),
      showBySlugText.split('\n')[0],
    );
    const wfReply = await forumStore.reply({ id: wfTopic.id, body: 'wf reply level one' });
    await forumStore.reply({ id: wfReply.id, body: 'wf reply level two' });
    const depthShow = await mainRead.execute('sh-3', { command: 'show', id: wfReply.id, depth: 2 });
    const depthText = String(depthShow?.content?.[0]?.text ?? '');
    const depthAlone = await mainRead.execute('sh-3b', { command: 'show', id: wfReply.id });
    const depthAloneText = String(depthAlone?.content?.[0]?.text ?? '');
    report(
      'show id depth=2 renders the neighborhood while the default stays post-only',
      depthText.includes('wf reply level one') &&
        depthText.includes('wf reply level two') &&
        depthText.includes('wf friction') &&
        !depthAloneText.includes('wf reply level two'),
      depthText.split('\n').slice(0, 2).join(' | '),
    );
    const pagedShow = await mainRead.execute('fr-12', {
      command: 'show',
      id: wfTopic.id,
      offset: 1,
      limit: 2,
    });
    const pagedText = String(pagedShow?.content?.[0]?.text ?? '');
    report(
      'forum-read show id pages a single post with the lines header',
      /^lines 2-3 of \d+\n/.test(pagedText),
      pagedText.split('\n')[0],
    );
    const mbPost = await forumStore.post({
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
    for (let i = 0; i < 8; i++) {
      await forumStore.post({
        title: `footer pad ${i} ${'T'.repeat(500)} seekfooter`,
        body: 'footer probe body',
      });
    }
    for (let i = 0; i < 48; i++) {
      await forumStore.post({
        title: `topics footer pad ${i} ${'x'.repeat(70)}`,
        body: 'topics footer probe body',
      });
    }
    await forumStore.post({
      title: 'tags footer pad',
      body: 'b',
      tags: Array.from({ length: 400 }, (_, i) => `footerpad${i}`),
    });
    const capSearch = await mainRead.execute('cap-s', { command: 'search', query: 'seekfooter' });
    const capSearchText = String(capSearch?.content?.[0]?.text ?? '');
    const capTopics = await mainRead.execute('cap-t', { command: 'topics' });
    const capTopicsText = String(capTopics?.content?.[0]?.text ?? '');
    const capDigest = await mainRead.execute('cap-d', { command: 'digest' });
    const capDigestText = String(capDigest?.content?.[0]?.text ?? '');
    const capTags = await mainRead.execute('cap-ta', { command: 'tags' });
    const capTagsText = String(capTags?.content?.[0]?.text ?? '');
    report(
      'board caps carry per-command honest footers',
      capSearchText.includes('refine the query or the filter= expression') &&
        capTopicsText.includes('refine the filter= expression or page with offset/limit') &&
        capDigestText.includes('refine the filter=/since= filters') &&
        capTagsText.includes('tags is a bounded census with no filters'),
      [capSearchText, capTopicsText, capDigestText, capTagsText].map((t) => t.split('\n').pop()).join(' | '),
    );
  } finally {
    if (prevGitFlag === undefined) delete process.env.FORUM_GIT;
    else process.env.FORUM_GIT = prevGitFlag;
    reportManager?.gc({ session: parentId });
    parityManager?.gc({ session: parentId });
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

async function cliGcTests() {
  console.log('cli subagents gc partial-failure printing');
  const { cmdSubagents } = await import(
    pathToFileURL(path.join(PRODUCT_ROOT, 'bin', 'lib', 'subagents.mjs')).href
  );
  const { formatBytes, okSym } = await import(
    pathToFileURL(path.join(PRODUCT_ROOT, 'bin', 'lib', 'ui.mjs')).href
  );
  const { layoutPaths } = await import(pathToFileURL(path.join(NEST, 'layout.mjs')).href);
  const stubBody = {
    ok: false,
    error: '1 run(s) could not be removed',
    dryRun: false,
    removed: [{ parent: 'parent-cli', id: 'work.a.1', label: 'wf:a', status: 'unknown', bytes: 1234 }],
    failed: [{ parent: 'parent-cli', id: 'work.b.2', error: 'EACCES: removal refused' }],
    bytes: 1234,
  };
  const noRemovedBody = {
    ok: false,
    error: '1 run(s) could not be removed',
    dryRun: false,
    removed: [],
    failed: [{ parent: 'parent-cli', id: 'work.b.2', error: 'EACCES: removal refused' }],
    bytes: 0,
  };
  const payloadQueue = [stubBody, stubBody, noRemovedBody];
  const requests = [];
  const stub = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
    });
    req.on('end', () => {
      requests.push({ url: req.url, body: data });
      res.writeHead(400, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(payloadQueue.shift() ?? stubBody));
    });
  });
  const port = await freePort();
  await new Promise((resolve) => stub.listen(port, '127.0.0.1', resolve));
  const pidfile = path.join(layoutPaths().stateDir, 'pids', 'backend.json');
  fs.mkdirSync(path.dirname(pidfile), { recursive: true });
  fs.writeFileSync(pidfile, `${JSON.stringify({ pid: process.pid, port, serve: 'source' })}\n`);
  const capture = (json) => ({
    json,
    lines: [],
    raws: [],
    line(t = '') {
      this.lines.push(t);
    },
    raw(t = '') {
      this.raws.push(t);
    },
  });
  const runCli = async (out, args) => {
    try {
      await cmdSubagents(out, args);
      return null;
    } catch (err) {
      return err;
    }
  };
  try {
    const tableOut = capture(false);
    const tableError = await runCli(tableOut, ['gc', '--all']);
    report(
      'cli gc on a 400 with removed entries prints the summary line, the removed entry, then the failed entry and throws the server error',
      tableError?.message === stubBody.error &&
        requests[0]?.url === '/api/subagents/gc' &&
        tableOut.lines.length === 3 &&
        tableOut.lines[0] === `${okSym} removed 1 sub-agent run(s), ${formatBytes(1234)}` &&
        tableOut.lines[1] === '  parent-cli/work.a.1  wf:a  unknown' &&
        tableOut.lines[2] === '  parent-cli/work.b.2  EACCES: removal refused' &&
        tableOut.raws.length === 0,
      JSON.stringify([tableError?.message, requests[0]?.url, tableOut.lines, tableOut.raws]),
    );
    const jsonOut = capture(true);
    const jsonError = await runCli(jsonOut, ['gc', '--all', '--json']);
    let jsonParsed = null;
    try {
      jsonParsed = JSON.parse(jsonOut.raws[0] ?? 'null');
    } catch {}
    report(
      'cli gc --json on a 400 prints the whole JSON body raw and still throws the server error',
      jsonError?.message === stubBody.error &&
        jsonOut.raws.length === 1 &&
        jsonOut.lines.length === 0 &&
        jsonParsed?.ok === false &&
        jsonParsed?.error === stubBody.error &&
        jsonParsed?.removed?.length === 1 &&
        jsonParsed?.removed?.[0]?.id === 'work.a.1' &&
        jsonParsed?.failed?.length === 1,
      JSON.stringify([jsonError?.message, jsonOut.raws, jsonOut.lines]),
    );
    const plainOut = capture(false);
    const plainError = await runCli(plainOut, ['gc', '--session', 'sess-x']);
    report(
      'cli gc on a 400 without removed entries keeps the failed-entries-then-error output',
      plainError?.message === stubBody.error &&
        plainOut.lines.length === 1 &&
        plainOut.lines[0] === '  parent-cli/work.b.2  EACCES: removal refused' &&
        plainOut.raws.length === 0,
      JSON.stringify([plainError?.message, plainOut.lines, plainOut.raws]),
    );
  } finally {
    fs.rmSync(pidfile, { force: true });
    await new Promise((resolve) => stub.close(resolve));
  }
}

async function httpTests() {
  console.log('backend http surface');
  const port = await freePort();
  const child = spawn('node', ['src/pi-studio/server/index.mjs', '--sessions', SESSIONS_ROOT, '--cwd', TMP], {
    cwd: PRODUCT_ROOT,
    env: {
      ...process.env,
      PI_STUDIO_PORT: String(port),
      PI_STUDIO_HOST: '127.0.0.1',
      ...xdgIsolationEnv(TMP),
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
    seedTranscript(path.join(SESSIONS_ROOT, '_subagents', 'hidden', 'child-1', 'transcript.jsonl'), {
      id: 'child-1',
      parent: 'hidden',
      label: 'hidden-run',
      prompt: 'p',
      reply: 'secret',
      startedAt: Date.now() - 5000,
    });
    fs.mkdirSync(path.join(SESSIONS_ROOT, '_subagents', 'flatparent'), { recursive: true });
    seedTranscript(path.join(SESSIONS_ROOT, '_subagents', 'flatparent', 'work.a.r1.jsonl'), {
      id: 'work.a.r1',
      parent: 'flatparent',
      label: 'flat-run',
      prompt: 'p',
      reply: 'flat result',
      startedAt: Date.now() - 5000,
    });
    fs.writeFileSync(path.join(SESSIONS_ROOT, '_subagents', 'flatparent', 'comp.demo.jsonl'), '{}\n');

    const sessions = await getJson(port, '/api/sessions');
    const files = (sessions?.sessions ?? []).map((s) => s.file ?? '');
    report(
      'chat list hides _subagents, shows real sessions',
      files.some((f) => f.includes('2025-real-session')) && files.every((f) => !f.includes('_subagents')),
      JSON.stringify(files),
    );

    const runs = await getJson(port, '/api/subagents');
    const runLabels = (runs?.runs ?? []).map((r) => r.label).sort();
    report(
      'GET /api/subagents lists legacy directory runs and flat work/comp rows',
      runLabels.join(',') === 'demo,flat-run,hidden-run' &&
        (runs?.runs ?? []).some(
          (r) => r.id === 'work.a.r1' && r.kind === 'subagent' && r.status === 'completed',
        ) &&
        (runs?.runs ?? []).some(
          (r) => r.id === 'comp.demo' && r.kind === 'companion' && r.status === 'idle' && r.role === null,
        ),
      JSON.stringify(runs?.runs?.map((r) => [r.id, r.kind, r.label, r.status])),
    );

    const filtered = await getJson(port, '/api/subagents?session=--tmp--%2Fnone.jsonl');
    report('GET /api/subagents?session filters', filtered?.runs?.length === 0);

    const refused = await postJson(port, '/api/subagents/gc', {});
    report('gc without target → 400', refused.status === 400, String(refused.status));

    const dry = await postJson(port, '/api/subagents/gc', { all: true, dryRun: true });
    report(
      'gc dry-run via http counts legacy + flat + companion rows',
      dry.status === 200 && dry.json.removed.length === 3,
      JSON.stringify(dry.json?.removed?.map((r) => r.id)),
    );
    report(
      'dry run did not delete',
      fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'hidden', 'child-1', 'transcript.jsonl')) &&
        fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'flatparent', 'work.a.r1.jsonl')),
    );

    if (process.getuid() !== 0) {
      const lockedHttpDir = path.join(SESSIONS_ROOT, '_subagents', 'flatparent', 'locked-http');
      fs.mkdirSync(lockedHttpDir, { recursive: true });
      seedTranscript(path.join(lockedHttpDir, 'transcript.jsonl'), {
        id: 'locked-http',
        parent: 'flatparent',
        label: 'locked-http-run',
        prompt: 'p',
        reply: 'locked result',
        startedAt: Date.now() - 5000,
      });
      const removableBytes =
        fs.statSync(path.join(SESSIONS_ROOT, '_subagents', 'hidden', 'child-1', 'transcript.jsonl')).size +
        fs.statSync(path.join(SESSIONS_ROOT, '_subagents', 'flatparent', 'work.a.r1.jsonl')).size +
        fs.statSync(path.join(SESSIONS_ROOT, '_subagents', 'flatparent', 'comp.demo.jsonl')).size;
      fs.chmodSync(lockedHttpDir, 0o555);
      try {
        const wiped = await postJson(port, '/api/subagents/gc', { all: true });
        report(
          'gc via http deletes the removable runs and reports the locked one with status 400',
          wiped.status === 400 &&
            wiped.json?.ok === false &&
            /1 run\(s\) could not be removed/.test(String(wiped.json?.error ?? '')) &&
            wiped.json?.failed?.length === 1 &&
            wiped.json?.failed?.[0]?.parent === 'flatparent' &&
            wiped.json?.failed?.[0]?.id === 'locked-http' &&
            typeof wiped.json?.failed?.[0]?.error === 'string' &&
            wiped.json?.failed?.[0]?.error.length > 0 &&
            wiped.json?.removed?.length === 3 &&
            wiped.json?.bytes === removableBytes,
          JSON.stringify([
            wiped.status,
            wiped.json?.error,
            wiped.json?.failed,
            wiped.json?.removed?.map((r) => r.id),
            wiped.json?.bytes,
            removableBytes,
          ]),
        );
        report(
          'the http gc keeps the locked directory on disk while the removable rows are gone (folders pruned only when empty)',
          !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'hidden')) &&
            fs.existsSync(path.join(lockedHttpDir, 'transcript.jsonl')) &&
            !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'flatparent', 'work.a.r1.jsonl')) &&
            !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'flatparent', 'comp.demo.jsonl')),
          JSON.stringify(
            fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'flatparent'))
              ? fs.readdirSync(path.join(SESSIONS_ROOT, '_subagents', 'flatparent'))
              : null,
          ),
        );
      } finally {
        if (fs.existsSync(lockedHttpDir)) fs.chmodSync(lockedHttpDir, 0o755);
      }
      const wiped2 = await postJson(port, '/api/subagents/gc', { all: true });
      report(
        'a follow-up http gc after restoring permissions removes the locked run and prunes the folder',
        wiped2.status === 200 &&
          wiped2.json?.removed?.length === 1 &&
          wiped2.json?.removed?.[0]?.id === 'locked-http' &&
          wiped2.json?.failed?.length === 0 &&
          !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'flatparent')),
        JSON.stringify([wiped2.status, wiped2.json?.removed?.map((r) => r.id), wiped2.json?.failed]),
      );
    } else {
      skip(
        'gc via http deletes the removable runs and reports the locked one with status 400',
        'running as root',
      );
      skip(
        'the http gc keeps the locked directory on disk while the removable rows are gone (folders pruned only when empty)',
        'running as root',
      );
      skip(
        'a follow-up http gc after restoring permissions removes the locked run and prunes the folder',
        'running as root',
      );
    }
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

async function containerBashTests() {
  console.log('container bash (fake docker on PATH)');
  const { createSubagentManager } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const { setEnvWorkspaceRoot } = await import(pathToFileURL(path.join(NEST, 'workspace-root.mjs')).href);
  const { setDockerPresenceResolver } = await import(
    pathToFileURL(path.join(NEST, 'container-bash.mjs')).href
  );
  const stub = await import(pathToFileURL(path.join(STUB_SDK, 'dist', 'index.js')).href);
  const prevPath = process.env.PATH;
  const BIN_DIR = path.join(TMP, 'box-bins');
  const BASH_LOG = path.join(STUB_STATE_DIR, 'host-bash.log');
  const DOCKER_STATE = path.join(STUB_STATE_DIR, 'box-docker-state');
  const DOCKER_ARGV_LOG = path.join(STUB_STATE_DIR, 'box-docker-argv.log');
  const DOCKER_MODE = path.join(STUB_STATE_DIR, 'box-docker-mode');
  fs.rmSync(BASH_LOG, { force: true });
  fs.rmSync(DOCKER_ARGV_LOG, { force: true });
  fs.mkdirSync(BIN_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(BIN_DIR, 'bash'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(BASH_LOG)}\nexit 127\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(BIN_DIR, 'docker'),
    [
      '#!/bin/sh',
      'case "$1" in',
      '  inspect)',
      `    printf '%s\\n' "$*" >> ${JSON.stringify(DOCKER_ARGV_LOG)}`,
      `    if [ -f ${JSON.stringify(DOCKER_STATE)} ] && [ "$(cat ${JSON.stringify(DOCKER_MODE)} 2>/dev/null)" = daemon-down ]; then echo 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' >&2; exit 1; fi`,
      `    if [ -f ${JSON.stringify(DOCKER_STATE)} ]; then cat ${JSON.stringify(DOCKER_STATE)}; exit 0; fi`,
      '    exit 1',
      '    ;;',
      '  exec)',
      `    printf '%s\\n' "$*" >> ${JSON.stringify(DOCKER_ARGV_LOG)}`,
      `    case "$(cat ${JSON.stringify(DOCKER_MODE)} 2>/dev/null)" in`,
      '      hang) echo streaming; sleep 30 ;;',
      '      fail) echo boom; exit 1 ;;',
      '      *) echo box-output; exit 0 ;;',
      '    esac',
      '    ;;',
      '  *) exit 0 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  process.env.PATH = `${BIN_DIR}:${prevPath}`;
  const setDockerState = (state) => {
    if (state === null) fs.rmSync(DOCKER_STATE, { force: true });
    else fs.writeFileSync(DOCKER_STATE, `${state}\n`);
  };
  const setDockerMode = (mode) => {
    if (mode === null) fs.rmSync(DOCKER_MODE, { force: true });
    else fs.writeFileSync(DOCKER_MODE, `${mode}\n`);
  };
  const dockerArgvLines = () =>
    fs.existsSync(DOCKER_ARGV_LOG)
      ? fs.readFileSync(DOCKER_ARGV_LOG, 'utf8').split('\n').filter(Boolean)
      : [];
  const BOX_WS = path.join(TMP, 'box-ws');
  fs.mkdirSync(path.join(BOX_WS, 'pi-agent-studio', '.git'), { recursive: true });
  fs.mkdirSync(path.join(BOX_WS, 'StudioFramework', '.git'), { recursive: true });
  fs.mkdirSync(path.join(BOX_WS, '.branch'), { recursive: true });
  setEnvWorkspaceRoot(BOX_WS);
  const boxParentId = path.join(SESSIONS_ROOT, '--tmp--', 'box-parent.jsonl');
  const boxDir = path.join(SESSIONS_ROOT, '_subagents', 'box-parent');
  const parentSession = {
    model: stub.STUB_RUNTIME_MODELS[0],
    thinkingLevel: 'low',
    modelRuntime: {
      getAvailableSnapshot: () => stub.STUB_RUNTIME_MODELS,
      getAvailable: async () => stub.STUB_RUNTIME_MODELS,
    },
    sessionManager: { getCwd: () => BOX_WS },
  };
  const manager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === boxParentId ? parentSession : null),
    resolveTierConfig: () => ({
      high: { model: 'stub/stub-pro', thinking: 'high' },
      mid: { model: 'stub/stub-mini', thinking: 'off' },
      low: { model: 'stub/stub-flash', thinking: 'low' },
    }),
  });
  const boxChildRecords = () =>
    fs
      .readFileSync(path.join(STUB_STATE_DIR, 'subagent-sessions.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((s) => String(s.file ?? '').startsWith(`${boxDir}${path.sep}`));
  const boxToolResult = (stemFragment) => {
    const file = fs
      .readdirSync(boxDir)
      .filter((f) => f.startsWith(`work.${stemFragment}`) && f.endsWith('.jsonl'))
      .map((f) => path.join(boxDir, f))
      .sort()
      .at(-1);
    if (!file) return null;
    return (
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .find((e) => e?.message?.role === 'toolResult' && e?.message?.toolName === 'bash')?.message ?? null
    );
  };
  const execArgvFor = (pattern) => dockerArgvLines().find((l) => pattern.test(l));
  try {
    setDockerState('running');
    setDockerMode('log');
    appendChildRule({
      match: 'box bash probe',
      behavior: 'call-tool',
      tool: 'bash',
      args: { command: 'echo hi' },
    });
    const nodeCwd = path.join(BOX_WS, '.branch', 'env-a', 'tasks', 't1');
    const boxWf = await manager.runWorkflow(
      boxParentId,
      {
        name: 'boxbash',
        nodes: [
          {
            id: 'b',
            prompt: 'box bash probe',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
            cwd: nodeCwd,
          },
        ],
      },
      { container: 'sf-dev-env-a' },
    );
    report('a write node under an env dir completes with its bash call', boxWf.ok, boxWf.error);
    const bashResult = boxToolResult('b.');
    const boxArgv = execArgvFor(
      /^exec -e PI_SANDBOX_EXEC_ID=[0-9a-f-]{36} -w .+ sf-dev-env-a bash -lc echo hi$/,
    );
    report(
      "a write child's bash lands in the container: the result names sf-dev-env-a and docker exec carried the command",
      String(bashResult?.content?.[0]?.text ?? '').startsWith('[sf-dev-env-a]') &&
        String(bashResult?.content?.[0]?.text ?? '').split('\n')[0] === `[sf-dev-env-a] ${nodeCwd}` &&
        String(bashResult?.content?.[0]?.text ?? '').includes('box-output') &&
        Boolean(boxArgv) &&
        boxArgv.includes(` -w ${nodeCwd} `),
      JSON.stringify([bashResult?.content?.[0]?.text ?? null, boxArgv ?? null]),
    );
    report(
      'the host never spawned the command: the fake bash first on PATH was never invoked',
      !fs.existsSync(BASH_LOG),
      fs.existsSync(BASH_LOG) ? fs.readFileSync(BASH_LOG, 'utf8').trim() : 'no log',
    );
    appendChildRule({ match: 'box read probe', behavior: 'reply', reply: 'read done' });
    const boxReadWf = await manager.runWorkflow(
      boxParentId,
      {
        name: 'boxread',
        nodes: [{ id: 'r', prompt: 'box read probe', model: 'stub/stub-pro', thinking: 'off' }],
      },
      { container: 'sf-dev-env-a' },
    );
    report('a read node completes', boxReadWf.ok, boxReadWf.error);
    const readRec = boxChildRecords().find((s) => String(s.file ?? '').includes(`${path.sep}work.r.`));
    report(
      'a box-lane read child (the container named by runWorkflow) carries bash in tools and the container bash — with the container timeout default — as its custom tool',
      readRec?.tools?.join(',') === 'read,grep,find,ls,forum-read,bash' &&
        JSON.stringify((readRec?.customTools ?? []).map((t) => t.name)) === '["bash"]' &&
        readRec?.customTools?.[0]?.parameters?.properties?.timeout?.description ===
          'Timeout in seconds (default 600)',
      JSON.stringify([readRec?.tools, (readRec?.customTools ?? []).map((t) => t.name)]),
    );
    appendChildRule({
      match: 'main-lane host bash probe',
      behavior: 'call-tool',
      tool: 'bash',
      args: { command: 'echo hostlane' },
    });
    const argvBeforeHostLane = dockerArgvLines().length;
    const hostLogBefore = fs.existsSync(BASH_LOG) ? fs.readFileSync(BASH_LOG, 'utf8') : '';
    await manager.runWorkflow(boxParentId, {
      name: 'hostlane',
      nodes: [
        {
          id: 'hw',
          prompt: 'main-lane host bash probe',
          model: 'stub/stub-pro',
          thinking: 'off',
          mode: 'write',
          cwd: TMP,
        },
      ],
    });
    const hostLogAfter = fs.existsSync(BASH_LOG) ? fs.readFileSync(BASH_LOG, 'utf8') : '';
    report(
      "a main-lane write child's bash runs on the host: the fake host bash logged the command and docker was never called",
      hostLogAfter.includes('echo hostlane') &&
        hostLogAfter.length > hostLogBefore.length &&
        dockerArgvLines().length === argvBeforeHostLane,
      JSON.stringify([
        hostLogAfter
          .split('\n')
          .filter((l) => l.includes('hostlane'))
          .at(-1) ?? null,
        dockerArgvLines().length,
        argvBeforeHostLane,
      ]),
    );
    const envProbeChildren = () => subagentRunIds(path.basename(boxParentId, '.jsonl')).length;
    const envProbeTool = manager.toolsFor(boxParentId).find((t) => t.name === 'workflow');
    const envProbeErr = async (callId, env) => {
      const before = envProbeChildren();
      const outcome = await envProbeTool
        .execute(callId, {
          spec: {
            name: 'envprobe',
            nodes: [{ id: 'a', prompt: 'never runs', model: 'stub/stub-pro', thinking: 'off' }],
          },
          ...(env === undefined ? {} : { env }),
        })
        .then(
          (v) => v,
          (e) => e,
        );
      return {
        text: String(outcome?.message ?? outcome?.content?.[0]?.text ?? ''),
        children: envProbeChildren() - before,
      };
    };
    const noEnvProbe = await envProbeErr('wf-env-required', undefined);
    report(
      'an unbound workflow call without env rejects naming the two lane options before any node runs',
      noEnvProbe.text ===
        "workflow failed: env is required — 'main' for the main lane, or a running dev environment's name (created through development-pipeline's env.mjs add). 'main' opens the main lane." &&
        noEnvProbe.children === 0,
      JSON.stringify(noEnvProbe),
    );
    const invalidEnv = await envProbeErr('wf-env-invalid', 'bad!env');
    report(
      "an unbound workflow call with an invalid env rejects naming the rule and the 'main' option before any node runs",
      invalidEnv.text ===
        "workflow failed: invalid env 'bad!env' (letters, digits, - and _); 'main' for the main lane" &&
        invalidEnv.children === 0,
      JSON.stringify(invalidEnv),
    );
    setDockerState(null);
    const absentEnv = await envProbeErr('wf-env-absent', 'env-a');
    report(
      'an unbound workflow call whose env has no running container rejects naming sf-dev-<env> and the state',
      absentEnv.text ===
        "workflow failed: env 'env-a' has no running container sf-dev-env-a (absent) — create it through development-pipeline's env.mjs add first" &&
        absentEnv.children === 0,
      JSON.stringify(absentEnv),
    );
    setDockerState('running');
    const noWorktreeEnv = await envProbeErr('wf-env-noworktree', 'env-a');
    report(
      'an unbound workflow call whose env has no repository worktree rejects naming the branch path',
      noWorktreeEnv.text ===
        `workflow failed: env 'env-a' has no repository worktree under ${path.join(BOX_WS, '.branch', 'env-a')}/` &&
        noWorktreeEnv.children === 0,
      JSON.stringify(noWorktreeEnv),
    );
    appendChildRule({
      match: 'main-lane env probe',
      behavior: 'call-tool',
      tool: 'bash',
      args: { command: 'echo mainlane-fresh' },
      reply: 'main lane done',
    });
    const argvBeforeMainLane = dockerArgvLines().length;
    const mainLaneWf = await envProbeTool.execute('wf-env-main', {
      spec: {
        name: 'mainlane',
        nodes: [
          {
            id: 'm',
            prompt: 'main-lane env probe',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
          },
        ],
      },
      env: 'main',
    });
    const mainLaneText = String(mainLaneWf?.content?.[0]?.text ?? '');
    report(
      "env 'main' opens the main lane and the run completes inline with no docker call",
      mainLaneText.startsWith("workflow 'mainlane' completed") &&
        mainLaneText.includes('main lane done') &&
        dockerArgvLines().length === argvBeforeMainLane,
      mainLaneText.split('\n').slice(0, 4).join(' | '),
    );
    setDockerState('exited');
    appendChildRule({
      match: 'box stopped probe',
      behavior: 'call-tool',
      tool: 'bash',
      args: { command: 'echo stopped' },
    });
    await manager.runWorkflow(
      boxParentId,
      {
        name: 'stopped',
        nodes: [
          {
            id: 's',
            prompt: 'box stopped probe',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
            cwd: path.join(BOX_WS, '.branch', 'env-b', 'tasks', 't3'),
          },
        ],
      },
      { container: 'sf-dev-env-b' },
    );
    const stoppedText = String(boxToolResult('s.')?.content?.[0]?.text ?? '');
    report(
      'a not-running box fails the bash call naming the container and state',
      stoppedText.startsWith('[sf-dev-env-b]') &&
        stoppedText.includes('is not running') &&
        stoppedText.includes('(exited)'),
      stoppedText.slice(0, 160),
    );
    setDockerMode('daemon-down');
    appendChildRule({
      match: 'daemon down probe',
      behavior: 'call-tool',
      tool: 'bash',
      args: { command: 'echo daemon' },
    });
    await manager.runWorkflow(
      boxParentId,
      {
        name: 'daemon-down',
        nodes: [
          {
            id: 'd',
            prompt: 'daemon down probe',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
            cwd: path.join(BOX_WS, '.branch', 'env-b', 'tasks', 't3'),
          },
        ],
      },
      { container: 'sf-dev-env-b' },
    );
    const daemonText = String(boxToolResult('d.')?.content?.[0]?.text ?? '');
    report(
      'an unreachable docker daemon is named as missing docker, never as an absent container',
      daemonText.startsWith('[sf-dev-env-b]') &&
        daemonText.includes('no docker CLI on this host') &&
        !daemonText.includes('(absent)'),
      daemonText.slice(0, 160),
    );
    setDockerMode(null);
    setDockerState('running');
    setDockerMode('hang');
    appendChildRule({
      match: 'box hang probe',
      behavior: 'call-tool',
      tool: 'bash',
      args: { command: 'echo hang', timeout: 1 },
    });
    await manager.runWorkflow(
      boxParentId,
      {
        name: 'boxhang',
        nodes: [
          {
            id: 'h',
            prompt: 'box hang probe',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
            cwd: path.join(BOX_WS, '.branch', 'env-c', 'tasks', 't4'),
          },
        ],
      },
      { container: 'sf-dev-env-c' },
    );
    const hangText = String(boxToolResult('h.')?.content?.[0]?.text ?? '');
    report(
      'a hanging docker exec rejects with the wrapper timeout message after the model timeout',
      hangText.startsWith('[sf-dev-env-c]') && hangText.includes('Command timed out after 1 seconds'),
      hangText.slice(0, 160),
    );
    appendChildRule({
      match: 'box abort probe',
      behavior: 'call-tool',
      tool: 'bash',
      args: { command: 'echo abortme' },
    });
    const abortWf = manager.runWorkflow(
      boxParentId,
      {
        name: 'boxabort',
        nodes: [
          {
            id: 'a',
            prompt: 'box abort probe',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
            cwd: path.join(BOX_WS, '.branch', 'env-d', 'tasks', 't5'),
          },
        ],
      },
      { container: 'sf-dev-env-d' },
    );
    abortWf.catch(() => {});
    await delay(400);
    report(
      'abortForParent reaches the running box bash',
      manager.abortForParent(boxParentId) === 1,
      String(manager.list({ session: boxParentId }).map((r) => [r.id, r.status])),
    );
    await abortWf.catch(() => {});
    const abortText = String(boxToolResult('a.')?.content?.[0]?.text ?? '');
    report(
      'an aborted caller rejects the box bash with the wrapper abort message',
      abortText.startsWith('[sf-dev-env-d]') && abortText.includes('Command aborted'),
      abortText.slice(0, 160),
    );
    setDockerMode('fail');
    appendChildRule({
      match: 'box fail probe',
      behavior: 'call-tool',
      tool: 'bash',
      args: { command: 'echo failing' },
    });
    await manager.runWorkflow(
      boxParentId,
      {
        name: 'boxfail',
        nodes: [
          {
            id: 'f',
            prompt: 'box fail probe',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
            cwd: path.join(BOX_WS, '.branch', 'env-e', 'tasks', 't6'),
          },
        ],
      },
      { container: 'sf-dev-env-e' },
    );
    const failText = String(boxToolResult('f.')?.content?.[0]?.text ?? '');
    report(
      "a non-zero container exit is reported once — pi's own line, no duplicate exit line",
      failText.startsWith('[sf-dev-env-e]') &&
        !/(^|\n)exit 1\n?$/.test(failText) &&
        (failText.match(/Command exited with code 1/g) ?? []).length === 1,
      failText.slice(0, 200),
    );
    setDockerPresenceResolver(() => false);
    const dockerArgvBeforeNoDocker = dockerArgvLines().length;
    appendChildRule({
      match: 'box nodocker write probe',
      behavior: 'call-tool',
      tool: 'bash',
      args: { command: 'echo hostshell' },
    });
    await manager.runWorkflow(
      boxParentId,
      {
        name: 'nodocker-write',
        nodes: [
          {
            id: 'nw',
            prompt: 'box nodocker write probe',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
            cwd: nodeCwd,
          },
        ],
      },
      { container: 'sf-dev-env-a' },
    );
    appendChildRule({
      match: 'box nodocker read probe',
      behavior: 'call-tool',
      tool: 'bash',
      args: { command: 'echo hostshell' },
    });
    await manager.runWorkflow(
      boxParentId,
      {
        name: 'nodocker-read',
        nodes: [{ id: 'nr', prompt: 'box nodocker read probe', model: 'stub/stub-pro', thinking: 'off' }],
      },
      { container: 'sf-dev-env-a' },
    );
    const noDockerWriteRec = boxChildRecords().find((s) =>
      String(s.file ?? '').includes(`${path.sep}work.nw.`),
    );
    const noDockerReadRec = boxChildRecords().find((s) =>
      String(s.file ?? '').includes(`${path.sep}work.nr.`),
    );
    report(
      'with docker absent on the backend a write child keeps the engine bash and carries no custom bash',
      noDockerWriteRec?.tools?.includes('bash') === true &&
        JSON.stringify((noDockerWriteRec?.customTools ?? []).map((t) => t.name)) === '[]',
      JSON.stringify([noDockerWriteRec?.tools, (noDockerWriteRec?.customTools ?? []).map((t) => t.name)]),
    );
    report(
      'with docker absent on the backend a read child keeps the engine bash and carries no custom bash',
      noDockerReadRec?.tools?.includes('bash') === true &&
        JSON.stringify((noDockerReadRec?.customTools ?? []).map((t) => t.name)) === '[]',
      JSON.stringify([noDockerReadRec?.tools, (noDockerReadRec?.customTools ?? []).map((t) => t.name)]),
    );
    report(
      'the fake docker was never invoked while the backend lacks docker',
      dockerArgvLines().length === dockerArgvBeforeNoDocker,
      JSON.stringify(dockerArgvLines().slice(dockerArgvBeforeNoDocker)),
    );
    setDockerPresenceResolver(null);
    const dockerArgvBeforeHost = dockerArgvLines().length;
    const prevDockerHost = process.env.DOCKER_HOST;
    try {
      process.env.DOCKER_HOST = 'unix:///nonexistent/env-mgmt.sock';
      appendChildRule({
        match: 'box dockerhost write probe',
        behavior: 'call-tool',
        tool: 'bash',
        args: { command: 'echo hostshell' },
      });
      await manager.runWorkflow(
        boxParentId,
        {
          name: 'dockerhost-unix',
          nodes: [
            {
              id: 'du',
              prompt: 'box dockerhost write probe',
              model: 'stub/stub-pro',
              thinking: 'off',
              mode: 'write',
              cwd: nodeCwd,
            },
          ],
        },
        { container: 'sf-dev-env-a' },
      );
      const dockerHostWriteRec = boxChildRecords().find((s) =>
        String(s.file ?? '').includes(`${path.sep}work.du.`),
      );
      report(
        'with DOCKER_HOST on a nonexistent unix socket a write child keeps the engine bash and carries no custom bash',
        dockerHostWriteRec?.tools?.includes('bash') === true &&
          JSON.stringify((dockerHostWriteRec?.customTools ?? []).map((t) => t.name)) === '[]',
        JSON.stringify([
          dockerHostWriteRec?.tools,
          (dockerHostWriteRec?.customTools ?? []).map((t) => t.name),
        ]),
      );
      report(
        'the fake docker is never invoked for the DOCKER_HOST unix miss: no inspect, no exec, no argv growth',
        dockerArgvLines().length === dockerArgvBeforeHost,
        JSON.stringify(dockerArgvLines().slice(dockerArgvBeforeHost)),
      );
      process.env.DOCKER_HOST = 'tcp://127.0.0.1:1';
      setDockerMode(null);
      appendChildRule({
        match: 'box reprobe write probe',
        behavior: 'call-tool',
        tool: 'bash',
        args: { command: 'echo reprobe' },
      });
      await manager.runWorkflow(
        boxParentId,
        {
          name: 'dockerhost-reprobe',
          nodes: [
            {
              id: 'dr',
              prompt: 'box reprobe write probe',
              model: 'stub/stub-pro',
              thinking: 'off',
              mode: 'write',
              cwd: nodeCwd,
            },
          ],
        },
        { container: 'sf-dev-env-a' },
      );
      const reprobeText = String(boxToolResult('dr.')?.content?.[0]?.text ?? '');
      report(
        "a DOCKER_HOST tcp backend re-probes on the next call in the same process and the write child's bash lands in the container again",
        reprobeText.startsWith(`[sf-dev-env-a] ${nodeCwd}`) && reprobeText.includes('box-output'),
        reprobeText.slice(0, 160),
      );
    } finally {
      if (prevDockerHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = prevDockerHost;
    }
    setDockerPresenceResolver(() => true);
    const wsRootMod = await import(pathToFileURL(path.join(NEST, 'workspace-root.mjs')).href);
    const { buildContainerBashTool } = await import(
      pathToFileURL(path.join(NEST, 'container-bash.mjs')).href
    );
    const buildToolFor = (env) =>
      buildContainerBashTool({
        cwd: path.join(wsRootMod.envsRoot(), env, 'tasks', 't1'),
        container: `sf-dev-${env}`,
      });
    const rootBefore = wsRootMod.envsRoot();
    wsRootMod.setEnvWorkspaceRoot(os.tmpdir());
    report(
      'setEnvWorkspaceRoot ignores a directory that is not a workspace root (the previous root stands)',
      rootBefore !== null && wsRootMod.envsRoot() === rootBefore,
      JSON.stringify([rootBefore, wsRootMod.envsRoot()]),
    );
    report(
      'buildContainerBashTool with neither a container nor a binding throws at build time — the lane is never inferred from a cwd',
      (() => {
        try {
          buildContainerBashTool({ cwd: BOX_WS });
          return false;
        } catch (e) {
          return String(e?.message ?? e).includes('needs a container or a bound env');
        }
      })(),
    );
    const argvBefore = fs.existsSync(DOCKER_ARGV_LOG)
      ? fs.readFileSync(DOCKER_ARGV_LOG, 'utf8').split('\n').filter(Boolean).length
      : 0;
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedError = await buildToolFor('env-a')
      .execute('pre-aborted', { command: 'echo hi' }, preAborted.signal)
      .catch((e) => e.message);
    const argvAfter = fs.existsSync(DOCKER_ARGV_LOG)
      ? fs.readFileSync(DOCKER_ARGV_LOG, 'utf8').split('\n').filter(Boolean).length
      : 0;
    report(
      'a pre-aborted caller signal rejects with Command aborted before any docker call',
      /Command aborted/.test(String(preAbortedError)) && argvAfter === argvBefore,
      JSON.stringify([String(preAbortedError), argvBefore, argvAfter]),
    );
    const boundToolFor = (toolCwd) =>
      buildContainerBashTool({
        cwd: toolCwd,
        resolveBinding: () => 'env-p',
      });
    const envPDir = path.join(BOX_WS, '.branch', 'env-p');
    const envPWorktree = path.join(envPDir, 'pi-agent-studio');
    const envPTaskDir = path.join(envPDir, 'tasks', 't1');
    fs.mkdirSync(envPWorktree, { recursive: true });
    const boundPresentText = await boundToolFor(envPWorktree)
      .execute('bound-present', { command: 'echo bound' }, undefined)
      .then((r) => String(r?.content?.find((b) => b?.type === 'text')?.text ?? ''))
      .catch((e) => `REJECTED: ${e.message}`);
    report(
      'a bound env with its primary worktree keeps the plain worktree marker',
      boundPresentText.split('\n')[0] === `[sf-dev-env-p] ${envPWorktree}` &&
        boundPresentText.includes('box-output'),
      boundPresentText.slice(0, 160),
    );
    const wsQ = path.join(TMP, 'ws-q');
    for (const d of [
      'pi-agent-studio/.git',
      'StudioFramework/.git',
      'quant-studio/.git',
      'references/enhancement-proposals/.git',
      '.branch/env-q/quant-studio',
      '.branch/env-w/enhancement-proposals',
    ]) {
      fs.mkdirSync(path.join(wsQ, d), { recursive: true });
    }
    for (const env of ['env-q', 'env-w']) {
      fs.symlinkSync(path.join(wsQ, 'StudioFramework'), path.join(wsQ, '.branch', env, 'StudioFramework'));
    }
    setEnvWorkspaceRoot(wsQ);
    report(
      'primaryWorktreeFor never resolves the UI framework sibling link env.mjs add makes beside the worktrees — a qs-only or wep-only env binds to its own worktree, not the link (existsSync follows links; StudioFramework sorts first)',
      wsRootMod.primaryWorktreeFor('env-q') === path.join(wsQ, '.branch', 'env-q', 'quant-studio') &&
        wsRootMod.primaryWorktreeFor('env-w') ===
          path.join(wsQ, '.branch', 'env-w', 'enhancement-proposals') &&
        fs.lstatSync(path.join(wsQ, '.branch', 'env-q', 'StudioFramework')).isSymbolicLink(),
      JSON.stringify([wsRootMod.primaryWorktreeFor('env-q'), wsRootMod.primaryWorktreeFor('env-w')]),
    );
    setEnvWorkspaceRoot(BOX_WS);
    fs.rmSync(wsQ, { recursive: true, force: true });
    fs.rmSync(envPWorktree, { recursive: true, force: true });
    const argvBeforeBound = dockerArgvLines().length;
    const boundMissingError = await boundToolFor(path.join(TMP, 'elsewhere'))
      .execute('bound-missing', { command: 'echo nope' }, undefined)
      .then(() => 'resolved')
      .catch((e) => e.message);
    report(
      'a bound env whose worktree vanished fails loud naming the env, the branch dir and the env.mjs add remedy when the cwd is outside the branch',
      String(boundMissingError).includes("the bound env 'env-p'") &&
        String(boundMissingError).includes(envPDir) &&
        String(boundMissingError).includes('env.mjs add'),
      String(boundMissingError).slice(0, 200),
    );
    report(
      'the vanished-worktree refusal throws before any docker call',
      dockerArgvLines().length === argvBeforeBound,
      JSON.stringify(dockerArgvLines().slice(argvBeforeBound)),
    );
    fs.mkdirSync(envPTaskDir, { recursive: true });
    const boundFallbackText = await boundToolFor(envPTaskDir)
      .execute('bound-fallback', { command: 'echo fallback' }, undefined)
      .then((r) => String(r?.content?.find((b) => b?.type === 'text')?.text ?? ''))
      .catch((e) => `REJECTED: ${e.message}`);
    report(
      'a bound env whose worktree vanished proceeds at the caller cwd inside the branch with the note in the marker',
      boundFallbackText.startsWith(
        `[sf-dev-env-p] ${envPTaskDir} (no primary worktree for env-p — the caller's cwd)`,
      ) && boundFallbackText.includes('box-output'),
      boundFallbackText.slice(0, 200),
    );
    report(
      'the fallback exec ran in the container at the caller cwd',
      dockerArgvLines().some(
        (l) => l.includes(` -w ${envPTaskDir} `) && l.includes('sf-dev-env-p bash -lc echo fallback'),
      ),
      JSON.stringify(
        dockerArgvLines()
          .filter((l) => l.includes('sf-dev-env-p'))
          .slice(-3),
      ),
    );
    const freshHost = stub.createBashTool(BOX_WS, {
      operations: { exec: async () => ({ exitCode: 0 }) },
    });
    report(
      'a plain bash built after the container bash keeps the shared schema untouched: the default-timeout description never leaks into the host bash',
      freshHost.parameters.properties.timeout.description ===
        'Timeout in seconds (optional, no default timeout)',
      freshHost.parameters.properties.timeout.description,
    );
  } finally {
    setDockerPresenceResolver(null);
    setDockerMode(null);
    process.env.PATH = prevPath;
    fs.rmSync(boxDir, { recursive: true, force: true });
  }
}

(async () => {
  try {
    console.log('check:subagents');
    const { setDockerPresenceResolver } = await import(
      pathToFileURL(path.join(NEST, 'container-bash.mjs')).href
    );
    setDockerPresenceResolver(() => true);
    await engineTests();
    await compatTests();
    await managerTests();
    await containerBashTests();
    await cliGcTests();
    await httpTests();
  } catch (err) {
    failed = true;
    console.error(err);
  }
  let teardownError = null;
  for (const root of TMP_ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (err) {
      teardownError = err;
    }
  }
  const leftovers = TMP_ROOTS.filter((root) => fs.existsSync(root));
  report(
    'the suite leaves no fixture directory behind under the OS temp dir',
    teardownError === null && leftovers.length === 0,
    JSON.stringify({ roots: TMP_ROOTS, leftovers, error: teardownError?.message ?? null }),
  );
  if (failed) console.log('check:subagents FAILED');
  else if (skipped > 0) console.log(`check:subagents OK (${skipped} skipped)`);
  else console.log('check:subagents OK');
  process.exit(failed ? 1 : 0);
})();
