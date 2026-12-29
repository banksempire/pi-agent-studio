import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { backendHasDocker, buildContainerBashTool, containerState } from './container-bash.mjs';
import { layoutPaths } from './layout.mjs';
import { showPaged } from './paging.mjs';
import { FORUM_MAINTAINER_CAPABILITY } from './registry.mjs';
import { loadRoles } from './roles.mjs';
import { sdk, supportedThinkingLevels, textOf, typebox, usageTokensOf } from './sdk-bridge.mjs';
import { buildSessionResourceLoader, childLoaderOptions, productSkillsDir } from './skills-injection.mjs';
import { buildUrlReadTool } from './url-read-tool.mjs';
import {
  applyItem,
  collectRefs,
  describeRoles,
  interpolatePrompt,
  renderResultText,
  resolveTier,
  splitForEachEntries,
  tiersIncomplete,
  validateSpec,
} from './workflow-engine.mjs';
import { containerOf, envsRoot, noWorkspaceError, primaryWorktreeFor } from './workspace-root.mjs';
import { WriteLane } from './write-lane.mjs';

export const SUBAGENTS_DIRNAME = '_subagents';
export const CHILD_READ_TOOLS = ['read', 'grep', 'find', 'ls', 'forum-read'];
export const CHILD_TOOLS = [...CHILD_READ_TOOLS, 'bash'];
export const CHILD_TOOLS_WRITE = [...CHILD_TOOLS, 'edit', 'write'];
export { FORUM_MAINTAINER_CAPABILITY };

export function mainAgentToolNames() {
  return ['workflow', 'ask', 'forum-read', 'forum-write', 'url-read'];
}

export const REPAIR_PROMPT =
  'You used tools but never produced a final answer. Respond now with a concise, self-contained summary of your findings. Do not use tools.';
const RESULT_PREVIEW_CHARS = 400;
const TOOL_RESULT_CAP = 4000;
const FEED_LINE_CHARS = 160;
const FEED_MAX_LINES = 40;
const FEED_MAX_CHARS = 8000;
const FEED_TICK_MS = 400;
const COMPANION_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COMPANION_BUILTIN_TOOLS = ['read', 'grep', 'find', 'ls'];

export const SUBAGENT_CONTRACT = [
  'You are a focused sub-agent spawned by another agent.',
  'Your final message is the only thing your caller receives - end with a concise, self-contained answer.',
  'You are read-only: gather and report; do not attempt changes.',
  'The read tool caps each result (2000 lines / 50KB) - when the result footer shows "lines X-Y of Z" with Z > Y you have only part of the file: continue with offset until complete, or scope your report to what you read.',
  'grep resolves glob against the session root, never against path - put the directory in path and keep only filename patterns in glob (e.g. "*.cjs"); zero matches with a directory-prefixed glob means this trap: retry with the directory moved into path.',
  'Do not spawn further agents. Do not prefix shell paths with cd - work from your current directory.',
].join(' ');

export const SUBAGENT_CONTRACT_WRITE = [
  'You are a hands-on sub-agent spawned by another agent to do coding work.',
  'Work only inside your current directory.',
  'The read tool caps each result (2000 lines / 50KB) - when the result footer shows "lines X-Y of Z" with Z > Y you have only part of the file: continue with offset until complete, or scope your report to what you read.',
  'grep resolves glob against the session root, never against path - put the directory in path and keep only filename patterns in glob (e.g. "*.cjs"); zero matches with a directory-prefixed glob means this trap: retry with the directory moved into path.',
  'Never git commit, git push, or create branches or worktrees - the main agent (or a companion holding workflow) owns version control and merges; the one exception is a node whose prompt names it the integrator of a fan-out, which commits the task branches the prompt names, merges them into the dev branch and touches nothing else.',
  'Run the checks relevant to your change before finishing.',
  'Before finishing, clean up after yourself: delete the temp files and scratch directories you created and stop any processes you started (kill by PID, never by pattern). Report anything you could not clean in your final summary.',
  'Your final message is the only thing your caller receives - end with a structured summary:',
  'files changed, what and why, checks run with results, anything deferred.',
  'Do not spawn further agents. Do not prefix shell paths with cd - work from your current directory.',
].join(' ');

export const COMPANION_CONTRACT = [
  'You are a companion agent: a persistent multi-turn session the main agent - or another agent under it that holds ask - talks to through the ask tool.',
  "Every ask is recorded with its asker: a message prefixed `[from <name>]` comes from a companion, `[from work.…]` from a one-shot child - the main agent's messages carry no prefix; if your role grants ask, it reaches the same companion set of the main session, never a private one, and a companion in flight is busy, yourself included.",
  'The session lives across asks; only the final reply of each ask reaches the main agent - make every reply self-contained.',
  'There are no report files: nothing you say is persisted for the main agent beyond the replies it receives.',
  'The read tool caps each result (2000 lines / 50KB) - when the result footer shows "lines X-Y of Z" with Z > Y you have only part of the file: continue with offset until complete, or scope your report to what you read.',
  'grep resolves glob against the session root, never against path - put the directory in path and keep only filename patterns in glob (e.g. "*.cjs"); zero matches with a directory-prefixed glob means this trap: retry with the directory moved into path.',
  'Do not prefix shell paths with cd - work from your current directory.',
].join(' ');

export const COMPANION_CONTRACT_WRITE = [
  'You are a hands-on companion agent: a persistent multi-turn session the main agent - or another agent under it that holds ask - talks to through the ask tool.',
  "Every ask is recorded with its asker: a message prefixed `[from <name>]` comes from a companion, `[from work.…]` from a one-shot child - the main agent's messages carry no prefix; if your role grants ask, it reaches the same companion set of the main session, never a private one, and a companion in flight is busy, yourself included.",
  'The session lives across asks; only the final reply of each ask reaches the main agent - make every reply self-contained.',
  'There are no report files: nothing you say is persisted for the main agent beyond the replies it receives.',
  'Work only inside your current directory.',
  'The read tool caps each result (2000 lines / 50KB) - when the result footer shows "lines X-Y of Z" with Z > Y you have only part of the file: continue with offset until complete, or scope your report to what you read.',
  'grep resolves glob against the session root, never against path - put the directory in path and keep only filename patterns in glob (e.g. "*.cjs"); zero matches with a directory-prefixed glob means this trap: retry with the directory moved into path.',
  'Run the checks relevant to your change before finishing.',
  'Before finishing, clean up after yourself: delete the temp files and scratch directories you created and stop any processes you started (kill by PID, never by pattern).',
  'Never merge into main and never push - commits on dev/task branches belong to you when your role grants them.',
  'Do not prefix shell paths with cd - work from your current directory.',
].join(' ');

function deferred() {
  let resolve = null;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export function modelKeyOf(model) {
  const provider = String(model?.provider ?? 'unknown');
  const id = String(model?.id ?? 'unknown');
  return { provider, model: `${provider}/${id}`.toLowerCase() };
}

function askerKey(asker) {
  if (!asker) return 'main';
  if (asker.kind === 'companion') return `comp.${asker.name}`;
  return String(asker.id ?? '');
}

function askerLabel(asker) {
  if (!asker) return 'main';
  if (asker.kind === 'companion') return String(asker.name ?? '');
  return String(asker.id ?? '');
}

function contextWindowFor(parentSession, model) {
  const key = String(model ?? '').toLowerCase();
  if (!key) return null;
  const snapshot = parentSession?.modelRuntime?.getAvailableSnapshot?.() ?? [];
  for (const m of snapshot) {
    if (modelKeyOf(m).model === key) {
      return m?.contextWindow > 0 ? m.contextWindow : null;
    }
  }
  return null;
}

export function resolveModel(parentSession, wanted) {
  if (!wanted) return parentSession?.model ?? null;
  const wantedLow = String(wanted).toLowerCase();
  if (!wantedLow.includes('/')) return undefined;
  const available = parentSession?.modelRuntime?.getAvailableSnapshot?.() ?? [];
  for (const m of available) {
    if (`${String(m.provider)}/${String(m.id)}`.toLowerCase() === wantedLow) return m;
  }
  return undefined;
}

export function resolveModelAndThinking(parentSession, wantedModel, wantedThinking) {
  const modelWish = typeof wantedModel === 'string' ? wantedModel.trim() : undefined;
  const wantsOverride = Boolean(modelWish);
  if (wantsOverride && !modelWish.includes('/')) {
    return {
      error: `model override must be provider-qualified 'provider/model' (bare '${modelWish}' is ambiguous across providers)`,
    };
  }
  const model = wantsOverride ? resolveModel(parentSession, modelWish) : (parentSession?.model ?? null);
  if (wantsOverride && model === undefined) {
    return { error: `unknown model '${modelWish}'` };
  }
  if (wantsOverride && !wantedThinking) {
    return { error: 'thinking is required when overriding the model (state the thinking level explicitly)' };
  }
  let thinking = null;
  if (wantedThinking) {
    thinking = resolveThinking(model, wantedThinking);
    if (!thinking) {
      return {
        error: `unsupported thinking level '${wantedThinking}' for model ${model?.id ?? 'unknown'} (supported: ${supportedThinkingLevels(model).join(', ')})`,
      };
    }
  } else {
    const sessionLevel = parentSession?.thinkingLevel ?? null;
    if (sessionLevel) thinking = resolveThinking(model, sessionLevel);
  }
  return { model, thinking };
}

export function resolveThinking(model, wanted) {
  const supported = supportedThinkingLevels(model);
  if (supported.includes(wanted)) return { level: wanted, mapped: false };
  if (wanted === 'off' || wanted === 'minimal') {
    return { level: supported[0] ?? 'off', mapped: true };
  }
  return null;
}

export function finalAnswerFromTurns(turns) {
  let lastToolCall = -1;
  for (let i = 0; i < turns.length; i++) {
    if (turns[i].hasToolCalls) lastToolCall = i;
  }
  return turns
    .slice(lastToolCall + 1)
    .map((t) => t.text)
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function createAnswerCollector() {
  let parts = [];
  let lastError = null;
  return {
    push(message) {
      if (message?.role !== 'assistant') return;
      if (message.stopReason === 'error' && message.errorMessage) {
        lastError = String(message.errorMessage);
      }
      const hasToolCalls =
        Array.isArray(message.content) && message.content.some((b) => b?.type === 'toolCall');
      if (hasToolCalls) {
        parts = [];
        return;
      }
      const text = textOf(message.content);
      if (text) parts.push(text);
    },
    answer() {
      return parts.join('\n').trim();
    },
    error() {
      return lastError;
    },
  };
}

const FORUM_UNCONFIGURED =
  'forum store is not configured on this backend (stub client mode - no forum store attached) - the forum is unavailable, keep everything in your messages';

function capBoardResult(text, remedy) {
  const t = String(text ?? '');
  if (t.length <= TOOL_RESULT_CAP) return t;
  return `${t.slice(0, TOOL_RESULT_CAP)}\n… [truncated at the ${TOOL_RESULT_CAP}-char cap - ${remedy}]`;
}

export function createSubagentManager({
  sessionsRoot,
  getSession = () => null,
  requestPool = null,
  resolveTierConfig = null,
  loadRoles: rolesLoaderOption = null,
  forumStore = null,
} = {}) {
  const writeLanes = new WriteLane();
  const rolesLoader = rolesLoaderOption ?? loadRoles;
  const runs = new Map();
  const byParent = new Map();
  const companionSessions = new Map();
  const companionBindings = new Map();
  const askSeqs = new Map();

  function track(run) {
    runs.set(run.id, run);
    if (!byParent.has(run.parent)) byParent.set(run.parent, new Set());
    byParent.get(run.parent).add(run.id);
    return run;
  }

  function release(run) {
    runs.delete(run.id);
    const set = byParent.get(run.parent);
    if (!set) return;
    set.delete(run.id);
    if (set.size === 0) byParent.delete(run.parent);
  }

  function feedLine(kind, text) {
    const t = String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!t) return kind;
    return `${kind}: ${t.slice(0, FEED_LINE_CHARS)}`;
  }

  function createFeed(label, onUpdate) {
    let lines = [];
    let live = '';
    let status = '';
    let timer = null;
    const render = () => {
      const body = [...lines, ...(live ? [live] : [])].join('\n');
      const trimmed = body.length > FEED_MAX_CHARS ? body.slice(-FEED_MAX_CHARS) : body;
      return trimmed ? `[${label}] ${status}\n${trimmed}` : `[${label}] ${status}`;
    };
    const send = () => {
      if (!onUpdate) return;
      try {
        onUpdate({ content: [{ type: 'text', text: render() }] });
      } catch {}
    };
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        send();
      }, FEED_TICK_MS);
      timer.unref?.();
    };
    return {
      status(next) {
        status = next;
        send();
      },
      live(kind, text) {
        live = feedLine(kind, text);
        schedule();
      },
      commit(kind, text) {
        live = '';
        const line = feedLine(kind, text);
        if (!line || lines[lines.length - 1] === line) return;
        lines.push(line);
        if (lines.length > FEED_MAX_LINES) lines = lines.slice(-FEED_MAX_LINES);
        send();
      },
      stop() {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      },
    };
  }

  function parentSessionId(agentId) {
    const liveId = getSession(agentId)?.sessionManager?.getSessionId?.();
    if (liveId) return liveId;
    const file = String(agentId ?? '');
    if (file && existsSync(file)) {
      try {
        const fd = openSync(file, 'r');
        let first = '';
        try {
          const buf = Buffer.alloc(65536);
          const n = readSync(fd, buf, 0, buf.length, 0);
          first = buf.toString('utf8', 0, n).split('\n', 1)[0];
        } finally {
          closeSync(fd);
        }
        const header = JSON.parse(first);
        if (typeof header?.id === 'string' && header.id) return header.id;
      } catch {}
    }
    const base = path.basename(file).replace(/\.jsonl$/, '');
    return base || `sess-${randomUUID().slice(0, 8)}`;
  }

  function baseDir(parentAgentId) {
    return path.join(sessionsRoot, SUBAGENTS_DIRNAME, parentSessionId(parentAgentId));
  }

  function resolveRunCwd(run, parentSession) {
    const parent = parentSession ?? getSession(run.parent);
    return run.cwd ?? run.bindingCwd ?? parent?.sessionManager?.getCwd() ?? process.cwd();
  }

  function transcriptPathFor(run) {
    return path.join(baseDir(run.parent), `${run.id}.jsonl`);
  }

  async function childSession(run, parentSession, modelRuntime, model, thinkingLevel) {
    const parent = parentSession ?? getSession(run.parent);
    const cwd = resolveRunCwd(run, parent);
    const parentDir = baseDir(run.parent);
    mkdirSync(parentDir, { recursive: true });
    const childGrants = Array.isArray(run.roleTools) && run.roleTools.includes('ask') ? ['ask'] : [];
    const sm = new sdk.SessionManager(cwd, parentDir, transcriptPathFor(run), true);
    sm.appendCustomEntry('subagent-run', {
      kind: 'workflow',
      parent: run.parent,
      label: run.label,
      node: run.nodeId,
      item: run.item,
      role: run.role,
      tier: run.tier,
      model: run.model,
      thinking: run.thinking,
      modelApplied: run.modelApplied,
      thinkingApplied: run.thinkingApplied,
      mode: run.mode,
      branch: run.branch,
      container: run.container ?? null,
    });
    const appendContract = (base) => [
      ...base,
      [run.mode === 'write' ? SUBAGENT_CONTRACT_WRITE : SUBAGENT_CONTRACT, run.roleContract]
        .filter(Boolean)
        .join(' '),
    ];
    const injectedLoader = await buildSessionResourceLoader(cwd, childLoaderOptions(appendContract));
    const loader =
      injectedLoader ??
      new sdk.DefaultResourceLoader({
        cwd,
        agentDir: sdk.getAgentDir(),
        additionalSkillPaths: [productSkillsDir()],
        ...childLoaderOptions(appendContract),
      });
    const boxLane = Boolean(run.container);
    return sdk.createAgentSession({
      cwd,
      sessionManager: sm,
      agentDir: layoutPaths().agentDir,
      resourceLoader: loader,
      modelRuntime: requestPool?.runtimeFor('sub') ?? modelRuntime ?? parent?.modelRuntime,
      model: model ?? parent?.model ?? undefined,
      thinkingLevel: thinkingLevel ?? undefined,
      tools: [
        ...(run.mode === 'write' ? CHILD_TOOLS_WRITE : boxLane ? CHILD_TOOLS : CHILD_READ_TOOLS),
        ...childGrants,
      ],
      customTools: [
        ...(forumStore ? [buildForumReadTool()] : []),
        ...(boxLane && backendHasDocker() ? [buildContainerBashTool({ cwd, container: run.container })] : []),
        ...(childGrants.includes('ask')
          ? [buildAskTool({ agentId: run.parent, asker: { kind: 'child', id: run.id } })]
          : []),
      ],
    });
  }

  function recordCompanionRole(sm, recorded) {
    sm.appendCustomEntry('companion-role', recorded);
  }

  function readRecordedRole(compFile) {
    let raw = '';
    try {
      raw = readFileSync(compFile, 'utf8');
    } catch {
      return null;
    }
    const entries = sdk.parseSessionEntries(raw);
    let entry = null;
    for (const e of entries) {
      if (e?.type === 'custom' && e?.customType === 'companion-role') entry = e;
    }
    return entry?.data ?? null;
  }

  function headerCwdOf(file) {
    try {
      const fd = openSync(file, 'r');
      let first = '';
      try {
        const buf = Buffer.alloc(65536);
        const n = readSync(fd, buf, 0, buf.length, 0);
        first = buf.toString('utf8', 0, n).split('\n', 1)[0];
      } finally {
        closeSync(fd);
      }
      const header = JSON.parse(first);
      return typeof header?.cwd === 'string' && header.cwd ? header.cwd : null;
    } catch {
      return null;
    }
  }

  function subscribeChild(session, collected, feed) {
    return session.subscribe((ev) => {
      if (ev.type === 'message_end') {
        collected.push(ev.message);
        if (!feed || ev.message?.role !== 'assistant') return;
        const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
        for (const block of blocks) {
          if (block?.type === 'thinking') feed.commit('thinking', block.thinking);
          else if (block?.type === 'text') feed.commit('text', block.text);
          else if (block?.type === 'toolCall')
            feed.commit(block.toolName ?? 'tool', JSON.stringify(block.arguments ?? {}));
        }
      } else if (ev.type === 'message_update' && feed && ev.message?.role === 'assistant') {
        const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
        const last = blocks[blocks.length - 1] ?? null;
        if (last?.type === 'thinking') feed.live('thinking', last.thinking);
        else if (last?.type === 'text') feed.live('text', last.text);
        else if (last?.type === 'toolCall')
          feed.live(last.toolName ?? 'tool', JSON.stringify(last.arguments ?? {}));
      }
    });
  }

  async function runOne(run, { parentSession, modelRuntime, model, thinkingLevel, onUpdate }) {
    track(run);
    const feed = createFeed(run.label, onUpdate);
    run.status = 'queued';
    feed.status(run.status);
    const writeLane = run.mode === 'write' ? resolveRunCwd(run, parentSession) : null;
    const laneSlot = writeLane ? await writeLanes.waitForSlot(writeLane) : null;
    if (run.status === 'aborted') {
      run.error = run.error || 'parent aborted while queued';
      writeLanes.release(laneSlot);
      run.finishedAt = Date.now();
      release(run);
      feed.status(run.status);
      return;
    }
    let child = null;
    try {
      run.status = 'running';
      run.startedAt = Date.now();
      feed.status(run.status);
      child = await childSession(run, parentSession, modelRuntime, model, thinkingLevel);
      run.childSession = child.session;
      const collected = createAnswerCollector();
      subscribeChild(child.session, collected, feed);
      try {
        await child.session.prompt(run.prompt);
        if (run.status === 'aborted') {
          run.error = run.error || 'parent aborted';
        } else {
          let answer = collected.answer();
          const providerError = collected.error();
          if (!answer && providerError) {
            run.status = 'failed';
            run.error = `provider error: ${providerError}`;
          } else {
            if (!answer) {
              await child.session.prompt(REPAIR_PROMPT);
              answer = collected.answer();
            }
            if (!answer) {
              run.status = 'failed';
              run.error = 'child produced no final answer';
            } else {
              run.status = 'completed';
              run.result = answer;
            }
          }
        }
      } catch (e) {
        run.status = 'failed';
        run.error = String(e?.message ?? e);
      }
    } catch (e) {
      run.status = 'failed';
      run.error = String(e?.message ?? e);
    } finally {
      writeLanes.release(laneSlot);
      run.finishedAt = Date.now();
      run.childSession = null;
      release(run);
      if (child) {
        try {
          child.session.dispose();
        } catch {}
      }
      feed.stop();
      feed.status(run.status);
    }
  }

  async function runWorkflow(
    parentAgentId,
    spec,
    { onUpdate, signal, container = null, cwd: bindingCwd = null } = {},
  ) {
    const parent = getSession(parentAgentId);
    if (!parent) throw new Error('parent session is not live');
    const cwd = parent?.sessionManager?.getCwd?.() ?? process.cwd();
    const { roles, shadowed, shadowedRoles, problems } = rolesLoader({
      cwd,
      resourceLoader: parent?.resourceLoader ?? null,
    });
    const problem = problems[0];
    if (problem) throw new Error(`role file(s) malformed: ${problem.file}: ${problem.message}`);
    const v = validateSpec(spec, roles, shadowed, shadowedRoles);
    if (!v.ok) throw new Error(`invalid workflow spec: ${v.error}`);
    const gate = tiersIncomplete(
      resolveTierConfig?.() ?? null,
      parent?.modelRuntime?.getAvailableSnapshot?.() ?? null,
    );
    if (!gate.ok) throw new Error(`delegation blocked: ${gate.error}`);
    const norm = v.normalized;
    const byId = new Map(norm.nodes.map((n) => [n.id, n]));
    const results = new Map();
    const instances = new Map();
    let countedFailure = null;
    let abortAll = false;
    const onAbort = () => abortForParent(parentAgentId);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort);
    }
    const upstreamSection = (node) => {
      if (node.needs.length === 0) return '';
      const refs = new Set(collectRefs(node.prompt));
      if (node.forEach != null) refs.add(node.forEach);
      const lines = ['Upstream results:'];
      const blocks = [];
      for (const need of node.needs) {
        const r = results.get(need);
        if (!r) continue;
        lines.push(`- '${need}' ${r.status}${r.error ? ` — ${r.error}` : ''}`);
        if (!refs.has(need)) blocks.push(`'${need}' (${r.status}):\n${renderResultText(r)}`);
      }
      if (lines.length === 1) return '';
      return [lines.join('\n'), ...blocks].join('\n\n');
    };
    const dependents = new Map();
    for (const n of norm.nodes) {
      for (const need of n.needs) {
        if (!dependents.has(need)) dependents.set(need, []);
        dependents.get(need).push(n.id);
      }
    }
    const pendingNeeds = new Map(norm.nodes.map((n) => [n.id, n.needs.length]));
    const terminal = new Set();
    const settleGates = new Map(norm.nodes.map((n) => [n.id, deferred()]));
    const skipCauseOf = (node) => {
      for (const need of node.needs) {
        const r = results.get(need);
        if (!r || r.status === 'completed') continue;
        return r.cause ?? need;
      }
      return null;
    };
    const markTerminal = (nodeId) => {
      if (terminal.has(nodeId)) return;
      terminal.add(nodeId);
      for (const depId of dependents.get(nodeId) ?? []) {
        const left = pendingNeeds.get(depId) - 1;
        pendingNeeds.set(depId, left);
        if (left === 0) onNodeReady(depId);
      }
      settleGates.get(nodeId)?.resolve();
    };
    const markSkipped = (nodeId, cause) => {
      results.set(nodeId, {
        status: 'skipped',
        text: '',
        error: `skipped: upstream '${cause}' failed`,
        cause,
      });
      markTerminal(nodeId);
    };
    async function launchNode(nodeId) {
      try {
        await runNode(nodeId);
      } catch (e) {
        if (!terminal.has(nodeId)) {
          if (!results.has(nodeId)) {
            results.set(nodeId, { status: 'failed', text: '', error: String(e?.message ?? e) });
          }
          await settleNode(nodeId);
        }
      }
    }
    function onNodeReady(nodeId) {
      const node = byId.get(nodeId);
      if (signal?.aborted) {
        results.set(nodeId, { status: 'failed', text: '', error: 'parent aborted' });
        void settleNode(nodeId);
        return;
      }
      if (abortAll) {
        markTerminal(nodeId);
        return;
      }
      const upstream = node.forEach != null ? results.get(node.forEach) : null;
      if (upstream && upstream.status === 'failed') {
        results.set(nodeId, {
          status: 'failed',
          text: '',
          error: `forEach upstream '${node.forEach}' failed`,
        });
        void settleNode(nodeId);
        return;
      }
      const cause = skipCauseOf(node);
      if (cause != null) {
        markSkipped(nodeId, cause);
        return;
      }
      void launchNode(nodeId);
    }
    async function settleNode(nodeId) {
      const node = byId.get(nodeId);
      try {
        const list = instances.get(nodeId) ?? [];
        if (list.length > 0 && !results.has(nodeId)) {
          const failedRuns = list.filter((r) => r.status !== 'completed');
          results.set(nodeId, {
            status: failedRuns.length === 0 ? 'completed' : 'failed',
            text: list
              .map((r) => r.result ?? '')
              .filter(Boolean)
              .join('\n\n'),
            error: failedRuns.map((r) => `${r.label}: ${r.error}`).join('; '),
            items:
              node?.forEach != null
                ? list.map((r, i) => ({
                    index: i + 1,
                    status: r.status,
                    text: r.result ?? '',
                    error: r.error ?? '',
                  }))
                : null,
          });
        }
        const r = results.get(nodeId);
        if (r && r.status === 'failed' && node.onFailure !== 'continue' && countedFailure === null) {
          countedFailure = `${nodeId}: ${r.error ?? r.status}`;
          if (norm.failure === 'abort-all') {
            abortAll = true;
            abortForParent(parentAgentId);
          }
        }
      } finally {
        markTerminal(nodeId);
      }
    }
    async function runNode(nodeId) {
      const node = byId.get(nodeId);
      try {
        let tiered = { tier: null };
        let wantedModel;
        let wantedThinking;
        if (node.model) {
          wantedModel = node.model;
          wantedThinking = node.thinking;
        } else if (node.tier || node.roleTier || norm.tier) {
          tiered = resolveTier(node.roleTier ?? norm.tier, node.tier, resolveTierConfig);
          if (tiered.error) {
            results.set(nodeId, { status: 'failed', text: '', error: tiered.error });
            return;
          }
          wantedModel = tiered.model;
          wantedThinking = node.thinking ?? tiered.thinking;
        } else {
          wantedModel = norm.model;
          wantedThinking = node.thinking ?? norm.thinking;
        }
        const resolved = resolveModelAndThinking(parent, wantedModel, wantedThinking);
        if (resolved.error) {
          results.set(nodeId, { status: 'failed', text: '', error: resolved.error });
          return;
        }
        const model = resolved.model;
        const thinking = resolved.thinking;
        const instanceJobs = [];
        const launch = async (suffix, item) => {
          const prompt = applyItem(interpolatePrompt(node.prompt, results), item ?? '');
          const manifest = upstreamSection(node);
          const run = {
            id: `work.${nodeId}.${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
            parent: parentAgentId,
            kind: 'workflow',
            label: `${norm.name}:${nodeId}${suffix}`,
            role: node.role ?? null,
            roleContract: node.roleContract ?? null,
            roleTools: node.role && node.role !== 'custom' ? (roles.get(node.role)?.tools ?? []) : [],
            prompt: manifest ? `${prompt}\n\n${manifest}` : prompt,
            model: wantedModel ?? null,
            tier: tiered.tier ?? null,
            modelApplied: model ? modelKeyOf(model).model : null,
            thinking: wantedThinking ?? null,
            thinkingApplied: thinking?.level ?? null,
            cwd: node.cwd ?? null,
            mode: node.mode ?? 'read',
            branch: node.branch ?? null,
            container: container ?? null,
            bindingCwd: bindingCwd ?? null,
            nodeId,
            item: item ?? null,
            status: 'queued',
            result: '',
            error: '',
            startedAt: null,
            finishedAt: null,
          };
          if (!instances.has(nodeId)) instances.set(nodeId, []);
          instances.get(nodeId).push(run);
          const done = runOne(run, {
            parentSession: parent,
            modelRuntime: parent.modelRuntime,
            model,
            thinkingLevel: thinking?.level ?? undefined,
            onUpdate,
          });
          instanceJobs.push(done);
        };
        if (node.forEach) {
          const upstream = results.get(node.forEach);
          const items = upstream && upstream.status === 'completed' ? splitForEachEntries(upstream.text) : [];
          if (items.length === 0) {
            results.set(nodeId, {
              status: 'failed',
              text: '',
              error: `forEach node '${node.forEach}' produced no entries`,
            });
            return;
          }
          for (const [i, item] of items.entries()) await launch(`#${i + 1}`, item);
        } else {
          await launch('', null);
        }
        await Promise.all(instanceJobs);
      } catch (e) {
        if (!results.has(nodeId)) {
          results.set(nodeId, { status: 'failed', text: '', error: String(e?.message ?? e) });
        }
      } finally {
        await settleNode(nodeId);
      }
    }
    try {
      for (const n of norm.nodes) {
        if (n.needs.length === 0) onNodeReady(n.id);
      }
      await Promise.all([...settleGates.values()].map((g) => g.promise));
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    const output = results.get(norm.output);
    const nodeLines = norm.nodes.map((n) => {
      const r = results.get(n.id);
      const stacked = Array.isArray(r?.items) && r.items.length > 0;
      return `${r ? r.status : 'skipped'}\t${n.id}${r?.error && !stacked ? ` (${r.error})` : ''}`;
    });
    const resultsOut = norm.nodes.map((n) => {
      const r = results.get(n.id);
      return {
        id: n.id,
        status: r ? r.status : 'skipped',
        error: r?.error ?? '',
        text: r?.text ?? '',
        items: r?.items ?? null,
      };
    });
    return {
      name: norm.name,
      ok: !countedFailure && !signal?.aborted && output?.status === 'completed',
      error: signal?.aborted
        ? 'parent aborted'
        : (countedFailure ??
          (output?.status !== 'completed' ? `output node '${norm.output}' did not complete` : '')),
      nodes: nodeLines,
      results: resultsOut,
      outputResult: resultsOut.find((r) => r.id === norm.output) ?? null,
    };
  }

  function buildForumReadTool() {
    return sdk.defineTool({
      name: 'forum-read',
      label: 'Forum read',
      description: [
        'Read the forum board.',
        'topics lists topics with an optional tag-filter expression and paging;',
        'show renders a topic by id or slug, or one post by id with depth levels of neighborhood, paged by offset/limit;',
        'search is full-text with the same filter; digest orders by activity with optional since/days; tags is the tag census and the exclusive groups.',
        'Archived topics are excluded unless includeArchived is set or the filter names archived.',
        'Lists cap at 4000 chars; show pages at the read budget with a lines X-Y of Z header.',
      ].join(' '),
      promptSnippet:
        'Read forum board topics (topics/show/search/digest/tags; tag-filter expressions; show pages with offset/limit)',
      promptGuidelines: [
        'Before heavy use of a tool or skill, read its forum topic under tool:<name>/skill:<name> - known issues and workarounds live there.',
      ],
      parameters: typebox.Type.Object({
        command: typebox.Type.Union(
          [
            typebox.Type.Literal('topics'),
            typebox.Type.Literal('show'),
            typebox.Type.Literal('search'),
            typebox.Type.Literal('digest'),
            typebox.Type.Literal('tags'),
          ],
          { description: 'which read to perform' },
        ),
        topic: typebox.Type.Optional(typebox.Type.String({ description: 'topic id or slug (show)' })),
        id: typebox.Type.Optional(typebox.Type.Integer({ description: 'post id - show that post (show)' })),
        depth: typebox.Type.Optional(
          typebox.Type.Integer({
            description: 'show by id: neighborhood levels around the post (0 = the post alone) (show)',
          }),
        ),
        query: typebox.Type.Optional(typebox.Type.String({ description: 'search text (search)' })),
        filter: typebox.Type.Optional(
          typebox.Type.String({
            description:
              "tag filter expression, e.g. ('tool:workflow' OR 'tool:forum') AND NOT done (topics, search, digest)",
          }),
        ),
        includeArchived: typebox.Type.Optional(
          typebox.Type.Boolean({ description: 'include topics tagged archived (topics, search)' }),
        ),
        since: typebox.Type.Optional(
          typebox.Type.String({
            description: 'only topics active since this (Nd like 7d, or an ISO date) (digest)',
          }),
        ),
        days: typebox.Type.Optional(
          typebox.Type.String({ description: 'telemetry window in days for the digest join (digest)' }),
        ),
        offset: typebox.Type.Optional(
          typebox.Type.Integer({
            description: 'paging offset: rendered lines (show) or topic rows (topics)',
          }),
        ),
        limit: typebox.Type.Optional(
          typebox.Type.Integer({ description: 'paging limit: max lines (show) or max topics (topics)' }),
        ),
      }),
      async execute(_callId, params) {
        if (!forumStore) return { content: [{ type: 'text', text: FORUM_UNCONFIGURED }] };
        try {
          let text;
          switch (params.command) {
            case 'topics':
              text = capBoardResult(
                await forumStore.topics({
                  filter: params.filter,
                  includeArchived: params.includeArchived === true,
                  offset: params.offset,
                  limit: params.limit,
                }),
                'refine the filter= expression or page with offset/limit',
              );
              break;
            case 'show': {
              let rendered;
              if (params.id !== undefined) {
                rendered = await forumStore.show({ id: params.id, depth: params.depth ?? 0 });
              } else {
                if (typeof params.topic !== 'string' || !params.topic.trim()) {
                  throw new Error('show: pass a topic id or slug (or a post id)');
                }
                rendered = await forumStore.show({ topic: params.topic, depth: params.depth });
              }
              text = showPaged(rendered, params.offset, params.limit);
              break;
            }
            case 'search':
              text = capBoardResult(
                await forumStore.search({
                  query: params.query,
                  filter: params.filter,
                  includeArchived: params.includeArchived === true,
                }),
                'refine the query or the filter= expression',
              );
              break;
            case 'digest':
              text = capBoardResult(
                await forumStore.digest({
                  filter: params.filter,
                  since: params.since,
                  days: params.days,
                }),
                'refine the filter=/since= filters',
              );
              break;
            case 'tags':
              text = capBoardResult(await forumStore.tags(), 'tags is a bounded census with no filters');
              break;
            default:
              throw new Error(`unknown command '${params.command}'`);
          }
          return {
            content: [{ type: 'text', text }],
          };
        } catch (e) {
          throw new Error(`forum-read ${params.command} failed: ${e?.message ?? e}`);
        }
      },
    });
  }

  function buildForumWriteTool({ agentId } = {}) {
    return sdk.defineTool({
      name: 'forum-write',
      label: 'Forum write',
      description: [
        'Write to the forum board: post a topic (title, body, tags), reply to a post id,',
        'tag/untag a topic by id or slug (tagging one member of an exclusive group swaps its siblings),',
        'group to declare, extend or dissolve an exclusive group.',
        'A post with a tool:* or skill:* tag requires an excerpt quoting the tool args/result or skill passage that motivated it.',
      ].join(' '),
      promptSnippet:
        'Post, reply, tag, untag and group on forum board topics (tool:*/skill:* tags require a grounding excerpt)',
      promptGuidelines: [
        'Post feedback about broken tools or misleading skills to a topic tagged tool:<name>/skill:<name>, always with an excerpt quoting the exact tool args/result or instruction text; tag improvement ideas so the next reader can filter for them.',
        'Discover the tag vocabulary with forum-read tags (census plus exclusive groups) before coining new tags; check forum-read topics with a filter for an existing thread and reply to it rather than posting a duplicate.',
      ],
      parameters: typebox.Type.Object({
        command: typebox.Type.Union(
          [
            typebox.Type.Literal('post'),
            typebox.Type.Literal('reply'),
            typebox.Type.Literal('tag'),
            typebox.Type.Literal('untag'),
            typebox.Type.Literal('group'),
          ],
          { description: 'which write to perform' },
        ),
        title: typebox.Type.Optional(typebox.Type.String({ description: 'topic title (post)' })),
        body: typebox.Type.Optional(typebox.Type.String({ description: 'body text (post, reply)' })),
        tags: typebox.Type.Optional(
          typebox.Type.Array(typebox.Type.String(), {
            description: 'tags (post: initial topic tags; tag/untag: tags to add/remove; group: members)',
          }),
        ),
        topic: typebox.Type.Optional(typebox.Type.String({ description: 'topic id or slug (tag, untag)' })),
        group: typebox.Type.Optional(typebox.Type.String({ description: 'exclusive group name (group)' })),
        dissolve: typebox.Type.Optional(
          typebox.Type.Boolean({ description: 'dissolve the group instead of declaring it (group)' }),
        ),
        id: typebox.Type.Optional(typebox.Type.Integer({ description: 'post id to reply to (reply)' })),
        excerpt: typebox.Type.Optional(
          typebox.Type.String({
            description:
              'grounding excerpt quoting the tool result or instruction text (post: required when tags include tool:*/skill:*; reply: optional)',
          }),
        ),
        session: typebox.Type.Optional(
          typebox.Type.String({ description: 'session file path for grounding (post, reply)' }),
        ),
        entry: typebox.Type.Optional(
          typebox.Type.String({ description: 'session entry id for grounding (post, reply)' }),
        ),
        ref: typebox.Type.Optional(
          typebox.Type.String({ description: 'provenance reference, e.g. a commit id (post, reply)' }),
        ),
      }),
      async execute(_callId, params) {
        if (!forumStore) return { content: [{ type: 'text', text: FORUM_UNCONFIGURED }] };
        const author = `main:${parentSessionId(agentId)}`;
        const mainInfo = { role: 'main', session: agentId };
        try {
          switch (params.command) {
            case 'post': {
              const created = await forumStore.post({
                title: params.title,
                body: params.body,
                tags: params.tags,
                excerpt: params.excerpt,
                session: params.session,
                entry: params.entry,
                ref: params.ref,
                author,
                authorInfo: mainInfo,
              });
              return {
                content: [
                  {
                    type: 'text',
                    text: `posted #${created.id} as ${created.slug}${
                      created.tags.length > 0 ? ` [${created.tags.join(', ')}]` : ''
                    }: ${created.title}`,
                  },
                ],
              };
            }
            case 'reply': {
              const created = await forumStore.reply({
                id: params.id,
                body: params.body,
                excerpt: params.excerpt,
                session: params.session,
                entry: params.entry,
                ref: params.ref,
                author,
                authorInfo: mainInfo,
              });
              return {
                content: [
                  {
                    type: 'text',
                    text: `replied #${created.id} to #${created.parent_id} in ${created.slug}`,
                  },
                ],
              };
            }
            case 'tag': {
              const r = await forumStore.tag({ topic: params.topic, tags: params.tags });
              return {
                content: [
                  {
                    type: 'text',
                    text: `tagged #${r.id} ${r.slug}: [${r.tags.join(', ')}]${
                      r.removed.length > 0 ? ` (replaced: ${r.removed.join(', ')})` : ''
                    }`,
                  },
                ],
              };
            }
            case 'untag': {
              const r = await forumStore.untag({ topic: params.topic, tags: params.tags });
              return {
                content: [{ type: 'text', text: `untagged #${r.id} ${r.slug}: [${r.tags.join(', ')}]` }],
              };
            }
            case 'group': {
              const r = await forumStore.group({
                group: params.group,
                tags: params.tags,
                dissolve: params.dissolve === true,
              });
              return {
                content: [
                  {
                    type: 'text',
                    text: r.dissolved
                      ? `dissolved group ${r.group}`
                      : `group ${r.group}: [${r.tags.join(' | ')}]`,
                  },
                ],
              };
            }
            default:
              throw new Error(`unknown command '${params.command}'`);
          }
        } catch (e) {
          throw new Error(`forum-write ${params.command} failed: ${e?.message ?? e}`);
        }
      },
    });
  }

  function buildWorkflowTool(agentId, { cwd = null, resolveBinding = null } = {}) {
    return sdk.defineTool({
      name: 'workflow',
      label: 'Workflow',
      description: [
        'Run a deterministic DAG of sub-agents from a JSON spec and block until it completes.',
        'Each node names a role (a discovered role file, or "custom" for none) or a model or tier - every node needs one; there is no session-model fallback.',
        'Nodes run in dependency order (needs); a prompt references an upstream result as {{nodeId}}, and forEach runs a node once per entry of an upstream array or line list.',
        'mode defaults to read; set write for nodes that edit files or run commands — a main-lane read node has no bash, a main-lane write node the host bash, a box node the container bash.',
        'A failed node skips its dependents while unrelated nodes continue; "abort-all" stops the run at the first failure.',
        "Every node's final message comes back inline in full; the child transcript is the only artifact.",
      ].join(' '),
      promptSnippet:
        'Run a JSON-defined DAG of sub-agents (dependency-ordered nodes, result references, forEach fan-out)',
      promptGuidelines: [
        'For multi-step plans with dependencies, prefer this tool - it is deterministic and every node result comes back inline and in full.',
        'The call blocks until the run completes - never plan to keep working while it runs.',
        'Choose each node mode yourself: read by default, write only for nodes that must edit files or run commands; you own version control and merge task branches yourself, or hand the merge of a fan-out to one integrator write node that needs every task of the group.',
        "Name the lane with env: an unbound caller must pass it — 'main' for the main lane, or a running dev environment's name; a bound caller's children inherit its binding and passing env there is refused.",
        "A node with a role takes the role alone - omit tier, model and thinking; override a role's tier, model or thinking only when the user explicitly asks, as a node-level override.",
        'Set spec.tier or a node tier to high, mid or low to run on the Model Configs tiers; an explicit node model (provider-qualified) plus thinking overrides a tier.',
        'If this tool fails, confuses you, or forces a workaround, file grounded feedback on the forum under tool:workflow, quoting the failing call; check that topic for known issues before heavy use.',
      ],
      parameters: typebox.Type.Object({
        spec: typebox.Type.Object(
          {},
          {
            description:
              'Workflow spec: { name?, output? (node id), failure?: "isolate"|"abort-all", tier? ("high"|"mid"|"low" - the default for nodes without their own), model?+thinking? (provider-qualified default), nodes: [{ id, prompt, role? (a discovered role name, or "custom"), mode?: "read"|"write", needs?: [node ids], forEach?: node id, model?+thinking?, tier?, cwd? (a working-directory path passed through — the engine creates nothing; write nodes: a task worktree you made), branch?, onFailure?: "fail"|"continue" }] }',
            additionalProperties: true,
          },
        ),
        env: typebox.Type.Optional(
          typebox.Type.String({
            description:
              "the lane the children run in — 'main' for the main lane, or a running dev environment's name (created through development-pipeline's env.mjs add); required unless the caller is bound to a lane, whose children inherit the binding",
          }),
        ),
      }),
      async execute(_id, params, signal, onUpdate) {
        const binding = resolveBinding?.() ?? null;
        const wantedEnv = typeof params?.env === 'string' && params.env.trim() ? params.env.trim() : null;
        let lane = null;
        if (binding != null) {
          if (wantedEnv) {
            throw new Error(
              `workflow failed: env is refused — this caller is bound to '${binding}'; its children inherit the binding.`,
            );
          }
          lane = binding;
        } else {
          if (!wantedEnv) {
            throw new Error(
              "workflow failed: env is required — 'main' for the main lane, or a running dev environment's name (created through development-pipeline's env.mjs add). 'main' opens the main lane.",
            );
          }
          if (wantedEnv !== 'main') {
            if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(wantedEnv)) {
              throw new Error(
                `workflow failed: invalid env '${wantedEnv}' (letters, digits, - and _); 'main' for the main lane`,
              );
            }
            const laneContainer = containerOf(wantedEnv);
            const state = await containerState(laneContainer);
            if (state !== 'running') {
              throw new Error(
                `workflow failed: env '${wantedEnv}' has no running container ${laneContainer} (${state ?? 'absent'}) — create it through development-pipeline's env.mjs add first`,
              );
            }
            const laneWorktree = primaryWorktreeFor(wantedEnv);
            if (!laneWorktree) {
              const base = envsRoot();
              throw new Error(
                base
                  ? `workflow failed: env '${wantedEnv}' has no repository worktree under ${path.join(base, wantedEnv)}/`
                  : `workflow failed: ${noWorkspaceError()}`,
              );
            }
          }
          lane = wantedEnv;
        }
        const r = await runWorkflow(agentId, params.spec, {
          onUpdate,
          signal,
          container: lane !== 'main' ? containerOf(lane) : null,
          cwd: lane !== 'main' ? (primaryWorktreeFor(lane) ?? cwd) : cwd,
        });
        const head = r.ok
          ? `workflow '${r.name}' completed`
          : `workflow '${r.name}' did not complete: ${r.error}`;
        const body = ['nodes:', ...r.nodes.map((l) => `  ${l}`)];
        body.push('', `output (${r.name}/${r.ok ? 'ok' : 'incomplete'}):`, renderResultText(r.outputResult));
        for (const res of r.results) {
          if (res === r.outputResult) continue;
          const stacked = Array.isArray(res.items) && res.items.length > 0;
          body.push(
            '',
            `${res.id} (${res.status})${res.error && !stacked ? `: ${res.error}` : ''}`,
            renderResultText(res),
          );
        }
        const text = [head, ...body].join('\n').trimEnd();
        if (!r.ok) throw new Error(text);
        return { content: [{ type: 'text', text }] };
      },
    });
  }

  function buildAskTool({ agentId, asker = null } = {}) {
    return sdk.defineTool({
      name: 'ask',
      label: 'Ask',
      executionMode: 'sequential',
      description: [
        'Talk to a persistent companion by name.',
        'The first ask to a new name creates the companion from role (a discovered role file) and env - the environment it is bound to - and fixes its model and thinking from the role tier; later asks continue the same conversation, and may pass a new env to re-bind it.',
        'command defaults to ask (message sent, the reply returned in full); ls lists the companion set; show renders one companion.',
        'Synchronous; a companion already in an ask is busy, and an aborted caller aborts its own ask.',
      ].join(' '),
      promptSnippet:
        'Talk to a persistent companion by name (the first ask names its role and env; ls lists the set, show renders one)',
      promptGuidelines: [
        'Use a companion for corpora you will ask about repeatedly and for a long multi-stage job you want out of your own context.',
        "Name the companion's env on the first ask: 'main' for work on the main checkouts, or the name of a running dev environment; a later ask with a new env re-binds it.",
        'Cite what a companion tells you as URLs so its claims stay checkable.',
      ],
      parameters: typebox.Type.Object({
        command: typebox.Type.Optional(
          typebox.Type.Union(
            [typebox.Type.Literal('ask'), typebox.Type.Literal('ls'), typebox.Type.Literal('show')],
            {
              description:
                'ask (default) sends message to the companion; ls lists the companion set; show renders one companion in detail',
            },
          ),
        ),
        companion: typebox.Type.Optional(
          typebox.Type.String({
            description:
              'companion name, lowercase letters/digits/hyphens, max 64 chars (e.g. "librarian") (ask, show)',
          }),
        ),
        message: typebox.Type.Optional(
          typebox.Type.String({ description: 'the message to send to the companion (ask)' }),
        ),
        role: typebox.Type.Optional(
          typebox.Type.String({
            description:
              'role name - a discovered role file (e.g. "librarian") - required on the first ask (creates the companion), invalid afterwards (ask)',
          }),
        ),
        env: typebox.Type.Optional(
          typebox.Type.String({
            description:
              "the environment the companion is bound to - 'main' for the main checkouts with the host bash, or the name of a running dev environment created through development-pipeline's `env.mjs add`; required on the first ask; a new value on a later ask re-binds the companion",
          }),
        ),
      }),
      async execute(_callId, params, signal, onUpdate) {
        const command = params?.command ?? 'ask';
        if (command === 'ls') {
          return {
            content: [{ type: 'text', text: companionLsText(parentSessionId(agentId), getSession(agentId)) }],
          };
        }
        if (command === 'show') {
          const showName = String(params?.companion ?? '');
          if (!showName) throw new Error('ask failed: companion is required');
          if (!COMPANION_NAME_RE.test(showName)) {
            throw new Error(`ask failed: invalid companion name '${showName}'`);
          }
          const folder = parentSessionId(agentId);
          if (!companionNamesIn(folder).includes(showName)) {
            throw new Error(`ask failed for ${showName}: no such companion (ask ls lists them)`);
          }
          return {
            content: [{ type: 'text', text: companionShowText(folder, showName, getSession(agentId)) }],
          };
        }
        if (command !== 'ask') throw new Error(`ask failed: unknown command '${command}'`);
        const name = String(params?.companion ?? '');
        if (!name) throw new Error('ask failed: companion is required');
        if (signal?.aborted) throw new Error(`ask failed for ${name}: caller aborted`);
        if (!COMPANION_NAME_RE.test(name)) {
          throw new Error(`ask failed: invalid companion name '${name}'`);
        }
        if (typeof params?.message !== 'string' || !params.message.trim()) {
          throw new Error(`ask failed for ${name}: message is required`);
        }
        const gate = tiersIncomplete(
          resolveTierConfig?.() ?? null,
          getSession(agentId)?.modelRuntime?.getAvailableSnapshot?.() ?? null,
        );
        if (!gate.ok) throw new Error(`ask failed: delegation blocked: ${gate.error}`);
        const message = params.message;
        const wantedRole = typeof params?.role === 'string' && params.role.trim() ? params.role.trim() : null;
        const folder = parentSessionId(agentId);
        const live = liveCompanion(folder, name);
        if (live) throw new Error(`ask failed for ${name}: companion busy`);
        const compFile = compFileFor(folder, name);
        const existed = existsSync(compFile);
        if (!existed && !wantedRole) {
          throw new Error(`ask failed for ${name}: a new companion needs a role (first ask)`);
        }
        if (existed && wantedRole) {
          throw new Error(`ask failed for ${name}: companion exists; role is only for the first ask`);
        }
        const parent = getSession(agentId);
        const cwd = parent?.sessionManager?.getCwd?.() ?? process.cwd();
        const { roles, shadowed, shadowedRoles, problems } = rolesLoader({
          cwd,
          resourceLoader: parent?.resourceLoader ?? null,
        });
        const problem = problems[0];
        if (problem) throw new Error(`role file(s) malformed: ${problem.file}: ${problem.message}`);
        let recorded = null;
        let roleName = wantedRole;
        if (existed) {
          recorded = readRecordedRole(compFile);
          if (!recorded || typeof recorded.role !== 'string' || !recorded.role.trim()) {
            throw new Error(`ask failed for ${name}: companion has no recorded role`);
          }
          roleName = recorded.role;
        }
        const entry = roles.get(roleName) ?? null;
        if (!entry) {
          throw new Error(
            `unknown role '${roleName}' (roles: ${describeRoles(roles, shadowed, shadowedRoles)})`,
          );
        }
        const wantedEnv = typeof params?.env === 'string' && params.env.trim() ? params.env.trim() : null;
        if (wantedEnv && !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(wantedEnv)) {
          throw new Error(
            `ask failed for ${name}: invalid env '${wantedEnv}' (letters, digits, - and _); 'main' for the main checkouts`,
          );
        }
        const recordedEnv =
          existed && typeof recorded.env === 'string' && recorded.env.trim() ? recorded.env.trim() : null;
        if (existed && !recordedEnv) {
          const preChangeMode =
            recorded.mode === 'read' || recorded.mode === 'write' ? recorded.mode : entry.mode;
          const preChangeGrantable = new Set([
            ...COMPANION_BUILTIN_TOOLS,
            ...(preChangeMode === 'write' ? ['edit', 'write', 'bash'] : []),
            'workflow',
            'forum-read',
            'forum-write',
            'url-read',
            'ask',
          ]);
          const grantsSurvive =
            Array.isArray(recorded.tools) && recorded.tools.every((t) => preChangeGrantable.has(t));
          if (!grantsSurvive) {
            throw new Error(
              `ask failed for ${name}: companion recorded before env bindings existed — ask a new name with env (a coordinator resumes from the ledger)`,
            );
          }
        }
        const binding = existed ? (wantedEnv ?? recordedEnv ?? 'main') : wantedEnv;
        if (!binding) {
          throw new Error(
            `ask failed for ${name}: a new companion needs env (first ask) — 'main' for the main checkouts, or a running dev environment's name`,
          );
        }
        const rebindTo = !existed
          ? null
          : wantedEnv && wantedEnv !== recordedEnv
            ? wantedEnv
            : recordedEnv
              ? null
              : 'main';
        let boundContainer = null;
        let bindingWorktree = null;
        if (binding !== 'main') {
          boundContainer = containerOf(binding);
          const state = await containerState(boundContainer);
          if (state !== 'running') {
            throw new Error(
              `ask failed for ${name}: env '${binding}' has no running container ${boundContainer} (${state ?? 'absent'}) — create it through development-pipeline's env.mjs add first`,
            );
          }
          bindingWorktree = primaryWorktreeFor(binding);
          if (!bindingWorktree) {
            const base = envsRoot();
            throw new Error(
              base
                ? `ask failed for ${name}: env '${binding}' has no repository worktree under ${path.join(base, binding)}/`
                : `ask failed for ${name}: ${noWorkspaceError()}`,
            );
          }
        }
        const mode = recorded?.mode === 'read' || recorded?.mode === 'write' ? recorded.mode : entry.mode;
        const granted = Array.isArray(recorded?.tools) ? recorded.tools : entry.tools;
        const mainBound = binding === 'main';
        const cachedSession = companionSessions.get(compFile);
        const prevBinding = companionBindings.get(compFile) ?? null;
        const crossedBinding =
          Boolean(cachedSession) && prevBinding !== null && (prevBinding === 'main') !== mainBound;
        const sessionCwd =
          !existed || crossedBinding || rebindTo !== null
            ? (bindingWorktree ?? cachedSession?.sm?.getCwd?.() ?? headerCwdOf(compFile) ?? cwd)
            : (cachedSession?.sm?.getCwd?.() ?? headerCwdOf(compFile) ?? bindingWorktree ?? cwd);
        const builtinTools =
          mode === 'write'
            ? [...COMPANION_BUILTIN_TOOLS, 'edit', 'write', 'bash']
            : [...COMPANION_BUILTIN_TOOLS, ...(mainBound ? [] : ['bash'])];
        const grantable = new Set([
          ...builtinTools,
          'workflow',
          'forum-read',
          'forum-write',
          'url-read',
          'ask',
        ]);
        for (const t of granted) {
          if (!grantable.has(t)) {
            throw new Error(`ask failed for ${name}: unknown tool '${t}' for role '${entry.name}'`);
          }
        }
        const tools = [...new Set([...builtinTools, ...granted])];
        const customTools = [];
        for (const t of granted) {
          if (t === 'workflow')
            customTools.push(
              buildWorkflowTool(agentId, {
                cwd: sessionCwd,
                resolveBinding: () => companionBindings.get(compFile) ?? null,
              }),
            );
          else if (t === 'forum-read') customTools.push(buildForumReadTool());
          else if (t === 'forum-write') customTools.push(buildForumWriteTool({ agentId }));
          else if (t === 'url-read') customTools.push(buildUrlReadTool({ forumStore, sessionsRoot }));
          else if (t === 'ask')
            customTools.push(buildAskTool({ agentId, asker: { kind: 'companion', name } }));
        }
        if (!mainBound) {
          customTools.push(
            buildContainerBashTool({
              cwd: sessionCwd,
              container: boundContainer,
              resolveBinding: () => companionBindings.get(compFile) ?? null,
            }),
          );
        }
        let tiered = null;
        if (!existed) {
          tiered = resolveTier(entry.tier, null, resolveTierConfig);
          if (tiered.error) throw new Error(`ask failed for ${name}: ${tiered.error}`);
        } else if (typeof recorded.model !== 'string' || !recorded.model.trim()) {
          throw new Error(`ask failed for ${name}: companion has no recorded model`);
        }
        const wantedModel = existed ? recorded.model : tiered.model;
        const wantedThinking = existed ? recorded.thinking : tiered.thinking;
        const resolved = resolveModelAndThinking(parent, wantedModel, wantedThinking);
        if (resolved.error) throw new Error(`ask failed for ${name}: ${resolved.error}`);
        const seq = (askSeqs.get(compFile) ?? 0) + 1;
        askSeqs.set(compFile, seq);
        const promptText = asker ? `[from ${askerLabel(asker)}] ${message}` : message;
        const run = {
          id: `comp-${name}-${seq}`,
          parent: agentId,
          kind: 'companion',
          label: name,
          role: entry.name,
          mode,
          prompt: promptText,
          model: wantedModel ?? null,
          tier: existed ? (recorded.tier ?? null) : (tiered.tier ?? null),
          modelApplied: resolved.model ? modelKeyOf(resolved.model).model : null,
          thinking: wantedThinking ?? null,
          thinkingApplied: resolved.thinking?.level ?? null,
          status: 'queued',
          result: '',
          error: '',
          startedAt: null,
          finishedAt: null,
          childSession: null,
        };
        track(run);
        const onCallerAbort = () => abortRun(run, 'caller aborted');
        if (signal) signal.addEventListener('abort', onCallerAbort, { once: true });
        const feed = createFeed(`ask:${name}`, onUpdate);
        feed.status(run.status);
        let reply = null;
        let unsubscribe = null;
        try {
          run.status = 'running';
          run.startedAt = Date.now();
          feed.status(run.status);
          let session = null;
          let sm = null;
          const cached = companionSessions.get(compFile);
          if (crossedBinding) {
            companionSessions.delete(compFile);
            try {
              cached.session.dispose();
            } catch {}
          }
          const live = companionSessions.get(compFile);
          if (live) {
            session = live.session;
            sm = live.sm;
          } else {
            const dir = baseDir(agentId);
            mkdirSync(dir, { recursive: true });
            sm = new sdk.SessionManager(sessionCwd, dir, compFile, true);
            const appendContract = (base) => [
              ...base,
              [mode === 'write' ? COMPANION_CONTRACT_WRITE : COMPANION_CONTRACT, entry.prompt]
                .filter(Boolean)
                .join(' '),
            ];
            const injectedLoader = await buildSessionResourceLoader(
              sessionCwd,
              childLoaderOptions(appendContract),
            );
            const loader =
              injectedLoader ??
              new sdk.DefaultResourceLoader({
                cwd: sessionCwd,
                agentDir: sdk.getAgentDir(),
                additionalSkillPaths: [productSkillsDir()],
                ...childLoaderOptions(appendContract),
              });
            const created = await sdk.createAgentSession({
              cwd: sessionCwd,
              sessionManager: sm,
              agentDir: layoutPaths().agentDir,
              resourceLoader: loader,
              modelRuntime: requestPool?.runtimeFor('sub') ?? parent?.modelRuntime,
              model: resolved.model,
              thinkingLevel: resolved.thinking?.level ?? undefined,
              tools,
              customTools,
            });
            session = created.session;
            if (!existed)
              recordCompanionRole(sm, {
                role: entry.name,
                mode,
                tools: [...granted],
                tier: entry.tier,
                model: modelKeyOf(resolved.model).model,
                thinking: resolved.thinking?.level ?? null,
                env: binding,
              });
            companionSessions.set(compFile, { session, sm });
          }
          if (existed && rebindTo !== null) {
            recordCompanionRole(sm, {
              role: recorded.role,
              mode,
              tools: [...granted],
              tier: recorded.tier,
              model: recorded.model,
              thinking: recorded.thinking,
              env: binding,
            });
          }
          companionBindings.set(compFile, binding);
          run.childSession = session;
          const collected = createAnswerCollector();
          unsubscribe = subscribeChild(session, collected, feed);
          if (run.status === 'aborted') {
            run.error = run.error || 'parent aborted';
            throw new Error(`ask failed for ${name}: ${run.error}`);
          }
          sm.appendCustomEntry('companion-ask', { from: askerKey(asker), seq });
          try {
            await session.prompt(promptText);
          } catch (e) {
            if (run.status !== 'aborted') {
              run.status = 'failed';
              run.error = String(e?.message ?? e);
            }
            throw new Error(`ask failed for ${name}: ${run.error || 'parent aborted'}`);
          }
          if (run.status === 'aborted') {
            run.error = run.error || 'parent aborted';
            throw new Error(`ask failed for ${name}: ${run.error}`);
          }
          let answer = collected.answer();
          const providerError = collected.error();
          if (!answer && providerError) {
            run.status = 'failed';
            run.error = `provider error: ${providerError}`;
            throw new Error(`ask failed for ${name}: ${run.error}`);
          }
          if (!answer) {
            try {
              await session.prompt(REPAIR_PROMPT);
            } catch (e) {
              if (run.status !== 'aborted') {
                run.status = 'failed';
                run.error = String(e?.message ?? e);
              }
              throw new Error(`ask failed for ${name}: ${run.error || 'parent aborted'}`);
            }
            if (run.status === 'aborted') {
              run.error = run.error || 'parent aborted';
              throw new Error(`ask failed for ${name}: ${run.error}`);
            }
            answer = collected.answer();
          }
          if (!answer) {
            run.status = 'failed';
            run.error = 'companion produced no reply';
            throw new Error(`ask failed for ${name}: ${run.error}`);
          }
          run.status = 'completed';
          run.result = answer;
          reply = answer;
        } catch (e) {
          if (run.status === 'aborted') {
            run.error = run.error || 'parent aborted';
            throw new Error(`ask failed for ${name}: ${run.error}`);
          }
          const msg = String(e?.message ?? e);
          if (!msg.startsWith(`ask failed for ${name}: `)) {
            run.status = 'failed';
            run.error = msg;
            throw new Error(`ask failed for ${name}: ${msg}`);
          }
          throw e;
        } finally {
          if (signal) signal.removeEventListener('abort', onCallerAbort);
          run.finishedAt = Date.now();
          run.childSession = null;
          release(run);
          unsubscribe?.();
          feed.stop();
          feed.status(run.status);
        }
        return { content: [{ type: 'text', text: reply }] };
      },
    });
  }

  function toolsFor(agentId, { capability = null, cwd = null } = {}) {
    void capability;
    void cwd;
    const workflowTool = buildWorkflowTool(agentId);
    return [
      workflowTool,
      buildForumReadTool(),
      buildForumWriteTool({ agentId }),
      buildUrlReadTool({ forumStore, sessionsRoot }),
      buildAskTool({ agentId }),
    ];
  }

  function childRow(parentId, id, fields, bytes) {
    return {
      parent: parentId,
      id,
      kind: 'subagent',
      label: fields.label ?? id,
      status: fields.status ?? 'unknown',
      role: fields.role ?? null,
      model: fields.model ?? null,
      thinking: fields.thinking ?? null,
      prompt: String(fields.prompt ?? '').slice(0, 120),
      error: fields.error ?? '',
      resultPreview: String(fields.resultPreview ?? '').slice(0, RESULT_PREVIEW_CHARS),
      startedAt: fields.startedAt ?? null,
      finishedAt: fields.finishedAt ?? null,
      bytes,
    };
  }

  function timestampMs(value) {
    const n = Date.parse(value);
    return Number.isFinite(n) ? n : null;
  }

  function transcriptRowFields(file) {
    let raw = '';
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      return {};
    }
    let header = null;
    let book = null;
    let interruptedEntry = null;
    let modelChange = null;
    let thinkingChange = null;
    let firstUser = null;
    let lastAssistant = null;
    let lastEntry = null;
    for (const e of sdk.parseSessionEntries(raw)) {
      if (!e || typeof e !== 'object') continue;
      if (e.type === 'custom' && e.customType === 'interrupted') {
        interruptedEntry = e;
        continue;
      }
      lastEntry = e;
      if (e.type === 'session') header = e;
      else if (e.type === 'custom' && e.customType === 'subagent-run') book = e;
      else if (e.type === 'model_change') modelChange = e;
      else if (e.type === 'thinking_level_change') thinkingChange = e;
      else if (e.type === 'message' && e.message?.role === 'user') firstUser = firstUser ?? e.message;
      else if (e.type === 'message' && e.message?.role === 'assistant') lastAssistant = e.message;
    }
    const stopReason = lastAssistant?.stopReason;
    let status;
    let error;
    if (interruptedEntry) {
      status = 'interrupted';
      error = interruptedEntry?.data?.error ?? 'interrupted before completion';
    } else if (stopReason === 'stop' || stopReason === 'length') {
      status = 'completed';
      error = '';
    } else if (stopReason === 'error' || stopReason === 'aborted') {
      status = 'failed';
      error = lastAssistant?.errorMessage || stopReason;
    } else {
      status = 'interrupted';
      error = 'interrupted before completion';
    }
    return {
      label: book?.data?.label ?? null,
      role: book?.data?.role ?? null,
      model: modelChange
        ? `${modelChange.provider}/${modelChange.modelId}`
        : (book?.data?.modelApplied ?? null),
      thinking: thinkingChange ? thinkingChange.thinkingLevel : (book?.data?.thinkingApplied ?? null),
      prompt: textOf(firstUser?.content ?? []),
      resultPreview: textOf(lastAssistant?.content ?? []),
      status,
      error,
      startedAt: timestampMs(header?.timestamp),
      finishedAt: timestampMs(lastEntry?.timestamp),
    };
  }

  function readChildRow(parentId, childId) {
    const root = path.join(sessionsRoot, SUBAGENTS_DIRNAME, parentId);
    const flatFile = path.join(root, `${childId}.jsonl`);
    const legacyDir = path.join(root, childId);
    let file = null;
    let bytes = 0;
    if (existsSync(flatFile)) {
      file = flatFile;
      try {
        bytes += statSync(flatFile).size;
      } catch {}
      for (const suffix of ['.result.json', '.report.txt']) {
        try {
          const f = path.join(root, `${childId}${suffix}`);
          if (existsSync(f)) bytes += statSync(f).size;
        } catch {}
      }
    } else if (existsSync(legacyDir) && statSync(legacyDir).isDirectory()) {
      file = path.join(legacyDir, 'transcript.jsonl');
      if (!existsSync(file)) return null;
      try {
        for (const f of readdirSync(legacyDir)) bytes += statSync(path.join(legacyDir, f)).size;
      } catch {}
    } else {
      return null;
    }
    return childRow(parentId, childId, transcriptRowFields(file), bytes);
  }

  function walkParent(parentId) {
    const root = path.join(sessionsRoot, SUBAGENTS_DIRNAME, parentId);
    const legacy = [];
    const work = new Set();
    const orphanStems = new Set();
    const orphanDirs = [];
    const comps = [];
    const unreadable = [];
    let entries = [];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      return { legacy, work: [], orphans: [], comps, unreadable };
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (existsSync(path.join(root, e.name, 'transcript.jsonl'))) {
          legacy.push(e.name);
          continue;
        }
        try {
          readdirSync(path.join(root, e.name));
        } catch (err) {
          unreadable.push({ id: e.name, error: `unreadable directory: ${err?.message ?? err}` });
          continue;
        }
        orphanDirs.push(e.name);
      } else if (e.isFile()) {
        if (e.name.startsWith('comp.') && e.name.endsWith('.jsonl')) {
          const name = e.name.slice(5, -6);
          if (name) comps.push(name);
        } else if (e.name.startsWith('work.') && e.name.endsWith('.jsonl')) {
          work.add(e.name.slice(0, -6));
        } else if (
          e.name.startsWith('work.') &&
          (e.name.endsWith('.result.json') || e.name.endsWith('.report.txt'))
        ) {
          const stem = e.name.endsWith('.result.json')
            ? e.name.slice(0, -'.result.json'.length)
            : e.name.slice(0, -'.report.txt'.length);
          orphanStems.add(stem);
        }
      }
    }
    for (const stem of work) orphanStems.delete(stem);
    const orphans = [
      ...[...orphanStems].map((id) => ({ kind: 'orphan', id })),
      ...orphanDirs.map((id) => ({ kind: 'orphanDir', id })),
    ];
    return { legacy, work: [...work], orphans, comps, unreadable };
  }

  function liveCompanion(parentFolder, name) {
    for (const run of runs.values()) {
      if (run.kind !== 'companion' || run.label !== name) continue;
      if (parentSessionId(run.parent) !== parentFolder) continue;
      return run;
    }
    return null;
  }

  function companionNamesIn(folder) {
    const names = new Set(walkParent(folder).comps);
    for (const run of runs.values()) {
      if (run.kind !== 'companion') continue;
      if (parentSessionId(run.parent) !== folder) continue;
      names.add(run.label);
    }
    return [...names].sort();
  }

  function compFileFor(folder, name) {
    return path.join(sessionsRoot, SUBAGENTS_DIRNAME, folder, `comp.${name}.jsonl`);
  }

  function companionStats(folder, name, compFile = compFileFor(folder, name)) {
    const stats = {
      recorded: null,
      model: null,
      asks: 0,
      lastAskFrom: '-',
      lastAskAt: null,
      contextTokens: null,
      created: null,
      bytes: 0,
    };
    let raw = null;
    try {
      raw = readFileSync(compFile, 'utf8');
    } catch {}
    if (raw === null) return stats;
    try {
      stats.bytes = statSync(compFile).size;
    } catch {}
    let askCount = 0;
    let userCount = 0;
    let lastUserAt = null;
    let modelChange = null;
    let contextTokens = null;
    for (const e of sdk.parseSessionEntries(raw)) {
      if (!e || typeof e !== 'object') continue;
      if (e.type === 'session') {
        stats.created = e.timestamp ?? null;
      } else if (e.type === 'custom' && e.customType === 'companion-role') {
        stats.recorded = e.data ?? stats.recorded;
      } else if (e.type === 'custom' && e.customType === 'companion-ask') {
        askCount += 1;
        stats.lastAskAt = e.timestamp ?? null;
        stats.lastAskFrom = String(e.data?.from ?? '-');
      } else if (e.type === 'model_change') {
        modelChange = e;
      } else if (e.type === 'message' && e.message?.role === 'user') {
        userCount += 1;
        lastUserAt = e.timestamp ?? null;
      } else if (e.type === 'message' && e.message?.role === 'assistant') {
        if (e.message.stopReason !== 'aborted' && e.message.stopReason !== 'error') {
          const tokens = usageTokensOf(e.message.usage);
          if (tokens > 0) contextTokens = tokens;
        }
      }
    }
    if (askCount > 0) {
      stats.asks = askCount;
    } else if (userCount > 0) {
      stats.asks = userCount;
      stats.lastAskFrom = 'main';
      stats.lastAskAt = lastUserAt;
    }
    stats.model = modelChange
      ? `${modelChange.provider}/${modelChange.modelId}`
      : (stats.recorded?.model ?? null);
    stats.contextTokens = contextTokens;
    return stats;
  }

  function companionLsRow(folder, name, parent) {
    const s = companionStats(folder, name);
    const window = contextWindowFor(parent, s.model);
    let ctx = '-';
    if (s.contextTokens != null) {
      ctx = window == null ? '?' : `${Math.round((s.contextTokens / window) * 1000) / 10}%`;
    }
    const role = s.recorded?.role || '?';
    const mode = s.recorded?.mode || '?';
    const tier = s.recorded?.tier || '-';
    const state = liveCompanion(folder, name) ? 'busy' : 'idle';
    return `${name} | ${role} | ${mode} | ${tier} | ${ctx} | ${s.asks} | ${s.lastAskFrom} | ${state}`;
  }

  function companionLsText(folder, parent) {
    const rows = companionNamesIn(folder).map((n) => companionLsRow(folder, n, parent));
    return [`companions (${rows.length})`, ...rows].join('\n');
  }

  function companionShowText(folder, name, parent) {
    const s = companionStats(folder, name);
    const window = contextWindowFor(parent, s.model);
    const recorded = s.recorded ?? null;
    const grants = Array.isArray(recorded?.tools) ? recorded.tools : [];
    const binding = typeof recorded?.env === 'string' && recorded.env.trim() ? recorded.env : null;
    let contextUsed = '- (no turn yet)';
    if (s.contextTokens != null) {
      if (window == null) {
        contextUsed = `${s.contextTokens} tokens (?% - context window unknown)`;
      } else {
        const pct = Math.round((s.contextTokens / window) * 1000) / 10;
        contextUsed = `${s.contextTokens} tokens (${pct}% of ${window})`;
      }
    }
    return [
      name,
      `role: ${recorded?.role || '?'}`,
      `tier: ${recorded?.tier || '-'}`,
      `model: ${s.model || '-'}`,
      `thinking: ${recorded?.thinking || '-'}`,
      `mode: ${recorded?.mode || '?'}`,
      `env: ${
        binding === null
          ? '- (recorded before env bindings existed; ask a new name with env)'
          : binding === 'main'
            ? 'main (host bash)'
            : `${binding} (${containerOf(binding)})`
      }`,
      `granted tools: ${grants.length > 0 ? grants.join(', ') : '-'}`,
      `created: ${s.created || '-'}`,
      `asks: ${s.asks}`,
      s.lastAskAt ? `last ask: ${s.lastAskAt} from ${s.lastAskFrom}` : 'last ask: -',
      `context used: ${contextUsed}`,
      `transcript size: ${s.bytes} bytes`,
      `state: ${liveCompanion(folder, name) ? 'busy' : 'idle'}`,
    ].join('\n');
  }

  function evictCompanion(compFile) {
    const cached = companionSessions.get(compFile);
    if (!cached) return;
    companionSessions.delete(compFile);
    askSeqs.delete(compFile);
    try {
      cached.session.dispose();
    } catch {}
  }

  function releaseCompanions(parentAgentId) {
    const dir = baseDir(parentAgentId);
    for (const compFile of [...companionSessions.keys()]) {
      if (path.dirname(compFile) !== dir) continue;
      evictCompanion(compFile);
    }
  }

  function companionRow(parentFolder, name) {
    let bytes = 0;
    try {
      bytes = statSync(compFileFor(parentFolder, name)).size;
    } catch {}
    const live = liveCompanion(parentFolder, name);
    return {
      parent: parentFolder,
      id: `comp.${name}`,
      kind: 'companion',
      label: name,
      status: live ? live.status : 'idle',
      role: null,
      model: null,
      thinking: null,
      prompt: '',
      error: '',
      resultPreview: '',
      startedAt: live?.startedAt ?? null,
      finishedAt: null,
      bytes,
    };
  }

  function list({ session = null } = {}) {
    const root = path.join(sessionsRoot, SUBAGENTS_DIRNAME);
    const out = [];
    const parents = session
      ? [parentSessionId(session)]
      : existsSync(root)
        ? readdirSync(root, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name)
        : [];
    const overlaid = new Set();
    for (const p of parents) {
      const pdir = path.join(root, p);
      if (!existsSync(pdir)) continue;
      const { legacy, work, comps, unreadable } = walkParent(p);
      for (const u of unreadable) {
        out.push(childRow(p, u.id, { status: 'unknown', label: u.id, error: u.error }, 0));
      }
      for (const id of [...legacy, ...work]) {
        const row = readChildRow(p, id);
        if (!row) continue;
        const live = runs.get(row.id);
        if (live) {
          row.status = live.status;
          row.label = live.label;
          row.kind = live.kind;
        }
        out.push(row);
      }
      for (const name of comps) {
        const live = liveCompanion(p, name);
        if (live) overlaid.add(live.id);
        out.push(companionRow(p, name));
      }
    }
    const seen = new Set(out.map((r) => r.id));
    for (const run of runs.values()) {
      if (overlaid.has(run.id) || seen.has(run.id)) continue;
      if (session && parentSessionId(run.parent) !== parentSessionId(session)) continue;
      out.push({
        parent: parentSessionId(run.parent),
        id: run.id,
        kind: run.kind,
        label: run.label,
        status: run.status,
        role: run.role ?? null,
        model: run.model ?? null,
        thinking: run.thinking ?? null,
        prompt: String(run.prompt ?? '').slice(0, 120),
        error: run.error ?? '',
        resultPreview: '',
        startedAt: run.startedAt ?? null,
        finishedAt: null,
        bytes: 0,
      });
    }
    out.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    return out;
  }

  function orphanDebrisFiles(pdir, target) {
    if (target.kind === 'orphanDir') {
      const dir = path.join(pdir, target.id);
      const out = [];
      const walk = (d) => {
        let entries;
        try {
          entries = readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const p = path.join(d, e.name);
          if (e.isSymbolicLink()) out.push(p);
          else if (e.isDirectory()) walk(p);
          else if (e.isFile()) out.push(p);
        }
      };
      walk(dir);
      return out;
    }
    return ['.result.json', '.report.txt'].map((suffix) => path.join(pdir, `${target.id}${suffix}`));
  }

  function gcRow(parentId, pdir, target) {
    if (target.kind === 'comp') return companionRow(parentId, target.comp);
    if (target.kind !== 'orphan' && target.kind !== 'orphanDir') return readChildRow(parentId, target.id);
    let bytes = 0;
    let mtime = 0;
    const debris = orphanDebrisFiles(pdir, target);
    for (const f of debris) {
      try {
        const st = lstatSync(f);
        if (!st) continue;
        bytes += st.size;
        mtime = Math.max(mtime, st.mtimeMs);
      } catch {}
    }
    if (debris.length === 0 && target.kind === 'orphanDir') {
      try {
        const st = statSync(path.join(pdir, target.id));
        mtime = st.mtimeMs;
      } catch {}
    }
    return childRow(
      parentId,
      target.id,
      { status: 'unknown', label: target.id, startedAt: null, finishedAt: mtime || null },
      bytes,
    );
  }

  function gc({ session = null, before = null, all = false, dryRun = false, isLive = () => false } = {}) {
    if (!session && !before && !all) {
      return {
        ok: false,
        error: 'choose a target: --session <id>, --before <duration|ts>, or --all',
        dryRun,
        removed: [],
        failed: [],
        bytes: 0,
      };
    }
    const root = path.join(sessionsRoot, SUBAGENTS_DIRNAME);
    if (!existsSync(root)) return { ok: true, dryRun, removed: [], failed: [], bytes: 0 };
    const cutoff = parseBefore(before);
    if (before && cutoff === null) {
      return {
        ok: false,
        error: `cannot parse --before '${before}'`,
        dryRun,
        removed: [],
        failed: [],
        bytes: 0,
      };
    }
    const parents = session
      ? [parentSessionId(session)]
      : readdirSync(root, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name);
    const removed = [];
    const failed = [];
    const touchedParents = new Set();
    let bytes = 0;
    for (const p of parents) {
      const pdir = path.join(root, p);
      if (!existsSync(pdir)) continue;
      touchedParents.add(pdir);
      const { legacy, work, orphans, comps, unreadable } = walkParent(p);
      for (const u of unreadable) failed.push({ parent: p, id: u.id, error: u.error });
      const targets = [
        ...legacy.map((id) => ({ kind: 'legacy', id })),
        ...work.map((id) => ({ kind: 'work', id })),
        ...orphans,
        ...comps.map((name) => ({ kind: 'comp', id: `comp.${name}`, comp: name })),
      ];
      for (const t of targets) {
        const row = gcRow(p, pdir, t);
        if (!row) continue;
        if (runs.has(row.id)) continue;
        if (t.kind === 'comp' && liveCompanion(p, t.comp)) continue;
        if (isLive(row.id, row)) continue;
        if (cutoff !== null) {
          const ts = row.finishedAt ?? row.startedAt ?? 0;
          if (!ts || ts > cutoff) continue;
        }
        try {
          if (!dryRun) {
            if (t.kind === 'legacy' || t.kind === 'orphanDir')
              rmSync(path.join(pdir, t.id), { recursive: true, force: true });
            else if (t.kind === 'comp') {
              const compFile = compFileFor(p, t.comp);
              rmSync(compFile, { force: true });
              evictCompanion(compFile);
            } else if (t.kind === 'work') {
              for (const suffix of ['.jsonl', '.result.json', '.report.txt'])
                rmSync(path.join(pdir, `${t.id}${suffix}`), { force: true });
            } else {
              for (const suffix of ['.result.json', '.report.txt'])
                rmSync(path.join(pdir, `${t.id}${suffix}`), { force: true });
            }
          }
          bytes += row.bytes;
          removed.push({ parent: p, id: t.id, label: row.label, status: row.status, bytes: row.bytes });
        } catch (err) {
          failed.push({ parent: p, id: t.id, error: err?.message ?? String(err) });
          console.error('[subagents] gc remove failed:', err?.message ?? err);
        }
      }
    }
    if (!dryRun) {
      for (const pdir of touchedParents) {
        try {
          if (existsSync(pdir) && readdirSync(pdir).length === 0) rmSync(pdir, { recursive: true });
        } catch {}
      }
    }
    if (failed.length > 0)
      return {
        ok: false,
        error: `${failed.length} run(s) could not be removed`,
        dryRun,
        removed,
        failed,
        bytes,
      };
    return { ok: true, dryRun, removed, failed: [], bytes };
  }

  function parseBefore(before) {
    if (before === null || before === undefined || before === '') return null;
    const m = /^(\d+)([smhd])$/.exec(String(before).trim());
    if (m) {
      const unitMs = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
      return Date.now() - Number(m[1]) * unitMs;
    }
    const ts = Date.parse(String(before));
    return Number.isFinite(ts) ? ts : null;
  }

  function hasLiveRuns(parentAgentId) {
    const ids = byParent.get(parentAgentId);
    if (!ids) return false;
    for (const id of ids) {
      const status = runs.get(id)?.status;
      if (status === 'running' || status === 'queued') return true;
    }
    return false;
  }

  function abortRun(run, reason) {
    run.status = 'aborted';
    run.error = run.error || reason;
    try {
      run.childSession?.abort?.()?.catch?.(() => {});
    } catch {}
  }

  function abortForParent(parentAgentId) {
    const ids = byParent.get(parentAgentId);
    if (!ids || ids.size === 0) return 0;
    const live = [];
    for (const id of ids) {
      const run = runs.get(id);
      if (run?.status !== 'running' && run?.status !== 'queued') continue;
      live.push(run);
      run.status = 'aborted';
      run.error = run.error || 'parent aborted';
    }
    for (const run of live) abortRun(run, 'parent aborted');
    return live.length;
  }

  function sweepInterrupted() {
    const root = path.join(sessionsRoot, SUBAGENTS_DIRNAME);
    if (!existsSync(root)) return 0;
    let n = 0;
    for (const p of readdirSync(root, { withFileTypes: true })) {
      if (!p.isDirectory()) continue;
      const pdir = path.join(root, p.name);
      for (const e of readdirSync(pdir, { withFileTypes: true })) {
        let file = null;
        let stem = null;
        if (e.isDirectory()) {
          const candidate = path.join(pdir, e.name, 'transcript.jsonl');
          if (existsSync(candidate)) {
            file = candidate;
            stem = e.name;
          }
        } else if (e.isFile() && e.name.startsWith('work.') && e.name.endsWith('.jsonl')) {
          file = path.join(pdir, e.name);
          stem = e.name.slice(0, -'.jsonl'.length);
        }
        if (!file || !stem) continue;
        try {
          if (runs.has(stem)) continue;
          const row = readChildRow(p.name, stem);
          if (row?.status !== 'interrupted') continue;
          const entries = sdk.parseSessionEntries(readFileSync(file, 'utf8'));
          if (entries[0]?.type !== 'session') continue;
          if (entries.some((x) => x?.type === 'custom' && x?.customType === 'interrupted')) continue;
          sdk.SessionManager.open(file).appendCustomEntry('interrupted', {
            error: 'backend restarted while the sub-agent was running',
          });
          n += 1;
        } catch (err) {
          console.error('[subagents] sweep failed:', file, err?.message ?? err);
        }
      }
    }
    return n;
  }

  return {
    toolsFor,
    runWorkflow,
    list,
    gc,
    hasLiveRuns,
    abortForParent,
    sweepInterrupted,
    releaseCompanions,
  };
}
