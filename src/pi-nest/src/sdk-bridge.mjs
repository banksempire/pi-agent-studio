import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { layoutPaths, setProfileEnv } from './layout.mjs';
import { scrubProviderEnvKeys } from './provider-env-keys.mjs';

setProfileEnv();
const scrubbedEnvKeys = scrubProviderEnvKeys();
if (scrubbedEnvKeys.length > 0) {
  console.error(
    `[pi-nest] scrubbed ${scrubbedEnvKeys.length} provider env key(s) from the process: ${scrubbedEnvKeys.join(', ')}`,
  );
}

export let SESSIONS_ROOT = layoutPaths().sessionsDir;
export let NEW_CHAT_CWD = os.homedir();

export function configureSessionPaths({ sessionsRoot, newChatCwd } = {}) {
  if (sessionsRoot) SESSIONS_ROOT = sessionsRoot;
  if (newChatCwd) NEW_CHAT_CWD = newChatCwd;
}

export function findSdkDir() {
  if (process.env.PI_SDK_DIR && existsSync(process.env.PI_SDK_DIR)) return process.env.PI_SDK_DIR;
  return findRealSdkDir();
}

export function findRealSdkDir() {
  if (process.env.PI_REAL_SDK_DIR && existsSync(process.env.PI_REAL_SDK_DIR))
    return process.env.PI_REAL_SDK_DIR;
  const resolved = resolveDepEntry();
  if (!resolved) return null;
  const root = path.dirname(path.dirname(resolved));
  return existsSync(path.join(root, 'dist', 'index.js')) ? root : null;
}

function resolveDepEntry() {
  try {
    return createRequire(import.meta.url).resolve('@earendil-works/pi-coding-agent');
  } catch {}
  try {
    return fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
  } catch {}
  return null;
}

const sdkDir = findSdkDir();
if (!sdkDir) {
  console.error('[pi-nest] pi SDK not found (set PI_SDK_DIR)');
  process.exit(1);
}
const sdk = await import(pathToFileURL(path.join(sdkDir, 'dist', 'index.js')).href);

const realSdkDir = findRealSdkDir();
const typebox = (() => {
  for (const dir of [realSdkDir, sdkDir]) {
    if (!dir) continue;
    try {
      return createRequire(path.join(dir, 'dist', 'index.js'))('typebox');
    } catch {}
  }
  console.error('[pi-nest] typebox not resolvable from the pi SDK');
  process.exit(1);
})();
const settingsSdk =
  realSdkDir && realSdkDir !== sdkDir
    ? await import(pathToFileURL(path.join(realSdkDir, 'dist', 'index.js')).href)
    : sdk;
const settingsManagerSpecifier = path.join('dist', 'core', 'settings-manager.js');
const settingsManagerMod = realSdkDir
  ? await import(pathToFileURL(path.join(realSdkDir, settingsManagerSpecifier)).href).catch(() => null)
  : null;
if (!settingsManagerMod) {
  const missingPath = realSdkDir
    ? path.join(realSdkDir, settingsManagerSpecifier)
    : `<resolved SDK dir>/${settingsManagerSpecifier}`;
  console.error(
    `[pi-nest] SDK internal module missing: ${missingPath} — model-default clearing is unavailable`,
  );
}

export let AssistantMessageEventStream = null;
export let piAi = null;
try {
  function findPiAiEntry(baseDir) {
    let dir = path.dirname(path.join(baseDir, 'dist', 'index.js'));
    for (;;) {
      const candidate = path.join(dir, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'index.js');
      if (existsSync(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
  const baseDir = realSdkDir ?? sdkDir;
  const piAiEntry = findPiAiEntry(baseDir);
  if (!piAiEntry) throw new Error(`@earendil-works/pi-ai not found from ${baseDir}`);
  piAi = await import(pathToFileURL(piAiEntry).href);
  AssistantMessageEventStream = piAi.AssistantMessageEventStream ?? null;
} catch {
  console.error(
    '[pi-nest] @earendil-works/pi-ai not resolvable from the pi SDK — request gating is unavailable',
  );
}

export { sdk, sdkDir, settingsManagerMod, settingsSdk, typebox };

export function hashId(text) {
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

export { textOf };

export function extractImages(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (block?.type !== 'image') continue;
    const data = block.data ?? block.source?.data;
    const mimeType = block.mimeType ?? block.source?.mediaType;
    if (typeof data === 'string' && data && typeof mimeType === 'string') {
      out.push({ data, mimeType });
    }
  }
  return out;
}

export function plainText(content) {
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

export function compatToolName(name) {
  return name === 'subagent' ? 'workflow' : name;
}

export function compatToolCallView(block) {
  if (block.name !== 'subagent') {
    return {
      id: block.id,
      name: block.name,
      argsString: block.arguments === undefined ? '' : JSON.stringify(block.arguments, null, 1),
    };
  }
  if (block.arguments === undefined) {
    return { id: block.id, name: 'workflow', argsString: '' };
  }
  const tasks = Array.isArray(block.arguments.tasks) ? block.arguments.tasks : [];
  const nodes = tasks.map((task, i) => {
    const node = { id: typeof task?.label === 'string' && task.label ? task.label : `task-${i + 1}` };
    for (const key of ['prompt', 'role', 'model', 'thinking', 'cwd', 'mode', 'timeout', 'branch']) {
      if (task?.[key] !== undefined) node[key] = task[key];
    }
    return node;
  });
  return {
    id: block.id,
    name: 'workflow',
    argsString: JSON.stringify({ spec: { name: 'subagent', nodes } }, null, 1),
  };
}

export function toDisplayMessage(message) {
  const d = { role: message.role, text: '', ts: message.timestamp ?? Date.now() };
  if (message.role === 'system') {
    d.text = plainText(message.content);
    if (!d.text) return null;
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
    d.text = plainText(message.content);
    const imgs = extractImages(message.content);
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
  return d;
}

export function messageId(message) {
  if (message.role === 'assistant') return `asst-${message.timestamp ?? Date.now()}`;
  if (message.role === 'user') return `user-${message.timestamp ?? Date.now()}`;
  if (message.role === 'toolResult')
    return `toolresult-${message.toolCallId ?? message.timestamp ?? Date.now()}`;
  if (message.role === 'compactionSummary' || message.role === 'branchSummary') {
    return `summary-${hashId(message.summary ?? '')}`;
  }
  return `msg-${message.timestamp ?? Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function usageTokensOf(usage) {
  if (!usage) return 0;
  return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

export function extractText(result) {
  if (!result) return '';
  const content = result.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  return '';
}

const EXTENDED_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function supportedThinkingLevels(model) {
  if (!model?.reasoning) return ['off'];
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
}

export function newSessionPath(cwd) {
  const resolved = path.resolve(cwd);
  const safe = `--${resolved.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  const dir = path.join(SESSIONS_ROOT, safe);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(dir, `${ts}_${randomUUID()}.jsonl`);
}
