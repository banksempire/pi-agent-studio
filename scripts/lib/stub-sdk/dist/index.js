import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const stateDir = process.env.STUB_STATE_DIR ?? '/tmp/stub-sdk-state';
fs.mkdirSync(stateDir, { recursive: true });
const promptsLog = path.join(stateDir, 'prompts.jsonl');
const childPromptsLog = path.join(stateDir, 'subagent-prompts.jsonl');
const releaseFile = path.join(stateDir, 'release');
const compactHoldFile = path.join(stateDir, 'compact-hold');
const compactionsLog = path.join(stateDir, 'compactions.jsonl');
const childScriptFile = path.join(stateDir, 'subagent-script.jsonl');
const childSessionsLog = path.join(stateDir, 'subagent-sessions.jsonl');

export const BUILTIN_SLASH_COMMANDS = [];

export const STUB_RUNTIME_MODELS = [
  {
    id: 'stub-pro',
    provider: 'stub',
    name: 'Stub Pro',
    reasoning: true,
    contextWindow: 1048576,
    maxTokens: 8192,
    thinkingLevelMap: { off: 'off', low: 'low', medium: 'medium', high: 'high' },
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    input: ['text', 'image'],
    api: 'openai-completions',
    baseUrl: 'https://stub.example/v1',
  },
  {
    id: 'stub-mini',
    provider: 'stub',
    name: 'Stub Mini',
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 4096,
    thinkingLevelMap: { off: 'off' },
    cost: { input: 0.25, output: 1.2, cacheRead: 0.03, cacheWrite: 0.3 },
    input: ['text'],
    api: 'openai-completions',
    baseUrl: 'https://stub.example/v1',
  },
  {
    id: 'stub-flash',
    provider: 'stub',
    name: 'Stub Flash',
    reasoning: true,
    contextWindow: 128000,
    maxTokens: 8192,
    thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', max: 'max' },
    cost: { input: 0.1, output: 0.3, cacheRead: 0.01, cacheWrite: 0.1 },
    input: ['text'],
    api: 'openai-completions',
    baseUrl: 'https://stub.example/v1',
  },
];

export function stubTurnUsage() {
  return {
    input: 32000,
    output: 2000,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 34000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

export function getAgentDir() {
  return stateDir;
}

function parseYamlQuoted(raw) {
  const value = raw.trim();
  if (value.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(value)) throw new Error(`invalid YAML scalar: ${raw}`);
    return JSON.parse(value);
  }
  if (!/^'.*'$/.test(value)) throw new Error(`invalid YAML scalar: ${raw}`);
  return value.slice(1, -1).replaceAll("''", "'");
}

function splitYamlFlow(text) {
  const parts = [];
  let current = '';
  let quote = null;
  for (const ch of String(text)) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote) throw new Error(`invalid YAML sequence: ${text}`);
  parts.push(current);
  return parts;
}

function parseYamlValue(raw) {
  const value = raw.trim();
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) throw new Error(`invalid YAML sequence: ${raw}`);
    const items = [];
    for (const part of splitYamlFlow(value.slice(1, -1))) {
      const item = part.trim();
      if (!item) continue;
      items.push(item.startsWith('"') || item.startsWith("'") ? parseYamlQuoted(item) : item);
    }
    return items;
  }
  if (value.startsWith('"') || value.startsWith("'")) return parseYamlQuoted(value);
  return value;
}

function parseFrontmatterYaml(text) {
  const frontmatter = {};
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const kv = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!kv) throw new Error(`invalid frontmatter YAML: ${line}`);
    frontmatter[kv[1]] = parseYamlValue(kv[2]);
  }
  return frontmatter;
}

export function parseFrontmatter(content) {
  const normalized = String(content ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  if (!normalized.startsWith('---')) return { frontmatter: {}, body: normalized };
  const endIndex = normalized.indexOf('\n---', 3);
  if (endIndex === -1) return { frontmatter: {}, body: normalized };
  const yamlString = normalized.slice(4, endIndex);
  const body = normalized.slice(endIndex + 4).trim();
  if (!yamlString) return { frontmatter: {}, body };
  return { frontmatter: parseFrontmatterYaml(yamlString), body };
}

function skillFromDir(dir) {
  const skillFile = path.join(dir, 'SKILL.md');
  let content = null;
  try {
    content = fs.readFileSync(skillFile, 'utf8');
  } catch {
    return null;
  }
  let fm = {};
  try {
    fm = parseFrontmatter(content).frontmatter ?? {};
  } catch {
    fm = {};
  }
  const description = typeof fm.description === 'string' ? fm.description.trim() : '';
  if (!description) return null;
  const name = typeof fm.name === 'string' && fm.name.trim() ? fm.name.trim() : path.basename(dir);
  return { name, description, filePath: skillFile, baseDir: dir };
}

function scanSkillsDir(dir, skills, seen) {
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) {
    const skill = skillFromDir(dir);
    if (skill && !seen.has(skill.name)) {
      seen.add(skill.name);
      skills.push(skill);
    }
    return;
  }
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    let isDirectory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDirectory = fs.statSync(path.join(dir, entry.name)).isDirectory();
      } catch {
        continue;
      }
    }
    if (!isDirectory) continue;
    scanSkillsDir(path.join(dir, entry.name), skills, seen);
  }
}

export function loadSkills({ cwd, agentDir, skillPaths = [], includeDefaults = false } = {}) {
  const base = cwd ?? process.cwd();
  const dirs = [];
  if (includeDefaults) {
    if (agentDir) dirs.push(path.join(agentDir, 'skills'));
    dirs.push(path.resolve(base, '.pi', 'skills'));
  }
  for (const raw of Array.isArray(skillPaths) ? skillPaths : []) {
    const resolved = path.resolve(base, String(raw));
    if (fs.existsSync(resolved)) dirs.push(resolved);
  }
  const skills = [];
  const seen = new Set();
  for (const dir of dirs) {
    scanSkillsDir(dir, skills, seen);
  }
  return { skills, diagnostics: [] };
}

export function parseSessionEntries(raw) {
  const out = [];
  for (const line of String(raw ?? '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {}
  }
  return out;
}

export function defineTool(def) {
  return def;
}

const bashSchema = {
  type: 'object',
  properties: {
    command: { type: 'string', description: 'Shell command to execute' },
    timeout: { type: 'number', description: 'Timeout in seconds (optional, no default timeout)' },
  },
  required: ['command'],
};

export function createBashTool(cwd, options = {}) {
  const operations = options.operations ?? null;
  return {
    name: 'bash',
    label: 'bash',
    description:
      'stub bash wrapper - mirrors the SDK bash tool contract (operations exec, abort and timeout conversion, exit-code reporting)',
    parameters: bashSchema,
    async execute(_callId, params, signal, onUpdate) {
      let text = '';
      const onData = (d) => {
        text += typeof d === 'string' ? d : d.toString();
        if (onUpdate) onUpdate({ content: [{ type: 'text', text }] });
      };
      try {
        const res = await operations.exec(params.command, cwd, {
          onData,
          signal,
          timeout: params.timeout,
        });
        const exitCode = res?.exitCode ?? null;
        const structuredContent = {
          output: text,
          truncated: false,
          exit_code: exitCode,
          wall_time_seconds: 0,
        };
        if (exitCode === null) {
          throw new Error(
            text
              ? `${text}\nCommand terminated without an exit code`
              : 'Command terminated without an exit code',
          );
        }
        if (exitCode !== 0) {
          return {
            content: [
              { type: 'text', text: `${text ? `${text}\n\n` : ''}Command exited with code ${exitCode}` },
            ],
            structuredContent,
            isError: true,
          };
        }
        return { content: [{ type: 'text', text: text || '(no output)' }], structuredContent };
      } catch (err) {
        const m = String(err?.message ?? err);
        if (m === 'aborted') throw new Error(text ? `${text}\nCommand aborted` : 'Command aborted');
        if (m.startsWith('timeout:')) {
          throw new Error(`${text ? `${text}\n` : ''}Command timed out after ${m.split(':')[1]} seconds`);
        }
        throw err;
      }
    },
  };
}

export class DefaultResourceLoader {
  constructor(options = {}) {
    if (!options.agentDir) {
      throw new TypeError('DefaultResourceLoader requires agentDir (real SDK crashes resolving it)');
    }
    this.options = options;
  }
}

export class SessionManager {
  constructor(cwd, dir, file) {
    this.cwd = cwd;
    this.dir = dir;
    this.file = file;
    this.sessionId = randomUUID();
    if (dir && file) {
      fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(file)) {
        fs.writeFileSync(
          file,
          `${JSON.stringify({ type: 'session', id: this.sessionId, timestamp: new Date().toISOString(), cwd })}\n`,
        );
      } else {
        try {
          const header = JSON.parse(fs.readFileSync(file, 'utf8').split('\n', 1)[0]);
          if (header?.type === 'session' && typeof header.id === 'string' && header.id) {
            this.sessionId = header.id;
          }
        } catch {}
      }
    }
  }

  getSessionId() {
    return this.sessionId;
  }

  static open(file) {
    const target = String(file);
    const dir = path.dirname(target);
    if (!fs.existsSync(target)) return new SessionManager('/', dir, target);
    const raw = fs.readFileSync(target);
    if (raw.length === 0) {
      const manager = new SessionManager('/', dir, target);
      fs.writeFileSync(
        target,
        `${JSON.stringify({ type: 'session', id: manager.sessionId, timestamp: new Date().toISOString(), cwd: '/' })}\n`,
      );
      return manager;
    }
    const entries = parseSessionEntries(raw.toString('utf8'));
    if (entries[0]?.type === 'session' && typeof entries[0]?.id === 'string') {
      return new SessionManager('/', dir, target);
    }
    throw new Error(`Session file is not a valid pi session: ${path.resolve(target)}`);
  }

  static inMemory(cwd) {
    return new SessionManager(cwd, null, null);
  }

  getCwd() {
    return this.cwd;
  }

  appendCustomEntry(customType, data) {
    if (!this.file) return '';
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const id = `stub-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    fs.appendFileSync(
      this.file,
      `${JSON.stringify({
        type: 'custom',
        id,
        parentId: null,
        timestamp: new Date().toISOString(),
        customType,
        data,
      })}\n`,
    );
    return id;
  }

  appendModelChange(provider, modelId) {
    if (!this.file) return '';
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const id = `stub-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    fs.appendFileSync(
      this.file,
      `${JSON.stringify({
        type: 'model_change',
        id,
        parentId: null,
        timestamp: new Date().toISOString(),
        provider,
        modelId,
      })}\n`,
    );
    return id;
  }

  appendThinkingLevelChange(thinkingLevel) {
    if (!this.file) return '';
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const id = `stub-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    fs.appendFileSync(
      this.file,
      `${JSON.stringify({
        type: 'thinking_level_change',
        id,
        parentId: null,
        timestamp: new Date().toISOString(),
        thinkingLevel,
      })}\n`,
    );
    return id;
  }
}

function loadChildRules() {
  if (!fs.existsSync(childScriptFile)) return [];
  const rules = [];
  for (const line of fs.readFileSync(childScriptFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      rules.push(JSON.parse(line));
    } catch {}
  }
  return rules;
}

function ruleFor(prompt) {
  const rules = loadChildRules();
  let hit = null;
  for (const r of rules) {
    if (typeof r.match === 'string' && prompt.includes(r.match)) hit = r;
  }
  return hit;
}

function assistantMessage(content, stopReason = 'stop') {
  return {
    role: 'assistant',
    content,
    stopReason,
    timestamp: Date.now(),
    usage: stubTurnUsage(),
  };
}

function appendEntry(file, message) {
  const ts = Date.now();
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      type: 'message',
      id: `stub-${ts}-${Math.random().toString(36).slice(2, 7)}`,
      parentId: null,
      timestamp: new Date(ts).toISOString(),
      message: { ...message, timestamp: ts },
    })}\n`,
  );
}

function isChildSession(sessionManager) {
  return typeof sessionManager?.dir === 'string' && sessionManager.dir.includes('_subagents');
}

function hostBashTool(cwd) {
  return createBashTool(cwd, {
    operations: {
      exec: (command, execCwd, { onData, signal }) =>
        new Promise((resolve, reject) => {
          const child = nodeSpawn('bash', ['-c', command], {
            cwd: execCwd ?? cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          child.stdout.on('data', onData);
          child.stderr.on('data', onData);
          const onAbort = () => {
            try {
              child.kill('SIGKILL');
            } catch {}
            reject(new Error('aborted'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          child.on('error', (e) => {
            signal?.removeEventListener('abort', onAbort);
            reject(e);
          });
          child.on('close', (code) => {
            signal?.removeEventListener('abort', onAbort);
            resolve({ exitCode: code });
          });
        }),
    },
  });
}

async function runChildPrompt(session, file, message, options = {}) {
  const controller = new AbortController();
  session.abortController = controller;
  const ts = Date.now();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  appendEntry(file, { role: 'user', content: [{ type: 'text', text: message }] });
  fs.appendFileSync(childPromptsLog, `${JSON.stringify({ file, message, ts })}\n`);
  session.emit({ type: 'agent_start' });
  const rule = ruleFor(message);
  const behavior = rule?.behavior ?? 'reply';
  const reply = rule?.reply ?? `stub sub-agent result: ${message.slice(0, 48)}`;
  if (behavior === 'fail') {
    appendEntry(file, {
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      stopReason: 'error',
      errorMessage: rule.reply ?? 'stub child failure',
    });
    session.emit({ type: 'agent_settled' });
    throw new Error('stub child failure');
  }
  if (behavior === 'provider-error') {
    const msg = {
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: rule.reply ?? '401 authentication_error api_key_expired',
    };
    appendEntry(file, msg);
    session.emit({ type: 'message_end', message: msg });
    session.emit({ type: 'agent_settled' });
    return;
  }
  if (behavior === 'tool-then-empty') {
    const msg = assistantMessage(
      [{ type: 'toolCall', id: `call-${ts}`, name: 'read', arguments: { path: 'x' } }],
      'toolUse',
    );
    appendEntry(file, msg);
    session.emit({ type: 'message_end', message: msg });
    session.emit({ type: 'agent_settled' });
    return;
  }
  if (behavior === 'call-tool') {
    const allowed = Array.isArray(options.tools) ? options.tools : null;
    let tool = (options.customTools ?? []).find(
      (t) => t?.name === rule.tool && (allowed === null || allowed.includes(rule.tool)),
    );
    if (!tool && rule.tool === 'bash' && (allowed === null || allowed.includes('bash'))) {
      tool = hostBashTool(options.cwd ?? process.cwd());
    }
    if (!tool) {
      session.emit({ type: 'agent_settled' });
      throw new Error(`stub call-tool: no custom tool '${rule.tool}'`);
    }
    const callId = `call-${ts}`;
    const args = rule.args ?? {};
    const callMsg = assistantMessage(
      [{ type: 'toolCall', id: callId, name: rule.tool, arguments: args }],
      'toolUse',
    );
    appendEntry(file, callMsg);
    session.emit({ type: 'message_end', message: callMsg });
    let text = '';
    let isError = false;
    try {
      const res = await tool.execute(callId, args, controller.signal);
      const blocks = Array.isArray(res?.content) ? res.content : [];
      text = blocks.map((c) => c?.text ?? '').join('\n');
    } catch (e) {
      isError = true;
      text = String(e?.message ?? e);
    }
    const resMsg = {
      role: 'toolResult',
      content: [{ type: 'text', text }],
      toolCallId: callId,
      toolName: rule.tool,
      isError,
    };
    appendEntry(file, resMsg);
    session.emit({ type: 'message_end', message: resMsg });
    const msg = assistantMessage([{ type: 'text', text: reply }]);
    appendEntry(file, msg);
    session.emit({ type: 'message_end', message: msg });
    session.emit({ type: 'agent_settled' });
    return;
  }
  if (behavior === 'hang') {
    while (!session.aborted && !fs.existsSync(releaseFile)) await delay(25);
    if (session.aborted) {
      appendEntry(file, {
        role: 'assistant',
        content: [{ type: 'text', text: '' }],
        stopReason: 'aborted',
        errorMessage: 'aborted',
      });
    }
    session.emit({ type: 'agent_settled' });
    return;
  }
  if (behavior === 'slow') {
    await delay(rule.ms ?? 50);
    const msg = assistantMessage([{ type: 'text', text: reply }]);
    appendEntry(file, msg);
    session.emit({ type: 'message_end', message: msg });
    session.emit({ type: 'agent_settled' });
    return;
  }
  if (behavior === 'stream') {
    session.emit({
      type: 'message_update',
      message: assistantMessage([{ type: 'thinking', thinking: 'thinking part one' }]),
    });
    await delay(30);
    session.emit({
      type: 'message_update',
      message: assistantMessage([{ type: 'thinking', thinking: 'thinking part two longer' }]),
    });
    const msg = assistantMessage([
      { type: 'thinking', thinking: 'thinking part two longer' },
      { type: 'text', text: reply },
    ]);
    appendEntry(file, msg);
    session.emit({ type: 'message_end', message: msg });
    session.emit({ type: 'agent_settled' });
    return;
  }
  const msg = assistantMessage([{ type: 'text', text: reply }]);
  appendEntry(file, msg);
  session.emit({ type: 'message_end', message: msg });
  session.emit({ type: 'agent_settled' });
}

export async function createAgentSession(options = {}) {
  const { sessionManager, thinkingLevel } = options;
  const file = sessionManager.file;
  const child = isChildSession(sessionManager);
  let curThinking = thinkingLevel ?? 'off';
  if (child) {
    let contract = null;
    const override = options.resourceLoader?.options?.appendSystemPromptOverride;
    if (typeof override === 'function') {
      try {
        const parts = override([]);
        contract = parts[parts.length - 1] ?? null;
      } catch {}
    }
    fs.appendFileSync(
      childSessionsLog,
      `${JSON.stringify({
        file,
        thinkingLevel: curThinking,
        model:
          options.model != null && typeof options.model === 'object'
            ? `${options.model.provider}/${options.model.id}`
            : typeof options.model === 'string'
              ? `string:${options.model}`
              : null,
        cwd: options.cwd ?? null,
        modelRuntime: options.modelRuntime != null,
        modelRuntimeClass: options.modelRuntime?.requestClass ?? null,
        tools: Array.isArray(options.tools) ? options.tools : null,
        customTools: Array.isArray(options.customTools)
          ? options.customTools.map((t) => ({
              name: t?.name ?? '',
              description: t?.description ?? '',
              parameters: t?.parameters ?? null,
            }))
          : null,
        contract,
      })}\n`,
    );
  }
  if (child && file) {
    const existing = fs.existsSync(file) ? parseSessionEntries(fs.readFileSync(file, 'utf8')) : [];
    if (!existing.some((e) => e.type === 'message')) {
      if (
        options.model != null &&
        typeof options.model === 'object' &&
        options.model.provider &&
        options.model.id
      ) {
        sessionManager.appendModelChange(options.model.provider, options.model.id);
      }
      sessionManager.appendThinkingLevelChange(curThinking);
    }
  }
  let listener = () => {};
  let aborted = false;
  let compacting = false;
  const session = {
    aborted,
    sessionManager,
    get thinkingLevel() {
      return curThinking;
    },
    get sessionFile() {
      return file;
    },
    get model() {
      return STUB_RUNTIME_MODELS[0];
    },
    modelRuntime: {
      async getAvailable() {
        return STUB_RUNTIME_MODELS;
      },
      getAvailableSnapshot() {
        return STUB_RUNTIME_MODELS;
      },
      async refresh() {
        return { errors: new Map() };
      },
    },
    emit(ev) {
      listener(ev);
    },
    subscribe(cb) {
      listener = cb;
    },
    async prompt(message) {
      if (compacting) {
        throw new Error(
          'Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.',
        );
      }
      if (child) return runChildPrompt(session, file, message, options);
      const ts = Date.now();
      fs.appendFileSync(
        file,
        `${JSON.stringify({
          type: 'message',
          id: `stub-u-${ts}`,
          parentId: null,
          timestamp: new Date(ts).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: message }], timestamp: ts },
        })}\n`,
      );
      fs.appendFileSync(promptsLog, `${JSON.stringify({ file, message, ts })}\n`);
      session.emit({ type: 'agent_start' });
      while (!aborted && !fs.existsSync(releaseFile)) await delay(25);
      session.emit({ type: 'agent_settled' });
    },
    async abort() {
      aborted = true;
      session.aborted = true;
      session.abortController?.abort();
    },
    async setModel() {},
    setThinkingLevel(level) {
      curThinking = level;
    },
    async compact() {
      const ts = Date.now();
      compacting = true;
      fs.appendFileSync(compactionsLog, `${JSON.stringify({ file, event: 'start', ts })}\n`);
      session.emit({ type: 'compaction_start', reason: 'manual' });
      while (fs.existsSync(compactHoldFile)) await delay(25);
      session.emit({ type: 'compaction_end', reason: 'manual' });
      compacting = false;
      fs.appendFileSync(compactionsLog, `${JSON.stringify({ file, event: 'end', ts: Date.now() })}\n`);
      return { ok: true };
    },
    async dispose() {},
    getLastAssistantText() {
      return undefined;
    },
  };
  return { session };
}
