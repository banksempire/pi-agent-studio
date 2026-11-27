import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SlotGovernor } from './governor.mjs';
import { FORUM_MAINTAINER_CAPABILITY } from './registry.mjs';
import { sdk, supportedThinkingLevels, textOf, typebox } from './sdk-bridge.mjs';
import { sweepRunServices } from './teardown.mjs';
import {
  applyItem,
  interpolatePrompt,
  previewOf,
  resolveTier,
  splitForEachEntries,
  validateSpec,
} from './workflow-engine.mjs';

export const SUBAGENTS_DIRNAME = '_subagents';
export const CHILD_TOOLS = ['read', 'grep', 'find', 'ls', 'forum-read', 'forum-write'];
export const CHILD_TOOLS_WRITE = [...CHILD_TOOLS, 'edit', 'write', 'bash'];
export { FORUM_MAINTAINER_CAPABILITY };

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
  'The read tool caps each result (2000 lines / 50KB) - when the result footer shows "lines X-Y of Z" with Z > Y you have only part of the file: continue with offset until complete, or scope your report to what you read.',
  'grep resolves glob against the session root, never against path - put the directory in path and keep only filename patterns in glob (e.g. "*.cjs"); zero matches with a directory-prefixed glob means this trap: retry with the directory moved into path.',
  'If your toolset has forum-write, post questions, blockers, and friction as run-thread notes while you work; your final message stays self-contained and adds one line noting anything important you posted.',
  'Do not spawn further agents. Do not prefix shell paths with cd - work from your current directory.',
].join(' ');

export const SUBAGENT_CONTRACT_WRITE = [
  'You are a hands-on sub-agent spawned by a coordinator to do coding work.',
  'Work only inside your current directory.',
  'The read tool caps each result (2000 lines / 50KB) - when the result footer shows "lines X-Y of Z" with Z > Y you have only part of the file: continue with offset until complete, or scope your report to what you read.',
  'grep resolves glob against the session root, never against path - put the directory in path and keep only filename patterns in glob (e.g. "*.cjs"); zero matches with a directory-prefixed glob means this trap: retry with the directory moved into path.',
  'Never git commit, git push, or create branches or worktrees - the coordinator owns version control.',
  'Run the checks relevant to your change before finishing.',
  'If your toolset has forum-write, post questions, blockers, and friction as run-thread notes while you work; your final message stays self-contained and adds one line noting anything important you posted.',
  'Your final message is the only thing the coordinator receives - end with a structured summary:',
  'files changed, what and why, checks run with results, anything deferred.',
  'Do not spawn further agents. Do not prefix shell paths with cd - work from your current directory.',
].join(' ');

function nowLabel() {
  return new Date().toISOString();
}

function deferred() {
  let resolve = null;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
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

const NOTE_KINDS = ['question', 'blocker', 'friction', 'decision', 'fyi'];
const NOTE_KIND_LIST = NOTE_KINDS.join('|');
const NOTE_BODY_CHARS = 2000;
const RUN_BODY_PREVIEW_CHARS = 600;
const RUN_KIND_TOKENS = ['plan', 'roster', 'prompt', 'result', 'summary', 'note'];
const RUN_KIND_LIST = RUN_KIND_TOKENS.join('|');
const SCREEN_STATUSES = ['open', 'confirmed', 'addressed', 'wontfix', 'unresolved', 'all'];
const DIGEST_STATUSES = ['open', 'confirmed', 'addressed', 'wontfix', 'all'];
const SHOW_RESULT_MAX_LINES = 2000;
const SHOW_RESULT_MAX_BYTES = 50 * 1024;
const FORUM_UNCONFIGURED =
  'forum store is not configured on this backend (PI_STUDIO_FORUM_DIR / FORUM_ROOT unset) - the forum is unavailable, keep everything in your messages';

function collapseText(text, cap = RUN_BODY_PREVIEW_CHARS) {
  const t = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > cap ? `${t.slice(0, cap)}…` : t;
}

function authorMatches(entry, handle) {
  const h = String(handle ?? '').trim();
  if (!h) return true;
  const a = String(entry.author ?? '');
  return a === h || a.startsWith(`${h}#`);
}

function entryMatches(entry, author, kinds) {
  return authorMatches(entry, author) && (!kinds || kinds.has(entry.kind));
}

function subtreeMatches(entries, id, author, kinds) {
  return entries.some(
    (e) =>
      e.parent_id === id && (entryMatches(e, author, kinds) || subtreeMatches(entries, e.id, author, kinds)),
  );
}

function requireStatus(value, command, allowed = SCREEN_STATUSES) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) throw new Error(`${command}: status is required (one of: ${allowed.join('|')})`);
  if (!allowed.includes(s)) {
    throw new Error(`${command}: invalid status '${value}' (one of: ${allowed.join('|')})`);
  }
  return s;
}

function runKindSet(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) {
    throw new Error(
      `run: kind is required (comma-separated kinds from: ${RUN_KIND_LIST}, or 'all' for no filter)`,
    );
  }
  if (raw === 'all') return null;
  const tokens = raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const bad = tokens.filter((t) => !RUN_KIND_TOKENS.includes(t));
  if (tokens.length === 0 || bad.length > 0) {
    throw new Error(
      `run: invalid kind '${raw}' (comma-separated kinds from: ${RUN_KIND_LIST}, or 'all' for no filter)`,
    );
  }
  const set = new Set();
  for (const token of tokens) {
    if (token === 'note') {
      set.add('note');
      for (const k of NOTE_KINDS) set.add(k);
    } else {
      set.add(token);
    }
  }
  return set;
}

function runEntryHead(e) {
  return `#${e.id} [${e.kind}] [${e.status}] ${e.author}${e.title ? ` — ${e.title}` : ''}`;
}

function runEntryBlock(e, indent = '') {
  return [
    `${indent}${runEntryHead(e)}`,
    `${indent}    ${new Date(e.ts).toISOString()} · ${collapseText(e.body)}`,
  ];
}

function renderRunFlat(entries, author, kinds) {
  const lines = [];
  for (const e of [...entries].sort((a, b) => a.id - b.id)) {
    if (!entryMatches(e, author, kinds)) continue;
    lines.push(...runEntryBlock(e));
  }
  return lines;
}

function renderRunTree(entries, parentId, indent, author, kinds) {
  const lines = [];
  for (const e of entries.filter((x) => x.parent_id === parentId).sort((a, b) => a.id - b.id)) {
    if (!entryMatches(e, author, kinds) && !subtreeMatches(entries, e.id, author, kinds)) continue;
    lines.push(`${indent}→ ${runEntryHead(e)}`);
    lines.push(`${indent}    ${new Date(e.ts).toISOString()} · ${collapseText(e.body)}`);
    lines.push(...renderRunTree(entries, e.id, `${indent}  `, author, kinds));
  }
  return lines;
}

function renderRunThread(thread, tree, author, kinds) {
  const lines = [`== run thread ${thread.slug} (root #${thread.root.id}) ==`];
  if (!kinds) lines.push(...runEntryBlock(thread.root));
  else lines.push(runEntryHead(thread.root));
  const rest = thread.entries.filter((e) => e.id !== thread.root.id);
  const body = tree
    ? renderRunTree(rest, thread.root.id, '', author, kinds)
    : renderRunFlat(rest, author, kinds);
  lines.push(...(body.length > 0 ? body : ['(no matching entries)']));
  return `${lines.join('\n')}\n`;
}

function sliceLines(text, offset, limit) {
  const lines = String(text ?? '').split('\n');
  const start = Math.min(Math.max(0, Math.trunc(Number(offset) || 0)), lines.length);
  const n = Number(limit);
  const count =
    Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), lines.length - start) : lines.length - start;
  const picked = lines.slice(start, start + count);
  return `lines ${start + 1}-${start + picked.length} of ${lines.length}\n${picked.join('\n')}`;
}

function showPaged(rendered, offset, limit) {
  const all = String(rendered ?? '').split('\n');
  const start = Math.min(Math.max(0, Math.trunc(Number(offset) || 0)), all.length);
  const n = Number(limit);
  const userLimited = Number.isFinite(n) && n > 0;
  const endWanted = Math.min(all.length, start + (userLimited ? Math.trunc(n) : SHOW_RESULT_MAX_LINES));
  let end = endWanted;
  let bytes = 0;
  let cut = start;
  while (cut < end) {
    const size = Buffer.byteLength(all[cut], 'utf8') + 1;
    if (cut > start && bytes + size > SHOW_RESULT_MAX_BYTES) break;
    bytes += size;
    cut += 1;
  }
  end = Math.min(end, cut);
  const picked = all.slice(start, end);
  let bodyText = picked.join('\n');
  if (end === start + 1 && end < endWanted) {
    bodyText = `${byteSafeCut(bodyText, SHOW_RESULT_MAX_BYTES)}\n… [this single line exceeds the ${SHOW_RESULT_MAX_BYTES}-byte budget - cut here; page it with limit/offset or read the full entry file with bash]`;
  }
  const head = `lines ${start + 1}-${end} of ${all.length}`;
  if (end >= all.length || (userLimited && end === endWanted)) return `${head}\n${bodyText}`;
  return `${head}\n${bodyText}\n… [truncated - showing lines ${start + 1}-${end} of ${all.length} - use offset=${end} to continue]`;
}

function runHeadCount(text) {
  return (String(text ?? '').match(/(^|\n) *(?:→ )?#\d+ \[/g) ?? []).length;
}

function capRunResult(text) {
  const t = String(text ?? '');
  if (t.length <= TOOL_RESULT_CAP) return t;
  const kept = t.slice(0, TOOL_RESULT_CAP);
  const total = runHeadCount(t);
  const shown = runHeadCount(kept);
  const remedy = 'narrow with kind= or fetch full entries with show id=<post id>';
  const tail =
    total > shown
      ? `… [truncated - ${total - shown} of ${total} matching run entries cut by the ${TOOL_RESULT_CAP}-char cap - ${remedy}]`
      : `… [truncated at the ${TOOL_RESULT_CAP}-char cap - ${remedy}]`;
  return `${kept}\n${tail}`;
}

function capBoardResult(text, remedy) {
  const t = String(text ?? '');
  if (t.length <= TOOL_RESULT_CAP) return t;
  return `${t.slice(0, TOOL_RESULT_CAP)}\n… [truncated at the ${TOOL_RESULT_CAP}-char cap - ${remedy}]`;
}

function byteSafeCut(text, maxBytes) {
  let bytes = 0;
  let cut = 0;
  while (cut < text.length) {
    const code = text.codePointAt(cut);
    const width = code >= 0x10000 ? 4 : code >= 0x800 ? 3 : code >= 0x80 ? 2 : 1;
    if (bytes + width > maxBytes) break;
    bytes += width;
    cut += code >= 0x10000 ? 2 : 1;
  }
  return text.slice(0, cut);
}

function notePreview(body, id) {
  const t = String(body ?? '');
  return t.length > NOTE_BODY_CHARS
    ? `${t.slice(0, NOTE_BODY_CHARS)}… [truncated - full note text: forum-read show id=${id}]`
    : t;
}

export function createSubagentManager({
  sessionsRoot,
  getSession = () => null,
  limits = {},
  governor: sharedGovernor = null,
  resolveTierConfig = null,
  forumStore = null,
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

  function childForumTools(run) {
    return [buildForumReadTool(run), buildForumWriteTool({ run })];
  }

  async function forumOp(op, what) {
    try {
      return await op();
    } catch (e) {
      console.error(`[subagents] forum ${what} failed:`, e?.message ?? e);
      return null;
    }
  }

  function rosterBodyOf(run) {
    const lines = [`handle: ${run.forumHandle}`, `node: ${run.nodeId}`];
    if (run.item != null) lines.push(`item: ${run.item}`);
    if (run.modelApplied) lines.push(`model: ${run.modelApplied}`);
    if (run.thinkingApplied) lines.push(`thinking: ${run.thinkingApplied}`);
    lines.push(`mode: ${run.mode}`);
    if (run.cwd) lines.push(`cwd: ${run.cwd}`);
    return lines.join('\n');
  }

  function promptBodyOf(run) {
    const contract = run.mode === 'write' ? SUBAGENT_CONTRACT_WRITE : SUBAGENT_CONTRACT;
    return [`role: ${run.role ?? '-'}`, `contract: ${contract}`, '', run.prompt].join('\n');
  }

  async function journalChildPosts(run, itemIndex) {
    if (run.forumThread == null) return;
    const roster = await forumOp(
      () =>
        forumStore.runPost({
          run: run.forumThread,
          kind: 'roster',
          title: run.forumHandle,
          body: rosterBodyOf(run),
          authorInfo: {
            role: 'engine',
            node: run.nodeId,
            ...(itemIndex != null ? { item: String(itemIndex) } : {}),
            ...(run.modelApplied ? { model: run.modelApplied } : {}),
          },
        }),
      'roster post',
    );
    const promptEntry = await forumOp(
      () =>
        forumStore.runPost({
          run: run.forumThread,
          kind: 'prompt',
          title: run.forumHandle,
          body: promptBodyOf(run),
          authorInfo: { role: 'engine', node: run.nodeId, session: run.id },
        }),
      'prompt post',
    );
    if (roster) run.forumPosts.roster = roster.id;
    if (promptEntry) run.forumPosts.prompt = promptEntry.id;
  }

  async function resolveThreadRoot(parentAgentId, norm, spec) {
    if (norm.thread != null) {
      const t = await forumStore.runThread(norm.thread);
      return t.root.id;
    }
    const root = await forumStore.startRun({
      title: norm.name,
      body: `${norm.name}\n${JSON.stringify(spec, null, 2)}`,
      authorInfo: { role: 'engine', session: parentAgentId },
    });
    return root.id;
  }

  function resultPostBodyOf(node, list, r, isForEach = false) {
    if (!r) return 'skipped: node never launched';
    if (r.status === 'skipped') return r.error || 'skipped';
    if (list.length > 0 && (isForEach || list.length > 1)) {
      return list
        .map((run, i) => {
          const body = run.status === 'completed' ? (run.result ?? '') : `${run.status}: ${run.error ?? ''}`;
          return `## item ${i + 1}: ${run.item ?? ''}\n${body}`;
        })
        .join('\n\n');
    }
    if (r.status === 'completed') return r.text || `(node ${node.id} completed with empty output)`;
    return `${r.status}: ${r.error ?? ''}`;
  }

  async function runSummarizer(parentAgentId, parent, norm, threadId, onUpdate) {
    const tiered = resolveTier(null, 'low', resolveTierConfig);
    if (tiered.error) return '';
    const resolved = resolveModelAndThinking(parent, tiered.model, tiered.thinking);
    if (resolved.error) return '';
    const run = {
      id: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
      parent: parentAgentId,
      kind: 'workflow',
      label: `${norm.name}:summarizer`,
      role: null,
      prompt: [
        `You are the run summarizer for workflow '${norm.name}'.`,
        `Read the run thread with the forum-read tool (run root ${threadId} kind=all) - it holds the plan root, roster, prompt, result, and note entries.`,
        'Produce the run summary: per-node status, failures, counts of open question/blocker/friction notes posted in the thread, key outcomes.',
        'Your final message is posted verbatim as the summary entry of the thread - end with the summary text itself.',
      ].join(' '),
      model: tiered.model ?? null,
      tier: 'low',
      modelApplied: resolved.model ? modelKeyOf(resolved.model).model : null,
      thinking: tiered.thinking ?? null,
      thinkingApplied: resolved.thinking?.level ?? null,
      cwd: null,
      mode: 'read',
      branch: null,
      timeoutSec: 300,
      timeoutMs: null,
      timedOut: false,
      errorDetail: null,
      nodeId: 'summarizer',
      forumThread: threadId,
      forumHandle: 'summarizer',
      forumPosts: {},
      item: null,
      status: 'queued',
      result: '',
      error: '',
      startedAt: null,
      finishedAt: null,
    };
    await journalChildPosts(run, null);
    await runOne(run, {
      parentSession: parent,
      modelRuntime: parent.modelRuntime,
      model: resolved.model,
      thinkingLevel: resolved.thinking?.level ?? undefined,
      onUpdate,
    });
    if (run.status !== 'completed' || !run.result) return '';
    await forumOp(
      () =>
        forumStore.runPost({
          run: threadId,
          kind: 'summary',
          title: `${norm.name}: summary`,
          body: run.result,
          authorInfo: { role: 'engine', node: 'summarizer' },
        }),
      'summary post',
    );
    return run.result;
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
      customTools: forumStore ? childForumTools(run) : [],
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
    const slot = await governor.waitForSlot(modelKeyOf(model), writeLane, run.parent);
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
            forumThread: run.forumThread ?? null,
            forumHandle: run.forumHandle ?? null,
            forumPosts: run.forumPosts ?? null,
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

  async function runWorkflow(parentAgentId, spec, { onUpdate, signal } = {}) {
    const parent = getSession(parentAgentId);
    if (!parent) throw new Error('parent session is not live');
    const v = validateSpec(spec);
    if (!v.ok) throw new Error(`invalid workflow spec: ${v.error}`);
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
    let threadId = null;
    if (forumStore) threadId = await resolveThreadRoot(parentAgentId, norm, spec);
    const postIds = new Map();
    const postedNodes = new Set();
    const postResultEntry = async (nodeId) => {
      postedNodes.add(nodeId);
      const r = results.get(nodeId);
      const node = byId.get(nodeId);
      const list = instances.get(nodeId) ?? [];
      const created = await forumOp(
        () =>
          forumStore.runPost({
            run: threadId,
            kind: 'result',
            title: `${nodeId}: ${r?.status ?? 'skipped'}`,
            body: resultPostBodyOf(node, list, r, node?.forEach != null),
            truncatePointer: list.length > 0 ? list.map(resultPathFor).join(', ') : null,
            authorInfo: { role: 'engine', node: nodeId },
          }),
        'result post',
      );
      if (created) postIds.set(nodeId, created.id);
    };
    const upstreamSection = (node) => {
      if (node.needs.length === 0) return '';
      const lines = ['Upstream posts (fetch full text with the forum-read tool, show post id):'];
      for (const need of node.needs) {
        const postId = postIds.get(need);
        const r = results.get(need);
        if (postId == null || !r) continue;
        lines.push(
          `- post #${postId} — node '${need}' (node:${need}) ${r.status} — preview: ${previewOf(r.text)}`,
        );
      }
      if (lines.length === 1) return '';
      lines.push('Previews truncate: fetch a post full text with forum-read before relying on it.');
      return lines.join('\n');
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
          });
        }
        if (threadId != null) await postResultEntry(nodeId);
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
        const tiered = node.model ? { tier: null } : resolveTier(norm.tier, node.tier, resolveTierConfig);
        if (tiered.error) {
          results.set(nodeId, { status: 'failed', text: '', error: tiered.error });
          return;
        }
        const wantedModel = tiered.tier ? tiered.model : node.model;
        const wantedThinking = tiered.tier ? (node.thinking ?? tiered.thinking) : node.thinking;
        const resolved = resolveModelAndThinking(parent, wantedModel, wantedThinking);
        if (resolved.error) {
          results.set(nodeId, { status: 'failed', text: '', error: resolved.error });
          return;
        }
        const model = resolved.model;
        const thinking = resolved.thinking;
        const instanceJobs = [];
        const launch = async (suffix, item, itemIndex) => {
          const prompt = applyItem(interpolatePrompt(node.prompt, results, postIds), item ?? '');
          const manifest = threadId != null ? upstreamSection(node) : '';
          const run = {
            id: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
            parent: parentAgentId,
            kind: 'workflow',
            label: `${norm.name}:${nodeId}${suffix}`,
            role: node.role ?? null,
            prompt: manifest ? `${prompt}\n\n${manifest}` : prompt,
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
            forumThread: threadId,
            forumHandle: `node:${nodeId}${suffix}`,
            forumPosts: threadId != null ? {} : null,
            item: item ?? null,
            status: 'queued',
            result: '',
            error: '',
            startedAt: null,
            finishedAt: null,
          };
          await journalChildPosts(run, itemIndex);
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
          for (const [i, item] of items.entries()) await launch(`#${i + 1}`, item, i + 1);
        } else {
          await launch('', null, null);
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
    if (threadId != null) {
      for (const n of norm.nodes) {
        if (!postedNodes.has(n.id)) await postResultEntry(n.id);
      }
    }
    let summary = '';
    if (forumStore && threadId != null && !signal?.aborted) {
      summary = await runSummarizer(parentAgentId, parent, norm, threadId, onUpdate);
    }
    if (forumStore && threadId != null) {
      await forumOp(() => forumStore.archiveRun(threadId), 'run archive');
    }
    let notes = [];
    if (forumStore && Number.isInteger(threadId)) {
      const readBack = await forumOp(() => forumStore.runThread(threadId), 'run notes read-back');
      notes = (readBack?.entries ?? [])
        .filter((e) => NOTE_KINDS.includes(e.kind))
        .sort((a, b) => a.id - b.id)
        .map((e) => ({ id: e.id, kind: e.kind, author: e.author, body: notePreview(e.body, e.id) }));
    }
    const output = results.get(norm.output);
    const nodeLines = norm.nodes.map((n) => {
      const r = results.get(n.id);
      return `${r ? r.status : 'skipped'}\t${n.id}${r?.error ? ` (${r.error})` : ''}`;
    });
    return {
      name: norm.name,
      ok: !countedFailure && !signal?.aborted && output?.status === 'completed',
      error: signal?.aborted
        ? 'parent aborted'
        : (countedFailure ??
          (output?.status !== 'completed' ? `output node '${norm.output}' did not complete` : '')),
      output: output?.text ?? '',
      nodes: nodeLines,
      outputFiles: (instances.get(norm.output) ?? []).map((r) => resultPathFor(r)),
      thread: threadId,
      posts: Object.fromEntries(postIds),
      notes,
      summary,
    };
  }

  function buildForumReadTool(run = null) {
    const child = run !== null;
    return sdk.defineTool({
      name: 'forum-read',
      label: 'Forum read',
      description: [
        'Read the shared forum board and workflow run threads.',
        'Commands: show (a topic slug - status required - or a post id with optional depth; body paging via offset/limit),',
        'search (board text search - status required, all = no filtering),',
        child
          ? 'run (list the entries of a run thread, flat or as a tree, filterable by author handle; kind required - comma-separated or all; omit root to list your own run thread),'
          : 'run (list the entries of a run thread, flat or as a tree, filterable by author handle; kind required - comma-separated or all),',
        'list (board roots - status required), digest (prioritized board digest with telemetry join - status required), topics (board overview).',
        'Blank or missing screening params (status, run kind) are errors naming the valid values.',
        'Reads are unrestricted: children may read board topics and other run threads too.',
        'Before heavy use of a PAS tool or a skill, show its tool:/skill: topic - known issues and workarounds live there.',
      ].join(' '),
      promptSnippet:
        'forum-read: read forum board topics and workflow run threads (show/search/run/list/digest/topics; kind/status screening required)',
      parameters: typebox.Type.Object({
        command: typebox.Type.Union(
          [
            typebox.Type.Literal('show'),
            typebox.Type.Literal('search'),
            typebox.Type.Literal('run'),
            typebox.Type.Literal('list'),
            typebox.Type.Literal('digest'),
            typebox.Type.Literal('topics'),
          ],
          { description: 'which read to perform' },
        ),
        topic: typebox.Type.Optional(
          typebox.Type.String({ description: 'topic slug (show; requires status)' }),
        ),
        id: typebox.Type.Optional(
          typebox.Type.Integer({
            description: 'post id - show that single post (works for run posts too) (show)',
          }),
        ),
        depth: typebox.Type.Optional(
          typebox.Type.Integer({
            description: 'show by id: neighborhood levels around the post (0 = the post alone) (show)',
          }),
        ),
        root: typebox.Type.Optional(
          typebox.Type.Integer({
            description: child
              ? 'run root post id (run); omit to list your own run thread'
              : 'run root post id (run)',
          }),
        ),
        query: typebox.Type.Optional(typebox.Type.String({ description: 'search text (search)' })),
        author: typebox.Type.Optional(
          typebox.Type.String({
            description: 'filter by author handle, e.g. node:imp or node:imp#2 (run)',
          }),
        ),
        kind: typebox.Type.Optional(
          typebox.Type.String({
            description:
              'filter by entry kind (run: comma-separated plan|roster|prompt|result|summary|note, or all = unfiltered; list: single kind)',
          }),
        ),
        status: typebox.Type.Optional(
          typebox.Type.String({
            description:
              'screening status, required (show/list/search: open|confirmed|addressed|wontfix|unresolved|all - all = no filtering; digest: open|confirmed|addressed|wontfix|all)',
          }),
        ),
        includeArchived: typebox.Type.Optional(
          typebox.Type.Boolean({ description: 'include archived topics (search)' }),
        ),
        tree: typebox.Type.Optional(
          typebox.Type.Boolean({
            description: 'render the run thread as a reply tree instead of a flat list (run)',
          }),
        ),
        offset: typebox.Type.Optional(
          typebox.Type.Integer({
            description: 'line offset into the rendered result, for paging (show, run)',
          }),
        ),
        limit: typebox.Type.Optional(
          typebox.Type.Integer({ description: 'max lines returned, for paging (show, run)' }),
        ),
        since: typebox.Type.Optional(
          typebox.Type.String({
            description: 'only threads newer than this (Nd like 7d, or an ISO date) (digest)',
          }),
        ),
        days: typebox.Type.Optional(
          typebox.Type.String({ description: 'telemetry window in days for the digest join (digest)' }),
        ),
      }),
      async execute(_callId, params) {
        if (!forumStore) return { content: [{ type: 'text', text: FORUM_UNCONFIGURED }] };
        try {
          let text;
          switch (params.command) {
            case 'show': {
              let rendered;
              if (params.id !== undefined) {
                rendered = await forumStore.show({ id: params.id, depth: params.depth ?? 0 });
              } else {
                if (typeof params.topic !== 'string' || !params.topic.trim()) {
                  throw new Error('show: pass a topic slug (with status) or a post id');
                }
                rendered = await forumStore.show({
                  topic: params.topic,
                  status: requireStatus(params.status, 'show'),
                });
              }
              text = showPaged(rendered, params.offset, params.limit);
              break;
            }
            case 'search':
              text = capBoardResult(
                await forumStore.search({
                  query: params.query,
                  all: params.includeArchived === true,
                  status: requireStatus(params.status, 'search'),
                }),
                'refine the query or the status= filter',
              );
              break;
            case 'run': {
              const kinds = runKindSet(params.kind);
              const root = params.root ?? (child ? run.forumThread : undefined);
              if (!Number.isInteger(root)) {
                text = child
                  ? 'no run thread is attached to this session yet - keep your report in the final message'
                  : 'run: pass the run root post id (root)';
                break;
              }
              const rendered = renderRunThread(
                await forumStore.runThread(root),
                params.tree === true,
                params.author,
                kinds,
              );
              text = capRunResult(sliceLines(rendered, params.offset, params.limit));
              break;
            }
            case 'list': {
              const status = requireStatus(params.status, 'list');
              text = capBoardResult(
                await forumStore.list({
                  status: status === 'all' || status === 'unresolved' ? undefined : status,
                  kind: params.kind,
                  open: status === 'unresolved' ? true : undefined,
                }),
                'refine the status=/kind= filters',
              );
              break;
            }
            case 'digest': {
              const status = requireStatus(params.status, 'digest', DIGEST_STATUSES);
              text = capBoardResult(
                await forumStore.digest({
                  status: status === 'all' ? undefined : status,
                  since: params.since,
                  topic: params.topic,
                  days: params.days,
                }),
                'refine the status=/since=/topic= filters',
              );
              break;
            }
            case 'topics':
              text = capBoardResult(
                await forumStore.topics(),
                'topics is a bounded overview with no filters',
              );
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

  function buildForumWriteTool({ agentId, maintainer = false, run = null } = {}) {
    const child = run !== null;
    const commands = child
      ? ['note']
      : ['post', 'reply', 'start-run', 'promote', ...(maintainer ? ['status', 'archive'] : [])];
    const author = child ? null : `main:${parentFolderId(agentId)}`;
    const mainInfo = { role: 'main', session: agentId };
    const commandLiterals = commands.map((c) => typebox.Type.Literal(c));
    return sdk.defineTool({
      name: 'forum-write',
      label: 'Forum write',
      description: child
        ? [
            'Post a note into your own workflow run thread (the only write you have).',
            `note: kind ${NOTE_KIND_LIST} - post questions, blockers, friction, decisions, or fyi notes as you work;`,
            'optionally replyTo another post id from the same thread.',
            'Default-on duty: whenever a tool call fails, an instruction misleads you, or you see an improvement opportunity, post a friction note quoting the exact trigger - do not filter - plus a one-line mention in your final message.',
          ].join(' ')
        : [
            'Write to the shared forum board and to workflow run threads.',
            'Commands: post (new board topic entry; tool:/skill: topics require grounding excerpt), reply (respond to a post id),',
            'start-run (create a run thread root; returns the post id to pass as spec.thread),',
            'promote (copy a run-thread note onto a board topic, carrying a provenance link back to the run post)',
            ...(maintainer
              ? [
                  ', status (set a post status), archive (archive a board topic) - you carry the forum-maintainer capability.',
                ]
              : ['.']),
            'Report friction and improvement advice here: kind friction on the tool:/skill: topic of whatever misbehaved or misled you, excerpt quoting the exact tool args/result or instruction text;',
            'kind proposal for improvement ideas (a future agent or the maintainer would act differently after reading it);',
            'reply to an existing thread instead of posting a duplicate.',
          ].join(' '),
      promptSnippet: child
        ? 'forum-write: post a note (question/blocker/friction/decision/fyi) into your own run thread'
        : 'forum-write: post/reply on board topics, start-run threads, promote run notes to the board',
      promptGuidelines: child
        ? [
            'Post a note as soon as you hit a blocker or make a decision others depend on - do not wait until your final message.',
            'Your final message stays self-contained; add one line noting anything important you posted.',
          ]
        : [
            'Post feedback about broken tools or misleading skills (kind friction) and improvement ideas (kind proposal) to tool:/skill: topics, always with an excerpt quoting the trigger.',
            'Start run threads with start-run and pass the returned post id as spec.thread so workflow nodes can read and note into it.',
          ],
      parameters: typebox.Type.Object({
        command: typebox.Type.Union(commandLiterals, { description: 'which write to perform' }),
        topic: typebox.Type.Optional(
          typebox.Type.String({ description: 'board topic slug (post, promote target, archive)' }),
        ),
        kind: typebox.Type.Optional(
          typebox.Type.String({ description: `entry kind (post: any board kind; note: ${NOTE_KIND_LIST})` }),
        ),
        title: typebox.Type.Optional(
          typebox.Type.String({ description: 'entry title (post, note, promote override)' }),
        ),
        body: typebox.Type.Optional(
          typebox.Type.String({ description: 'entry body text (post, reply, note, start-run)' }),
        ),
        id: typebox.Type.Optional(
          typebox.Type.Integer({ description: 'post id (reply target, promote source, status target)' }),
        ),
        replyTo: typebox.Type.Optional(
          typebox.Type.Integer({ description: 'post id in the same run thread to reply to (note)' }),
        ),
        status: typebox.Type.Optional(
          typebox.Type.String({ description: 'new status: open|confirmed|addressed|wontfix (status)' }),
        ),
        excerpt: typebox.Type.Optional(
          typebox.Type.String({
            description: 'grounding excerpt quoting the tool result or instruction (post, reply)',
          }),
        ),
        session: typebox.Type.Optional(
          typebox.Type.String({ description: 'session file path for grounding (post, reply)' }),
        ),
        entry: typebox.Type.Optional(
          typebox.Type.String({ description: 'session entry id for grounding (post, reply)' }),
        ),
      }),
      async execute(_callId, params) {
        if (!forumStore) return { content: [{ type: 'text', text: FORUM_UNCONFIGURED }] };
        if ((params.command === 'status' || params.command === 'archive') && !maintainer) {
          throw new Error(
            `forum-write ${params.command} requires the forum-maintainer capability, which this session does not carry`,
          );
        }
        try {
          if (child) {
            const thread = run.forumThread;
            if (!Number.isInteger(thread)) {
              return {
                content: [
                  {
                    type: 'text',
                    text: 'no run thread is attached to this session yet - put the note content in your final message instead',
                  },
                ],
              };
            }
            if (!NOTE_KINDS.includes(params.kind)) {
              throw new Error(`note kind must be one of ${NOTE_KIND_LIST}`);
            }
            const created = await forumStore.runPost({
              run: thread,
              replyTo: params.replyTo,
              kind: params.kind,
              title: params.title ?? '',
              body: params.body,
              author: run.forumHandle ?? `node:${run.nodeId ?? 'child'}`,
              authorInfo: { role: 'child', node: run.nodeId, model: run.modelApplied ?? run.model },
            });
            return {
              content: [
                {
                  type: 'text',
                  text: `note posted as run post #${created.id} in ${created.topic} (${params.kind})`,
                },
              ],
            };
          }
          switch (params.command) {
            case 'post': {
              const created = await forumStore.post({
                topic: params.topic,
                kind: params.kind,
                title: params.title,
                body: params.body,
                excerpt: params.excerpt,
                session: params.session,
                entry: params.entry,
                author,
                authorInfo: mainInfo,
              });
              return {
                content: [
                  { type: 'text', text: `posted #${created.id} to ${created.topic}: ${created.title}` },
                ],
              };
            }
            case 'reply': {
              const created = await forumStore.reply({
                id: params.id,
                body: params.body,
                kind: params.kind,
                excerpt: params.excerpt,
                session: params.session,
                entry: params.entry,
                author,
                authorInfo: mainInfo,
              });
              return {
                content: [
                  { type: 'text', text: `replied #${created.id} to #${params.id} in ${created.topic}` },
                ],
              };
            }
            case 'start-run': {
              const created = await forumStore.startRun({
                title: params.title,
                body: params.body ?? '',
                author,
                authorInfo: mainInfo,
              });
              return {
                content: [
                  {
                    type: 'text',
                    text: `started run thread #${created.id} (${created.topic}) - attach a workflow with spec.thread: ${created.id}`,
                  },
                ],
              };
            }
            case 'promote': {
              const source = await forumStore.getEntry(params.id);
              const e = source.entry;
              if (e.run == null) {
                throw new Error(
                  `entry #${e.id} is a board post, not a run-thread post - promote only run-thread entries`,
                );
              }
              const g = typeof e.grounding === 'object' && e.grounding ? e.grounding : {};
              const created = await forumStore.post({
                topic: params.topic,
                kind: params.kind || e.kind,
                title: params.title || e.title || `run post #${e.id}`,
                body: `${e.body}\n\n— promoted from run post #${e.id}${e.run ? ` (run thread #${e.run})` : ''} by ${e.author}`,
                excerpt: params.excerpt ?? g.excerpt,
                session: params.session ?? g.session_file,
                entry: params.entry ?? g.entry_id,
                author,
                authorInfo: mainInfo,
              });
              return {
                content: [
                  {
                    type: 'text',
                    text: `promoted run post #${e.id} to board post #${created.id} on ${created.topic}`,
                  },
                ],
              };
            }
            case 'status': {
              const r = await forumStore.setStatus(params.id, params.status, { maintainer: true });
              return { content: [{ type: 'text', text: `#${r.id} status -> ${r.status} (${r.topic})` }] };
            }
            case 'archive': {
              const r = await forumStore.archiveTopic(params.topic, { maintainer: true });
              return { content: [{ type: 'text', text: `archived ${r.topic} (${r.entries} entries)` }] };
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

  function toolsFor(agentId, { capability = null } = {}) {
    const maintainer = capability === FORUM_MAINTAINER_CAPABILITY;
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
        'Nodes run in dependency order: a node launches the moment all of its needs are terminal, so nodes',
        "with no shared needs never wait on each other's completion. A failed node skips its transitive",
        'dependents (they never launch) while unrelated nodes continue; node onFailure "continue" keeps a',
        'failure from counting against the run, spec.failure "abort-all" aborts the whole run on the first',
        'counted failure, and the default (isolate) keeps the run going.',
        'A node prompt can reference upstream results with {{nodeId}}; a node with forEach splits an upstream result',
        'into entries and runs once per entry with {{item}}. Deterministic: the engine executes the plan, no runtime replanning.',
        'Set spec.thread to a forum run-root post id (created via forum-write start-run) to attach the run to that thread -',
        'the engine journals roster/prompt/result/summary posts there, returns thread/posts/notes/summary with run-thread',
        'notes inlined into the result text, and archives the run; without a configured forum store the run proceeds without a thread.',
        'This call is synchronous and blocking: you cannot think, act, or reply while nodes run.',
        'Write nodes must each get their own task-worktree cwd (one writer per worktree); they never commit or merge.',
      ].join(' '),
      promptSnippet:
        'workflow: run a JSON-defined DAG of sub-agents (dependency-ordered nodes, result references, forEach fan-out)',
      promptGuidelines: [
        'For multi-step plans with dependencies, prefer this tool - it is deterministic and each node result is saved for review.',
        'The workflow call runs to natural completion: a failed node skips its transitive dependents while unrelated',
        'nodes continue (spec.failure "abort-all" aborts the whole run instead) - never plan to keep working while it runs.',
        'For build pipelines: plan (read) -> implement (write, one task-worktree cwd per node) -> verify (write, run checks) -> review (read); merge task branches into your dev branch yourself afterwards.',
        "Set thinking per node deliberately - omitting model and thinking inherits this session's model and thinking; override only with a provider-qualified model plus explicit thinking; non-reasoning models accept only off.",
        'Quick model routing: spec.tier or per-node tier ("high"|"mid"|"low") runs nodes on the Model Configs tier - the tier supplies model and thinking, explicit node model+thinking overrides it, unconfigured tiers fail the node.',
        'On ladders without off (flash tiers) off/minimal map to the model floor; a per-node timeout in seconds bounds a node explicitly.',
        'Validate the plan shape before calling: node ids unique, needs acyclic, references existing nodes, model overrides provider-qualified with thinking stated.',
        "If this tool fails, confuses you, or forces a workaround, file grounded feedback with this session's forum-write tool (post to topic tool:workflow, quoting the failing call in excerpt; improvement ideas go there as kind proposal); check that topic for known issues and workarounds before heavy use.",
      ],
      parameters: typebox.Type.Object({
        spec: typebox.Type.Object(
          {},
          {
            description:
              'Workflow spec: { name?, output?, tier? ("high"|"mid"|"low"; workflow default model tier from Model Configs), thread? (positive integer post id of an existing run root from forum-write start-run - the run records itself into that thread), failure? ("isolate"|"abort-all"; node failure mode: isolate (default) skips only the failed node\'s transitive dependents while unrelated nodes continue, abort-all aborts the whole run on the first counted failure), nodes: [{ id, prompt, model? ("provider/model"; omit to inherit the session model - bare ids rejected), thinking? (required when model is set; inherits session thinking otherwise), tier? ("high"|"mid"|"low"; overrides the workflow tier; mutually exclusive with model/thinking), needs?: string[], forEach?: nodeId, cwd?, role?, mode?: "read"|"write", branch?, timeout?: seconds, onFailure?: "fail"|"continue" }] }',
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
        const body = [];
        if (r.summary) body.push(`summary: ${r.summary}`);
        body.push(`nodes:`, ...r.nodes.map((l) => `  ${l}`));
        if (r.thread != null) body.push(`run thread: forum post #${r.thread}`);
        const posts = Object.entries(r.posts ?? {});
        if (posts.length > 0) {
          body.push(`posts: ${posts.map(([node, post]) => `${node}=#${post}`).join(' ')}`);
        }
        if ((r.notes ?? []).length > 0) {
          body.push('notes:');
          for (const n of r.notes) body.push(`  [${n.kind}] ${n.author} (#${n.id})`, `    ${n.body}`);
        }
        body.push(
          '',
          `output (${r.name}/${r.ok ? 'ok' : 'incomplete'}):`,
          truncate(r.output, TOOL_RESULT_CAP, outputFiles[0] ?? ''),
        );
        if (outputFiles.length > 0) body.push('', `full results on disk: ${outputFiles.join(' ')}`);
        const text = `${head}\n${body.join('\n')}`;
        if (!r.ok) throw new Error(text);
        return { content: [{ type: 'text', text }] };
      },
    });

    return [workflowTool, buildForumReadTool(), buildForumWriteTool({ agentId, maintainer })];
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

  return { toolsFor, runWorkflow, list, gc, abortForParent, sweepInterrupted, setLimits };
}
