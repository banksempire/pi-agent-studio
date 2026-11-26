import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SlotGovernor } from './governor.mjs';
import { sdk, supportedThinkingLevels, textOf, typebox } from './sdk-bridge.mjs';
import { sweepRunServices } from './teardown.mjs';
import {
  applyItem,
  interpolatePrompt,
  MAX_TASKS,
  normalizeTimeoutSec,
  resolveTier,
  splitForEachEntries,
  THINKING_LEVELS,
  validateSpec,
  wavesFor,
} from './workflow-engine.mjs';

export const SUBAGENTS_DIRNAME = '_subagents';
export const CHILD_TOOLS = ['read', 'grep', 'find', 'ls'];
export const CHILD_TOOLS_WRITE = [...CHILD_TOOLS, 'edit', 'write', 'bash'];
const CHILD_MODES = ['read', 'write'];
function capFromEnv(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}
export const CHILD_TIMEOUT_MS = capFromEnv('PI_STUDIO_SUBAGENT_TIMEOUT_MS');
export const CHILD_WRITE_TIMEOUT_MS = capFromEnv('PI_STUDIO_SUBAGENT_WRITE_TIMEOUT_MS');
export const REPAIR_PROMPT =
  'You used tools but never produced a final answer. Respond now with a concise, self-contained summary of your findings. Do not use tools.';
const RESULT_PREVIEW_CHARS = 400;
const TOOL_RESULT_CAP = 4000;
const FEED_LINE_CHARS = 160;
const FEED_MAX_LINES = 40;
const FEED_MAX_CHARS = 8000;
const FEED_TICK_MS = 400;

export const SUBAGENT_CONTRACT = [
  'You are a focused sub-agent spawned by a coordinator.',
  'Your final message is the only thing the coordinator receives - end with a concise, self-contained answer.',
  'You are read-only: gather and report; do not attempt changes.',
  'Do not spawn further agents. Do not prefix shell paths with cd - work from your current directory.',
].join(' ');

export const SUBAGENT_CONTRACT_WRITE = [
  'You are a hands-on sub-agent spawned by a coordinator to do coding work.',
  'Work only inside your current directory.',
  'Never git commit, git push, or create branches or worktrees - the coordinator owns version control.',
  'Run the checks relevant to your change before finishing.',
  'Your final message is the only thing the coordinator receives - end with a structured summary:',
  'files changed, what and why, checks run with results, anything deferred.',
  'Do not spawn further agents. Do not prefix shell paths with cd - work from your current directory.',
].join(' ');

function nowLabel() {
  return new Date().toISOString();
}

export function parentFolderId(agentId) {
  const base = path.basename(String(agentId)).replace(/\.jsonl$/, '');
  return base || `sess-${randomUUID().slice(0, 8)}`;
}

export function modelKeyOf(model) {
  const provider = String(model?.provider ?? 'unknown');
  const id = String(model?.id ?? 'unknown');
  return { provider, model: `${provider}/${id}`.toLowerCase() };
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

export function truncate(text, cap = TOOL_RESULT_CAP, location = '') {
  const t = String(text ?? '');
  if (t.length <= cap) return t;
  return `${t.slice(0, cap)}\n… [truncated - full result: ${location || 'not persisted'}]`;
}

export function createSubagentManager({
  sessionsRoot,
  getSession = () => null,
  limits = {},
  governor: sharedGovernor = null,
  resolveTierConfig = null,
} = {}) {
  const governor = sharedGovernor ?? new SlotGovernor(limits);
  const runs = new Map();
  const byParent = new Map();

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

  function baseDir(parentAgentId) {
    return path.join(sessionsRoot, SUBAGENTS_DIRNAME, parentFolderId(parentAgentId));
  }

  function resolveRunCwd(run, parentSession) {
    const parent = parentSession ?? getSession(run.parent);
    return run.cwd ?? parent?.sessionManager?.getCwd() ?? process.cwd();
  }

  function resultPathFor(run) {
    return path.join(baseDir(run.parent), run.id, 'result.json');
  }

  function transcriptPathFor(run) {
    return path.join(baseDir(run.parent), run.id, 'transcript.jsonl');
  }

  function childSession(run, parentSession, modelRuntime, model, thinkingLevel) {
    const parent = parentSession ?? getSession(run.parent);
    const cwd = resolveRunCwd(run, parent);
    const dir = path.join(baseDir(run.parent), run.id);
    mkdirSync(dir, { recursive: true });
    const sm = new sdk.SessionManager(cwd, dir, path.join(dir, 'transcript.jsonl'), true);
    const loader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir: sdk.getAgentDir(),
      appendSystemPromptOverride: (base) => [
        ...base,
        [run.mode === 'write' ? SUBAGENT_CONTRACT_WRITE : SUBAGENT_CONTRACT, run.role]
          .filter(Boolean)
          .join(' '),
      ],
    });
    return sdk.createAgentSession({
      cwd,
      sessionManager: sm,
      resourceLoader: loader,
      modelRuntime: modelRuntime ?? parent?.modelRuntime,
      model: model ?? parent?.model ?? undefined,
      thinkingLevel: thinkingLevel ?? undefined,
      tools: run.mode === 'write' ? CHILD_TOOLS_WRITE : CHILD_TOOLS,
      customTools: [],
    });
  }

  function subscribeChild(session, collected, feed) {
    session.subscribe((ev) => {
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
    const slot = await governor.waitForSlot(modelKeyOf(model), writeLane);
    if (run.status === 'aborted') {
      run.error = run.error || 'parent aborted while queued';
      governor.release(slot);
      run.finishedAt = Date.now();
      release(run);
      writeResultFile(run);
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
      let timedOut = false;
      const effectiveTimeoutMs =
        run.timeoutSec != null
          ? run.timeoutSec * 1000
          : run.mode === 'write'
            ? CHILD_WRITE_TIMEOUT_MS
            : CHILD_TIMEOUT_MS;
      run.timeoutMs = effectiveTimeoutMs ?? null;
      let timer = null;
      if (effectiveTimeoutMs !== null) {
        timer = setTimeout(() => {
          timedOut = true;
          child.session.abort().catch(() => {});
        }, effectiveTimeoutMs);
        timer.unref?.();
      }
      try {
        await child.session.prompt(run.prompt);
        if (run.status === 'aborted') {
          run.error = run.error || 'parent aborted';
        } else if (timedOut) {
          run.status = 'failed';
          run.timedOut = true;
          run.error = 'timed out';
          const sweep = await sweepRunServices(resolveRunCwd(run, parentSession));
          if (sweep.killed.length > 0) {
            run.error += `; teardown killed ${sweep.killed.length} orphaned service process(es)`;
          }
        } else {
          let answer = collected.answer();
          const providerError = collected.error();
          if (!answer && providerError) {
            run.status = 'failed';
            run.error = `provider error: ${providerError}`;
            run.errorDetail = providerError;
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
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (e) {
      run.status = 'failed';
      run.error = String(e?.message ?? e);
    } finally {
      governor.release(slot);
      run.finishedAt = Date.now();
      run.childSession = null;
      release(run);
      if (child) {
        try {
          child.session.dispose();
        } catch {}
      }
      writeResultFile(run);
      feed.stop();
      feed.status(run.status);
    }
  }

  function writeResultFile(run) {
    try {
      const dir = path.join(baseDir(run.parent), run.id);
      if (!existsSync(dir)) return;
      writeFileSync(
        path.join(dir, 'result.json'),
        `${JSON.stringify(
          {
            id: run.id,
            parent: run.parent,
            label: run.label,
            kind: run.kind,
            role: run.role ?? null,
            status: run.status,
            prompt: run.prompt,
            model: run.model ?? null,
            tier: run.tier ?? null,
            modelApplied: run.modelApplied ?? null,
            thinking: run.thinking ?? null,
            thinkingApplied: run.thinkingApplied ?? null,
            cwd: run.cwd ?? null,
            mode: run.mode ?? 'read',
            branch: run.branch ?? null,
            timeoutSec: run.timeoutSec ?? null,
            timeoutMs: run.timeoutMs ?? null,
            timedOut: !!run.timedOut,
            result: run.result ?? '',
            error: run.error ?? '',
            errorDetail: run.errorDetail ?? null,
            transcript: transcriptPathFor(run),
            startedAt: run.startedAt ?? null,
            finishedAt: run.finishedAt ?? null,
            updatedAt: nowLabel(),
          },
          null,
          2,
        )}\n`,
      );
    } catch (e) {
      console.error('[subagents] result write failed:', e?.message ?? e);
    }
  }

  async function runTasks(parentAgentId, tasks, { onUpdate, signal } = {}) {
    const parent = getSession(parentAgentId);
    if (!parent) throw new Error('parent session is not live');
    const built = tasks.map((t, i) => ({
      id: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
      parent: parentAgentId,
      kind: 'subagent',
      label: t.label ?? `task-${i + 1}`,
      role: t.role ?? null,
      prompt: t.prompt,
      model: t.model ?? null,
      modelApplied: null,
      thinking: t.thinking ?? null,
      thinkingApplied: null,
      cwd: t.cwd ?? null,
      mode: t.mode ?? 'read',
      branch: typeof t.branch === 'string' && t.branch.trim() ? t.branch : null,
      timeoutSec: normalizeTimeoutSec(t.timeout),
      timeoutMs: null,
      timedOut: false,
      errorDetail: null,
      status: 'queued',
      result: '',
      error: '',
      startedAt: null,
      finishedAt: null,
    }));
    const onAbort = () => abortForParent(parentAgentId);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort);
    }
    try {
      await Promise.all(
        built.map((run) => {
          if (signal?.aborted) {
            run.status = 'aborted';
            run.error = 'parent aborted';
            return Promise.resolve();
          }
          if (!CHILD_MODES.includes(run.mode)) {
            run.status = 'failed';
            run.error = `invalid mode '${run.mode}' (use read|write)`;
            return Promise.resolve();
          }
          if (Number.isNaN(run.timeoutSec)) {
            run.status = 'failed';
            run.error = 'timeout must be a positive number of seconds';
            return Promise.resolve();
          }
          const resolved = resolveModelAndThinking(parent, run.model, run.thinking);
          if (resolved.error) {
            run.status = 'failed';
            run.error = resolved.error;
            return Promise.resolve();
          }
          run.modelApplied = resolved.model ? modelKeyOf(resolved.model).model : null;
          run.thinkingApplied = resolved.thinking?.level ?? null;
          return runOne(run, {
            parentSession: parent,
            modelRuntime: parent.modelRuntime,
            model: resolved.model,
            thinkingLevel: resolved.thinking?.level ?? undefined,
            onUpdate,
          });
        }),
      );
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    return built;
  }

  async function runWorkflow(parentAgentId, spec, { onUpdate, signal } = {}) {
    const parent = getSession(parentAgentId);
    if (!parent) throw new Error('parent session is not live');
    const v = validateSpec(spec);
    if (!v.ok) throw new Error(`invalid workflow spec: ${v.error}`);
    const norm = v.normalized;
    const byId = new Map(norm.nodes.map((n) => [n.id, n]));
    const results = new Map();
    const instances = new Map();
    const waves = wavesFor(norm);
    let abortedByFailure = null;
    const onAbort = () => abortForParent(parentAgentId);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort);
    }
    try {
      for (const wave of waves) {
        const jobs = [];
        for (const nodeId of wave) {
          const node = byId.get(nodeId);
          if (signal?.aborted) {
            results.set(nodeId, { status: 'failed', text: '', error: 'parent aborted' });
            continue;
          }
          const tiered = node.model ? { tier: null } : resolveTier(norm.tier, node.tier, resolveTierConfig);
          if (tiered.error) {
            results.set(nodeId, { status: 'failed', text: '', error: tiered.error });
            continue;
          }
          const wantedModel = tiered.tier ? tiered.model : node.model;
          const wantedThinking = tiered.tier ? (node.thinking ?? tiered.thinking) : node.thinking;
          const resolved = resolveModelAndThinking(parent, wantedModel, wantedThinking);
          if (resolved.error) {
            results.set(nodeId, { status: 'failed', text: '', error: resolved.error });
            continue;
          }
          const model = resolved.model;
          const thinking = resolved.thinking;
          const launch = (suffix, item) => {
            const prompt = applyItem(interpolatePrompt(node.prompt, results), item ?? '');
            const run = {
              id: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
              parent: parentAgentId,
              kind: 'workflow',
              label: `${norm.name}:${nodeId}${suffix}`,
              role: node.role ?? null,
              prompt,
              model: wantedModel ?? null,
              tier: tiered.tier ?? null,
              modelApplied: model ? modelKeyOf(model).model : null,
              thinking: wantedThinking ?? null,
              thinkingApplied: thinking?.level ?? null,
              cwd: node.cwd ?? null,
              mode: node.mode ?? 'read',
              branch: node.branch ?? null,
              timeoutSec: node.timeout,
              timeoutMs: null,
              timedOut: false,
              errorDetail: null,
              nodeId,
              status: 'queued',
              result: '',
              error: '',
              startedAt: null,
              finishedAt: null,
            };
            const done = runOne(run, {
              parentSession: parent,
              modelRuntime: parent.modelRuntime,
              model,
              thinkingLevel: thinking?.level ?? undefined,
              onUpdate,
            }).then(() => {
              if (!instances.has(nodeId)) instances.set(nodeId, []);
              instances.get(nodeId).push(run);
            });
            jobs.push(done);
          };
          if (node.forEach) {
            const upstream = results.get(node.forEach);
            const items =
              upstream && upstream.status === 'completed' ? splitForEachEntries(upstream.text) : [];
            if (items.length === 0) {
              results.set(nodeId, {
                status: 'failed',
                text: '',
                error: `forEach node '${node.forEach}' produced no entries`,
              });
              continue;
            }
            for (const [i, item] of items.entries()) launch(`#${i + 1}`, item);
          } else {
            launch('', null);
          }
        }
        await Promise.all(jobs);
        for (const nodeId of wave) {
          const list = instances.get(nodeId) ?? [];
          if (list.length === 0) continue;
          const failedRuns = list.filter((r) => r.status !== 'completed');
          results.set(nodeId, {
            status: failedRuns.length === 0 ? 'completed' : 'failed',
            text: list
              .map((r) => r.result ?? '')
              .filter(Boolean)
              .join('\n\n'),
            error: failedRuns.map((r) => `${r.label}: ${r.error}`).join('; '),
          });
        }
        for (const nodeId of wave) {
          const r = results.get(nodeId);
          if (!r) {
            const node = byId.get(nodeId);
            results.set(nodeId, {
              status: 'failed',
              text: '',
              error: node.forEach ? `forEach node '${node.forEach}' produced no entries` : 'unknown model',
            });
          }
        }
        for (const nodeId of wave) {
          const r = results.get(nodeId);
          if (r && r.status !== 'completed' && byId.get(nodeId).onFailure === 'fail') {
            abortedByFailure = `${nodeId}: ${r.error ?? r.status}`;
            break;
          }
        }
        if (abortedByFailure) break;
      }
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    const output = results.get(norm.output);
    const nodeLines = norm.nodes.map((n) => {
      const r = results.get(n.id);
      return `${r ? r.status : 'skipped'}\t${n.id}${r?.error ? ` (${r.error})` : ''}`;
    });
    return {
      name: norm.name,
      ok: !abortedByFailure && output?.status === 'completed',
      error:
        abortedByFailure ??
        (output?.status !== 'completed' ? `output node '${norm.output}' did not complete` : ''),
      output: output?.text ?? '',
      nodes: nodeLines,
      outputFiles: (instances.get(norm.output) ?? []).map((r) => resultPathFor(r)),
    };
  }

  function toolsFor(agentId) {
    const subagentTool = sdk.defineTool({
      name: 'subagent',
      label: 'Subagent',
      description: [
        'Spawn one or more sub-agents that work in isolated sessions and wait for their results.',
        'Children are read-only researchers by default; mode "write" children get edit/write/bash for coding work.',
        'Each task gets a fresh sub-agent with its own context; only its final message is returned.',
        'Use read children for independent research, review, or exploration that would flood this conversation.',
        'Tasks run in parallel with each other (bounded by the studio concurrency caps) - never with you.',
        'This call is synchronous and blocking: you cannot think, act, or reply until every task completes or fails.',
        'To overlap other work with sub-agents, emit those tool calls in the same assistant message.',
        'Write children must each get their own task-worktree cwd (one writer per worktree, enforced by a per-cwd lane);',
        'they never commit or merge - you own version control.',
      ].join(' '),
      promptSnippet:
        'subagent: delegate tasks to isolated sub-agents and receive their final answers (blocking call; read-only unless mode write)',
      promptGuidelines: [
        'Delegate broad or multi-file exploration and independent reviews to read children instead of doing them inline.',
        'The subagent call blocks until every task settles - your next thought happens only after all sub-agents finish.',
        'Never plan to keep working while a subagent call runs; batch work you want overlapped into the same message.',
        'For heavy coding work: create a dev branch plus task worktrees first (worktree add / worktree add-task), then run mode-write children, each pointed at its own task-worktree cwd.',
        'After write children finish, merge their task branches back into your dev branch yourself - sequentially, verifying after each merge - then remove the task worktrees and branches.',
        'Do not copy your own thinking level into tasks: omit model and thinking to inherit this session\'s model and thinking level; to use another model set model to "provider/model" and state thinking explicitly - bare model ids are rejected, and non-reasoning models accept only off.',
        'Write self-contained task prompts: a sub-agent sees none of this conversation.',
        'If this tool fails, confuses you, or forces a workaround, file grounded feedback with the forum skill (post to topic tool:subagent, quoting the failing call via --excerpt); check that topic for known issues and workarounds before heavy use.',
      ],
      parameters: typebox.Type.Object({
        tasks: typebox.Type.Array(
          typebox.Type.Object({
            prompt: typebox.Type.String({ description: 'Self-contained task for the sub-agent' }),
            role: typebox.Type.Optional(
              typebox.Type.String({ description: 'Extra role hint appended to the sub-agent system prompt' }),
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
                description: 'Working directory for the sub-agent. Default: this session cwd',
              }),
            ),
            mode: typebox.Type.Optional(
              typebox.Type.String({
                description:
                  "Hands tier: 'read' (default; read/grep/find/ls) or 'write' (adds edit/write/bash for coding work in its own worktree)",
              }),
            ),
            timeout: typebox.Type.Optional(
              typebox.Type.Number({
                description:
                  'Timeout in seconds for this task; omit for no timeout (PI_STUDIO_SUBAGENT_TIMEOUT_MS / PI_STUDIO_SUBAGENT_WRITE_TIMEOUT_MS set operator-level caps)',
              }),
            ),
            branch: typebox.Type.Optional(
              typebox.Type.String({
                description:
                  'Informational branch name for write tasks, recorded in results; you manage the branch yourself',
              }),
            ),
          }),
          { description: `Up to ${MAX_TASKS} tasks, run in parallel`, minItems: 1, maxItems: MAX_TASKS },
        ),
      }),
      async execute(_id, params, signal, onUpdate) {
        const runs = await runTasks(agentId, params.tasks ?? [], { onUpdate, signal });
        const done = runs.filter((r) => r.status === 'completed').length;
        const failed = runs.length - done;
        const body = runs
          .map((r) => {
            const file = resultPathFor(r);
            const onDisk = existsSync(file);
            const transcript = transcriptPathFor(r);
            const transcriptOnDisk = r.status !== 'completed' && existsSync(transcript);
            const head = `[${r.label}] ${r.status}${r.error ? `: ${r.error}` : ''}${
              onDisk ? ` - full result: ${file}` : ''
            }${transcriptOnDisk ? ` - transcript: ${transcript}` : ''}`;
            return r.result ? `${head}\n${truncate(r.result, TOOL_RESULT_CAP, onDisk ? file : '')}` : head;
          })
          .join('\n\n');
        const text = `sub-agents: ${done} completed, ${failed} failed\n\n${body}`;
        if (done === 0 && failed > 0) throw new Error(text);
        return {
          content: [{ type: 'text', text }],
        };
      },
    });

    const workflowTool = sdk.defineTool({
      name: 'workflow',
      label: 'Workflow',
      description: [
        'Run a deterministic multi-step workflow of sub-agents from a JSON spec (read-only unless a node sets mode write).',
        'Nodes inherit this session\'s model and thinking level by default; overrides must be provider-qualified "provider/model"',
        'plus an explicit thinking level (bare model ids are rejected as ambiguous across providers).',
        'Set spec.tier or per-node tier to "high"|"mid"|"low" to run nodes on the model configured in Model Configs -',
        'the tier supplies model and thinking; an explicit node model+thinking overrides the workflow tier; unconfigured tiers fail the node.',
        'Nodes accept timeout in seconds; omitted timeout means unbounded (PI_STUDIO_SUBAGENT_TIMEOUT_MS /',
        'PI_STUDIO_SUBAGENT_WRITE_TIMEOUT_MS set operator-level caps).',
        'On models whose thinking ladder lacks off (e.g. flash tiers), off/minimal map to the model floor instead of failing.',
        'Nodes run in dependency order (needs edges); nodes sharing a dependency wave run in parallel.',
        'A node prompt can reference upstream results with {{nodeId}}; a node with forEach splits an upstream result',
        'into entries and runs once per entry with {{item}}. Deterministic: the engine executes the plan, no runtime replanning.',
        'Like subagent, this call is synchronous and blocking: you cannot think, act, or reply while nodes run.',
        'Write nodes must each get their own task-worktree cwd (one writer per worktree); they never commit or merge.',
      ].join(' '),
      promptSnippet:
        'workflow: run a JSON-defined DAG of sub-agents (parallel waves, result references, forEach fan-out)',
      promptGuidelines: [
        'For multi-step plans with dependencies, prefer the workflow tool over ad-hoc subagent calls - it is deterministic and each node result is saved for review.',
        'The workflow call blocks until the whole DAG finishes or fails - never plan to keep working while it runs.',
        'For build pipelines: plan (read) -> implement (write, one task-worktree cwd per node) -> verify (write, run checks) -> review (read); merge task branches into your dev branch yourself afterwards.',
        "Set thinking per node deliberately - omitting model and thinking inherits this session's model and thinking; override only with a provider-qualified model plus explicit thinking; non-reasoning models accept only off.",
        'Quick model routing: spec.tier or per-node tier ("high"|"mid"|"low") runs nodes on the Model Configs tier - the tier supplies model and thinking, explicit node model+thinking overrides it, unconfigured tiers fail the node.',
        'On ladders without off (flash tiers) off/minimal map to the model floor; a per-node timeout in seconds bounds a node explicitly.',
        'Validate the plan shape before calling: node ids unique, needs acyclic, references existing nodes, model overrides provider-qualified with thinking stated.',
        'If this tool fails, confuses you, or forces a workaround, file grounded feedback with the forum skill (post to topic tool:workflow, quoting the failing call via --excerpt); check that topic for known issues and workarounds before heavy use.',
      ],
      parameters: typebox.Type.Object({
        spec: typebox.Type.Object(
          {},
          {
            description:
              'Workflow spec: { name?, output?, tier? ("high"|"mid"|"low"; workflow default model tier from Model Configs), nodes: [{ id, prompt, model? ("provider/model"; omit to inherit the session model - bare ids rejected), thinking? (required when model is set; inherits session thinking otherwise), tier? ("high"|"mid"|"low"; overrides the workflow tier; mutually exclusive with model/thinking), needs?: string[], forEach?: nodeId, cwd?, role?, mode?: "read"|"write", branch?, timeout?: seconds, onFailure?: "fail"|"continue" }] }',
            additionalProperties: true,
          },
        ),
      }),
      async execute(_id, params, signal, onUpdate) {
        const r = await runWorkflow(agentId, params.spec, { onUpdate, signal });
        const head = r.ok
          ? `workflow '${r.name}' completed`
          : `workflow '${r.name}' did not complete: ${r.error}`;
        const outputFiles = (r.outputFiles ?? []).filter((f) => existsSync(f));
        const body = [
          `nodes:`,
          ...r.nodes.map((l) => `  ${l}`),
          '',
          `output (${r.name}/${r.ok ? 'ok' : 'incomplete'}):`,
          truncate(r.output, TOOL_RESULT_CAP, outputFiles[0] ?? ''),
        ];
        if (outputFiles.length > 0) body.push('', `full results on disk: ${outputFiles.join(' ')}`);
        const text = `${head}\n${body.join('\n')}`;
        if (!r.ok) throw new Error(text);
        return { content: [{ type: 'text', text }] };
      },
    });

    return [subagentTool, workflowTool];
  }

  function readChildRow(parentId, childId) {
    const dir = path.join(sessionsRoot, SUBAGENTS_DIRNAME, parentId, childId);
    const resultPath = path.join(dir, 'result.json');
    let meta = null;
    try {
      meta = JSON.parse(readFileSync(resultPath, 'utf8'));
    } catch {
      meta = null;
    }
    if (!meta) {
      if (!existsSync(path.join(dir, 'transcript.jsonl'))) return null;
      meta = { id: childId, parent: parentId, status: 'running', label: childId, prompt: '' };
    }
    let bytes = 0;
    try {
      for (const f of readdirSync(dir)) bytes += statSync(path.join(dir, f)).size;
    } catch {}
    return {
      parent: parentId,
      id: childId,
      kind: meta.kind ?? 'subagent',
      label: meta.label ?? childId,
      status: runs.get(childId)?.status ?? meta.status ?? 'unknown',
      role: meta.role ?? null,
      model: meta.model ?? null,
      thinking: meta.thinking ?? null,
      prompt: String(meta.prompt ?? '').slice(0, 120),
      error: meta.error ?? '',
      resultPreview: String(meta.result ?? '').slice(0, RESULT_PREVIEW_CHARS),
      startedAt: meta.startedAt ?? null,
      finishedAt: meta.finishedAt ?? null,
      bytes,
    };
  }

  function list({ session = null } = {}) {
    const root = path.join(sessionsRoot, SUBAGENTS_DIRNAME);
    const out = [];
    const parents = session
      ? [parentFolderId(session)]
      : existsSync(root)
        ? readdirSync(root, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name)
        : [];
    for (const p of parents) {
      const pdir = path.join(root, p);
      if (!existsSync(pdir)) continue;
      for (const e of readdirSync(pdir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const row = readChildRow(p, e.name);
        if (!row) continue;
        const live = runs.get(row.id);
        if (live) {
          row.status = live.status;
          row.label = live.label;
          row.kind = live.kind;
        }
        out.push(row);
      }
    }
    const seen = new Set(out.map((r) => r.id));
    for (const run of runs.values()) {
      if (seen.has(run.id)) continue;
      if (session && parentFolderId(run.parent) !== parentFolderId(session)) continue;
      out.push({
        parent: parentFolderId(run.parent),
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

  function gc({ session = null, before = null, all = false, dryRun = false, isLive = () => false } = {}) {
    if (!session && !before && !all) {
      return { ok: false, error: 'choose a target: --session <id>, --before <duration|ts>, or --all' };
    }
    const root = path.join(sessionsRoot, SUBAGENTS_DIRNAME);
    if (!existsSync(root)) return { ok: true, dryRun, removed: [], bytes: 0 };
    const cutoff = parseBefore(before);
    if (before && cutoff === null) return { ok: false, error: `cannot parse --before '${before}'` };
    const parents = session
      ? [parentFolderId(session)]
      : readdirSync(root, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name);
    const removed = [];
    const touchedParents = new Set();
    let bytes = 0;
    for (const p of parents) {
      const pdir = path.join(root, p);
      if (!existsSync(pdir)) continue;
      touchedParents.add(pdir);
      for (const e of readdirSync(pdir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const dir = path.join(pdir, e.name);
        const row = readChildRow(p, e.name);
        if (!row) continue;
        if (runs.has(row.id)) continue;
        if (isLive(row.id, row)) continue;
        if (row.status === 'running') continue;
        if (cutoff !== null) {
          const ts = row.finishedAt ?? row.startedAt ?? 0;
          if (!ts || ts > cutoff) continue;
        }
        try {
          bytes += row.bytes;
          if (!dryRun) rmSync(dir, { recursive: true, force: true });
          removed.push({ parent: p, id: e.name, label: row.label, status: row.status, bytes: row.bytes });
        } catch (err) {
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
    return { ok: true, dryRun, removed, bytes };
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

  function abortForParent(parentAgentId) {
    const ids = byParent.get(parentAgentId);
    if (!ids || ids.size === 0) return 0;
    let n = 0;
    for (const id of ids) {
      const run = runs.get(id);
      if (run?.status !== 'running' && run?.status !== 'queued') continue;
      n++;
      run.status = 'aborted';
      run.error = 'parent aborted';
      try {
        run.childSession?.abort?.()?.catch?.(() => {});
      } catch {}
    }
    return n;
  }

  function sweepInterrupted() {
    const root = path.join(sessionsRoot, SUBAGENTS_DIRNAME);
    if (!existsSync(root)) return 0;
    let n = 0;
    for (const p of readdirSync(root, { withFileTypes: true })) {
      if (!p.isDirectory()) continue;
      const pdir = path.join(root, p.name);
      for (const e of readdirSync(pdir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const resultPath = path.join(pdir, e.name, 'result.json');
        if (!existsSync(resultPath)) continue;
        try {
          const meta = JSON.parse(readFileSync(resultPath, 'utf8'));
          if (meta.kind === 'swarm') continue;
          if (meta.status !== 'running') continue;
          meta.status = 'interrupted';
          meta.error = 'backend restarted while the sub-agent was running';
          meta.updatedAt = nowLabel();
          writeFileSync(resultPath, `${JSON.stringify(meta, null, 2)}\n`);
          n++;
        } catch {}
      }
    }
    return n;
  }

  function setLimits(next) {
    governor.setLimits(next ?? {});
  }

  return { toolsFor, runTasks, runWorkflow, list, gc, abortForParent, sweepInterrupted, setLimits };
}
