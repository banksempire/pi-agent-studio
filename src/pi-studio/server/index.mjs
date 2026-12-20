import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, statSync, watch } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getHeapStatistics } from 'node:v8';
import { setEnvWorkspaceRoot } from '../../pi-nest/src/env-manager.mjs';
import { createForumStore, ForumError, resolveForumDir } from '../../pi-nest/src/forum-store.mjs';
import { SlotGovernor } from '../../pi-nest/src/governor.mjs';
import { openJournal } from '../../pi-nest/src/journal.mjs';
import { ensureLayout, layoutPaths } from '../../pi-nest/src/layout.mjs';
import { createLocalClient } from '../../pi-nest/src/local-client.mjs';
import {
  addApiKey,
  applyImplicitNewChatDefault,
  listAuthProviders,
  removeApiKey,
  SdkAuthUnavailableError,
} from '../../pi-nest/src/models.mjs';
import { AgentRegistry, WATCHDOG_INTERVAL_MS } from '../../pi-nest/src/registry.mjs';
import { computeNextDue, Scheduler } from '../../pi-nest/src/scheduler.mjs';
import { compatToolCallView, compatToolName, configureSessionPaths } from '../../pi-nest/src/sdk-bridge.mjs';
import { createSubagentManager, SUBAGENTS_DIRNAME } from '../../pi-nest/src/subagents.mjs';
import { normalizeJobInput, payloadFromInput, validateJob } from './job-input.mjs';
import { createMessageQueue, normalizeAttachments } from './message-queue.mjs';
import { createModelTiersStore } from './model-tiers.mjs';
import { createPeakHoursStore } from './peak-hours.mjs';
import { flagOrEnv, serviceArgs } from './service-args.mjs';
import { createSessionStates } from './session-states.mjs';
import { createWorkspaceStore } from './workspaces.mjs';

ensureLayout();

const PORT = Number(flagOrEnv('port', 'PI_STUDIO_PORT', 7494));
const HOST = flagOrEnv('host', 'PI_STUDIO_HOST', '127.0.0.1');
const NEW_CHAT_CWD = serviceArgs.cwd ?? os.homedir();
if (serviceArgs.cwd) setEnvWorkspaceRoot(serviceArgs.cwd);
const SESSIONS_ROOT = serviceArgs.sessions ?? layoutPaths().sessionsDir;
const DRAIN_MS = Number(process.env.PI_STUDIO_DRAIN_MS ?? 45_000);
const SPILL_PATH = flagOrEnv('spill', 'PI_STUDIO_SPILL_PATH', null);
const DB_PATH =
  flagOrEnv('db', 'PI_STUDIO_DB_PATH', null) ??
  (SPILL_PATH ? path.join(path.dirname(SPILL_PATH), 'studio.db') : layoutPaths().dbPath);
const STATES_PATH = serviceArgs.states ?? layoutPaths().sessionStatesPath;
const PEAK_HOURS_PATH = path.join(path.dirname(DB_PATH), 'peak-hours.json');
const WORKSPACES_PATH = path.join(path.dirname(DB_PATH), 'workspaces.json');
const MODEL_TIERS_PATH = path.join(path.dirname(DB_PATH), 'model-tiers.json');
const RESUME_MODE = 'nudge';
const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'dist');
const DIST_INDEX = path.join(DIST_DIR, 'index.html');
const SERVE_DIST_FLAG = process.env.PI_STUDIO_SERVE_DIST;
const SERVE_DIST = SERVE_DIST_FLAG === '1' || (SERVE_DIST_FLAG !== '0' && existsSync(DIST_INDEX));
const CHAT_REQ_ID_TTL_MS = Number(process.env.PI_STUDIO_CHAT_REQ_ID_TTL_MS ?? 10 * 60_000);
const CHAT_REQ_ID_MAX = 4096;
const chatReqCache = new Map();

configureSessionPaths({ sessionsRoot: SESSIONS_ROOT, newChatCwd: NEW_CHAT_CWD });

let registry = null;
let journal = null;
let subagents = null;
let forumStore = null;
let client;
if (process.env.PI_STUDIO_CLIENT_MODULE) {
  const mod = await import(pathToFileURL(process.env.PI_STUDIO_CLIENT_MODULE).href);
  client = await mod.createClient();
} else {
  journal = openJournal(DB_PATH, {
    spillPath: SPILL_PATH,
    legacyStatesPath: STATES_PATH,
  });
  registry = new AgentRegistry({ journal });
  const schedulerLimits = journal.loadSchedulerConfig();
  const governor = new SlotGovernor(schedulerLimits);
  forumStore = createForumStore({ dir: resolveForumDir(), telemetryDb: DB_PATH });
  subagents = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => registry.liveSession(id),
    limits: schedulerLimits,
    governor,
    resolveTierConfig: () => modelTiers.get(),
    forumStore,
  });
  if (forumStore) console.log(`[backend] forum store at ${forumStore.dir}`);
  registry.setSubagents(subagents);
  const sweptChildren = subagents.sweepInterrupted();
  if (sweptChildren > 0)
    console.log(`[backend] marked ${sweptChildren} sub-agent run(s) interrupted from previous boot`);
  client = createLocalClient(registry);
}
const messageQueue = createMessageQueue({ client, journal, emit: (ev) => emit(ev) });
const memoryPins = new Map();
const pinStore = {
  list: () => (journal ? journal.listPins() : [...memoryPins.keys()]),
  set: (file, pinned) => {
    if (journal) journal.setPinned(file, pinned);
    else if (pinned) memoryPins.set(file, Date.now());
    else memoryPins.delete(file);
  },
};

function parseEntries(content) {
  const out = [];
  for (const line of content.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {}
  }
  return out;
}

function hashId(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    let images = 0;
    for (const block of content) {
      if (block.type === 'text') parts.push(block.text);
      else if (block.type === 'image') images += 1;
      else if (block.type === 'input_text') parts.push(block.text ?? '');
    }
    const base = parts.join('\n');
    return images > 0 ? (base ? `${base}\n[📷 ${images} image]` : `[📷 ${images} image]`) : base;
  }
  return '';
}

function imagesOf(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (block?.type !== 'image') continue;
    const data = block.data ?? block.source?.data;
    const mimeType = block.mimeType ?? block.source?.mediaType;
    if (typeof data === 'string' && data && typeof mimeType === 'string') out.push({ data, mimeType });
  }
  return out;
}

function plainTextOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block.type === 'text' ? block.text : block.type === 'input_text' ? (block.text ?? '') : '',
      )
      .join('\n')
      .trim();
  }
  return '';
}

const IMAGE_CHARS = 4800;
const entryTokenMemo = new WeakMap();

function usageTokensOf(usage) {
  return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function estimateEntryTokens(entry) {
  const cached = entryTokenMemo.get(entry);
  if (cached !== undefined) return cached;
  const n = computeEntryTokens(entry);
  entryTokenMemo.set(entry, n);
  return n;
}

function computeEntryTokens(entry) {
  if (entry.type === 'compaction') return Math.ceil((entry.summary ?? '').length / 4);
  if (entry.type !== 'message') return 0;
  const msg = entry.message;
  if (!msg) return 0;
  let chars = 0;
  const content = msg.content;
  if (msg.role === 'assistant' && Array.isArray(content)) {
    for (const block of content) {
      if (block.type === 'text') chars += block.text.length;
      else if (block.type === 'thinking') chars += block.thinking.length;
      else if (block.type === 'toolCall') chars += block.name.length + JSON.stringify(block.arguments).length;
    }
  } else if (typeof content === 'string') {
    chars = content.length;
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type === 'text' || block.type === 'input_text') chars += block.text.length;
      else if (block.type === 'image') chars += IMAGE_CHARS;
    }
  }
  return Math.ceil(chars / 4);
}

function validAssistantUsage(entry) {
  if (entry.type !== 'message') return null;
  const m = entry.message;
  if (m?.role !== 'assistant' || m.stopReason === 'aborted' || m.stopReason === 'error') return null;
  return m.usage && usageTokensOf(m.usage) > 0 ? m.usage : null;
}

function addUsage(totals, usage) {
  totals.input += usage.input ?? 0;
  totals.output += usage.output ?? 0;
  totals.cacheRead += usage.cacheRead ?? 0;
  totals.cacheWrite += usage.cacheWrite ?? 0;
  totals.cost += usage.cost?.total ?? 0;
}

function deriveSessionStats(entries) {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  const breakdown = new Map();
  let totalMessages = 0;
  let userMessages = 0;
  let assistantMessages = 0;
  let toolCalls = 0;
  let toolResults = 0;
  let prev = null;
  const waste = { missedTokens: 0, missedCost: 0, missCount: 0 };

  for (const entry of entries) {
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      if (entry.usage) {
        addUsage(totals, entry.usage);
        addUsage(bucket(breakdown, 'Tools/summaries'), entry.usage);
      }
      prev = null;
      continue;
    }
    if (entry.type !== 'message') continue;
    const msg = entry.message;
    if (!msg) continue;
    totalMessages += 1;
    if (msg.role === 'user') {
      userMessages += 1;
    } else if (msg.role === 'toolResult') {
      toolResults += 1;
      if (msg.usage) {
        addUsage(totals, msg.usage);
        addUsage(bucket(breakdown, 'Tools/summaries'), msg.usage);
      }
    } else if (msg.role === 'assistant') {
      assistantMessages += 1;
      if (Array.isArray(msg.content)) {
        toolCalls += msg.content.filter((b) => b.type === 'toolCall').length;
      }
      if (msg.usage) {
        addUsage(totals, msg.usage);
        addUsage(bucket(breakdown, `${msg.provider}/${msg.responseModel ?? msg.model}`), msg.usage);
        const promptTokens = msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite;
        if (
          prev &&
          promptTokens > 0 &&
          (msg.usage.cacheRead + msg.usage.cacheWrite > 0 || prev.reportedCache)
        ) {
          const missedTokens = Math.min(prev.promptTokens, promptTokens) - msg.usage.cacheRead;
          if (missedTokens > 1024) {
            const paidTokens = msg.usage.input + msg.usage.cacheWrite;
            const paidPerToken =
              paidTokens > 0
                ? ((msg.usage.cost?.input ?? 0) + (msg.usage.cost?.cacheWrite ?? 0)) / paidTokens
                : 0;
            const rate = modelCostRates.get(`${msg.provider}/${msg.model}`);
            const readPerToken =
              msg.usage.cacheRead > 0
                ? (msg.usage.cost?.cacheRead ?? 0) / msg.usage.cacheRead
                : (rate?.cacheRead ?? 0) / 1_000_000;
            waste.missedTokens += missedTokens;
            waste.missedCost += missedTokens * Math.max(0, paidPerToken - readPerToken);
            waste.missCount += 1;
          }
        }
        if (promptTokens > 0) {
          prev = {
            promptTokens,
            modelKey: `${msg.provider}/${msg.model}`,
            timestamp: entry.timestamp,
            reportedCache: (prev?.reportedCache ?? false) || msg.usage.cacheRead + msg.usage.cacheWrite > 0,
          };
        }
      }
    }
  }
  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  const costBreakdown = Array.from(breakdown, ([key, t]) => ({
    key,
    cost: t.cost,
    tokens: t.input + t.output + t.cacheRead + t.cacheWrite,
  }))
    .filter((b) => b.cost > 0 || b.tokens > 0)
    .sort((a, b) => b.cost - a.cost);
  return {
    totalMessages,
    userMessages,
    assistantMessages,
    toolCalls,
    toolResults,
    tokens: {
      input: totals.input,
      output: totals.output,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      prompt,
      total: prompt + totals.output,
    },
    cost: totals.cost,
    costBreakdown,
    cacheWaste: waste,
  };
}

function bucket(map, key) {
  let t = map.get(key);
  if (!t) {
    t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    map.set(key, t);
  }
  return t;
}

function estimateContextTokens(chain) {
  let compIdx = -1;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (chain[i].type === 'compaction') {
      compIdx = i;
      break;
    }
  }
  let ctx = chain;
  if (compIdx >= 0) {
    const comp = chain[compIdx];
    const kept = [];
    let found = false;
    for (let i = 0; i < compIdx; i++) {
      if (chain[i].id === comp.firstKeptEntryId) found = true;
      if (found) kept.push(chain[i]);
    }
    ctx = [comp, ...kept, ...chain.slice(compIdx + 1)];
  }
  if (compIdx >= 0) {
    let hasPost = false;
    for (let i = compIdx + 1; i < chain.length; i++) {
      if (validAssistantUsage(chain[i])) {
        hasPost = true;
        break;
      }
    }
    if (!hasPost) return null;
  }
  let anchor = -1;
  let anchorTokens = 0;
  for (let i = ctx.length - 1; i >= 0; i--) {
    const usage = validAssistantUsage(ctx[i]);
    if (usage) {
      anchor = i;
      anchorTokens = usageTokensOf(usage);
      break;
    }
  }
  let trailing = 0;
  for (let i = anchor + 1; i < ctx.length; i++) trailing += estimateEntryTokens(ctx[i]);
  return anchor >= 0 ? anchorTokens + trailing : trailing;
}

const displayMessageMemo = new WeakMap();

function toDisplayMessage(message) {
  const cached = displayMessageMemo.get(message);
  if (cached) return cached;
  const d = { role: message.role, text: '', ts: message.timestamp ?? Date.now() };
  if (message.role === 'system') {
    d.text = plainTextOf(message.content);
    if (!d.text) return null;
    displayMessageMemo.set(message, d);
    return d;
  }
  if (message.role === 'assistant') {
    d.text = textOf(message.content);
    d.model = message.model ?? null;
    d.provider = message.provider ?? null;
    d.stopReason = message.stopReason ?? null;
    d.error = message.errorMessage ?? null;
    const thinking = [];
    const thinkings = [];
    const toolCalls = [];
    const blocks = [];
    let textRun = null;
    const flushTextRun = () => {
      if (textRun?.trim()) blocks.push({ t: 'text', text: textRun });
      textRun = null;
    };
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block.type === 'thinking') {
        flushTextRun();
        thinking.push(block.thinking);
        thinkings.push(block.thinking ?? '');
        blocks.push({ t: 'think', i: thinkings.length - 1 });
      } else if (block.type === 'toolCall') {
        flushTextRun();
        const view = compatToolCallView(block);
        toolCalls.push({
          id: view.id,
          name: view.name,
          args: view.argsString,
          result: undefined,
          isError: undefined,
        });
        blocks.push({ t: 'tool', i: toolCalls.length - 1 });
      } else if (block.type === 'text') {
        textRun = textRun === null ? (block.text ?? '') : `${textRun}\n${block.text ?? ''}`;
      }
    }
    flushTextRun();
    d.thinking = thinking.length ? thinking.join('\n') : undefined;
    d.thinkings = thinkings.length ? thinkings : undefined;
    d.toolCalls = toolCalls.length ? toolCalls : undefined;
    d.blocks = blocks.length ? blocks : undefined;
  } else if (message.role === 'user') {
    d.text = plainTextOf(message.content);
    const imgs = imagesOf(message.content);
    if (imgs.length) d.images = imgs;
  } else if (message.role === 'toolResult') {
    d.text = textOf(message.content);
    d.toolCallId = message.toolCallId ?? null;
    d.toolName = compatToolName(message.toolName) ?? null;
    d.isError = !!message.isError;
  } else if (message.role === 'bashExecution') {
    d.role = 'bash';
    d.text = message.output ?? '';
    d.command = message.command ?? '';
    d.exitCode = message.exitCode;
  } else if (message.role === 'compactionSummary' || message.role === 'branchSummary') {
    d.role = 'summary';
    d.text = message.summary ?? '';
  } else if (message.role === 'custom') {
    d.role = 'custom';
    d.text = textOf(message.content);
    d.customType = message.customType ?? null;
  }
  displayMessageMemo.set(message, d);
  return d;
}

function leafChain(entries) {
  if (entries.length === 0) return [];
  const byId = new Map();
  for (const e of entries) {
    if (e.id !== undefined) byId.set(e.id, e);
  }
  const chain = [];
  const seen = new Set();
  let cur = entries[entries.length - 1];
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  chain.reverse();
  const compactions = entries
    .filter((e) => e.type === 'compaction' && e.parentId !== undefined && !seen.has(e.id))
    .sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0));
  for (const c of compactions) {
    const pos = chain.findIndex((e) => e.type !== 'compaction' && e.parentId === c.parentId);
    if (pos >= 0) chain.splice(pos, 0, c);
  }
  return chain;
}

const sessionParseCache = new Map();
const CACHE_MAX_BYTES = Number(process.env.PI_STUDIO_CACHE_MAX_BYTES ?? 128 * 1024 * 1024);

function cacheTotalBytes() {
  let total = 0;
  for (const c of sessionParseCache.values()) total += c.bytes ?? 0;
  return total;
}

function cacheTrim() {
  let total = cacheTotalBytes();
  while (total > CACHE_MAX_BYTES && sessionParseCache.size > 1) {
    const oldest = sessionParseCache.keys().next().value;
    const c = sessionParseCache.get(oldest);
    sessionParseCache.delete(oldest);
    total -= c?.bytes ?? 0;
  }
}

function deriveSession(entries, st) {
  const chain = leafChain(entries);
  const header = entries.find((e) => e.type === 'session');
  let name;
  let model = null;
  let modelKey = null;
  let thinkingLevel = null;
  let firstMessage = '';
  let lastText = '';
  const messages = [];

  const toolCallIndex = new Map();
  for (const entry of chain) {
    if (entry.type === 'session') continue;
    if (entry.type === 'session_info' && entry.name !== undefined) name = entry.name;
    if (entry.type === 'model_change') {
      model = entry.modelId ?? model;
      modelKey = entry.modelId
        ? entry.provider
          ? `${entry.provider}/${entry.modelId}`
          : entry.modelId
        : modelKey;
      continue;
    }
    if (entry.type === 'thinking_level_change') {
      thinkingLevel = entry.thinkingLevel ?? null;
      continue;
    }
    if (entry.type === 'compaction') {
      messages.push({
        role: 'summary',
        text: entry.summary ?? '',
        ts: Date.parse(entry.timestamp) || Date.now(),
        id: `summary-${hashId(entry.summary ?? '')}`,
      });
      continue;
    }
    if (entry.type !== 'message') continue;
    const msg = entry.message;
    if (!msg) continue;
    if (msg.role === 'user') {
      if (!firstMessage) firstMessage = plainTextOf(msg.content);
      lastText = plainTextOf(msg.content);
    }
    if (msg.role === 'assistant') {
      if (msg.model) {
        model = msg.model;
        modelKey = msg.provider ? `${msg.provider}/${msg.model}` : msg.model;
      }
      const t = textOf(msg.content);
      if (t) lastText = t;
    }
    const dm = toDisplayMessage(msg);
    if (!dm) continue;
    dm.id = entry.id;
    if (msg.role === 'assistant') dm.thinkingLevel = thinkingLevel;
    messages.push(dm);
    if (dm.role === 'assistant' && dm.toolCalls) {
      for (const tc of dm.toolCalls) toolCallIndex.set(tc.id, messages.length - 1);
    }
  }
  for (const dm of messages) {
    if (dm.role === 'toolResult' && dm.toolCallId) {
      const idx = toolCallIndex.get(dm.toolCallId);
      if (idx !== undefined) {
        const tc = messages[idx].toolCalls?.find((t) => t.id === dm.toolCallId);
        if (tc) {
          tc.result = dm.text;
          tc.isError = dm.isError;
        }
        dm.merged = true;
      }
    }
  }
  const stats = deriveSessionStats(entries);
  return {
    base: {
      header,
      name,
      cwd: header?.cwd ?? '',
      created: header?.timestamp ? new Date(header.timestamp).getTime() : st.mtimeMs,
      messageCount: stats.totalMessages,
      userMessages: stats.userMessages,
      assistantMessages: stats.assistantMessages,
      toolCalls: stats.toolCalls,
      toolResults: stats.toolResults,
      firstMessage: firstMessage.slice(0, 200),
      preview: lastText.slice(0, 200),
      model,
      modelKey,
      tokens: stats.tokens,
      cost: stats.cost,
      costBreakdown: stats.costBreakdown,
      cacheWaste: stats.cacheWaste,
      contextTokens: estimateContextTokens(chain),
    },
    merged: messages.filter((m) => m.role !== 'toolResult' || !m.merged),
  };
}

function readTail(file, start) {
  return new Promise((resolve, reject) => {
    let data = '';
    const rs = createReadStream(file, { start, encoding: 'utf8' });
    rs.on('data', (c) => {
      data += c;
    });
    rs.on('end', () => resolve(data));
    rs.on('error', reject);
  });
}

async function reloadSessionCache(file, st, cached) {
  if (cached && st.size > cached.size) {
    const appended = await readTail(file, cached.size).catch(() => null);
    if (appended !== null) {
      let chunk = (cached.pendingRaw ?? '') + appended;
      let pendingRaw = '';
      if (chunk && !chunk.endsWith('\n')) {
        const nl = chunk.lastIndexOf('\n');
        if (nl < 0) {
          pendingRaw = chunk;
          chunk = '';
        } else {
          pendingRaw = chunk.slice(nl + 1);
          chunk = chunk.slice(0, nl + 1);
        }
      }
      const newEntries = [];
      let boundaryOk = true;
      for (const line of chunk.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try {
          newEntries.push(JSON.parse(t));
        } catch {
          boundaryOk = false;
          break;
        }
      }
      if (!boundaryOk) {
        const content = await readFile(file, 'utf8').catch(() => null);
        if (content === null) return null;
        const entries = parseEntries(content);
        return {
          mtime: st.mtimeMs,
          size: st.size,
          pendingRaw: '',
          bytes: Buffer.byteLength(content),
          entries,
          ...deriveSession(entries, st),
        };
      }
      const plausible = pendingRaw !== '' || newEntries.length > 0 || chunk.trim() === '';
      if (plausible) {
        const entries = [...cached.entries, ...newEntries];
        return {
          mtime: st.mtimeMs,
          size: st.size,
          pendingRaw,
          bytes: (cached.bytes ?? 0) + Buffer.byteLength(appended),
          entries,
          ...deriveSession(entries, st),
        };
      }
    }
  }
  const content = await readFile(file, 'utf8').catch(() => null);
  if (content === null) return null;
  const entries = parseEntries(content);
  return {
    mtime: st.mtimeMs,
    size: st.size,
    pendingRaw: '',
    bytes: Buffer.byteLength(content),
    entries,
    ...deriveSession(entries, st),
  };
}

async function analyzeSession(file, opts = {}) {
  const st = await stat(file).catch(() => null);
  if (!st) {
    sessionParseCache.delete(file);
    return null;
  }
  let cached = sessionParseCache.get(file);
  if (cached && cached.mtime === st.mtimeMs && cached.size === st.size) {
    sessionParseCache.delete(file);
    sessionParseCache.set(file, cached);
  } else {
    cached = await reloadSessionCache(file, st, cached);
    if (!cached) return null;
    sessionParseCache.set(file, cached);
    cacheTrim();
  }
  const { base, merged: baseMerged } = cached;

  let merged = baseMerged;
  let oldestId = null;
  let hasMore = false;
  if (opts.after) {
    const idx = merged.findIndex((m) => m.id === opts.after);
    if (idx >= 0) merged = merged.slice(idx + 1);
    else if (/^(asst|user|pending|toolresult|msg)-/.test(opts.after)) merged = [];
  } else if (opts.limit || opts.before) {
    let end = merged.length;
    if (opts.before) {
      const idx = merged.findIndex((m) => m.id === opts.before);
      if (idx >= 0) end = idx;
    }
    let start = Math.max(0, end - (opts.limit ?? merged.length));
    while (start > 0 && (merged[start].role === 'assistant' || merged[start].role === 'bash')) {
      start--;
    }
    oldestId = start < merged.length ? merged[start].id : null;
    hasMore = start > 0;
    merged = merged.slice(start, end);
  }

  const modified = st ? st.mtimeMs : Date.now();
  const live = opts.states?.get(file);
  const running = live?.status === 'running';
  const runningSince = live?.runningSinceMs ?? null;

  const info = {
    file,
    id: base.header?.id ?? null,
    name: base.name ?? null,
    cwd: base.cwd,
    created: base.created,
    modified,
    messageCount: base.messageCount,
    userMessages: base.userMessages,
    assistantMessages: base.assistantMessages,
    toolCalls: base.toolCalls,
    toolResults: base.toolResults,
    firstMessage: base.firstMessage,
    preview: base.preview,
    model: base.model,
    modelKey: base.modelKey ?? null,
    tokens: base.tokens,
    cost: base.cost,
    costBreakdown: base.costBreakdown,
    cacheWaste: base.cacheWaste,
    running,
    runningSince,
    contextTokens: base.contextTokens,
  };
  if (opts.withMessages) {
    info.messages = merged;
    info.oldestId = oldestId;
    info.hasMore = hasMore;
  }
  return info;
}

let modelWindows = new Map();
let modelBareWindows = new Map();
let modelCostRates = new Map();
let modelCatalogAt = 0;
let modelCatalogFailAt = 0;
let modelCatalogInflight = null;
const MODEL_CATALOG_TTL_MS = 60 * 1000;
const MODEL_CATALOG_RETRY_MS = 5 * 1000;

function applyModelCatalog(models) {
  const windows = new Map();
  const bare = new Map();
  const rates = new Map();
  for (const m of models ?? []) {
    const key = `${m.provider}/${m.id}`;
    const window = m.contextWindow ?? 0;
    windows.set(key, window);
    rates.set(key, m.cost ?? {});
    const prev = bare.get(m.id);
    bare.set(m.id, prev === undefined || prev === window ? window : 0);
  }
  modelWindows = windows;
  modelBareWindows = bare;
  modelCostRates = rates;
  modelCatalogAt = Date.now();
}

async function ensureModelCatalog() {
  const now = Date.now();
  if (now - modelCatalogAt <= MODEL_CATALOG_TTL_MS) return;
  if (now - modelCatalogFailAt <= MODEL_CATALOG_RETRY_MS) return;
  if (modelCatalogInflight) return modelCatalogInflight;
  modelCatalogInflight = (async () => {
    try {
      const r = await client.getModels({ file: '' });
      if (!r.ok) throw new Error(r.error || 'model catalog unavailable');
      applyModelCatalog(r.models);
    } catch {
      modelCatalogFailAt = Date.now();
    }
  })();
  try {
    return await modelCatalogInflight;
  } finally {
    modelCatalogInflight = null;
  }
}

async function contextWindowOf(modelId) {
  if (!modelId) return 0;
  await ensureModelCatalog();
  if (modelWindows.size === 0) return 0;
  const hit = modelWindows.get(modelId);
  if (hit !== undefined) return hit;
  const bare = modelId.includes('/') ? modelId.slice(modelId.indexOf('/') + 1) : modelId;
  return modelBareWindows.get(bare) ?? 0;
}

async function withContext(info) {
  const tokens = info.contextTokens ?? null;
  const window = await contextWindowOf(info.modelKey ?? info.model);
  info.context = {
    tokens,
    window,
    percent: tokens !== null && window > 0 ? (tokens / window) * 100 : null,
  };
  delete info.contextTokens;
  return info;
}

async function sessionRow(file, states) {
  const info = await analyzeSession(file, { states });
  if (!info) return null;
  info.state = sessionStates.stateOf(file);
  info.stateError = sessionStates.errorOf(file);
  return await withContext(info);
}

function rowSignatureOf(info) {
  return [
    info.file,
    info.modified,
    info.running,
    info.messageCount,
    info.model ?? '',
    info.preview,
    info.name ?? '',
    info.firstMessage ?? '',
    info.tokens?.input,
    info.tokens?.output,
    info.cost,
    info.cwd,
    JSON.stringify(info.context ?? ''),
  ].join('|');
}

const DRAFT_ALIAS_TTL_MS = Number(process.env.PI_STUDIO_DRAFT_ALIAS_TTL_MS ?? 120_000);
const draftAliases = new Map();

function draftAliasOf(file) {
  const alias = draftAliases.get(file);
  if (!alias) return null;
  if (alias.expiresAt <= Date.now()) {
    draftAliases.delete(file);
    return null;
  }
  return alias;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, alias] of draftAliases) {
    if (alias.expiresAt <= now) draftAliases.delete(key);
  }
}, 30_000).unref();

async function pushSessionRow(file) {
  if (conns.size === 0 || !client) return;
  try {
    const nestStates = await client.listStates().catch(() => ({ states: [] }));
    const states = new Map((nestStates.states ?? []).map((s) => [s.agentId, s]));
    const info = await sessionRow(file, states);
    if (!info) {
      if (rowSignatures.has(file)) {
        rowSignatures.delete(file);
        fileMtimes.delete(file);
        emit({ type: 'session_remove', file });
      }
      return;
    }
    const sig = rowSignatureOf(info);
    if (rowSignatures.get(file) === sig) return;
    rowSignatures.set(file, sig);
    const event = { type: 'session_upsert', session: info };
    const alias = draftAliasOf(file);
    if (alias) event.clientId = alias.clientId;
    emit(event);
  } catch {}
}

const TREE_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.cache',
  '.venv',
  '__pycache__',
  'coverage',
  'target',
]);
const TREE_MAX_DEPTH = 6;

async function sessionCwdCounts() {
  const counts = new Map();
  let dirs = [];
  try {
    dirs = await readdir(SESSIONS_ROOT, { withFileTypes: true });
  } catch {
    return counts;
  }
  for (const dirEntry of dirs) {
    if (!dirEntry.isDirectory() || dirEntry.name === SUBAGENTS_DIRNAME) continue;
    const dir = path.join(SESSIONS_ROOT, dirEntry.name);
    let files = [];
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    const jsonl = files.filter((f) => f.endsWith('.jsonl'));
    const infos = await Promise.all(jsonl.map((f) => analyzeSession(path.join(dir, f))));
    for (const info of infos) {
      if (info?.cwd) counts.set(info.cwd, (counts.get(info.cwd) ?? 0) + 1);
    }
  }
  return counts;
}

const TREE_SCAN_TTL_MS = Number(process.env.PI_STUDIO_TREE_SCAN_TTL_MS ?? 4000);
const treeScanCache = new Map();

async function childDirsOf(dir) {
  const now = Date.now();
  const hit = treeScanCache.get(dir);
  if (hit && now - hit.at <= TREE_SCAN_TTL_MS) return hit.names;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = [];
  for (const e of entries) {
    if (e.isDirectory() && !TREE_SKIP_DIRS.has(e.name)) names.push(e.name);
  }
  treeScanCache.set(dir, { at: now, names });
  return names;
}

async function buildTree(dir, depth, counts) {
  const node = { name: path.basename(dir), path: dir, count: 0, children: [] };
  if (depth < TREE_MAX_DEPTH) {
    for (const name of await childDirsOf(dir)) {
      node.children.push(await buildTree(path.join(dir, name), depth + 1, counts));
    }
  }
  node.count = (counts.get(dir) ?? 0) + node.children.reduce((t, c) => t + c.count, 0);
  return node;
}

async function buildSessionTree() {
  return buildTree(NEW_CHAT_CWD, 0, await sessionCwdCounts());
}

const sessionStates = createSessionStates({
  persistPath: STATES_PATH,
  store: journal ? { load: () => journal.loadUiStates(), save: (list) => journal.saveUiStates(list) } : null,
  fileExists: existsSync,
  onSync: (ev) => emit(ev),
});
sessionStates.load();

const peakHours = createPeakHoursStore({ persistPath: PEAK_HOURS_PATH });
const workspaces = createWorkspaceStore({ persistPath: WORKSPACES_PATH });
const modelTiers = createModelTiersStore({ persistPath: MODEL_TIERS_PATH });

async function lastUserTurn(file) {
  const content = await readFile(file, 'utf8').catch(() => null);
  if (content === null) return null;
  const chain = leafChain(parseEntries(content));
  for (let i = chain.length - 1; i >= 0; i--) {
    const entry = chain[i];
    if (entry.type !== 'message' || entry.message?.role !== 'user') continue;
    const message = plainTextOf(entry.message.content).trim();
    const images = imagesOf(entry.message.content);
    if (message || images.length) return { message, images };
  }
  return null;
}

async function resolveFileOutcome(file) {
  if (!existsSync(file)) return 'gone';
  try {
    const content = await readFile(file, 'utf8');
    const chain = leafChain(parseEntries(content));
    for (let i = chain.length - 1; i >= 0; i--) {
      const en = chain[i];
      if (en.type === 'message' && en.message?.role === 'assistant') {
        return en.message.stopReason === 'error' ? 'error' : 'ok';
      }
    }
    return 'ok';
  } catch {
    return 'gone';
  }
}

function syncViewState(file) {
  const viewers = viewersOf(file).length;
  sessionStates.noteViews(file, viewers);
  if (viewers === 0 && registry && !existsSync(file) && registry.pendingInfo(file)) {
    registry.close(file);
  }
}

const conns = new Map();
const sessionQueues = new Map();
const SSE_MAX_QUEUED_BYTES = Number(process.env.PI_STUDIO_SSE_MAX_QUEUED ?? 16 * 1024 * 1024);
const HEARTBEAT_INTERVAL_MS = Number(process.env.PI_STUDIO_HEARTBEAT_INTERVAL_MS ?? 5000);
const HEARTBEAT_MISSED_LIMIT = Number(process.env.PI_STUDIO_HEARTBEAT_MISSED_LIMIT ?? 12);
let connSeq = 0;
let nestOnline = false;
let draining = false;

function viewersOf(file) {
  const out = [];
  for (const conn of conns.values()) if (conn.views.has(file)) out.push(conn);
  return out;
}

function sessionKeyOf(event) {
  if (event.type === 'message') return event.message?.id ? `m\u0000${event.message.id}` : null;
  if (event.type === 'tool_partial' || event.type === 'tool_result')
    return event.toolCallId ? `tr\u0000${event.toolCallId}` : null;
  return null;
}

function globalKeyOf(event) {
  if (event.type === 'refresh') return `r\u0000${event.file}`;
  if (event.type === 'tree') return 'tree';
  if (event.type === 'session_status') return `s\u0000${event.file}`;
  if (event.type === 'session_state') return `st\u0000${event.file}`;
  if (event.type === 'queue_update') return `q\u0000${event.file}`;
  if (event.type === 'session_upsert') return `su\u0000${event.session?.file ?? ''}`;
  if (event.type === 'session_remove') return `sr\u0000${event.file}`;
  if (event.type === 'pins_update') return 'pins';
  return null;
}

function sessionQueueOf(file) {
  let q = sessionQueues.get(file);
  if (!q) {
    q = { items: [], folded: new Map(), bytes: 0 };
    sessionQueues.set(file, q);
  }
  return q;
}

function unlinkSessionItem(q, i) {
  const item = q.items[i];
  q.items.splice(i, 1);
  if (item.key) q.folded.delete(item.key);
  q.bytes -= item.data.length;
}

function maybeFreeSessionQueue(file) {
  const q = sessionQueues.get(file);
  if (q && q.items.length === 0) sessionQueues.delete(file);
}

function detachView(conn, file) {
  const q = sessionQueues.get(file);
  if (!q) return;
  for (let i = q.items.length - 1; i >= 0; i--) {
    q.items[i].pending.delete(conn.id);
    if (q.items[i].pending.size === 0) unlinkSessionItem(q, i);
  }
  maybeFreeSessionQueue(file);
}

function dropConn(id, reason, quiet = false) {
  const conn = conns.get(id);
  if (!conn) return;
  conns.delete(id);
  const views = [...conn.views];
  for (const file of views) detachView(conn, file);
  for (const file of views) syncViewState(file);
  try {
    conn.res.destroy();
  } catch {}
  if (!quiet) {
    console.error(`[gateway] SSE client ${id} dropped (${reason}) — EventSource reconnects and resyncs`);
  }
}

function makeConn(id, res) {
  const conn = {
    id,
    res,
    views: new Set(),
    missed: 0,
    flowing: true,
    queue: { items: [], folded: new Map(), bytes: 0 },
  };
  conn.send = (data) => {
    try {
      conn.flowing = res.write(data);
    } catch {
      dropConn(id, 'socket write failed');
      return false;
    }
    return conn.flowing;
  };
  conn.pump = () => {
    if (!conns.has(id) || !conn.flowing) return;
    while (conn.queue.items.length > 0) {
      const item = conn.queue.items.shift();
      conn.queue.bytes -= item.data.length;
      if (item.key) conn.queue.folded.delete(item.key);
      if (!conn.send(item.data)) return;
    }
    for (const file of conn.views) {
      const q = sessionQueues.get(file);
      if (!q) continue;
      for (let i = 0; i < q.items.length; i++) {
        const item = q.items[i];
        if (!item.pending.has(id)) continue;
        const ok = conn.send(item.data);
        item.pending.delete(id);
        if (item.pending.size === 0) {
          unlinkSessionItem(q, i);
          i--;
        }
        if (!ok) return;
      }
      maybeFreeSessionQueue(file);
    }
  };
  res.on('drain', () => {
    conn.flowing = true;
    conn.pump();
  });
  return conn;
}

function enqueue(q, key, data, pending) {
  const queued = key ? q.folded.get(key) : undefined;
  if (queued) {
    q.bytes += data.length - queued.data.length;
    queued.data = data;
    if (pending) queued.pending = pending;
  } else {
    const item = { key, data, pending };
    q.items.push(item);
    if (key) q.folded.set(key, item);
    q.bytes += data.length;
  }
}

function trimLaggards(q, file) {
  let guard = 0;
  while (q.bytes > SSE_MAX_QUEUED_BYTES && q.items.length > 0 && guard++ < 1000) {
    const item = q.items.find((it) => it.pending.size > 0);
    if (!item) return;
    const label = path.basename(file);
    for (const id of [...item.pending]) {
      dropConn(id, `lagging on ${label} — session queue at ${Math.round(q.bytes / 1048576)}MB`);
    }
  }
}

function emit(event) {
  if (conns.size === 0) return;
  const data = `data: ${JSON.stringify(event)}\n\n`;
  if (
    event.type === 'message' ||
    event.type === 'tool_start' ||
    event.type === 'tool_partial' ||
    event.type === 'tool_result'
  ) {
    const viewers = viewersOf(event.file);
    if (viewers.length === 0) return;
    const q = sessionQueueOf(event.file);
    enqueue(q, sessionKeyOf(event), data, new Set(viewers.map((c) => c.id)));
    if (q.bytes > SSE_MAX_QUEUED_BYTES) trimLaggards(q, event.file);
    for (const c of viewers) c.pump();
    return;
  }
  const key = globalKeyOf(event);
  for (const conn of conns.values()) {
    enqueue(conn.queue, key, data);
    if (conn.queue.bytes > SSE_MAX_QUEUED_BYTES) {
      dropConn(conn.id, `${Math.round(conn.queue.bytes / 1048576)}MB global queue not draining`);
      continue;
    }
    conn.pump();
  }
}

setInterval(() => {
  for (const conn of [...conns.values()]) {
    conn.missed += 1;
    if (conn.missed >= HEARTBEAT_MISSED_LIMIT) {
      dropConn(conn.id, `heartbeat stale — ${HEARTBEAT_MISSED_LIMIT} consecutive missed`);
    }
  }
}, HEARTBEAT_INTERVAL_MS);

const refreshTimers = new Map();
const rowSignatures = new Map();
function emitRefresh(file) {
  const existing = refreshTimers.get(file);
  if (existing) clearTimeout(existing);
  refreshTimers.set(
    file,
    setTimeout(() => {
      refreshTimers.delete(file);
      emit({ type: 'refresh', file });
      scheduleTreePush();
      void pushSessionRow(file);
    }, 250),
  );
}

let treeTimer = null;
function scheduleTreePush() {
  if (treeTimer) return;
  treeTimer = setTimeout(async () => {
    treeTimer = null;
    try {
      emit({ type: 'tree', tree: await buildSessionTree() });
    } catch {}
  }, 500);
}

function handleClientEvent(ev) {
  let payload = {};
  try {
    payload = ev.json ? JSON.parse(ev.json) : {};
  } catch {}
  if (ev.type === 'session_status') {
    if (payload.status === 'running') sessionStates.noteAgentRunning(ev.file);
    else if (payload.status === 'idle') sessionStates.noteAgentSettled(ev.file, { stale: !!payload.stale });
    messageQueue.noteStatus(ev.file, payload.status);
  } else if (ev.type === 'compaction_status') {
    messageQueue.noteCompaction(ev.file, payload.status === 'started');
  } else if (ev.type === 'message' && payload?.role === 'assistant' && payload.stopReason) {
    sessionStates.noteAssistantOutcome(ev.file, payload.stopReason, payload.error ?? '');
    messageQueue.noteAssistantOutcome(ev.file, payload.stopReason);
  }
  if (ev.type === 'message') emit({ type: 'message', file: ev.file, message: payload });
  else if (ev.type === 'refresh') emitRefresh(ev.file);
  else emit({ type: ev.type, file: ev.file, ...payload });
}

function wireClientEvents() {
  const stream = client.subscribe('');
  stream.on('data', handleClientEvent);
  nestOnline = true;
  console.log('[backend] agent event stream wired');
}

async function bootReconcile() {
  try {
    const { states } = await client.listStates();
    for (const s of states) emitRefresh(s.agentId);
    scheduleTreePush();
  } catch {}
  await sessionStates.probeNest(() => client.listStates(), resolveFileOutcome);
  try {
    const { states } = await client.listStates();
    await sessionStates.reconcileNest(states, resolveFileOutcome, FILE_STALE_RUN_MS);
  } catch {}
}

let lastRecovery = null;
async function bootRecover() {
  if (!registry) return;
  try {
    lastRecovery = await registry.recover({ resumeMode: RESUME_MODE });
    const r = lastRecovery;
    if (r && (r.prefs || r.replayed || r.resumed || r.skipped)) {
      console.log(
        `[backend] journal recovery: prefs=${r.prefs} replayed=${r.replayed} resumed=${r.resumed} skipped=${r.skipped}`,
      );
    }
  } catch (e) {
    console.error('[backend] journal recovery failed:', e?.message ?? e);
  }
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

const STATIC_CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript'],
  ['.mjs', 'text/javascript'],
  ['.css', 'text/css'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.map', 'application/json'],
  ['.json', 'application/json'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

function staticContentType(file) {
  if (file.endsWith('.webmanifest')) return 'application/manifest+json';
  return STATIC_CONTENT_TYPES.get(path.extname(file).toLowerCase()) ?? null;
}

function safeStat(file) {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function resolveDistPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const resolved = path.resolve(DIST_DIR, `.${decoded}`);
  if (resolved !== DIST_DIR && !resolved.startsWith(`${DIST_DIR}${path.sep}`)) return null;
  return resolved;
}

function streamStatic(res, filePath, cacheControl, head) {
  const stream = createReadStream(filePath);
  stream.on('open', () => {
    res.writeHead(200, { 'Content-Type': staticContentType(filePath), 'Cache-Control': cacheControl });
    if (head) {
      stream.destroy();
      res.end();
      return;
    }
    stream.pipe(res);
  });
  stream.on('error', () => {
    if (res.headersSent) return res.destroy();
    sendJson(res, 404, { error: 'not found' });
  });
}

function serveStatic(req, res, pathname) {
  if (!SERVE_DIST) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (pathname === '/api' || pathname.startsWith('/api/')) return false;
  let target = pathname === '/' ? DIST_INDEX : resolveDistPath(pathname);
  if (!target || !safeStat(target)?.isFile() || (target !== DIST_INDEX && !staticContentType(target))) {
    if (!safeStat(DIST_INDEX)?.isFile()) return false;
    target = DIST_INDEX;
  }
  const cacheControl =
    target === DIST_INDEX || path.dirname(target) !== path.join(DIST_DIR, 'assets')
      ? 'no-cache'
      : 'public, max-age=31536000, immutable';
  streamStatic(res, target, cacheControl, req.method === 'HEAD');
  return true;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function runDeduplicated(scope, file, reqId, fn) {
  const trimmedReqId = typeof reqId === 'string' ? reqId.trim() : '';
  if (!trimmedReqId) {
    await fn();
    return { deduplicated: false };
  }
  const nowMs = Date.now();
  for (const [k, v] of chatReqCache) {
    if (v.expiresAt <= nowMs) chatReqCache.delete(k);
  }
  const key = `${scope}\0${file}\0${trimmedReqId}`;
  const existing = chatReqCache.get(key);
  if (existing) {
    await existing.promise;
    return { deduplicated: true };
  }
  while (chatReqCache.size >= CHAT_REQ_ID_MAX) {
    chatReqCache.delete(chatReqCache.keys().next().value);
  }
  const entry = { promise: null, expiresAt: nowMs + CHAT_REQ_ID_TTL_MS };
  chatReqCache.set(key, entry);
  entry.promise = fn();
  try {
    await entry.promise;
  } catch (e) {
    if (chatReqCache.get(key) === entry) chatReqCache.delete(key);
    throw e;
  }
  return { deduplicated: false };
}

function forumRefOf(raw) {
  let ref = raw;
  try {
    ref = decodeURIComponent(raw);
  } catch {
    return raw;
  }
  return ref.trim().toLowerCase();
}

function forumErrorStatus(e) {
  return String(e?.message ?? '').startsWith('no ') ? 404 : 400;
}

function forumWebAuthor() {
  return { author: `${process.env.USER ?? 'human'} via web`, authorInfo: { role: 'human' } };
}

function emitForumChangedIfWatcherBroken() {
  if (forumWatchBroken) emit({ type: 'forum_changed' });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    if (draining && req.method === 'POST' && p !== '/api/events/heartbeat') {
      return sendJson(res, 503, { ok: false, error: 'backend is draining for restart' });
    }
    if (p === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      const id = `sse-${++connSeq}`;
      const conn = makeConn(id, res);
      conns.set(id, conn);
      res.write(`event: ready\ndata: ${JSON.stringify({ clientId: id })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'session_states', states: sessionStates.snapshot() })}\n\n`);
      req.on('close', () => dropConn(id, 'connection closed', true));
      return;
    }

    if (p.startsWith('/api/events/') && req.method === 'POST') {
      const action = p.slice('/api/events/'.length);
      if (
        action !== 'heartbeat' &&
        action !== 'open' &&
        action !== 'close' &&
        action !== 'visit' &&
        action !== 'read'
      ) {
        return sendJson(res, 404, { ok: false, error: 'not found' });
      }
      const body = await readBody(req);
      const conn = conns.get(String(body.clientId ?? ''));
      if (!conn) return sendJson(res, 404, { ok: false, error: 'unknown clientId' });
      conn.missed = 0;
      const files = Array.isArray(body.files)
        ? body.files.filter((f) => typeof f === 'string').slice(0, 64)
        : [];
      if (action === 'heartbeat') {
        const next = new Set(files);
        const changed = [];
        for (const prev of conn.views) {
          if (!next.has(prev)) {
            conn.views.delete(prev);
            detachView(conn, prev);
            changed.push(prev);
          }
        }
        for (const file of next) {
          if (!conn.views.has(file)) changed.push(file);
          conn.views.add(file);
        }
        for (const file of changed) syncViewState(file);
        conn.pump();
        sendJson(res, 200, { ok: true, nest: nestOnline });
        return;
      }
      if (action === 'visit') {
        const file = typeof body.file === 'string' ? body.file : '';
        if (file) sessionStates.noteVisit(file);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === 'read') {
        if (Array.isArray(body.files)) {
          const bulk = body.files.filter((f) => typeof f === 'string').slice(0, 256);
          for (const f of bulk) sessionStates.noteRead(f);
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === 'open') {
        for (const file of files) {
          conn.views.add(file);
          syncViewState(file);
        }
        conn.pump();
        sendJson(res, 200, { ok: true });
        return;
      }
      for (const file of files) {
        conn.views.delete(file);
        detachView(conn, file);
        syncViewState(file);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (p === '/api/queue' && req.method === 'GET') {
      const file = url.searchParams.get('file');
      if (file)
        return sendJson(res, 200, {
          items: messageQueue.list(file),
          held: messageQueue.heldFiles().includes(file),
          paused: messageQueue.paused(file),
        });
      sendJson(res, 200, { queues: messageQueue.all(), paused: messageQueue.pausedFiles() });
      return;
    }

    if (p === '/api/queue' && req.method === 'POST') {
      const { file, message, images, kind, model, thinking } = await readBody(req);
      if (!file) {
        return sendJson(res, 400, { error: 'file required' });
      }
      const isCompact = kind === 'compact';
      const isModel = kind === 'model';
      if (kind !== undefined && !isCompact && !isModel) {
        return sendJson(res, 400, { error: "kind must be 'compact' or 'model'" });
      }
      if (!isCompact && !isModel && typeof message !== 'string') {
        return sendJson(res, 400, { error: 'file and message required' });
      }
      const norm = normalizeAttachments(images);
      if (norm.error) return sendJson(res, 400, { error: norm.error });
      if (!isCompact && !isModel && !message.trim() && !norm.images.length) {
        return sendJson(res, 400, { error: 'file and message required' });
      }
      if ((isCompact || isModel) && ((message ?? '').trim() || norm.images.length)) {
        return sendJson(res, 400, { error: 'a queued command carries no text or images' });
      }
      if (isModel && (!(typeof model === 'string') || !model.trim())) {
        return sendJson(res, 400, { error: 'a queued model change needs a model' });
      }
      if (isModel && (!(typeof thinking === 'string') || !thinking.trim())) {
        return sendJson(res, 400, { error: 'a queued model change needs a thinking level' });
      }
      if (!existsSync(file) && registry && !registry.has(file)) {
        return sendJson(res, 404, { error: 'session file not found' });
      }
      const id = messageQueue.enqueue(
        file,
        isCompact
          ? { kind: 'compact', message: '', images: [] }
          : isModel
            ? {
                kind: 'model',
                message: '',
                images: [],
                data: { model: model.trim(), thinking: thinking.trim() },
              }
            : { message: message.trim(), images: norm.images },
      );
      if (id === null) return sendJson(res, 500, { error: 'failed to persist queued message' });
      sendJson(res, 200, { ok: true, items: messageQueue.list(file) });
      return;
    }

    if (p === '/api/queue/reorder' && req.method === 'POST') {
      const { file, order } = await readBody(req);
      if (!file) return sendJson(res, 400, { error: 'file required' });
      if (!Array.isArray(order) || !order.every((id) => Number.isInteger(id))) {
        return sendJson(res, 400, { error: 'order must be an array of queued message ids' });
      }
      if (!messageQueue.reorder(file, order)) {
        return sendJson(res, 409, { error: 'queue changed — reload and retry' });
      }
      sendJson(res, 200, { ok: true, items: messageQueue.list(file) });
      return;
    }

    if (p === '/api/queue/hold' && req.method === 'POST') {
      const { file } = await readBody(req);
      if (!file) return sendJson(res, 400, { error: 'file required' });
      messageQueue.hold(file);
      sendJson(res, 200, { ok: true, holdMs: messageQueue.holdMs });
      return;
    }

    if (p === '/api/queue/release' && req.method === 'POST') {
      const { file } = await readBody(req);
      if (!file) return sendJson(res, 400, { error: 'file required' });
      messageQueue.release(file);
      sendJson(res, 200, { ok: true, items: messageQueue.list(file) });
      return;
    }

    if (p.startsWith('/api/queue/') && req.method === 'PATCH') {
      const file = url.searchParams.get('file');
      const id = Number(p.slice('/api/queue/'.length));
      const body = await readBody(req);
      if (!file || !Number.isInteger(id))
        return sendJson(res, 400, { error: 'file and numeric id required' });
      if (typeof body.message !== 'string' || !body.message.trim()) {
        return sendJson(res, 400, { error: 'message required' });
      }
      if (messageQueue.itemOf(file, id)?.kind !== 'message') {
        return sendJson(res, 400, { error: 'only queued messages can be edited' });
      }
      if (!messageQueue.updateText(file, id, body.message.trim())) {
        return sendJson(res, 404, { error: 'queued message not found' });
      }
      sendJson(res, 200, { ok: true, items: messageQueue.list(file) });
      return;
    }

    if (p.startsWith('/api/queue/') && req.method === 'DELETE') {
      const file = url.searchParams.get('file');
      const id = Number(p.slice('/api/queue/'.length));
      if (!file || !Number.isInteger(id))
        return sendJson(res, 400, { error: 'file and numeric id required' });
      if (!messageQueue.remove(file, id)) return sendJson(res, 404, { error: 'queued message not found' });
      sendJson(res, 200, { ok: true, items: messageQueue.list(file) });
      return;
    }

    if (p === '/api/pins' && req.method === 'GET') {
      sendJson(res, 200, { pins: pinStore.list() });
      return;
    }

    if (p === '/api/pins' && req.method === 'POST') {
      const { file, pinned } = await readBody(req);
      if (typeof file !== 'string' || !file || typeof pinned !== 'boolean') {
        return sendJson(res, 400, { error: 'file and boolean pinned required' });
      }
      pinStore.set(file, pinned);
      const pins = pinStore.list();
      emit({ type: 'pins_update', pins });
      sendJson(res, 200, { ok: true, pins });
      return;
    }

    if (p === '/api/sessions' && req.method === 'GET') {
      const files = await listSessionFiles();
      const nestStates = (await client.listStates().catch(() => ({ states: [] }))).states ?? [];
      await sessionStates.reconcileNest(nestStates, resolveFileOutcome, FILE_STALE_RUN_MS);
      const states = new Map(nestStates.map((s) => [s.agentId, s]));
      await ensureModelCatalog();
      const filesParam = url.searchParams.get('files');
      const limitParam = url.searchParams.get('limit');
      let selected = files;
      if (filesParam) {
        const wanted = new Set(
          filesParam
            .split(',')
            .map((f) => f.trim())
            .filter(Boolean),
        );
        selected = files.filter((f) => wanted.has(f));
      } else if (limitParam !== null) {
        const limit = Math.max(0, Number(limitParam) || 0);
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
        selected = files.slice(offset, offset + limit);
      }
      const sessions = (await Promise.all(selected.map((f) => sessionRow(f, states)))).filter(Boolean);
      sessions.sort((a, b) => b.modified - a.modified);
      sendJson(res, 200, {
        sessions,
        total: filesParam ? sessions.length : files.length,
      });
      return;
    }

    if (p === '/api/sessions/messages' && req.method === 'GET') {
      const file = url.searchParams.get('file');
      if (!file) return sendJson(res, 400, { error: 'missing file' });
      const limit = Number(url.searchParams.get('limit')) || undefined;
      const before = url.searchParams.get('before') || undefined;
      const after = url.searchParams.get('after') || undefined;
      if (!existsSync(file)) {
        const st = await client.getAgentState({ agentId: file }).catch(() => null);
        if (st?.state?.status) {
          sendJson(res, 200, {
            file,
            name: null,
            cwd: NEW_CHAT_CWD,
            created: Date.now(),
            modified: Date.now(),
            messageCount: 0,
            userMessages: 0,
            assistantMessages: 0,
            toolCalls: 0,
            toolResults: 0,
            firstMessage: '',
            preview: '',
            model: null,
            tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, prompt: 0, total: 0 },
            cost: 0,
            costBreakdown: [],
            cacheWaste: { missedTokens: 0, missedCost: 0, missCount: 0 },
            running: st.state.status === 'running',
            state: sessionStates.stateOf(file),
            stateError: sessionStates.errorOf(file),
            context: { tokens: null, window: 0, percent: null },
            messages: [],
            oldestId: null,
            hasMore: false,
          });
          return;
        }
        return sendJson(res, 404, { error: 'session file not found' });
      }
      const info = await analyzeSession(file, { withMessages: true, limit, before, after });
      if (!info) return sendJson(res, 404, { error: 'session file not found' });
      info.state = sessionStates.stateOf(file);
      info.stateError = sessionStates.errorOf(file);
      sendJson(res, 200, await withContext(info));
      return;
    }

    if (p === '/api/chat' && req.method === 'POST') {
      const { file, message, wait, reqId, images, interrupt: reqInterrupt } = await readBody(req);
      if (!file || typeof message !== 'string') {
        return sendJson(res, 400, { error: 'file and message required' });
      }
      let attachments = [];
      if (images !== undefined) {
        const norm = normalizeAttachments(images);
        if (norm.error) return sendJson(res, 400, { error: norm.error });
        attachments = norm.images;
      }
      if (!message.trim() && !attachments.length) {
        return sendJson(res, 400, { error: 'file and message required' });
      }
      const st = await client.getAgentState({ agentId: file }).catch(() => null);
      if (!st?.state?.status && !existsSync(file)) {
        return sendJson(res, 404, { error: 'session file not found' });
      }
      let interrupt = !wait && reqInterrupt === true;
      let text = message;
      const waitMatch = message.match(/^\/wait\b\s*([\s\S]*)$/);
      if (waitMatch) {
        interrupt = false;
        text = (waitMatch[1] ?? '').trim();
        if (!text) return sendJson(res, 400, { error: '/wait needs a message: /wait <message>' });
      }
      const trimmedReqId = typeof reqId === 'string' ? reqId.trim() : '';
      const { deduplicated } = await runDeduplicated('chat', file, reqId, async () => {
        sessionStates.notePrompt(file);
        await client.prompt({
          agentId: file,
          message: text,
          interrupt,
          reqId: trimmedReqId,
          images: attachments,
          waitForCompletion: false,
        });
      });
      sendJson(res, 200, deduplicated ? { ok: true, deduplicated: true } : { ok: true });
      return;
    }

    if (p === '/api/retry' && req.method === 'POST') {
      const { file, reqId } = await readBody(req);
      if (!file) return sendJson(res, 400, { error: 'file required' });
      const st = await client.getAgentState({ agentId: file }).catch(() => null);
      if (!st?.state?.status && !existsSync(file)) {
        return sendJson(res, 404, { error: 'session file not found' });
      }
      let outcome;
      try {
        outcome = await runDeduplicated('retry', file, reqId, async () => {
          if (st?.state?.status === 'running') {
            const err = new Error('session is running');
            err.statusCode = 409;
            throw err;
          }
          const last = await lastUserTurn(file);
          if (!last) {
            const err = new Error('no user message to retry');
            err.statusCode = 400;
            throw err;
          }
          sessionStates.notePrompt(file);
          await client.prompt({
            agentId: file,
            message: last.message,
            images: last.images,
            interrupt: false,
            waitForCompletion: false,
          });
        });
      } catch (e) {
        return sendJson(res, e?.statusCode ?? 500, { error: e?.message ?? String(e) });
      }
      sendJson(res, 200, outcome.deduplicated ? { ok: true, deduplicated: true } : { ok: true });
      return;
    }

    if (p === '/api/models' && req.method === 'GET') {
      const file = url.searchParams.get('file') || '';
      try {
        const r = await client.getModels({ file });
        if (!r.ok) return sendJson(res, 400, { error: r.error || 'Failed to load models' });
        sendJson(res, 200, {
          models: r.models ?? [],
          allModels: r.allModels ?? [],
          default: r.default ?? null,
          defaultSource: r.defaultSource ?? 'fallback',
          defaultThinkingLevel: r.defaultThinkingLevel ?? null,
          current: r.current ?? null,
          currentThinkingLevel: r.currentThinkingLevel ?? null,
        });
      } catch (e) {
        sendJson(res, 400, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/models/default' && req.method === 'POST') {
      const body = await readBody(req);
      if (!('model' in body) || body.model === undefined) {
        return sendJson(res, 400, { error: 'missing model' });
      }
      try {
        const r = await client.setDefault({ model: body.model, thinkLevel: body.thinkLevel });
        if (!r.ok) return sendJson(res, 400, { error: r.error || 'Failed to set default model' });
        applyModelCatalog(r.models);
        sendJson(res, 200, {
          models: r.models ?? [],
          allModels: r.allModels ?? [],
          default: r.default ?? null,
          defaultSource: r.defaultSource ?? 'fallback',
          defaultThinkingLevel: r.defaultThinkingLevel ?? null,
          current: null,
          currentThinkingLevel: r.currentThinkingLevel ?? null,
          errors: r.errors ?? [],
        });
      } catch (e) {
        sendJson(res, 400, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/models/refresh' && req.method === 'POST') {
      try {
        const r = await client.refreshCatalog();
        if (!r.ok) return sendJson(res, 400, { error: r.error || 'Model catalog refresh failed' });
        applyModelCatalog(r.models);
        sendJson(res, 200, {
          models: r.models ?? [],
          allModels: r.allModels ?? [],
          default: r.default ?? null,
          defaultSource: r.defaultSource ?? 'fallback',
          defaultThinkingLevel: r.defaultThinkingLevel ?? null,
          current: null,
          currentThinkingLevel: r.currentThinkingLevel ?? null,
          errors: r.errors ?? [],
        });
      } catch (e) {
        sendJson(res, 400, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/models' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.file) return sendJson(res, 400, { error: 'missing file' });
      try {
        const r = await client.setModel({
          file: body.file,
          model: body.model ?? '',
          thinkLevel: body.thinkLevel ?? '',
        });
        sendJson(res, r.ok ? 200 : 400, r);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/auth' && req.method === 'GET') {
      try {
        const providers = await listAuthProviders();
        sendJson(res, 200, { providers });
      } catch (e) {
        if (e instanceof SdkAuthUnavailableError) return sendJson(res, 503, { error: e.message });
        sendJson(res, 400, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/auth' && req.method === 'POST') {
      const body = await readBody(req);
      const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      if (!provider || !apiKey.trim()) {
        return sendJson(res, 400, { error: 'provider and apiKey required' });
      }
      try {
        await addApiKey(provider, apiKey);
        sendJson(res, 200, { ok: true, provider });
      } catch (e) {
        if (e instanceof SdkAuthUnavailableError) return sendJson(res, 503, { error: e.message });
        sendJson(res, 400, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p.startsWith('/api/auth/') && req.method === 'DELETE') {
      let provider = p.slice('/api/auth/'.length);
      try {
        provider = decodeURIComponent(provider);
      } catch {}
      provider = provider.trim();
      if (!provider) return sendJson(res, 400, { error: 'provider required' });
      try {
        await removeApiKey(provider);
        sendJson(res, 200, { ok: true });
      } catch (e) {
        if (e instanceof SdkAuthUnavailableError) return sendJson(res, 503, { error: e.message });
        sendJson(res, 400, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/model-tiers' && req.method === 'GET') {
      try {
        sendJson(res, 200, { tiers: modelTiers.get() });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/model-tiers' && req.method === 'PUT') {
      const body = await readBody(req);
      try {
        const r = await client.getModels({ file: '' });
        if (!r.ok) return sendJson(res, 400, { error: r.error || 'Model catalog unavailable' });
        const result = modelTiers.set(body, r.models ?? []);
        if (result.error) return sendJson(res, 400, { error: result.error });
        sendJson(res, 200, { tiers: result.tiers });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/workspaces' && req.method === 'GET') {
      try {
        sendJson(res, 200, { workspaces: workspaces.list() });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/workspaces' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const r = workspaces.create(body);
        if (r.error) return sendJson(res, 400, { error: r.error });
        sendJson(res, 201, { workspace: r.entry });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p.startsWith('/api/workspaces/') && req.method === 'GET') {
      const id = decodeURIComponent(p.slice('/api/workspaces/'.length));
      try {
        const w = workspaces.get(id);
        if (!w) return sendJson(res, 404, { error: 'workspace not found' });
        sendJson(res, 200, { workspace: w });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p.startsWith('/api/workspaces/') && req.method === 'PATCH') {
      const id = decodeURIComponent(p.slice('/api/workspaces/'.length));
      const body = await readBody(req);
      try {
        const r = workspaces.update(id, body);
        if (r.error === 'workspace not found') return sendJson(res, 404, { error: r.error });
        if (r.error) return sendJson(res, 400, { error: r.error });
        sendJson(res, 200, { workspace: r.entry });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p.startsWith('/api/workspaces/') && req.method === 'DELETE') {
      const id = decodeURIComponent(p.slice('/api/workspaces/'.length));
      try {
        const ok = workspaces.remove(id);
        if (!ok) return sendJson(res, 404, { error: 'workspace not found' });
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/peak-hours' && req.method === 'GET') {
      try {
        sendJson(res, 200, { entries: peakHours.list() });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/peak-hours' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const r = peakHours.create(body);
        if (r.error) return sendJson(res, 400, { error: r.error });
        sendJson(res, 201, { entry: r.entry });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p.startsWith('/api/peak-hours/') && req.method === 'PATCH') {
      const id = decodeURIComponent(p.slice('/api/peak-hours/'.length));
      const body = await readBody(req);
      try {
        const r = peakHours.update(id, body);
        if (r.error === 'peak-hours entry not found') return sendJson(res, 404, { error: r.error });
        if (r.error) return sendJson(res, 400, { error: r.error });
        sendJson(res, 200, { entry: r.entry });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p.startsWith('/api/peak-hours/') && req.method === 'DELETE') {
      const id = decodeURIComponent(p.slice('/api/peak-hours/'.length));
      try {
        const ok = peakHours.remove(id);
        if (!ok) return sendJson(res, 404, { error: 'peak-hours entry not found' });
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/slash' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.command === 'delete' && body.file && !sessionStates.canDelete(body.file)) {
        return sendJson(res, 400, {
          ok: false,
          error: 'Session is open in a window — close its window everywhere before deleting',
        });
      }
      try {
        const r = await client.slash({
          agentId: body.file ?? '',
          command: body.command,
          args: body.args ?? '',
          extra: body.extra ?? {},
          reqId: body.reqId ?? '',
        });
        if (body.command === 'delete' && body.file && r.ok) {
          sessionStates.remove(body.file);
          messageQueue.removeAll(body.file);
          pinStore.set(body.file, false);
          emit({ type: 'pins_update', pins: pinStore.list() });
        }
        const out = { ok: r.ok, notice: r.notice || undefined, error: r.error || undefined };
        if (r.dataJson) out.data = JSON.parse(r.dataJson);
        sendJson(res, r.ok ? 200 : 400, out);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: String(e?.message ?? e) });
      }
      return;
    }

    if (p === '/api/new-chat' && req.method === 'POST') {
      const { cwd, clientId } = await readBody(req);
      const targetCwd = cwd || NEW_CHAT_CWD;
      const { file } = await client.createSession({ cwd: targetCwd });
      await applyImplicitNewChatDefault(registry, file);
      if (typeof clientId === 'string' && clientId) {
        draftAliases.set(file, { clientId, expiresAt: Date.now() + DRAFT_ALIAS_TTL_MS });
      }
      sendJson(res, 200, { file, cwd: targetCwd, clientId: clientId || undefined, virtual: true });
      return;
    }

    if (p === '/api/subagents' && req.method === 'GET') {
      if (!subagents) return sendJson(res, 503, { error: 'sub-agents unavailable (stub client mode)' });
      const session = url.searchParams.get('session');
      const rows = subagents.list({ session });
      rows.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
      sendJson(res, 200, { runs: rows });
      return;
    }

    if (p === '/api/subagents/gc' && req.method === 'POST') {
      if (!subagents) return sendJson(res, 503, { error: 'sub-agents unavailable (stub client mode)' });
      const body = await readBody(req);
      const r = subagents.gc({
        session: body?.session ?? null,
        before: body?.before ?? null,
        all: body?.all === true,
        dryRun: body?.dryRun === true,
      });
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }

    if (p === '/api/abort' && req.method === 'POST') {
      const { file } = await readBody(req);
      await client.abort({ agentId: file });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (p === '/api/scheduler/config' && req.method === 'PATCH') {
      if (!journal || !scheduler)
        return sendJson(res, 503, { error: 'scheduler unavailable (stub client mode)' });
      const body = await readBody(req);
      const patch = {};
      for (const key of ['globalMax', 'providerMax', 'modelMax', 'perCallerMax']) {
        const n = Number(body?.[key]);
        if (Number.isInteger(n) && n >= 1) patch[key] = n;
      }
      if (Object.keys(patch).length === 0)
        return sendJson(res, 400, { error: 'no valid limits (integers >= 1) in body' });
      if (!journal.saveSchedulerConfig(patch))
        return sendJson(res, 500, { error: 'failed to persist scheduler config' });
      scheduler.setLimits(patch);
      subagents?.setLimits(patch);
      sendJson(res, 200, { config: scheduler.stats().limits });
      return;
    }

    if (p === '/api/jobs' && req.method === 'GET') {
      if (!journal) return sendJson(res, 503, { error: 'scheduler unavailable (stub client mode)' });
      sendJson(res, 200, {
        jobs: journal.listJobs().map((j) => ({ ...j, lastRun: journal.lastRun(j.id) })),
        scheduler: scheduler ? scheduler.stats() : null,
      });
      return;
    }

    if (p === '/api/jobs' && req.method === 'POST') {
      if (!journal || !scheduler)
        return sendJson(res, 503, { error: 'scheduler unavailable (stub client mode)' });
      const body = await readBody(req);
      const { value: input, error: normErr } = normalizeJobInput(body);
      if (normErr) return sendJson(res, 400, { error: normErr });
      const now = Date.now();
      const payload = payloadFromInput(input);
      const job = {
        id: randomUUID().slice(0, 8),
        name: input.name,
        enabled: input.enabled ?? true,
        kind: 'message',
        scheduleType: input.scheduleType,
        runAt: input.runAt ?? null,
        cron: input.cron ?? null,
        payload,
        nextDue: 0,
        missedPolicy: input.missedPolicy ?? 'coalesce',
        createdBy: input.createdBy ?? '',
        createdAt: now,
        updatedAt: now,
      };
      const invalid = validateJob(job);
      if (invalid) return sendJson(res, 400, { error: invalid });
      const nextDue = computeNextDue(job, now, peakGate);
      if (nextDue === null) return sendJson(res, 400, { error: 'schedule never matches within a year' });
      job.nextDue = nextDue;
      const stored = journal.insertJob(job);
      if (!stored) return sendJson(res, 500, { error: 'failed to persist job' });
      scheduler.reschedule();
      emit({
        type: 'job_event',
        action: 'created',
        jobId: stored.id,
        runId: null,
        error: '',
        sessionFile: '',
      });
      sendJson(res, 201, { job: { ...stored, lastRun: null } });
      return;
    }

    if (p.startsWith('/api/jobs/') && req.method === 'PATCH') {
      if (!journal || !scheduler)
        return sendJson(res, 503, { error: 'scheduler unavailable (stub client mode)' });
      const jobId = decodeURIComponent(p.slice('/api/jobs/'.length));
      const existing = journal.getJob(jobId);
      if (!existing) return sendJson(res, 404, { error: 'job not found' });
      const body = await readBody(req);
      const { value: input, error: normErr } = normalizeJobInput(body);
      if (normErr) return sendJson(res, 400, { error: normErr });
      const mergedPayload = payloadFromInput(input);
      const payload = { ...existing.payload };
      if (mergedPayload.target) payload.target = { ...existing.payload?.target, ...mergedPayload.target };
      for (const key of ['message', 'model', 'thinkLevel', 'maintainer']) {
        if (mergedPayload[key] !== undefined) payload[key] = mergedPayload[key];
      }
      const job = {
        ...existing,
        name: input.name ?? existing.name,
        enabled: input.enabled ?? existing.enabled,
        scheduleType: input.scheduleType ?? existing.scheduleType,
        runAt: input.runAt ?? existing.runAt,
        cron: input.cron ?? existing.cron,
        payload,
        missedPolicy: input.missedPolicy ?? existing.missedPolicy,
      };
      if (job.scheduleType === 'nonpeak') {
        if (input.cron !== undefined) {
          return sendJson(res, 400, {
            error: 'off-peak jobs take no cron — the scheduler picks the time within off-peak hours',
          });
        }
        job.cron = null;
      }
      const invalid = validateJob(job);
      if (invalid) return sendJson(res, 400, { error: invalid });
      const scheduleChanged =
        job.scheduleType !== existing.scheduleType ||
        job.runAt !== existing.runAt ||
        job.cron !== existing.cron ||
        job.enabled !== existing.enabled ||
        (job.scheduleType === 'nonpeak' && job.payload?.model !== existing.payload?.model);
      if (scheduleChanged) {
        const nextDue = computeNextDue(job, Date.now(), peakGate);
        if (nextDue === null) return sendJson(res, 400, { error: 'schedule never matches within a year' });
        job.nextDue = nextDue;
      }
      const stored = journal.updateJob(job);
      if (!stored) return sendJson(res, 500, { error: 'failed to persist job' });
      scheduler.reschedule();
      emit({
        type: 'job_event',
        action: 'updated',
        jobId: stored.id,
        runId: null,
        error: '',
        sessionFile: '',
      });
      sendJson(res, 200, { job: { ...stored, lastRun: journal.lastRun(stored.id) } });
      return;
    }

    if (p.startsWith('/api/jobs/') && req.method === 'DELETE') {
      if (!journal) return sendJson(res, 503, { error: 'scheduler unavailable (stub client mode)' });
      const jobId = decodeURIComponent(p.slice('/api/jobs/'.length));
      const existing = journal.getJob(jobId);
      if (!existing) return sendJson(res, 404, { error: 'job not found' });
      journal.deleteJob(jobId);
      scheduler?.reschedule();
      emit({ type: 'job_event', action: 'deleted', jobId, runId: null, error: '', sessionFile: '' });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (p.startsWith('/api/jobs/') && p.endsWith('/run') && req.method === 'POST') {
      if (!journal || !scheduler)
        return sendJson(res, 503, { error: 'scheduler unavailable (stub client mode)' });
      const jobId = decodeURIComponent(p.slice('/api/jobs/'.length, p.length - '/run'.length));
      const existing = journal.getJob(jobId);
      if (!existing) return sendJson(res, 404, { error: 'job not found' });
      const target = existing.payload?.target ?? {};
      if (target.mode === 'file' && !existsSync(target.sessionFile)) {
        return sendJson(res, 400, { error: 'target session file not found' });
      }
      const result = scheduler.runNowDetached(jobId);
      sendJson(
        res,
        result.ok ? 200 : 500,
        result.ok ? { ok: true, runId: result.runId } : { error: result.error },
      );
      return;
    }

    if (p.startsWith('/api/jobs/') && p.endsWith('/runs') && req.method === 'GET') {
      if (!journal) return sendJson(res, 503, { error: 'scheduler unavailable (stub client mode)' });
      const jobId = decodeURIComponent(p.slice('/api/jobs/'.length, p.length - '/runs'.length));
      if (!journal.getJob(jobId)) return sendJson(res, 404, { error: 'job not found' });
      const n = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
      sendJson(res, 200, { runs: journal.listRuns(jobId, n) });
      return;
    }

    if (p === '/api/agent-states' && req.method === 'GET') {
      const { states } = await client.listStates();
      sendJson(res, 200, { states });
      return;
    }

    if (p === '/api/health') {
      const s = memorySnapshot();
      sendJson(res, 200, {
        ok: true,
        nest: true,
        draining,
        journal: { pending: journal?.pendingCount() ?? 0, recovery: lastRecovery },
        uiQueued: messageQueue.size(),
        mem: {
          rss: s.rss,
          heapUsed: s.heapUsed,
          heapLimit: s.heapLimit,
          external: s.external,
          arrayBuffers: s.arrayBuffers,
        },
        cache: {
          files: s.cacheFileCount,
          entries: s.cacheEntryCount,
          bytes: s.cacheBytes,
          heaviest: s.heaviestFiles,
        },
        sseClients: s.sseClients,
        sseQueued: s.sseQueued,
        sseViews: s.sseViews,
        refreshTimers: s.refreshTimers,
      });
      return;
    }

    if (p === '/api/tree' && req.method === 'GET') {
      sendJson(res, 200, await buildSessionTree());
      return;
    }

    if (p === '/api/forum/topics' && req.method === 'GET') {
      if (!forumStore) return sendJson(res, 503, { error: 'forum unavailable (no forum store configured)' });
      const includeArchivedRaw = url.searchParams.get('includeArchived') ?? '';
      const includeArchived = includeArchivedRaw === 'true' || includeArchivedRaw === '1';
      const offsetRaw = Number(url.searchParams.get('offset'));
      const limitParam = url.searchParams.get('limit');
      const limitRaw = Number(limitParam);
      const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
      const limit =
        limitParam !== null && limitParam.trim() !== '' && Number.isFinite(limitRaw)
          ? Math.max(1, Math.min(500, Math.floor(limitRaw)))
          : 100;
      try {
        const r = await forumStore.topicRows({
          filter: url.searchParams.get('filter') ?? '',
          includeArchived,
          offset,
          limit,
        });
        sendJson(res, 200, { rows: r.rows, total: r.total, offset, limit });
      } catch (e) {
        if (e instanceof ForumError) return sendJson(res, forumErrorStatus(e), { error: e.message });
        throw e;
      }
      return;
    }

    if (p === '/api/forum/topic' && req.method === 'POST') {
      if (!forumStore) return sendJson(res, 503, { error: 'forum unavailable (no forum store configured)' });
      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { error: 'invalid JSON body' });
      }
      const { author, authorInfo } = forumWebAuthor();
      try {
        const entry = await forumStore.post({
          title: body?.title,
          body: body?.body,
          tags: body?.tags,
          excerpt: typeof body?.excerpt === 'string' ? body.excerpt : undefined,
          author,
          authorInfo,
        });
        emitForumChangedIfWatcherBroken();
        sendJson(res, 200, { ok: true, topic: { id: entry.id, slug: entry.slug, tags: entry.tags } });
      } catch (e) {
        if (e instanceof ForumError) return sendJson(res, forumErrorStatus(e), { error: e.message });
        throw e;
      }
      return;
    }

    if (p === '/api/forum/reply' && req.method === 'POST') {
      if (!forumStore) return sendJson(res, 503, { error: 'forum unavailable (no forum store configured)' });
      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { error: 'invalid JSON body' });
      }
      const { author, authorInfo } = forumWebAuthor();
      try {
        const entry = await forumStore.reply({
          id: body?.id,
          body: body?.body,
          excerpt: typeof body?.excerpt === 'string' ? body.excerpt : undefined,
          author,
          authorInfo,
        });
        emitForumChangedIfWatcherBroken();
        sendJson(res, 200, { ok: true, id: entry.id, slug: entry.slug });
      } catch (e) {
        if (e instanceof ForumError) return sendJson(res, forumErrorStatus(e), { error: e.message });
        throw e;
      }
      return;
    }

    if (p.startsWith('/api/forum/topic/') && req.method === 'GET') {
      if (!forumStore) return sendJson(res, 503, { error: 'forum unavailable (no forum store configured)' });
      const ref = forumRefOf(p.slice('/api/forum/topic/'.length));
      const offsetRaw = Number(url.searchParams.get('offset'));
      const limitRaw = Number(url.searchParams.get('limit'));
      const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
      const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(500, Math.floor(limitRaw)) : 200;
      try {
        const r = await forumStore.topicEntries({ topic: ref, offset, limit });
        sendJson(res, 200, r);
      } catch (e) {
        if (e instanceof ForumError) return sendJson(res, forumErrorStatus(e), { error: e.message });
        throw e;
      }
      return;
    }

    if (p === '/api/forum/tags' && req.method === 'GET') {
      if (!forumStore) return sendJson(res, 503, { error: 'forum unavailable (no forum store configured)' });
      try {
        sendJson(res, 200, await forumStore.tagCensus());
      } catch (e) {
        if (e instanceof ForumError) return sendJson(res, forumErrorStatus(e), { error: e.message });
        throw e;
      }
      return;
    }

    if (p === '/api/forum/tags' && req.method === 'POST') {
      if (!forumStore) return sendJson(res, 503, { error: 'forum unavailable (no forum store configured)' });
      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { error: 'invalid JSON body' });
      }
      const topic = body?.topic;
      const add = body?.add;
      const remove = body?.remove;
      if (typeof topic !== 'string' && typeof topic !== 'number') {
        return sendJson(res, 400, { error: 'topic required (id or slug)' });
      }
      if (!Array.isArray(add) || !Array.isArray(remove)) {
        return sendJson(res, 400, { error: 'add and remove must be arrays of tags' });
      }
      if (add.some((t) => typeof t !== 'string') || remove.some((t) => typeof t !== 'string')) {
        return sendJson(res, 400, { error: 'add and remove must be arrays of tags' });
      }
      try {
        const page = await forumStore.topicEntries({ topic, limit: 1 });
        const current = page.topic.tags.map((t) => String(t).trim().toLowerCase());
        const drop = [...new Set(remove.map((t) => t.trim().toLowerCase()))].filter((t) =>
          current.includes(t),
        );
        let tags = current;
        if (drop.length > 0) {
          const r = await forumStore.untag({ topic, tags: drop });
          tags = r.tags;
        }
        if (add.length > 0) {
          const r = await forumStore.tag({ topic, tags: add });
          tags = r.tags;
        }
        emitForumChangedIfWatcherBroken();
        sendJson(res, 200, { ok: true, topic: { id: page.topic.id, slug: page.topic.slug, tags } });
      } catch (e) {
        if (e instanceof ForumError) return sendJson(res, forumErrorStatus(e), { error: e.message });
        throw e;
      }
      return;
    }

    if (p === '/api/forum/groups' && req.method === 'POST') {
      if (!forumStore) return sendJson(res, 503, { error: 'forum unavailable (no forum store configured)' });
      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { error: 'invalid JSON body' });
      }
      try {
        const r = await forumStore.group({
          group: body?.group,
          tags: body?.tags,
          dissolve: body?.dissolve === true,
        });
        emitForumChangedIfWatcherBroken();
        sendJson(res, 200, { ok: true, group: r });
      } catch (e) {
        if (e instanceof ForumError) return sendJson(res, forumErrorStatus(e), { error: e.message });
        throw e;
      }
      return;
    }

    if (serveStatic(req, res, p)) return;
    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('handler error:', e);
    sendJson(res, 500, { error: String(e?.message ?? e) });
  }
});

const MB = 1024 * 1024;
function fmtBytes(n) {
  return n >= MB ? `${(n / MB).toFixed(1)}MB` : `${Math.round(n / 1024)}KB`;
}

function memorySnapshot() {
  const mu = process.memoryUsage();
  const hs = getHeapStatistics();
  let cacheFileCount = 0;
  let cacheEntryCount = 0;
  let cacheBytes = 0;
  const files = [];
  for (const [file, c] of sessionParseCache) {
    cacheFileCount++;
    cacheEntryCount += c.entries.length;
    cacheBytes += c.bytes ?? 0;
    files.push({ file, bytes: c.bytes ?? 0, entries: c.entries.length });
  }
  files.sort((a, b) => b.bytes - a.bytes);
  let sseQueued = 0;
  let sseViews = 0;
  for (const conn of conns.values()) {
    sseQueued += conn.queue.bytes;
    sseViews += conn.views.size;
  }
  for (const q of sessionQueues.values()) sseQueued += q.bytes;
  return {
    rss: mu.rss,
    heapUsed: mu.heapUsed,
    heapLimit: hs.heap_size_limit,
    external: mu.external,
    arrayBuffers: mu.arrayBuffers,
    cacheFileCount,
    cacheEntryCount,
    cacheBytes,
    sseClients: conns.size,
    sseQueued,
    sseViews,
    refreshTimers: refreshTimers.size,
    modelWindows: modelWindows.size,
    heaviestFiles: files.slice(0, 5).map((f) => ({
      file: `${path.basename(path.dirname(f.file))}/${path.basename(f.file)}`,
      bytes: f.bytes,
      entries: f.entries,
    })),
  };
}

function logMemoryState(label) {
  const s = memorySnapshot();
  const heapPct = Math.round((s.heapUsed / s.heapLimit) * 100);
  const rssPct = Math.round((s.rss / os.totalmem()) * 100);
  const line =
    `[mem:${label}] rss=${fmtBytes(s.rss)} (${rssPct}%) ` +
    `heap=${fmtBytes(s.heapUsed)}/${fmtBytes(s.heapLimit)} (${heapPct}%) ` +
    `ext=${fmtBytes(s.external)} arrBuf=${fmtBytes(s.arrayBuffers)} ` +
    `cacheFiles=${s.cacheFileCount} cacheEntries=${s.cacheEntryCount} ` +
    `cacheBytes=${fmtBytes(s.cacheBytes)} sse=${s.sseClients}/${s.sseViews}v sseQ=${fmtBytes(s.sseQueued)} ` +
    `refreshTimers=${s.refreshTimers} catalog=${s.modelWindows}`;
  if (heapPct >= 85 || rssPct >= 80) {
    console.error(
      `${line}\n  WARNING: heap/RSS near ceiling — heaviest cached sessions:` +
        s.heaviestFiles.map((f) => `\n    ${f.file} ${fmtBytes(f.bytes)} (${f.entries} entries)`).join(''),
    );
  } else {
    console.log(line);
  }
}

setInterval(() => logMemoryState('tick'), 60_000);

async function shutdownGracefully(sig) {
  if (draining) return;
  draining = true;
  const t0 = Date.now();
  console.log(`[backend] received ${sig} — draining (grace ${DRAIN_MS}ms)`);
  try {
    if (registry) {
      const r = await registry.drain({ timeoutMs: DRAIN_MS });
      if (r && (r.queued || r.interrupted)) {
        console.log(
          `[backend] ${r.queued} queued + ${r.interrupted} interrupted prompt(s) durable in the journal`,
        );
      }
    }
    sessionStates.flush();
    journal?.close();
  } catch (e) {
    console.error('[backend] drain error:', e?.message ?? e);
  }
  console.log(`[backend] drain complete in ${Date.now() - t0}ms — exiting`);
  server.close();
  server.closeAllConnections();
  process.exit(0);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => void shutdownGracefully(sig));
}

const _ssePing = setInterval(() => {
  for (const conn of conns.values()) {
    try {
      conn.res.write(': ping\n\n');
    } catch {}
  }
}, 15000);

const fileMtimes = new Map();
const fileParsedBytes = new Map();
const FILE_FRESH_MS = 15_000;
const FILE_STALE_RUN_MS = 30 * 60_000;
const TERMINAL_STOP_REASONS = new Set(['stop', 'length', 'error', 'aborted']);
const SESSION_SCAN_FALLBACK_MS = Number(process.env.PI_STUDIO_SESSION_SCAN_MS ?? 30_000);
const SESSION_SCAN_FAST_MS = Number(process.env.PI_STUDIO_SESSION_SCAN_MS_FAST ?? 2_000);
const SESSION_FILES_TTL_MS = 1_000;
const sessionDirWatchers = new Map();
const knownSessionDirs = new Set();
const pendingFileChecks = new Map();
let sessionFilesCache = null;
let sessionFilesGen = 0;
let sessionScanTimer = null;
let sessionRootWatcher = null;
let rootSyncTimer = null;
let sessionWatchBroken = false;

function applyFileEntries(file, newEntries) {
  let lastMessage = null;
  for (const en of newEntries) {
    if (en.type !== 'message' || !en.message) continue;
    const role = en.message.role;
    const at = Date.parse(en.timestamp);
    if (role === 'assistant') {
      if (TERMINAL_STOP_REASONS.has(en.message.stopReason)) {
        lastMessage = { terminal: true, isError: en.message.stopReason === 'error', message: en.message };
      } else {
        lastMessage = { terminal: false };
        sessionStates.noteFileRunStart(file, Number.isNaN(at) ? undefined : at);
      }
    } else if (role === 'user' || role === 'toolResult') {
      lastMessage = { terminal: false };
      sessionStates.noteFileRunStart(file, Number.isNaN(at) ? undefined : at);
    }
  }
  if (lastMessage?.terminal) {
    sessionStates.noteFileTerminal(file, lastMessage.isError, lastMessage.message.errorMessage ?? '');
  } else if (lastMessage) {
    sessionStates.noteFileActivity(file);
  }
}

async function trackFileGrowth(file, st, known) {
  if (!known) {
    if (st.mtimeMs > Date.now() - FILE_FRESH_MS) fileParsedBytes.set(file, 0);
    else {
      fileParsedBytes.set(file, st.size);
      return;
    }
  }
  const prev = fileParsedBytes.get(file) ?? 0;
  if (st.size <= prev) {
    fileParsedBytes.set(file, st.size);
    return;
  }
  const appended = await readTail(file, prev).catch(() => null);
  if (appended === null) {
    fileParsedBytes.set(file, st.size);
    return;
  }
  const nl = appended.lastIndexOf('\n');
  if (nl < 0) return;
  const complete = appended.slice(0, nl + 1);
  fileParsedBytes.set(file, prev + Buffer.byteLength(complete));
  const newEntries = parseEntries(complete);
  if (newEntries.length > 0) applyFileEntries(file, newEntries);
}

async function checkSessionFile(file) {
  const st = await stat(file).catch(() => null);
  if (!st) {
    if (fileMtimes.has(file)) {
      fileMtimes.delete(file);
      rowSignatures.delete(file);
      sessionFilesGen++;
      emit({ type: 'session_remove', file });
    }
    return;
  }
  const m = st.mtimeMs;
  if (fileMtimes.get(file) === m) {
    if (!fileParsedBytes.has(file)) fileParsedBytes.set(file, st.size);
    return;
  }
  const known = fileMtimes.has(file);
  fileMtimes.set(file, m);
  sessionFilesGen++;
  emitRefresh(file);
  await trackFileGrowth(file, st, known);
}

async function watchSessionFiles() {
  for (const file of sessionStates.files()) {
    if (!existsSync(file)) sessionStates.remove(file);
  }
  sessionStates.sweepStaleFileRuns(FILE_STALE_RUN_MS);
  let dirs = [];
  try {
    dirs = await readdir(SESSIONS_ROOT, { withFileTypes: true });
  } catch {
    return;
  }
  for (const dirEntry of dirs) {
    if (!dirEntry.isDirectory() || dirEntry.name === SUBAGENTS_DIRNAME) continue;
    const dir = path.join(SESSIONS_ROOT, dirEntry.name);
    let files = [];
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (f.endsWith('.jsonl')) await checkSessionFile(path.join(dir, f));
    }
  }
}

async function listSessionFiles() {
  const now = Date.now();
  if (
    sessionFilesCache &&
    sessionFilesCache.gen === sessionFilesGen &&
    now - sessionFilesCache.at < SESSION_FILES_TTL_MS
  ) {
    return sessionFilesCache.files;
  }
  const files = [];
  for (const dirEntry of await readdir(SESSIONS_ROOT, { withFileTypes: true })) {
    if (!dirEntry.isDirectory() || dirEntry.name === SUBAGENTS_DIRNAME) continue;
    const dir = path.join(SESSIONS_ROOT, dirEntry.name);
    for (const f of await readdir(dir)) {
      if (f.endsWith('.jsonl')) files.push(path.join(dir, f));
    }
  }
  const ranked = await Promise.all(
    files.map(async (f) => {
      const st = await stat(f).catch(() => null);
      return { f, mtime: st ? st.mtimeMs : 0 };
    }),
  );
  ranked.sort((a, b) => b.mtime - a.mtime || (a.f < b.f ? -1 : 1));
  sessionFilesCache = { at: now, gen: sessionFilesGen, files: ranked.map((e) => e.f) };
  return sessionFilesCache.files;
}

function startSessionScan(ms) {
  if (sessionScanTimer) clearInterval(sessionScanTimer);
  sessionScanTimer = setInterval(() => void watchSessionFiles(), ms);
}

function breakSessionWatch(reason) {
  if (sessionWatchBroken) return;
  sessionWatchBroken = true;
  for (const w of sessionDirWatchers.values()) {
    try {
      w.close();
    } catch {}
  }
  sessionDirWatchers.clear();
  knownSessionDirs.clear();
  if (sessionRootWatcher) {
    try {
      sessionRootWatcher.close();
    } catch {}
    sessionRootWatcher = null;
  }
  startSessionScan(SESSION_SCAN_FAST_MS);
  console.error(`[backend] session fs.watch unavailable (${reason}) — scanner at ${SESSION_SCAN_FAST_MS}ms`);
}

function scheduleFileCheck(file, delayMs = 150) {
  if (pendingFileChecks.has(file)) return;
  pendingFileChecks.set(
    file,
    setTimeout(() => {
      pendingFileChecks.delete(file);
      void checkSessionFile(file);
    }, delayMs),
  );
}

function scheduleRootSync() {
  if (rootSyncTimer) return;
  rootSyncTimer = setTimeout(() => {
    rootSyncTimer = null;
    void syncSessionDirs();
  }, 200);
}

function watchSessionDir(dir) {
  if (sessionDirWatchers.has(dir) || sessionWatchBroken) return;
  let w;
  try {
    w = watch(dir, (_event, filename) => {
      if (!filename) {
        scheduleRootSync();
        return;
      }
      if (filename.endsWith('.jsonl')) scheduleFileCheck(path.join(dir, filename));
      else scheduleRootSync();
    });
  } catch {
    breakSessionWatch('watch failed');
    return;
  }
  w.on('error', () => {
    try {
      w.close();
    } catch {}
    sessionDirWatchers.delete(dir);
    knownSessionDirs.delete(dir);
    scheduleRootSync();
  });
  w.on('close', () => sessionDirWatchers.delete(dir));
  sessionDirWatchers.set(dir, w);
}

function watchSessionRoot() {
  if (sessionRootWatcher || sessionWatchBroken) return;
  let w;
  try {
    w = watch(SESSIONS_ROOT, (_event, filename) => {
      if (filename === null || !filename.endsWith('.jsonl')) scheduleRootSync();
    });
  } catch {
    breakSessionWatch('root watch failed');
    return;
  }
  w.on('error', () => breakSessionWatch('root watcher error'));
  w.on('close', () => {
    if (sessionRootWatcher === w) sessionRootWatcher = null;
  });
  sessionRootWatcher = w;
}

async function syncSessionDirs() {
  if (sessionWatchBroken) return;
  watchSessionRoot();
  let entries;
  try {
    entries = await readdir(SESSIONS_ROOT, { withFileTypes: true });
  } catch {
    return;
  }
  const dirs = new Set(
    entries
      .filter((e) => e.isDirectory() && e.name !== SUBAGENTS_DIRNAME)
      .map((e) => path.join(SESSIONS_ROOT, e.name)),
  );
  for (const [dir, w] of sessionDirWatchers) {
    if (!dirs.has(dir)) {
      try {
        w.close();
      } catch {}
      sessionDirWatchers.delete(dir);
      knownSessionDirs.delete(dir);
    }
  }
  for (const dir of dirs) {
    watchSessionDir(dir);
    if (knownSessionDirs.has(dir)) continue;
    knownSessionDirs.add(dir);
    const files = await readdir(dir).catch(() => []);
    for (const f of files) {
      if (f.endsWith('.jsonl')) scheduleFileCheck(path.join(dir, f), 0);
    }
  }
}

const FORUM_CHANGED_DEBOUNCE_MS = 400;
let forumWatcher = null;
let forumWatchBroken = false;
let forumChangedTimer = null;

function emitForumChanged() {
  if (forumChangedTimer) return;
  forumChangedTimer = setTimeout(() => {
    forumChangedTimer = null;
    emit({ type: 'forum_changed' });
  }, FORUM_CHANGED_DEBOUNCE_MS);
}

function watchForumDir() {
  if (!forumStore || forumWatcher || forumWatchBroken) return;
  let w;
  try {
    w = watch(forumStore.dir, { recursive: true }, () => emitForumChanged());
  } catch {
    forumWatchBroken = true;
    console.error('[backend] forum fs.watch failed — forum_changed now fires on API mutations only');
    return;
  }
  forumWatcher = w;
  w.on('error', () => {
    if (forumWatcher === w) forumWatcher = null;
    if (forumWatchBroken) return;
    forumWatchBroken = true;
    try {
      w.close();
    } catch {}
    console.error('[backend] forum fs.watch failed — forum_changed now fires on API mutations only');
  });
  w.on('close', () => {
    if (forumWatcher === w) forumWatcher = null;
    if (forumWatchBroken) return;
    forumWatchBroken = true;
    console.error('[backend] forum fs.watch failed — forum_changed now fires on API mutations only');
  });
}

if (registry) setInterval(() => registry.scanStaleRuns(), WATCHDOG_INTERVAL_MS).unref();

let scheduler = null;
const peakGate = {
  isPeakAt: (provider, model, at) => peakHours.isPeakAt(provider, model, at),
  nextOpenAt: (provider, model, fromMs) => peakHours.nextNonPeakAt(provider, model, fromMs),
};
if (journal && registry) {
  scheduler = new Scheduler({
    journal,
    registry,
    onEvent: ({ action, job, runId, error, sessionFile }) => {
      emit({ type: 'job_event', action, jobId: job?.id ?? '', runId: runId ?? null, error, sessionFile });
    },
    peak: peakGate,
    limits: journal.loadSchedulerConfig(),
  });
  scheduler.start();
}

void watchSessionFiles().then(() => {
  startSessionScan(SESSION_SCAN_FALLBACK_MS);
  void syncSessionDirs();
});
watchForumDir();

server.listen(PORT, HOST, () => {
  logMemoryState('boot');
  wireClientEvents();
  void bootReconcile();
  void bootRecover();
  const restored = messageQueue.restore();
  if (restored > 0) console.log(`[backend] restored ${restored} queued message(s) from the journal`);
  console.log(`pi-agent-studio backend on ${HOST}:${PORT}`);
  if (SERVE_DIST) console.log(`serving static frontend from ${DIST_DIR}`);
  console.log(`sessions: ${SESSIONS_ROOT}`);
  console.log(`new chats cwd: ${NEW_CHAT_CWD}`);
});
