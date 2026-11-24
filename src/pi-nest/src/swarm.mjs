import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SlotGovernor } from './governor.mjs';
import { sdk, supportedThinkingLevels, typebox } from './sdk-bridge.mjs';
import {
  CHILD_TIMEOUT_MS,
  CHILD_TOOLS,
  CHILD_TOOLS_WRITE,
  CHILD_WRITE_TIMEOUT_MS,
  createAnswerCollector,
  modelKeyOf,
  parentFolderId,
  REPAIR_PROMPT,
  resolveModel,
  SUBAGENT_CONTRACT,
  SUBAGENT_CONTRACT_WRITE,
  SUBAGENTS_DIRNAME,
  truncate,
} from './subagents.mjs';
import { THINKING_LEVELS } from './workflow-engine.mjs';

const CHILD_MODES = ['read', 'write'];
const LIVE_STATUSES = new Set(['queued', 'running', 'idle']);
const SPAWN_BATCH_MAX = 8;
const WAKE_RESULT_CHARS = 1500;
const STATUS_RESULT_CHARS = 1500;
const TURNS_KEPT = 20;
const RESULT_PREVIEW_CHARS = 400;
const PROMPT_PREVIEW_CHARS = 120;
const SWARM_DEFAULTS = {
  maxAgents: Number(process.env.PI_STUDIO_SWARM_MAX_AGENTS ?? 8),
  debounceMs: Number(process.env.PI_STUDIO_SWARM_WAKE_DEBOUNCE_MS ?? 5000),
  heartbeatMs: Number(process.env.PI_STUDIO_SWARM_HEARTBEAT_MS ?? 300_000),
  ttlMs: Number(process.env.PI_STUDIO_SWARM_TTL_MS ?? 3_600_000),
  wakeBudget: Number(process.env.PI_STUDIO_SWARM_WAKE_BUDGET ?? 50),
  turnTimeoutMs: CHILD_TIMEOUT_MS,
  writeTurnTimeoutMs: CHILD_WRITE_TIMEOUT_MS,
};

function nowLabel() {
  return new Date().toISOString();
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function durationLabel(ms) {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  return `${Math.round(ms / 60_000)}m`;
}

export function createSwarmManager({
  sessionsRoot,
  getSession = () => null,
  governor = null,
  deliver = async () => {},
  limits = {},
  config = {},
} = {}) {
  const slots = governor ?? new SlotGovernor(limits);
  const cfg = { ...SWARM_DEFAULTS };
  for (const key of Object.keys(SWARM_DEFAULTS)) {
    if (config[key] !== undefined) cfg[key] = num(config[key], SWARM_DEFAULTS[key]);
  }
  const parents = new Map();
  const bootWakes = new Map();
  let heartbeatTimer = null;

  function stateFor(parentId) {
    let st = parents.get(parentId);
    if (!st) {
      st = {
        parent: parentId,
        agents: new Map(),
        counter: 0,
        counterSeeded: false,
        wakeCount: 0,
        lastWakeAt: 0,
        pending: new Map(),
        wakeTimer: null,
        deliverBroken: false,
        budgetNoted: false,
      };
      parents.set(parentId, st);
    }
    return st;
  }

  function seedCounter(st) {
    if (st.counterSeeded) return;
    st.counterSeeded = true;
    const dir = path.join(sessionsRoot, SUBAGENTS_DIRNAME, parentFolderId(st.parent));
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const m = /^bg(\d+)$/.exec(name);
      if (m) st.counter = Math.max(st.counter, Number(m[1]));
    }
  }

  function agentDir(agent) {
    return path.join(sessionsRoot, SUBAGENTS_DIRNAME, parentFolderId(agent.parent), agent.id);
  }

  function resultPathFor(agent) {
    return path.join(agentDir(agent), 'result.json');
  }

  function resolveRunCwd(agent, parentSession) {
    const parent = parentSession ?? getSession(agent.parent);
    return agent.cwd ?? parent?.sessionManager?.getCwd() ?? process.cwd();
  }

  function writeResultFile(agent) {
    try {
      const dir = agentDir(agent);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'result.json'),
        `${JSON.stringify(
          {
            id: agent.id,
            parent: agent.parent,
            label: agent.label,
            kind: 'swarm',
            role: agent.role ?? null,
            status: agent.status,
            prompt: agent.prompt,
            result: agent.result ?? '',
            error: agent.error ?? '',
            model: agent.model ?? null,
            thinking: agent.thinking ?? null,
            cwd: agent.cwd ?? null,
            mode: agent.mode ?? 'read',
            branch: agent.branch ?? null,
            turns: agent.turns,
            createdAt: agent.createdAt ?? null,
            startedAt: agent.startedAt ?? null,
            finishedAt: agent.finishedAt ?? null,
            updatedAt: nowLabel(),
          },
          null,
          2,
        )}\n`,
      );
    } catch (e) {
      console.error(`[swarm] result write failed (${agent.id}):`, e?.message ?? e);
    }
  }

  function createChildSession(agent, parentSession, model, thinkingLevel) {
    const parent = parentSession ?? getSession(agent.parent);
    const cwd = resolveRunCwd(agent, parent);
    const dir = agentDir(agent);
    mkdirSync(dir, { recursive: true });
    const sm = new sdk.SessionManager(cwd, dir, path.join(dir, 'transcript.jsonl'), true);
    const loader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir: sdk.getAgentDir(),
      appendSystemPromptOverride: (base) => [
        ...base,
        [agent.mode === 'write' ? SUBAGENT_CONTRACT_WRITE : SUBAGENT_CONTRACT, agent.role]
          .filter(Boolean)
          .join(' '),
      ],
    });
    return sdk.createAgentSession({
      cwd,
      sessionManager: sm,
      resourceLoader: loader,
      modelRuntime: parent?.modelRuntime,
      model: model ?? parent?.model ?? undefined,
      thinkingLevel: thinkingLevel ?? undefined,
      tools: agent.mode === 'write' ? CHILD_TOOLS_WRITE : CHILD_TOOLS,
      customTools: [],
    });
  }

  function subscribeChild(agent, session) {
    session.subscribe((ev) => {
      agent.lastEventAt = Date.now();
      if (ev.type === 'message_end') agent.collector?.push(ev.message);
    });
  }

  function finalize(agent, status, error = '') {
    agent.status = status;
    agent.error = error;
    agent.finishedAt = Date.now();
    if (agent.child) {
      try {
        agent.child.session.dispose();
      } catch {}
      agent.child = null;
    }
    writeResultFile(agent);
  }

  function noteSettle(agent, note) {
    const st = stateFor(agent.parent);
    st.pending.set(agent.id, note);
    scheduleWake(st);
  }

  function scheduleWake(st) {
    if (st.wakeTimer) return;
    st.wakeTimer = setTimeout(
      () => {
        st.wakeTimer = null;
        composeWake(st);
      },
      Math.max(0, cfg.debounceMs),
    );
    st.wakeTimer.unref?.();
  }

  function rosterLine(st) {
    const parts = [];
    const running = [];
    const idle = [];
    for (const a of st.agents.values()) {
      if (a.status === 'running' || a.status === 'queued') running.push(a.id);
      else if (a.status === 'idle') idle.push(a.id);
    }
    if (running.length) parts.push(`running: ${running.join(', ')}`);
    if (idle.length) parts.push(`idle: ${idle.join(', ')}`);
    return parts.join(' · ') || 'no live agents';
  }

  function composeWake(st) {
    const updates = [...st.pending.entries()];
    st.pending.clear();
    if (updates.length === 0) return;
    if (st.deliverBroken) return;
    if (st.wakeCount >= cfg.wakeBudget) {
      if (!st.budgetNoted) {
        st.budgetNoted = true;
        console.error(
          `[swarm] wake budget exhausted for ${parentFolderId(st.parent)} - results stay on disk`,
        );
      }
      return;
    }
    const done = [];
    const failed = [];
    const lines = [];
    for (const [id, note] of updates) {
      const a = st.agents.get(id);
      if (!a) continue;
      if (a.status === 'idle') done.push(id);
      else failed.push(id);
      let head = `--- ${id} ${a.label}: ${note}`;
      if (a.resultFresh && a.result) {
        const file = resultPathFor(a);
        head += `\n${truncate(a.result, WAKE_RESULT_CHARS, existsSync(file) ? file : '')}`;
        a.resultFresh = false;
      } else if (a.error) {
        head += `: ${a.error}`;
      }
      lines.push(head);
    }
    const counts = [
      done.length ? `${done.length} finished` : '',
      failed.length ? `${failed.length} failed or stopped` : '',
    ]
      .filter(Boolean)
      .join(', ');
    const message = [
      `[swarm] ${counts}`,
      ...lines,
      rosterLine(st),
      'Act on the results (send follow-ups, spawn more, stop finished agents) or keep waiting; summarize to the user once the swarm is done.',
    ].join('\n');
    st.wakeCount += 1;
    st.lastWakeAt = Date.now();
    Promise.resolve()
      .then(() => deliver(st.parent, message))
      .catch((e) => {
        st.deliverBroken = true;
        console.error(`[swarm] wake delivery failed (${parentFolderId(st.parent)}):`, e?.message ?? e);
      });
  }

  function heartbeat(st, now) {
    if (st.deliverBroken || st.wakeCount >= cfg.wakeBudget) return;
    if (now - st.lastWakeAt < cfg.heartbeatMs) return;
    const parts = [];
    for (const a of st.agents.values()) {
      if (a.status !== 'running' && a.status !== 'queued' && a.status !== 'idle') continue;
      const age = now - (a.createdAt ?? now);
      let bit = `${a.id} ${a.status} ${durationLabel(age)}`;
      if (a.status === 'running' && a.lastEventAt && now - a.lastEventAt > cfg.heartbeatMs) {
        bit += ` (stuck: no events for ${durationLabel(now - a.lastEventAt)})`;
      }
      parts.push(bit);
    }
    if (parts.length === 0) return;
    const message = [
      `[swarm] heartbeat - ${parts.length} live agent(s): ${parts.join(' · ')}`,
      'Results are delivered as they arrive; act only if something looks wrong (stuck, runaway) - otherwise just continue.',
    ].join('\n');
    st.wakeCount += 1;
    st.lastWakeAt = Date.now();
    Promise.resolve()
      .then(() => deliver(st.parent, message))
      .catch((e) => {
        st.deliverBroken = true;
        console.error(`[swarm] heartbeat delivery failed (${parentFolderId(st.parent)}):`, e?.message ?? e);
      });
  }

  async function runTurn(agent, message) {
    try {
      await runTurnInner(agent, message);
    } catch (e) {
      finalize(agent, 'failed', String(e?.message ?? e));
      noteSettle(agent, 'failed');
    }
  }

  async function runTurnInner(agent, message) {
    const parent = getSession(agent.parent);
    const model = resolveModel(parent, agent.model);
    const writeLane = agent.mode === 'write' ? resolveRunCwd(agent, parent) : null;
    const slot = await slots.waitForSlot(modelKeyOf(model), writeLane);
    if (!LIVE_STATUSES.has(agent.status) || agent.stopRequested) {
      slots.release(slot);
      if (agent.status !== 'stopped') {
        finalize(agent, 'stopped', agent.stopReason || 'stopped before the turn started');
        noteSettle(agent, 'stopped before the turn started');
      }
      return;
    }
    agent.slot = slot;
    agent.status = 'running';
    agent.turnStartedAt = Date.now();
    agent.lastEventAt = Date.now();
    agent.timedOut = false;
    if (!agent.startedAt) agent.startedAt = agent.turnStartedAt;
    writeResultFile(agent);
    try {
      if (!agent.child) {
        const handle = await createChildSession(
          agent,
          parent,
          model,
          agent.thinking ?? parent?.thinkingLevel ?? undefined,
        );
        agent.child = handle;
        subscribeChild(agent, handle.session);
      }
      if (agent.stopRequested) {
        finalize(agent, 'stopped', agent.stopReason || 'stopped by the coordinator');
        noteSettle(agent, 'stopped');
        return;
      }
      agent.collector = createAnswerCollector();
      const timeoutMs = agent.mode === 'write' ? cfg.writeTurnTimeoutMs : cfg.turnTimeoutMs;
      let timer = null;
      if (timeoutMs != null && timeoutMs > 0) {
        timer = setTimeout(() => {
          agent.timedOut = true;
          try {
            agent.child?.session?.abort?.()?.catch?.(() => {});
          } catch {}
        }, timeoutMs);
        timer.unref?.();
      }
      let turnError = '';
      try {
        await agent.child.session.prompt(message);
      } catch (e) {
        turnError = String(e?.message ?? e);
      } finally {
        clearTimeout(timer);
      }
      let answer = agent.collector.answer();
      if (!answer && !agent.stopRequested && !agent.timedOut && !turnError) {
        try {
          await agent.child.session.prompt(REPAIR_PROMPT);
          answer = agent.collector.answer();
        } catch {}
      }
      const turnStartedAt = agent.turnStartedAt;
      const turnFinishedAt = Date.now();
      agent.turnSeq = (agent.turnSeq ?? 0) + 1;
      const turn = {
        n: agent.turnSeq,
        prompt: message,
        result: answer,
        status: 'completed',
        error: '',
        startedAt: turnStartedAt,
        finishedAt: turnFinishedAt,
      };
      if (agent.stopRequested) {
        agent.status = 'stopped';
        turn.status = 'stopped';
        agent.error = agent.stopReason || 'stopped by the coordinator';
      } else if (agent.timedOut) {
        agent.status = 'timed-out';
        turn.status = 'timed-out';
        agent.error = `turn exceeded ${durationLabel(timeoutMs)}`;
      } else if (!answer) {
        agent.status = 'failed';
        turn.status = 'failed';
        agent.error = turnError || 'agent produced no final answer';
      } else {
        agent.result = answer;
        agent.resultFresh = true;
        agent.status = 'idle';
      }
      turn.error = agent.error;
      agent.turns.push(turn);
      if (agent.turns.length > TURNS_KEPT) agent.turns = agent.turns.slice(-TURNS_KEPT);
      if (!LIVE_STATUSES.has(agent.status)) {
        finalize(agent, agent.status, agent.error);
      } else {
        writeResultFile(agent);
      }
      noteSettle(
        agent,
        agent.status === 'idle'
          ? `finished turn ${turn.n}`
          : agent.status === 'stopped'
            ? 'stopped'
            : agent.status === 'timed-out'
              ? 'timed out'
              : 'failed',
      );
    } finally {
      slots.release(agent.slot);
      agent.slot = null;
    }
    if (agent.status === 'idle' && agent.mailbox.length > 0) {
      const next = agent.mailbox.join('\n\n');
      agent.mailbox = [];
      agent.status = 'queued';
      writeResultFile(agent);
      void runTurn(agent, next).catch(() => {});
    }
    ensureHeartbeat();
  }

  function spawnAgents(parentId, specs) {
    const parent = getSession(parentId);
    if (!parent) throw new Error('parent session is not live');
    if (!Array.isArray(specs) || specs.length === 0) {
      throw new Error('spawn requires a non-empty agents array');
    }
    if (specs.length > SPAWN_BATCH_MAX) {
      throw new Error(`spawn accepts at most ${SPAWN_BATCH_MAX} agents per call`);
    }
    const st = stateFor(parentId);
    seedCounter(st);
    const live = [...st.agents.values()].filter((a) => LIVE_STATUSES.has(a.status)).length;
    if (live + specs.length > cfg.maxAgents) {
      throw new Error(
        `swarm is full: ${live} live agent(s) plus ${specs.length} requested exceeds the cap of ${cfg.maxAgents}`,
      );
    }
    const created = [];
    for (const spec of specs) {
      const agent = {
        id: `bg${++st.counter}`,
        parent: parentId,
        label: typeof spec.label === 'string' && spec.label.trim() ? spec.label.trim() : '',
        role: spec.role ?? null,
        prompt: spec.prompt,
        model: spec.model ?? null,
        thinking: spec.thinking ?? null,
        cwd: spec.cwd ?? null,
        mode: spec.mode ?? 'read',
        branch: typeof spec.branch === 'string' && spec.branch.trim() ? spec.branch : null,
        status: 'queued',
        error: '',
        result: '',
        resultFresh: false,
        mailbox: [],
        turns: [],
        turnSeq: 0,
        child: null,
        slot: null,
        collector: null,
        createdAt: Date.now(),
        startedAt: null,
        finishedAt: null,
        turnStartedAt: null,
        lastEventAt: null,
        stopRequested: false,
        stopReason: '',
        timedOut: false,
      };
      if (!agent.label) agent.label = agent.id;
      st.agents.set(agent.id, agent);
      const model = resolveModel(parent, agent.model);
      if (!CHILD_MODES.includes(agent.mode)) {
        finalize(agent, 'failed', `invalid mode '${agent.mode}' (use read|write)`);
        created.push(agent);
        continue;
      }
      if (agent.model && !String(agent.model).includes('/')) {
        finalize(
          agent,
          'failed',
          `model override must be provider-qualified 'provider/model' (bare '${agent.model}' is ambiguous across providers)`,
        );
        created.push(agent);
        continue;
      }
      if (agent.model && model === undefined) {
        finalize(agent, 'failed', `unknown model '${agent.model}'`);
        created.push(agent);
        continue;
      }
      if (agent.model && !agent.thinking) {
        finalize(
          agent,
          'failed',
          'thinking is required when overriding the model (state the thinking level explicitly)',
        );
        created.push(agent);
        continue;
      }
      if (agent.thinking && !supportedThinkingLevels(model).includes(agent.thinking)) {
        finalize(
          agent,
          'failed',
          `unsupported thinking level '${agent.thinking}' for model ${model?.id ?? 'unknown'} (supported: ${supportedThinkingLevels(model).join(', ')})`,
        );
        created.push(agent);
        continue;
      }
      writeResultFile(agent);
      created.push(agent);
      void runTurn(agent, agent.prompt).catch(() => {});
    }
    ensureHeartbeat();
    return created;
  }

  function statusOf(parentId, ids = null) {
    const st = parents.get(parentId);
    const out = [];
    if (!st) return out;
    const wanted = ids && ids.length > 0 ? ids : null;
    for (const a of st.agents.values()) {
      if (wanted && !wanted.includes(a.id)) continue;
      out.push(a);
    }
    if (wanted) {
      for (const id of wanted) {
        if (!st.agents.has(id)) throw new Error(`unknown agent '${id}'`);
      }
    }
    return out;
  }

  function ackResult(agent) {
    if (!agent.resultFresh || !agent.result) return null;
    const file = resultPathFor(agent);
    const text = truncate(agent.result, STATUS_RESULT_CHARS, existsSync(file) ? file : '');
    agent.resultFresh = false;
    return text;
  }

  function sendTo(parentId, id, message) {
    const st = parents.get(parentId);
    const agent = st?.agents.get(id);
    if (!agent) throw new Error(`unknown agent '${id}'`);
    if (!LIVE_STATUSES.has(agent.status)) {
      throw new Error(`${id} is ${agent.status} - spawn a replacement instead of sending to it`);
    }
    agent.mailbox.push(message);
    if (agent.status === 'idle') {
      const next = agent.mailbox.join('\n\n');
      agent.mailbox = [];
      agent.status = 'queued';
      writeResultFile(agent);
      void runTurn(agent, next).catch(() => {});
      return { agent, queued: false };
    }
    return { agent, queued: true };
  }

  function stopOne(agent, reason) {
    if (!LIVE_STATUSES.has(agent.status)) {
      return { id: agent.id, label: agent.label, outcome: `already ${agent.status}` };
    }
    if (agent.status === 'queued') {
      agent.stopRequested = true;
      agent.stopReason = reason;
      const drained = ackResult(agent);
      finalize(agent, 'stopped', reason);
      return { id: agent.id, label: agent.label, outcome: 'stopped', drained };
    }
    if (agent.status === 'running') {
      agent.stopRequested = true;
      agent.stopReason = reason;
      try {
        agent.child?.session?.abort?.()?.catch?.(() => {});
      } catch {}
      return { id: agent.id, label: agent.label, outcome: 'stopping' };
    }
    const drained = ackResult(agent);
    finalize(agent, 'stopped', reason);
    return { id: agent.id, label: agent.label, outcome: 'stopped', drained };
  }

  function stopAgents(parentId, ids, reason = '') {
    const st = parents.get(parentId);
    if (!st || st.agents.size === 0) throw new Error('no swarm agents for this session');
    const targets = [];
    if (ids && ids.length > 0) {
      for (const id of ids) {
        const a = st.agents.get(id);
        if (!a) throw new Error(`unknown agent '${id}'`);
        targets.push(a);
      }
    } else {
      for (const a of st.agents.values()) {
        if (LIVE_STATUSES.has(a.status)) targets.push(a);
      }
    }
    return targets.map((a) => stopOne(a, reason));
  }

  function requestStop(agent, reason) {
    if (agent.status === 'running') {
      agent.stopRequested = true;
      agent.stopReason = reason;
      try {
        agent.child?.session?.abort?.()?.catch?.(() => {});
      } catch {}
      return;
    }
    const r = stopOne(agent, reason);
    if (r.outcome === 'stopped') noteSettle(agent, `stopped (${reason})`);
  }

  function ensureHeartbeat() {
    if (heartbeatTimer || cfg.heartbeatMs <= 0) return;
    const tickMs = Math.max(50, Math.min(cfg.heartbeatMs, 5000));
    heartbeatTimer = setInterval(() => {
      const now = Date.now();
      let anyLive = false;
      for (const st of parents.values()) {
        if (st.wakeTimer) continue;
        if (st.pending.size > 0) {
          composeWake(st);
        }
        for (const a of st.agents.values()) {
          if (!LIVE_STATUSES.has(a.status)) continue;
          anyLive = true;
          if (cfg.ttlMs > 0 && now - a.createdAt > cfg.ttlMs) {
            requestStop(a, `lifetime ttl of ${durationLabel(cfg.ttlMs)} expired`);
          }
        }
        heartbeat(st, now);
      }
      if (!anyLive) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }, tickMs);
    heartbeatTimer.unref?.();
  }

  function dirBytes(agent) {
    let bytes = 0;
    try {
      for (const f of readdirSync(agentDir(agent))) bytes += statSync(path.join(agentDir(agent), f)).size;
    } catch {}
    return bytes;
  }

  function rowOf(agent) {
    return {
      parent: parentFolderId(agent.parent),
      id: agent.id,
      kind: 'swarm',
      label: agent.label,
      status: agent.status,
      role: agent.role ?? null,
      model: agent.model ?? null,
      thinking: agent.thinking ?? null,
      prompt: String(agent.prompt ?? '').slice(0, PROMPT_PREVIEW_CHARS),
      error: agent.error ?? '',
      resultPreview: String(agent.result ?? '').slice(0, RESULT_PREVIEW_CHARS),
      startedAt: agent.startedAt ?? null,
      finishedAt: agent.finishedAt ?? null,
      bytes: dirBytes(agent),
    };
  }

  function liveRows(session = null) {
    const out = [];
    for (const st of parents.values()) {
      if (session && parentFolderId(session) !== parentFolderId(st.parent)) continue;
      for (const a of st.agents.values()) {
        if (!LIVE_STATUSES.has(a.status)) continue;
        out.push(rowOf(a));
      }
    }
    return out;
  }

  function isLiveId(id) {
    for (const st of parents.values()) {
      const a = st.agents.get(id);
      if (a && LIVE_STATUSES.has(a.status)) return true;
    }
    return false;
  }

  function retireForParent(parentId, reason = 'parent session closed') {
    const st = parents.get(parentId);
    if (!st) return 0;
    let n = 0;
    for (const a of st.agents.values()) {
      if (!LIVE_STATUSES.has(a.status)) continue;
      requestStop(a, reason);
      n++;
    }
    st.pending.clear();
    if (st.wakeTimer) {
      clearTimeout(st.wakeTimer);
      st.wakeTimer = null;
    }
    return n;
  }

  function sweepInterrupted() {
    const root = path.join(sessionsRoot, SUBAGENTS_DIRNAME);
    if (!existsSync(root)) return { count: 0, parents: 0 };
    let count = 0;
    const byParent = new Map();
    for (const p of readdirSync(root, { withFileTypes: true })) {
      if (!p.isDirectory()) continue;
      const pdir = path.join(root, p.name);
      for (const e of readdirSync(pdir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const resultPath = path.join(pdir, e.name, 'result.json');
        let meta = null;
        try {
          meta = JSON.parse(readFileSync(resultPath, 'utf8'));
        } catch {
          continue;
        }
        if (meta?.kind !== 'swarm') continue;
        if (!LIVE_STATUSES.has(meta.status)) continue;
        meta.status = 'interrupted';
        meta.error = 'backend restarted while the agent was live';
        meta.updatedAt = nowLabel();
        try {
          writeFileSync(resultPath, `${JSON.stringify(meta, null, 2)}\n`);
        } catch {}
        count++;
        const key = String(meta.parent ?? p.name);
        if (!byParent.has(key)) byParent.set(key, []);
        byParent.get(key).push(`${meta.id} ${meta.label ?? meta.id}: interrupted by the backend restart`);
      }
    }
    for (const [parent, lines] of byParent) {
      bootWakes.set(parent, lines);
    }
    return { count, parents: byParent.size };
  }

  async function flushBootWakes() {
    for (const [parent, lines] of bootWakes) {
      const message = [
        `[swarm] ${lines.length} background agent(s) were interrupted by a backend restart:`,
        ...lines.map((l) => `--- ${l}`),
        'Their partial results are on disk; spawn replacements if their work is still needed.',
      ].join('\n');
      try {
        await deliver(parent, message);
      } catch (e) {
        console.error(`[swarm] boot wake failed (${parentFolderId(parent)}):`, e?.message ?? e);
      }
    }
    bootWakes.clear();
  }

  function dispose() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const st of parents.values()) {
      if (st.wakeTimer) {
        clearTimeout(st.wakeTimer);
        st.wakeTimer = null;
      }
      st.pending.clear();
    }
  }

  function healthOf(agent, now = Date.now()) {
    if (agent.status === 'running' && agent.lastEventAt && now - agent.lastEventAt > cfg.heartbeatMs) {
      return 'stuck';
    }
    return 'ok';
  }

  function toolsFor(agentId) {
    const swarmTool = sdk.defineTool({
      name: 'swarm',
      label: 'Swarm',
      description: [
        'Run a swarm of background sub-agents that work detached from this conversation.',
        'spawn launches agents and returns immediately - you are re-prompted ("woken") with their results as each one finishes, so you never wait or poll.',
        'Each wake lists finished results plus a roster of running/idle agents; a periodic heartbeat reports health while agents run.',
        'status is an on-demand snapshot for when you need one - never use it to wait.',
        'send continues a live agent in the same context (follow-up instructions); the message queues behind the agent current turn.',
        'stop aborts and retires agents; stopped, failed and timed-out agents are gone - spawn a replacement instead of sending to them.',
        'Agents are read-only researchers by default; mode "write" agents get edit/write/bash, must each target their own task worktree, and never commit or branch - you own version control.',
        'Every live agent holds a scheduler slot and a wake budget - stop agents when their work is done.',
      ].join(' '),
      promptSnippet:
        'swarm: detached background agents; you get woken with their results (spawn/status/send/stop)',
      promptGuidelines: [
        'Use swarm when parallel work should overlap with your own turns or with the user; when you just need every answer before continuing, the blocking subagent tool is simpler.',
        'spawn returns immediately - end your turn after spawning. You WILL be woken as agents finish; do not wait, do not poll, do not call status in a loop.',
        'On each wake: read the new results, act (send follow-ups, spawn more, stop finished agents), then continue other work or reply to the user; summarize once the swarm is done.',
        'status is for on-demand snapshots only, e.g. when the user asks how the swarm is doing.',
        'send reuses the agent context - refer to its earlier task instead of repeating it; queueing behind a running agent is fine.',
        'Write agents: one task worktree each (one writer per cwd), never commit/push/branch - merge task branches yourself.',
        'Omit model and thinking to inherit this session\'s model and thinking level; to use another model set model to "provider/model" and state thinking explicitly - bare model ids are rejected.',
        'If this tool fails, confuses you, or forces a workaround - or you hit any bug, difficulty, recommendation, or feature request while using it - file grounded feedback with the forum skill (post to topic tool:swarm, quoting the failing call via --excerpt); check that topic for known issues and workarounds before heavy use.',
      ],
      parameters: typebox.Type.Object({
        op: typebox.Type.String({
          description: `One of: spawn (launch background agents) | status (snapshot) | send (follow-up to one agent) | stop (abort/retire)`,
        }),
        agents: typebox.Type.Optional(
          typebox.Type.Array(
            typebox.Type.Object({
              prompt: typebox.Type.String({ description: 'Self-contained first task for the agent' }),
              label: typebox.Type.Optional(
                typebox.Type.String({ description: 'Short name used in wakes and status rows' }),
              ),
              role: typebox.Type.Optional(
                typebox.Type.String({ description: 'Extra role hint appended to the agent system prompt' }),
              ),
              model: typebox.Type.Optional(
                typebox.Type.String({
                  description:
                    "Model override, fully qualified as 'provider/model' (bare ids are rejected as ambiguous). Default: this session model",
                }),
              ),
              thinking: typebox.Type.Optional(
                typebox.Type.String({
                  description: `Thinking effort: ${THINKING_LEVELS.join('|')}. Required when model is overridden; default: this session's thinking level`,
                }),
              ),
              cwd: typebox.Type.Optional(
                typebox.Type.String({
                  description: 'Working directory for the agent. Default: this session cwd',
                }),
              ),
              mode: typebox.Type.Optional(
                typebox.Type.String({
                  description: "'read' (default) or 'write' for coding work in its own worktree",
                }),
              ),
              branch: typebox.Type.Optional(
                typebox.Type.String({ description: 'Informational branch name for write tasks' }),
              ),
            }),
            {
              description: `Up to ${SPAWN_BATCH_MAX} agents, launched in parallel`,
              minItems: 1,
              maxItems: SPAWN_BATCH_MAX,
            },
          ),
        ),
        agentIds: typebox.Type.Optional(
          typebox.Type.Array(typebox.Type.String(), {
            description: 'Agent ids for status/stop; omit for all of your live agents',
          }),
        ),
        agentId: typebox.Type.Optional(typebox.Type.String({ description: 'Single agent id for send' })),
        message: typebox.Type.Optional(typebox.Type.String({ description: 'Follow-up message for send' })),
        all: typebox.Type.Optional(typebox.Type.Boolean({ description: 'stop every live agent' })),
        reason: typebox.Type.Optional(
          typebox.Type.String({ description: 'Why you are stopping (recorded)' }),
        ),
      }),
      async execute(_id, params) {
        const op = String(params?.op ?? '');
        if (op === 'spawn') {
          const spawned = spawnAgents(agentId, params.agents ?? []);
          const lines = spawned.map((a) => {
            if (a.status === 'failed') return `${a.id} ${a.label}   failed: ${a.error} (not launched)`;
            return `${a.id} ${a.label}   ${a.status}`;
          });
          const launched = spawned.filter((a) => a.status !== 'failed').length;
          const text = [
            `launched ${launched} background agent(s) - you will be woken with results as they finish; do not wait or poll`,
            ...lines,
          ].join('\n');
          if (launched === 0) throw new Error(text);
          return { content: [{ type: 'text', text }] };
        }
        if (op === 'status') {
          const rows = statusOf(agentId, params.agentIds ?? null);
          if (rows.length === 0) {
            return { content: [{ type: 'text', text: 'no swarm agents' }] };
          }
          const now = Date.now();
          const parts = [];
          for (const a of rows) {
            let line = `${a.id} ${a.label}  ${a.status} (${durationLabel(now - (a.createdAt ?? now))}, ${healthOf(a, now)})`;
            if (a.error) line += ` - ${a.error}`;
            parts.push({ line, agent: a });
          }
          const sections = { running: [], idle: [], other: [] };
          for (const p of parts) {
            if (p.agent.status === 'running' || p.agent.status === 'queued') sections.running.push(p);
            else if (p.agent.status === 'idle') sections.idle.push(p);
            else sections.other.push(p);
          }
          const out = [];
          const emit = (label, list) => {
            if (list.length === 0) return;
            out.push(`${label}: ${list.map((p) => p.line).join(' · ')}`);
            for (const p of list) {
              const text = ackResult(p.agent);
              if (text) {
                out.push(`--- ${p.agent.id} ${p.agent.label} result:\n${text}`);
              }
            }
          };
          emit('running', sections.running);
          emit('idle', sections.idle);
          emit('ended', sections.other);
          return { content: [{ type: 'text', text: out.join('\n') }] };
        }
        if (op === 'send') {
          const id = String(params.agentId ?? '');
          const message = String(params.message ?? '');
          if (!id || !message) throw new Error('send requires agentId and message');
          const r = sendTo(agentId, id, message);
          const text = r.queued
            ? `${r.agent.id} ${r.agent.label}: follow-up queued behind its current turn`
            : `${r.agent.id} ${r.agent.label}: turn started (turn ${r.agent.turnSeq + 1})`;
          return { content: [{ type: 'text', text }] };
        }
        if (op === 'stop') {
          const all = params.all === true;
          const ids = params.agentIds ?? null;
          if (!all && (!ids || ids.length === 0)) throw new Error('stop requires agentIds or all: true');
          if (all && ids) throw new Error('stop accepts either agentIds or all: true, not both');
          const reason = String(params.reason ?? 'stopped by the coordinator');
          const rows = stopAgents(agentId, all ? null : ids, reason);
          const lines = rows.map((r) => {
            let line = `${r.id} ${r.label}: ${r.outcome}`;
            if (r.drained)
              line += `\n--- ${r.id} unread result:\n${truncate(r.drained, STATUS_RESULT_CHARS)}`;
            return line;
          });
          const stopped = rows.filter((r) => r.outcome === 'stopped').length;
          const stopping = rows.filter((r) => r.outcome === 'stopping').length;
          return {
            content: [
              {
                type: 'text',
                text: [
                  `stopped ${stopped}, stopping ${stopping}, already ended ${rows.length - stopped - stopping}`,
                  ...lines,
                ].join('\n'),
              },
            ],
          };
        }
        throw new Error(`unknown swarm op '${op}' (use spawn | status | send | stop)`);
      },
    });
    return [swarmTool];
  }

  return {
    toolsFor,
    spawnAgents,
    statusOf,
    sendTo,
    stopAgents,
    liveRows,
    isLiveId,
    retireForParent,
    sweepInterrupted,
    flushBootWakes,
    dispose,
    setLimits: (next = {}) => slots.setLimits(next ?? {}),
  };
}
