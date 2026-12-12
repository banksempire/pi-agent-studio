import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { dockerCliAvailable, envsRoot } from './env-manager.mjs';
import { sdk, typebox } from './sdk-bridge.mjs';

export const DEFAULT_SANDBOX_TIMEOUT_SEC = 600;
export const MAX_OUTPUT_LINES = 2000;
export const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_TIMEOUT_SEC = Math.floor(2_147_483_647 / 1000);
const UPDATE_INTERVAL_MS = 150;
const KEEPALIVE_INTERVAL_MS = 60_000;
const TERM_GRACE_MS = 500;
const KILL_ESCALATE_MS = 250;
const INSPECT_TIMEOUT_MS = 15_000;

const REMOTE_KILL_SCRIPT = [
  'for d in /proc/[0-9]*; do',
  '  p=$(basename "$d")',
  '  [ "$p" = "$$" ] && continue',
  '  grep -Fzxq "PI_SANDBOX_EXEC_ID=$1" "$d/environ" 2>/dev/null || continue',
  '  g=$(ps -o pgid= -p "$p" 2>/dev/null | tr -d "[:space:]")',
  '  [ -n "$g" ] && [ "$g" != "1" ] && printf "%s\\n" "$g"',
  'done | sort -u | while IFS= read -r g; do',
  '  kill "-$2" -- "-$g" 2>/dev/null || true',
  'done',
].join('\n');

export function resolveSandboxContainer(cwd) {
  if (!cwd) return null;
  const root = envsRoot();
  if (!root) return null;
  const rel = path.relative(root, path.resolve(cwd));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const [env] = rel.split(path.sep);
  if (!env || rel === env) return null;
  return `sf-dev-${env}`;
}

export function buildSandboxCommand({ cwd, container, command, execId }) {
  const args = ['exec'];
  if (execId) args.push('-e', `PI_SANDBOX_EXEC_ID=${execId}`);
  args.push('-w', path.resolve(cwd), container, 'bash', '-lc', command);
  return { command: 'docker', args };
}

function validateTimeout(value) {
  if (value === undefined) return DEFAULT_SANDBOX_TIMEOUT_SEC;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_TIMEOUT_SEC) {
    throw new Error(
      `sandbox: invalid timeout ${String(value)} — pass positive finite seconds up to ${MAX_TIMEOUT_SEC} (default ${DEFAULT_SANDBOX_TIMEOUT_SEC})`,
    );
  }
  return seconds;
}

function kill9(child) {
  try {
    child.kill('SIGKILL');
  } catch {}
}

async function containerState(container, signal) {
  return await new Promise((resolve, reject) => {
    const child = spawn('docker', ['inspect', '-f', '{{.State.Status}}', container], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let settled = false;
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      kill9(child);
      finish(null, new Error(`sandbox: docker inspect ${container} timed out`));
    }, INSPECT_TIMEOUT_MS);
    timer.unref?.();
    const onAbort = () => {
      kill9(child);
      finish(null);
    };
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? out.trim() : null));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function clipTailUtf8(line, maxBytes) {
  const buf = Buffer.from(line, 'utf8');
  if (buf.length <= maxBytes) return line;
  let start = buf.length - maxBytes;
  while (start < buf.length && buf[start] >= 0x80 && buf[start] <= 0xbf) start += 1;
  return buf.slice(start).toString('utf8');
}

function createOutputSink(spillPath) {
  const head = [];
  const tail = [];
  let tailBytes = 0;
  let totalLines = 0;
  let totalBytes = 0;
  let spillStream = null;
  let spillError = null;

  const lineBytes = (line) => Buffer.byteLength(line, 'utf8');

  function openSpill() {
    try {
      spillStream = fs.createWriteStream(spillPath, { flags: 'a' });
      spillStream.on('error', () => {
        spillError = spillError ?? 'spill write failed';
      });
    } catch {
      spillError = 'spill open failed';
    }
  }

  function spillWrite(text) {
    if (!spillStream || spillError) return;
    spillStream.write(text);
  }

  function acceptLine(line) {
    totalLines += 1;
    totalBytes += lineBytes(line);
    if (!spillStream && !spillError && (totalLines > MAX_OUTPUT_LINES || totalBytes > MAX_OUTPUT_BYTES)) {
      openSpill();
      if (spillStream) {
        spillWrite(head.join(''));
        head.length = 0;
      }
    }
    if (spillStream) spillWrite(line);
    else head.push(line);
    tail.push(line);
    tailBytes += lineBytes(line);
    while (tail.length > MAX_OUTPUT_LINES || (tail.length > 1 && tailBytes > MAX_OUTPUT_BYTES)) {
      tailBytes -= lineBytes(tail.shift());
    }
    if (tail.length === 1 && tailBytes > MAX_OUTPUT_BYTES) {
      tail[0] = clipTailUtf8(tail[0], MAX_OUTPUT_BYTES);
      tailBytes = lineBytes(tail[0]);
    }
  }

  function makeFeeder() {
    let carry = '';
    return {
      write(text) {
        if (!text) return;
        const parts = (carry + text).split('\n');
        carry = parts.pop() ?? '';
        for (const line of parts) acceptLine(`${line}\n`);
      },
      end() {
        if (carry) acceptLine(carry);
        carry = '';
      },
    };
  }

  async function finish() {
    if (!spillStream) return;
    const stream = spillStream;
    spillStream = null;
    await new Promise((resolve) => stream.end(resolve));
  }

  function tailText() {
    return tail.join('').replace(/\n$/, '');
  }

  function truncated() {
    return Boolean(spillError) || totalLines > MAX_OUTPUT_LINES || totalBytes > MAX_OUTPUT_BYTES;
  }

  function footer() {
    if (spillError) {
      return `[Showing last ${tail.length} lines of ${totalLines} lines (${totalBytes} bytes); full output could not be spilled to ${spillPath}: ${spillError}]`;
    }
    return `[Showing last ${tail.length} lines (${tailBytes} bytes) of ${totalLines} lines (${totalBytes} bytes). Full output: ${spillPath}]`;
  }

  return { makeFeeder, finish, tailText, truncated, footer };
}

async function runExec({ built, container, execId, timeoutSec, signal, killSignal, onUpdate }) {
  const spillPath = path.join(os.tmpdir(), `pi-sandbox-${execId}.log`);
  const sink = createOutputSink(spillPath);
  const startedAt = Date.now();
  let lastUpdateAt = startedAt;
  let dirty = false;
  let aborted = false;
  let timedOut = false;
  let childClosed = false;
  let termHelper = null;
  let killHelper = null;
  let graceTimer = null;
  let escalateTimer = null;

  const stopHelper = (helper) => {
    if (!helper || helper.exitCode !== null || helper.signalCode !== null) return;
    try {
      process.kill(-helper.pid, 'SIGKILL');
    } catch {
      kill9(helper);
    }
  };

  const remoteKill = (sig) => {
    try {
      const helper = spawn(
        'docker',
        ['exec', container, 'bash', '-c', REMOTE_KILL_SCRIPT, '_', execId, sig],
        {
          stdio: 'ignore',
          detached: process.platform !== 'win32',
        },
      );
      helper.unref?.();
      helper.on('error', () => {});
      if (sig === 'TERM') termHelper = helper;
      else killHelper = helper;
    } catch {}
  };

  return await new Promise((resolve, reject) => {
    let child = null;
    let terminating = false;

    const terminate = () => {
      if (terminating || !child || childClosed) return;
      terminating = true;
      remoteKill('TERM');
      graceTimer = setTimeout(() => {
        stopHelper(termHelper);
        termHelper = null;
        if (childClosed) return;
        remoteKill('KILL');
        escalateTimer = setTimeout(() => {
          stopHelper(killHelper);
          killHelper = null;
          if (childClosed || !child?.pid) return;
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            kill9(child);
          }
        }, KILL_ESCALATE_MS);
        escalateTimer.unref?.();
      }, TERM_GRACE_MS);
      graceTimer.unref?.();
    };

    const pushUpdate = (force) => {
      if (!onUpdate || childClosed) return;
      const now = Date.now();
      if (!force && now - lastUpdateAt < UPDATE_INTERVAL_MS) return;
      lastUpdateAt = now;
      const body = sink.tailText();
      onUpdate({ content: [{ type: 'text', text: body ? `[${container}]\n${body}` : `[${container}]` }] });
    };

    const updateTimer = onUpdate
      ? setInterval(() => {
          const now = Date.now();
          if (dirty && now - lastUpdateAt >= UPDATE_INTERVAL_MS) {
            dirty = false;
            pushUpdate(true);
          } else if (now - lastUpdateAt >= KEEPALIVE_INTERVAL_MS) {
            pushUpdate(true);
          }
        }, UPDATE_INTERVAL_MS)
      : null;
    updateTimer?.unref?.();

    const onCallerAbort = () => {
      aborted = true;
      terminate();
    };
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    const onKill = () => {
      if (signal?.aborted) return;
      timedOut = true;
      terminate();
    };
    killSignal.addEventListener('abort', onKill, { once: true });

    const cleanup = () => {
      if (updateTimer) clearInterval(updateTimer);
      clearTimeout(graceTimer);
      clearTimeout(escalateTimer);
      stopHelper(termHelper);
      stopHelper(killHelper);
      signal?.removeEventListener('abort', onCallerAbort);
      killSignal.removeEventListener('abort', onKill);
    };

    const assembleError = (reason) => {
      const parts = [`[${container}]`];
      const body = sink.tailText();
      if (body) parts.push(body);
      parts.push(reason);
      if (sink.truncated()) parts.push(sink.footer());
      return new Error(parts.join('\n'));
    };

    const settle = async (code, signalName) => {
      try {
        outFeed.write(outDecoder.end());
        errFeed.write(errDecoder.end());
        outFeed.end();
        errFeed.end();
        await sink.finish();
        if (aborted) throw assembleError('Command aborted');
        if (timedOut) throw assembleError(`Command timed out after ${timeoutSec} seconds`);
        const exitCode = code ?? (signalName ? 128 + (os.constants.signals[signalName] ?? 0) : 1);
        let text = `[${container}]`;
        const body = sink.tailText();
        if (body) text += `\n${body}`;
        if (sink.truncated()) text += `\n${sink.footer()}`;
        if (exitCode !== 0) text += `\nexit ${exitCode}`;
        resolve({ content: [{ type: 'text', text }] });
      } catch (e) {
        reject(e);
      }
    };

    try {
      child = spawn(built.command, built.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      childClosed = true;
      cleanup();
      reject(new Error(`sandbox: failed to spawn docker exec for ${container} — ${String(e)}`));
      return;
    }
    if (signal?.aborted) onCallerAbort();
    else if (killSignal.aborted) onKill();

    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    const outFeed = sink.makeFeeder();
    const errFeed = sink.makeFeeder();
    child.stdout.on('data', (d) => {
      outFeed.write(outDecoder.write(d));
      dirty = true;
    });
    child.stderr.on('data', (d) => {
      errFeed.write(errDecoder.write(d));
      dirty = true;
    });
    child.on('error', (e) => {
      if (childClosed) return;
      childClosed = true;
      cleanup();
      sink.finish().catch(() => {});
      reject(new Error(`sandbox: docker exec failed for ${container} — ${e.message}`));
    });
    child.on('close', (code, signalName) => {
      if (childClosed) return;
      childClosed = true;
      cleanup();
      settle(code, signalName);
    });
  });
}

export function buildSandboxTool(cwd) {
  return sdk.defineTool({
    name: 'sandbox',
    label: 'Dev sandbox exec',
    description: [
      'Run a shell command in your branch dev sandbox container (the disposable dev box for this branch).',
      'The container is auto-resolved from your working directory (.branch/<branch>/… → sf-dev-<branch>); pass container explicitly only to target another branch box.',
      'Your cwd is preserved inside the container; output is prefixed with the box marker.',
      'Use it for suites, builds and dev servers — anything that spawns processes. Quick git/probes stay in bash.',
      'Runs async: the backend event loop stays responsive and output streams back as partial updates.',
      'A command is terminated after timeout seconds (default 600 — pass a higher value for longer runs); abort and timeout stop the remote process group cleanly (SIGTERM, then SIGKILL).',
      'Output is truncated to the last 2000 lines / 50KB; the full output is spilled to a temp file named in the result footer.',
      'Missing sandbox → ask the coordinator to run env add first. Never falls back to the cockpit.',
    ].join(' '),
    promptSnippet: 'sandbox: run a shell command in your branch dev sandbox container (auto-resolved)',
    parameters: typebox.Type.Object({
      command: typebox.Type.String({ description: 'shell command to run inside the sandbox' }),
      container: typebox.Type.Optional(typebox.Type.String({ description: 'override container name' })),
      timeout: typebox.Type.Optional(
        typebox.Type.Number({
          description: `seconds before the command is terminated (default ${DEFAULT_SANDBOX_TIMEOUT_SEC}; pass a higher value for longer runs)`,
        }),
      ),
    }),
    async execute(_callId, params, signal, onUpdate) {
      const timeoutSec = validateTimeout(params.timeout);
      if (signal?.aborted) throw new Error('Command aborted');
      const container = params.container || resolveSandboxContainer(cwd);
      if (!container) {
        throw new Error(
          `sandbox: cannot resolve a dev box from '${cwd}' — the rule is a session cwd under ${envsRoot() ?? '<workspace>/.branch'}/<branch>/… → sf-dev-<branch>; pass container explicitly or ask the coordinator to run env add`,
        );
      }
      const killSwitch = new AbortController();
      let timedOutBeforeExec = false;
      const timeoutTimer = setTimeout(
        () => {
          timedOutBeforeExec = true;
          killSwitch.abort();
        },
        Math.round(timeoutSec * 1000),
      );
      timeoutTimer.unref?.();
      const onCallerAbort = () => killSwitch.abort();
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      try {
        const state = await containerState(container, killSwitch.signal);
        if (signal?.aborted) throw new Error('Command aborted');
        if (timedOutBeforeExec) {
          throw new Error(`[${container}]\nCommand timed out after ${timeoutSec} seconds`);
        }
        if (state !== 'running') {
          throw new Error(
            `sandbox ${container} is not running (${state ?? 'absent'}) — the coordinator must run env add first`,
          );
        }
        const execId = randomUUID();
        const built = buildSandboxCommand({ cwd, container, command: params.command, execId });
        return await runExec({
          built,
          container,
          execId,
          timeoutSec,
          signal,
          killSignal: killSwitch.signal,
          onUpdate,
        });
      } finally {
        clearTimeout(timeoutTimer);
        signal?.removeEventListener('abort', onCallerAbort);
      }
    },
  });
}

export { dockerCliAvailable };
