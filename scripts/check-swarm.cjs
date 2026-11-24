// check:swarm — swarm tool contract: spawn/stop/send lifecycle, background queue wakes,
// ttl/turn-timeout/budget/heartbeat, governor caps, model/thinking/timeout contract.
const assert = require('node:assert');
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-'));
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

async function waitUntil(fn, timeoutMs = 6000, everyMs = 20) {
  const start = Date.now();
  for (;;) {
    if (fn()) return true;
    if (Date.now() - start > timeoutMs) return false;
    await delay(everyMs);
  }
}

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

const releaseFile = path.join(STUB_STATE_DIR, 'release');
const clearRelease = () => {
  try {
    fs.rmSync(releaseFile);
  } catch {}
};

function childResult(parent, id) {
  const f = path.join(SESSIONS_ROOT, '_subagents', parent, id, 'result.json');
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
}

function parentStub() {
  return {
    model: { id: 'stub-pro', provider: 'stub', reasoning: true },
    thinkingLevel: 'off',
    modelRuntime: {
      getAvailableSnapshot: () => [
        { id: 'stub-pro', provider: 'stub', reasoning: true, thinkingLevelMap: { off: 'off', low: 'low' } },
        { id: 'stub-mini', provider: 'stub', reasoning: false, thinkingLevelMap: { off: 'off' } },
        {
          id: 'stub-flash',
          provider: 'stub',
          reasoning: true,
          thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high' },
        },
      ],
      getAvailable: async () => [],
    },
    sessionManager: { getCwd: () => TMP },
  };
}

async function toolTests() {
  console.log('swarm manager (stub sdk)');
  const { createSwarmManager } = await import(pathToFileURL(path.join(NEST, 'swarm.mjs')).href);
  const parentId = path.join(SESSIONS_ROOT, '--tmp--', 'parent-1.jsonl');
  const parentSession = parentStub();
  const wakes = [];
  const manager = createSwarmManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    deliver: async (agentId, message) => {
      wakes.push({ agentId, message });
    },
    limits: { globalMax: 4, providerMax: 4, modelMax: 4, writePerCwd: 1 },
    config: { debounceMs: 80, heartbeatMs: 60_000, ttlMs: 0 },
  });
  const [swarmTool] = manager.toolsFor(parentId);
  report('tool registered as swarm', swarmTool?.name === 'swarm');
  report(
    'description promises wakes',
    /re-prompted \("woken"\)/.test(swarmTool.description) && /never wait or poll/.test(swarmTool.description),
  );
  report(
    'guidelines forbid polling',
    swarmTool.promptGuidelines.some((g) => /do not wait, do not poll/.test(g)),
  );
  report(
    'guidelines route friction to forum topic tool:swarm',
    swarmTool.promptGuidelines.some((g) => /forum skill/.test(g) && /tool:swarm/.test(g)),
  );

  appendChildRule({ match: 'hold the line', behavior: 'hang' });
  appendChildRule({ match: 'phase two', reply: 'second turn result' });
  clearRelease();
  const spawnRes = await swarmTool.execute('c1', {
    op: 'spawn',
    agents: [
      { prompt: 'hold the line', label: 'holder' },
      { prompt: 'quick check', label: 'quick' },
    ],
  });
  const spawnText = spawnRes.content[0].text;
  report('spawn returns immediately with handles', /launched 2 background agent/.test(spawnText));
  report('ids are short counters', /bg1 holder/.test(spawnText) && /bg2 quick/.test(spawnText));

  const ok = await waitUntil(() => wakes.length >= 1);
  report('first settle wakes the parent', ok, JSON.stringify(wakes.map((w) => w.message.slice(0, 60))));
  const firstWake = wakes[0]?.message ?? '';
  report(
    'wake carries the finished result while the other still runs',
    firstWake.includes('stub sub-agent result: quick check') && /running: bg1/.test(firstWake),
    firstWake.replace(/\n/g, ' | ').slice(0, 200),
  );
  report('wake ends with the action contract', /summarize to the user/.test(firstWake));

  const statusAfterWake = await swarmTool.execute('c2', { op: 'status' });
  const statusText = statusAfterWake.content[0].text;
  report(
    'status shows holder running, quick idle',
    /bg1 holder\s+running/.test(statusText) && /bg2 quick\s+idle/.test(statusText),
    statusText.replace(/\n/g, ' | '),
  );
  report('status does not repeat the delivered result', !/bg2 quick result:/.test(statusText));

  const sendRes = await swarmTool.execute('c3', {
    op: 'send',
    agentId: 'bg2',
    message: 'phase two follow-up',
  });
  report(
    'send to idle starts a turn',
    /bg2 quick: turn started \(turn 2\)/.test(sendRes.content[0].text),
    sendRes.content[0].text,
  );
  const twoTurns = await waitUntil(() => (childResult('parent-1', 'bg2')?.turns?.length ?? 0) >= 2);
  report('second turn recorded in result.json', twoTurns);
  report(
    'turn 2 reuses the same child transcript',
    (() => {
      const ps = childPrompts().filter(
        (p) => p.message === 'quick check' || p.message === 'phase two follow-up',
      );
      return ps.length === 2 && ps[0].file === ps[1].file;
    })(),
  );
  const turn2 = childResult('parent-1', 'bg2')?.turns?.[1];
  report('turn 2 result captured', turn2?.result === 'second turn result', JSON.stringify(turn2));

  const sendRunning = await swarmTool.execute('c4', {
    op: 'send',
    agentId: 'bg1',
    message: 'after hold follow-up',
  });
  report(
    'send to running queues behind the turn',
    /follow-up queued behind/.test(sendRunning.content[0].text),
    sendRunning.content[0].text,
  );
  fs.writeFileSync(releaseFile, '');
  const holderDone = await waitUntil(() => (childResult('parent-1', 'bg1')?.turns?.length ?? 0) >= 2);
  report('mailbox delivered as turn 2 after turn 1 settled', holderDone);
  const holderTurns = childResult('parent-1', 'bg1')?.turns ?? [];
  report(
    'queued follow-up reached the same child',
    holderTurns.some((t) => /after hold follow-up/.test(t.prompt)),
    JSON.stringify(holderTurns.map((t) => t.prompt)),
  );
  clearRelease();

  const stopRes = await swarmTool.execute('c5', { op: 'stop', agentIds: ['bg1'], reason: 'done with it' });
  report('stop of idle agent confirms', /stopped 1/.test(stopRes.content[0].text), stopRes.content[0].text);
  report('stopped agent is terminal on disk', childResult('parent-1', 'bg1')?.status === 'stopped');
  await assert.rejects(
    () => swarmTool.execute('c6', { op: 'send', agentId: 'bg1', message: 'zombie?' }),
    /is stopped - spawn a replacement/,
  );
  report('send to stopped agent rejected', true);
  const reStop = await swarmTool.execute('c7', { op: 'stop', agentIds: ['bg1'] });
  report(
    're-stop reports already ended',
    /already stopped/.test(reStop.content[0].text),
    reStop.content[0].text,
  );

  console.log('spawn validation and caps');
  await assert.rejects(
    () => swarmTool.execute('c8', { op: 'spawn', agents: [{ prompt: 'bad model probe', model: 'no-such' }] }),
    /must be provider-qualified 'provider\/model'/,
  );
  report('bare model id rejected with qualified-form guidance', true);
  await assert.rejects(
    () => swarmTool.execute('c8b', { op: 'spawn', agents: [{ prompt: 'x', model: 'stub/no-such' }] }),
    /unknown model 'stub\/no-such'/,
  );
  report('unknown qualified model rejected inline', true);
  await assert.rejects(
    () => swarmTool.execute('c8c', { op: 'spawn', agents: [{ prompt: 'x', model: 'stub/stub-mini' }] }),
    /thinking is required when overriding the model/,
  );
  report('model override without thinking rejected inline', true);
  await assert.rejects(
    () => swarmTool.execute('c9', { op: 'spawn', agents: [{ prompt: 'x', mode: 'banana' }] }),
    /invalid mode 'banana'/,
  );
  report('invalid mode rejected', true);
  await assert.rejects(
    () =>
      swarmTool.execute('c10', {
        op: 'spawn',
        agents: [{ prompt: 'y', model: 'stub/stub-mini', thinking: 'low' }],
      }),
    /unsupported thinking level 'low'/,
  );
  report('unsupported thinking rejected', true);
  {
    await swarmTool.execute('c10c', {
      op: 'spawn',
      agents: [{ prompt: 'flash floor probe', label: 'flasher', model: 'stub/stub-flash', thinking: 'off' }],
    });
    await delay(150);
    const row = manager.statusOf(parentId).find((a) => a.label === 'flasher');
    report(
      'off maps to the model floor on restricted ladders (swarm)',
      !!row && row.status !== 'failed' && !(row.error ?? '').includes('unsupported thinking'),
      JSON.stringify(row ?? null),
    );
  }
  await assert.rejects(
    () =>
      swarmTool.execute('c11', { op: 'spawn', agents: Array.from({ length: 9 }, () => ({ prompt: 'z' })) }),
    /at most 8/,
  );
  report('spawn batch cap enforced', true);
  await assert.rejects(() => swarmTool.execute('c12', { op: 'wat' }), /unknown swarm op/);
  report('unknown op rejected', true);

  const capParent = path.join(SESSIONS_ROOT, '--tmp--', 'parent-cap.jsonl');
  const capWakes = [];
  const capManager = createSwarmManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === capParent ? parentSession : null),
    deliver: async (id, message) => capWakes.push({ id, message }),
    config: { maxAgents: 2, debounceMs: 50, heartbeatMs: 60_000, ttlMs: 0 },
  });
  const [capTool] = capManager.toolsFor(capParent);
  clearRelease();
  await capTool.execute('c13', {
    op: 'spawn',
    agents: [
      { prompt: 'hold the line cap-a', label: 'cap-a' },
      { prompt: 'hold the line cap-b', label: 'cap-b' },
    ],
  });
  await assert.rejects(
    () => capTool.execute('c14', { op: 'spawn', agents: [{ prompt: 'overflow' }] }),
    /swarm is full/,
  );
  report('live-agent cap enforced', true);
  await capTool.execute('c15', { op: 'stop', all: true });
  const capStopped = await waitUntil(() => {
    const a = childResult('parent-cap', 'bg1');
    const b = childResult('parent-cap', 'bg2');
    return a?.status === 'stopped' && b?.status === 'stopped';
  });
  report('stop all retires every live agent', capStopped);

  console.log('write lane and gc integration');
  clearRelease();
  const [wlTool] = manager.toolsFor(parentId);
  await wlTool.execute('c16', {
    op: 'spawn',
    agents: [
      { prompt: 'hold the line writer-a', label: 'writer-a', mode: 'write' },
      { prompt: 'hold the line writer-b', label: 'writer-b', mode: 'write' },
    ],
  });
  const laneOk = await waitUntil(() => {
    const rows = manager.statusOf(parentId).filter((a) => a.label.startsWith('writer-'));
    return (
      rows.length === 2 && rows.some((a) => a.status === 'running') && rows.some((a) => a.status === 'queued')
    );
  });
  report(
    'one writer per cwd lane',
    laneOk,
    JSON.stringify(manager.statusOf(parentId).map((a) => [a.label, a.status])),
  );
  const writerRows = manager.liveRows(parentId).filter((r) => r.label.startsWith('writer-'));
  report(
    'liveRows exposes kind swarm',
    writerRows.length === 2 && writerRows.every((r) => r.kind === 'swarm'),
    JSON.stringify(writerRows.map((r) => [r.id, r.label, r.status])),
  );
  await wlTool.execute('c17', {
    op: 'stop',
    agentIds: manager
      .statusOf(parentId)
      .filter((a) => a.label.startsWith('writer-'))
      .map((a) => a.id),
  });
  const { createSubagentManager } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const subManager = createSubagentManager({ sessionsRoot: SESSIONS_ROOT, getSession: () => null });
  await wlTool.execute('c17b', {
    op: 'spawn',
    agents: [{ prompt: 'hold the line gc-guard', label: 'gc-guard' }],
  });
  const guardUp = await waitUntil(() =>
    manager.liveRows(parentId).some((r) => r.label === 'gc-guard' && r.status === 'running'),
  );
  report('gc guard agent running', guardUp);
  const guardId = manager.liveRows(parentId).find((r) => r.label === 'gc-guard')?.id;
  const gc = subManager.gc({ all: true, isLive: (id) => manager.isLiveId(id) });
  const gcIds = gc.removed.map((r) => r.id);
  report(
    'gc spares live swarm agents',
    !!guardId && !gcIds.includes(guardId) && gcIds.length > 0,
    `guard=${guardId} removed=${JSON.stringify(gcIds)}`,
  );
  report(
    'liveRows respects the session filter',
    manager.liveRows(parentId).every((r) => r.parent === 'parent-1'),
  );
  const stopAll = await wlTool.execute('c18', { op: 'stop', all: true });
  report('stop all drains readable state', /stopped \d/.test(stopAll.content[0].text));
  const drainedLive = await waitUntil(() => manager.liveRows().length === 0);
  report('liveRows empty after stop all', drainedLive, JSON.stringify(manager.liveRows()));

  console.log('ttl, turn timeout, budget, heartbeat');
  const ttlParent = path.join(SESSIONS_ROOT, '--tmp--', 'parent-ttl.jsonl');
  const ttlWakes = [];
  const ttlManager = createSwarmManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === ttlParent ? parentSession : null),
    deliver: async (id, message) => ttlWakes.push({ id, message }),
    config: { ttlMs: 350, heartbeatMs: 100, debounceMs: 40 },
  });
  const [ttlTool] = ttlManager.toolsFor(ttlParent);
  await ttlTool.execute('c19', { op: 'spawn', agents: [{ prompt: 'ttl probe', label: 'shortlived' }] });
  const ttlStopped = await waitUntil(() =>
    ttlManager.statusOf(ttlParent).some((a) => a.status === 'stopped'),
  );
  report('ttl retires the agent', ttlStopped);
  report(
    'ttl error recorded',
    ttlManager.statusOf(ttlParent).some((a) => /lifetime ttl/.test(a.error ?? '')),
  );
  const ttlWake = await waitUntil(() => ttlWakes.some((w) => /lifetime ttl/.test(w.message)));
  report('ttl retirement wakes the parent', ttlWake);

  const ttoParent = path.join(SESSIONS_ROOT, '--tmp--', 'parent-tto.jsonl');
  const ttoWakes = [];
  const ttoManager = createSwarmManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === ttoParent ? parentSession : null),
    deliver: async (id, message) => ttoWakes.push({ id, message }),
    config: { turnTimeoutMs: 150, debounceMs: 40, heartbeatMs: 60_000, ttlMs: 0 },
  });
  const [ttoTool] = ttoManager.toolsFor(ttoParent);
  clearRelease();
  await ttoTool.execute('c20', { op: 'spawn', agents: [{ prompt: 'hold the line tto', label: 'slowpoke' }] });
  const timedOut = await waitUntil(() =>
    ttoManager.statusOf(ttoParent).some((a) => a.status === 'timed-out'),
  );
  report('turn timeout marks the agent timed-out', timedOut);
  const ttoWake = await waitUntil(() => ttoWakes.some((w) => /timed out/.test(w.message)));
  report(
    'turn timeout wakes the parent',
    ttoWake,
    JSON.stringify(ttoWakes.map((w) => w.message.slice(0, 50))),
  );

  const budgetParent = path.join(SESSIONS_ROOT, '--tmp--', 'parent-budget.jsonl');
  const budgetWakes = [];
  const budgetManager = createSwarmManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === budgetParent ? parentSession : null),
    deliver: async (id, message) => budgetWakes.push({ id, message }),
    config: { wakeBudget: 1, debounceMs: 40, heartbeatMs: 60_000, ttlMs: 0 },
  });
  const [budgetTool] = budgetManager.toolsFor(budgetParent);
  await budgetTool.execute('c21', { op: 'spawn', agents: [{ prompt: 'alpha quick', label: 'alpha' }] });
  await waitUntil(() => budgetWakes.length >= 1);
  await budgetTool.execute('c22', { op: 'spawn', agents: [{ prompt: 'beta quick', label: 'beta' }] });
  await waitUntil(() =>
    budgetManager.statusOf(budgetParent).some((a) => a.label === 'beta' && a.status === 'idle'),
  );
  await delay(150);
  report('wake budget stops further wakes', budgetWakes.length === 1, String(budgetWakes.length));
  const budgetStatus = await budgetTool.execute('c23', { op: 'status' });
  report(
    'status still delivers results after budget exhausted',
    /bg2 beta result:/.test(budgetStatus.content[0].text),
    budgetStatus.content[0].text.replace(/\n/g, ' | '),
  );

  const hbParent = path.join(SESSIONS_ROOT, '--tmp--', 'parent-hb.jsonl');
  const hbWakes = [];
  const hbManager = createSwarmManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === hbParent ? parentSession : null),
    deliver: async (id, message) => hbWakes.push({ id, message }),
    config: { heartbeatMs: 200, debounceMs: 40, ttlMs: 0 },
  });
  const [hbTool] = hbManager.toolsFor(hbParent);
  clearRelease();
  await hbTool.execute('c24', {
    op: 'spawn',
    agents: [{ prompt: 'hold the line hb', label: 'heartbeat-holder' }],
  });
  const hbOk = await waitUntil(
    () => hbWakes.some((w) => w.message.includes('[swarm] heartbeat') && /stuck/.test(w.message)),
    4000,
  );
  report(
    'heartbeat wakes with stuck detection',
    hbOk,
    JSON.stringify(hbWakes.map((w) => w.message.slice(0, 80))),
  );
  await hbTool.execute('c25', { op: 'stop', all: true });

  console.log('child creation failure');
  const boomRoot = path.join(TMP, 'not-a-dir');
  fs.writeFileSync(boomRoot, 'x');
  const boomWakes = [];
  const boomManager = createSwarmManager({
    sessionsRoot: boomRoot,
    getSession: () => parentSession,
    deliver: async (id, message) => boomWakes.push({ id, message }),
    config: { debounceMs: 40, heartbeatMs: 60_000, ttlMs: 0 },
  });
  const [boomTool] = boomManager.toolsFor(path.join(SESSIONS_ROOT, '--tmp--', 'boom.jsonl'));
  await boomTool.execute('c27', { op: 'spawn', agents: [{ prompt: 'boom probe', label: 'boom' }] });
  const boomFailed = await waitUntil(() =>
    boomManager
      .statusOf(path.join(SESSIONS_ROOT, '--tmp--', 'boom.jsonl'))
      .some((a) => a.status === 'failed'),
  );
  report('child creation failure fails the agent (never stuck running)', boomFailed);
  const boomWake = await waitUntil(() => boomWakes.some((w) => /failed/.test(w.message)));
  report('failure wakes the parent', boomWake);
  boomManager.dispose();

  console.log('retire, sweep, boot wakes');
  const retireParent = path.join(SESSIONS_ROOT, '--tmp--', 'parent-retire.jsonl');
  const retireWakes = [];
  const retireManager = createSwarmManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === retireParent ? parentSession : null),
    deliver: async (id, message) => retireWakes.push({ id, message }),
    config: { debounceMs: 40, heartbeatMs: 60_000, ttlMs: 0 },
  });
  const [retireTool] = retireManager.toolsFor(retireParent);
  clearRelease();
  await retireTool.execute('c26', {
    op: 'spawn',
    agents: [{ prompt: 'hold the line retire', label: 'ret-me' }],
  });
  const n = retireManager.retireForParent(retireParent, 'parent session closed');
  report(
    'retire stops live agents without waking',
    n === 1 && retireWakes.length === 0,
    `${n}/${retireWakes.length}`,
  );
  const retiredOnDisk = await waitUntil(() => childResult('parent-retire', 'bg1')?.status === 'stopped');
  report('retired agent terminal on disk', retiredOnDisk);

  const sweepWakes = [];
  const sweepRoot = path.join(TMP, 'sessions-sweep');
  const sweepManager = createSwarmManager({
    sessionsRoot: sweepRoot,
    getSession: () => null,
    deliver: async (id, message) => sweepWakes.push({ id, message }),
  });
  const sweepParentId = path.join(SESSIONS_ROOT, '--tmp--', 'swept.jsonl');
  for (const [id, status, label] of [
    ['bg1', 'running', 'swept-a'],
    ['bg2', 'idle', 'swept-b'],
  ]) {
    const dir = path.join(sweepRoot, '_subagents', 'swept', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), '{}\n');
    fs.writeFileSync(
      path.join(dir, 'result.json'),
      `${JSON.stringify({ id, parent: sweepParentId, label, kind: 'swarm', status, prompt: 'p', turns: [] })}\n`,
    );
  }
  const plainDir = path.join(sweepRoot, '_subagents', 'swept', 'child-9');
  fs.mkdirSync(plainDir, { recursive: true });
  fs.writeFileSync(
    path.join(plainDir, 'result.json'),
    `${JSON.stringify({ id: 'child-9', label: 'plain', kind: 'subagent', status: 'running', prompt: 'p' })}\n`,
  );
  const swept = sweepManager.sweepInterrupted();
  report('sweep marks live swarm agents interrupted', swept.count === 2, JSON.stringify(swept));
  report(
    'sweep leaves non-swarm rows alone',
    JSON.parse(fs.readFileSync(path.join(plainDir, 'result.json'), 'utf8')).status === 'running',
  );
  const sweptRow = JSON.parse(
    fs.readFileSync(path.join(sweepRoot, '_subagents', 'swept', 'bg1', 'result.json'), 'utf8'),
  );
  report('interrupted status written', sweptRow.status === 'interrupted');
  await sweepManager.flushBootWakes();
  report(
    'one boot wake per parent summarizing the swarm',
    sweepWakes.length === 1 &&
      sweepWakes[0].message.includes('swept-a') &&
      sweepWakes[0].message.includes('swept-b'),
    JSON.stringify(sweepWakes.map((w) => w.message.slice(0, 80))),
  );
  const reswept = sweepManager.sweepInterrupted();
  report('second sweep is a no-op', reswept.count === 0);
  manager.dispose();
  capManager.dispose();
  ttlManager.dispose();
  ttoManager.dispose();
  budgetManager.dispose();
  hbManager.dispose();
  retireManager.dispose();
  sweepManager.dispose();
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
    report('backend healthy with swarm wired', up);
    if (!up) return;
    const dir = path.join(SESSIONS_ROOT, '_subagents', 'httpswept', 'bg1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), '{}\n');
    fs.writeFileSync(
      path.join(dir, 'result.json'),
      `${JSON.stringify({
        id: 'bg1',
        parent: 'httpswept.jsonl',
        label: 'http-swarm-row',
        kind: 'swarm',
        status: 'completed',
        prompt: 'p',
        result: 'done',
        turns: [],
        startedAt: Date.now(),
        finishedAt: Date.now(),
      })}\n`,
    );
    const runs = await getJson(port, '/api/subagents');
    report(
      'GET /api/subagents lists swarm rows from disk',
      runs?.runs?.some((r) => r.id === 'bg1' && r.label === 'http-swarm-row'),
      JSON.stringify(runs?.runs?.map((r) => r.label)),
    );
    const filtered = await getJson(
      port,
      `/api/subagents?session=${encodeURIComponent(path.join(SESSIONS_ROOT, '--tmp--', 'nothing.jsonl'))}`,
    );
    report(
      'session filter still filters',
      filtered?.runs?.every((r) => r.id !== 'bg1'),
    );
    const wiped = await postJson(port, '/api/subagents/gc', { all: true });
    report(
      'gc removes ended swarm rows via http',
      wiped.status === 200 && wiped.json.removed.some((r) => r.id === 'bg1'),
    );
  } finally {
    child.kill('SIGTERM');
    await delay(300);
    if (!child.killed) child.kill('SIGKILL');
  }
}

(async () => {
  console.log('check:swarm');
  await toolTests();
  await httpTests();
  console.log(failed ? 'check:swarm FAILED' : 'check:swarm OK');
  process.exit(failed ? 1 : 0);
})();
