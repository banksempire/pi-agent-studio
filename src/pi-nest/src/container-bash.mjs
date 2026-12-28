import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sdk } from './sdk-bridge.mjs';
import { containerOf, envsRoot, primaryWorktreeFor } from './workspace-root.mjs';

export const DEFAULT_BASH_TIMEOUT_SEC = 600;
const MAX_TIMEOUT_SEC = Math.floor(2_147_483_647 / 1000);
const TERM_GRACE_MS = 500;
const KILL_ESCALATE_MS = 2000;
const KILL_CLOSE_BEAT_MS = 150;
const INSPECT_TIMEOUT_MS = 15_000;
const DAEMON_UNREACHABLE_RE =
  /Cannot connect to the Docker daemon|error during connect|Is the docker daemon running|permission denied while trying to connect/i;

const REMOTE_KILL_SCRIPT = [
  'id="$1"',
  'sig="$2"',
  'mygrp=""',
  `read -r mstat 2>/dev/null < "/proc/$$/stat" && { rest="\${mstat##*) }"; set -- $rest; mygrp="$3"; }`,
  'declare -A seen=()',
  "while IFS= read -r -d '' f; do",
  `  p=\${f#/proc/}`,
  `  p=\${p%/environ}`,
  '  [ "$p" = "$$" ] && continue',
  '  read -r stat 2>/dev/null < "/proc/$p/stat" || continue',
  `  rest="\${stat##*) }"`,
  '  [ -n "$rest" ] || continue',
  '  set -- $rest',
  '  g="$3"',
  '  [ -n "$g" ] || continue',
  '  [ "$g" = "$mygrp" ] && continue',
  '  [ "$g" = "1" ] && continue',
  '  seen["$g"]=1',
  'done < <(grep -FzxZl "PI_SANDBOX_EXEC_ID=$id" /proc/[0-9]*/environ 2>/dev/null)',
  `for g in "\${!seen[@]}"; do`,
  '  kill "-$sig" -- "-$g" 2>/dev/null || true',
  'done',
].join('\n');

const DOCKER_SOCKET_PATH = '/var/run/docker.sock';
let dockerPresenceCache;
let dockerPresenceResolver = null;

function dockerHostSocketPath() {
  const host = process.env.DOCKER_HOST;
  if (!host) return DOCKER_SOCKET_PATH;
  const unix = /^unix:\/\/(.+)$/.exec(host);
  return unix ? unix[1] : null;
}

function probeDockerPresence() {
  try {
    if (spawnSync('which', ['docker'], { stdio: 'ignore' }).status !== 0) return false;
  } catch {
    return false;
  }
  const socket = dockerHostSocketPath();
  return socket === null || existsSync(socket);
}

export function setDockerPresenceResolver(fn) {
  dockerPresenceResolver = typeof fn === 'function' ? fn : null;
}

export function backendHasDocker() {
  if (dockerPresenceResolver) return dockerPresenceResolver() === true;
  if (dockerPresenceCache === true) return true;
  dockerPresenceCache = probeDockerPresence();
  return dockerPresenceCache;
}

export function resolveContainerFor(cwd) {
  if (!cwd) return null;
  const root = envsRoot();
  if (!root) return null;
  const rel = path.relative(root, path.resolve(cwd));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const [env] = rel.split(path.sep);
  if (!env || rel === env) return null;
  return `sf-dev-${env}`;
}

export function buildContainerExecCommand({ cwd, container, command, execId }) {
  const args = ['exec'];
  if (execId) args.push('-e', `PI_SANDBOX_EXEC_ID=${execId}`);
  args.push('-w', path.resolve(cwd), container, 'bash', '-lc', command);
  return { command: 'docker', args };
}

function validateTimeout(value) {
  if (value === undefined) return DEFAULT_BASH_TIMEOUT_SEC;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_TIMEOUT_SEC) {
    throw new Error(
      `bash: invalid timeout ${String(value)} — pass positive finite seconds up to ${MAX_TIMEOUT_SEC} (default ${DEFAULT_BASH_TIMEOUT_SEC})`,
    );
  }
  return seconds;
}

function kill9(child) {
  try {
    child.kill('SIGKILL');
  } catch {}
}

export async function containerState(container, signal) {
  return await new Promise((resolve, reject) => {
    const child = spawn('docker', ['inspect', '-f', '{{.State.Status}}', container], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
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
      finish(null, new Error(`bash: docker inspect ${container} timed out`));
    }, INSPECT_TIMEOUT_MS);
    timer.unref?.();
    const onAbort = () => {
      kill9(child);
      finish(null);
    };
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      err += d;
    });
    child.on('error', () => finish('no-docker'));
    child.on('close', (code) =>
      finish(code === 0 ? out.trim() : DAEMON_UNREACHABLE_RE.test(err) ? 'no-docker' : null),
    );
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runExec({ built, container, execId, timeoutSec, signal, killSignal, onData }) {
  let aborted = false;
  let timedOut = false;
  let childClosed = false;
  let child = null;
  let termHelper = null;
  let killHelper = null;
  let graceTimer = null;
  let escalateTimer = null;
  let killBeatTimer = null;

  const stopHelper = (helper) => {
    if (!helper?.pid || helper.exitCode !== null || helper.signalCode !== null) return;
    try {
      process.kill(-helper.pid, 'SIGKILL');
    } catch {
      kill9(helper);
    }
  };

  const killLocalChild = () => {
    if (childClosed || !child?.pid) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      kill9(child);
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
      if (sig === 'TERM') {
        termHelper = helper;
        return;
      }
      killHelper = helper;
      helper.on('close', () => {
        if (killBeatTimer || childClosed || !child?.pid) return;
        killBeatTimer = setTimeout(() => {
          killBeatTimer = null;
          killLocalChild();
        }, KILL_CLOSE_BEAT_MS);
        killBeatTimer.unref?.();
      });
    } catch {}
  };

  return await new Promise((resolve, reject) => {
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
          killLocalChild();
        }, KILL_ESCALATE_MS);
        escalateTimer.unref?.();
      }, TERM_GRACE_MS);
      graceTimer.unref?.();
    };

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
      clearTimeout(graceTimer);
      clearTimeout(escalateTimer);
      clearTimeout(killBeatTimer);
      stopHelper(termHelper);
      stopHelper(killHelper);
      signal?.removeEventListener('abort', onCallerAbort);
      killSignal.removeEventListener('abort', onKill);
    };

    try {
      child = spawn(built.command, built.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      childClosed = true;
      cleanup();
      reject(new Error(`bash: failed to spawn docker exec for ${container} — ${String(e)}`));
      return;
    }
    if (signal?.aborted) onCallerAbort();
    else if (killSignal.aborted) onKill();

    child.stdout.on('data', (d) => onData(d));
    child.stderr.on('data', (d) => onData(d));
    child.on('error', (e) => {
      if (childClosed) return;
      childClosed = true;
      cleanup();
      reject(new Error(`bash: docker exec failed for ${container} — ${e.message}`));
    });
    child.on('close', (code, signalName) => {
      if (childClosed) return;
      childClosed = true;
      cleanup();
      if (aborted) {
        reject(new Error('aborted'));
        return;
      }
      if (timedOut) {
        reject(new Error(`timeout:${timeoutSec}`));
        return;
      }
      resolve({ exitCode: code ?? (signalName ? 128 + (os.constants.signals[signalName] ?? 0) : null) });
    });
  });
}

export function buildContainerBashTool({
  cwd,
  container = null,
  workdir = null,
  resolveBinding = null,
} = {}) {
  const staticContainer = typeof container === 'string' && container ? container : null;
  const staticWorkdir = typeof workdir === 'string' && workdir ? workdir : null;
  const resolveTargetFor = (callCwd) => {
    const binding = resolveBinding?.() ?? null;
    const boundEnv = binding && typeof binding.env === 'string' && binding.env ? binding.env : null;
    if (boundEnv) {
      const primary = primaryWorktreeFor(boundEnv);
      if (primary) return { container: containerOf(boundEnv), workdir: primary };
      const root = envsRoot();
      const branchDir = root ? path.join(root, boundEnv) : null;
      const rel = branchDir ? path.relative(branchDir, path.resolve(callCwd)) : '..';
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        return {
          container: containerOf(boundEnv),
          workdir: path.resolve(callCwd),
          note: `no primary worktree for ${boundEnv} — the caller's cwd`,
        };
      }
      throw new Error(
        `bash: the bound env '${boundEnv}' has no worktree under ${root ?? '<workspace>/.branch'}/${boundEnv} — recreate it through development-pipeline's env.mjs add first, or ask the agent that spawned you to`,
      );
    }
    return {
      container: staticContainer ?? resolveContainerFor(callCwd),
      workdir: path.resolve(staticWorkdir ?? callCwd),
    };
  };
  const operations = {
    async exec(command, execCwd, { onData, signal, timeout }) {
      const timeoutSec = validateTimeout(timeout);
      const { container: target, workdir: runDir } = resolveTargetFor(execCwd);
      if (!target) {
        throw new Error(
          `bash: cannot resolve a dev box from '${execCwd}' — the rule is a session cwd under ${
            envsRoot() ?? '<workspace>/.branch'
          }/<branch>/… → sf-dev-<branch>; create a dev environment through development-pipeline's env.mjs add first`,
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
        if (signal?.aborted) throw new Error('aborted');
        if (timedOutBeforeExec) throw new Error(`timeout:${timeoutSec}`);
        const state = await containerState(target, killSwitch.signal);
        if (signal?.aborted) throw new Error('aborted');
        if (timedOutBeforeExec) throw new Error(`timeout:${timeoutSec}`);
        if (state === 'no-docker') {
          throw new Error(
            `bash: no docker CLI on this host — the container bash needs docker; run on a docker host`,
          );
        }
        if (state !== 'running') {
          throw new Error(
            `bash ${target} is not running (${state ?? 'absent'}) — create a dev environment through development-pipeline's env.mjs add first, or ask the agent that spawned you to`,
          );
        }
        const execId = randomUUID();
        const built = buildContainerExecCommand({ cwd: runDir, container: target, command, execId });
        return await runExec({
          built,
          container: target,
          execId,
          timeoutSec,
          signal,
          killSignal: killSwitch.signal,
          onData,
        });
      } finally {
        clearTimeout(timeoutTimer);
        signal?.removeEventListener('abort', onCallerAbort);
      }
    },
  };
  const tool = sdk.createBashTool(cwd, { operations });
  const inner = tool.execute;
  tool.execute = async (callId, params, signal, onUpdate, ctx) => {
    const { container: target, workdir: runDir, note } = resolveTargetFor(ctx?.cwd || cwd);
    const marker = target ? `[${target}] ${runDir}${note ? ` (${note})` : ''}` : null;
    try {
      const result = await inner.call(tool, callId, params, signal, onUpdate, ctx);
      if (!marker) return result;
      const content = Array.isArray(result?.content)
        ? result.content.map((block) => {
            if (block?.type !== 'text') return block;
            return { ...block, text: `${marker}\n${block.text ?? ''}` };
          })
        : result?.content;
      return { ...result, content };
    } catch (e) {
      if (!marker) throw e;
      throw new Error(`${marker}\n${String(e?.message ?? e)}`);
    }
  };
  if (tool.parameters?.properties?.timeout) {
    tool.parameters = {
      ...tool.parameters,
      properties: {
        ...tool.parameters.properties,
        timeout: { ...tool.parameters.properties.timeout, description: 'Timeout in seconds (default 600)' },
      },
    };
  }
  return tool;
}
