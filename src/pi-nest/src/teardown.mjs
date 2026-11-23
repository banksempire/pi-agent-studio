import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import path from 'node:path';

const TERMINATE_GRACE_MS = 800;
const POLL_MS = 50;

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function procState(pid) {
  try {
    const stat = readFileSync(path.join('/proc', String(pid), 'stat'), 'utf8');
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2);
    return afterComm.split(' ')[0] ?? null;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const state = procState(pid);
  return state !== null && state !== 'Z';
}

function procCwd(pid) {
  try {
    return readlinkSync(path.join('/proc', String(pid), 'cwd'));
  } catch {
    return null;
  }
}

function signalTarget(target, sig) {
  try {
    process.kill(target, sig);
    return true;
  } catch {
    return false;
  }
}

function underRoot(cwd, root) {
  if (!cwd) return false;
  const c = path.resolve(cwd);
  const r = path.resolve(root);
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function sharedWorkspaceRoot() {
  return path.resolve(process.env.PI_STUDIO_CWD ?? '/workspace/sf');
}

function pidfileRootsFor(origin) {
  const originResolved = path.resolve(origin);
  const parent = path.resolve(originResolved, '..');
  const shared = sharedWorkspaceRoot();
  return [...new Set([originResolved, parent])].filter((root) => root !== shared);
}

function pidfileDirsFor(root) {
  return [
    path.join(root, '.studio', 'state', 'instances'),
    path.join(root, '.app-state', 'quant-studio', 'instances'),
  ];
}

function classifyPidfile(file, root) {
  let meta = null;
  try {
    meta = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { file, pid: null, decision: 'skip', reason: 'unreadable pidfile' };
  }
  const pid = Number(meta?.pid);
  if (!Number.isInteger(pid) || pid <= 1) {
    return { file, pid: null, decision: 'skip', reason: 'bad pidfile' };
  }
  if (!isProcessAlive(pid)) {
    try {
      rmSync(file);
    } catch {}
    return { file, pid, decision: 'skip', reason: 'process already dead (stale pidfile removed)' };
  }
  const cwd = procCwd(pid) ?? (typeof meta?.cwd === 'string' ? meta.cwd : null);
  if (!underRoot(cwd, root)) {
    return { file, pid, cwd, decision: 'skip', reason: `process cwd ${cwd ?? 'unknown'} is outside ${root}` };
  }
  const pgid = Number(meta?.pgid);
  return {
    file,
    pid,
    pgid: Number.isInteger(pgid) && pgid > 1 ? pgid : null,
    cwd,
    service: typeof meta?.service === 'string' ? meta.service : 'service',
    instance: typeof meta?.instance === 'string' ? meta.instance : null,
    decision: 'kill',
    reason: `orphaned ${meta?.service ?? 'service'}${meta?.instance ? ` (${meta.instance})` : ''} of a timed-out child`,
  };
}

async function terminateProcess(pid, pgid, graceMs) {
  const group = pgid ? -pgid : null;
  if (group !== null) {
    if (!signalTarget(group, 'SIGTERM')) signalTarget(pid, 'SIGTERM');
  } else {
    signalTarget(pid, 'SIGTERM');
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await delay(POLL_MS);
  }
  if (group !== null) signalTarget(group, 'SIGKILL');
  signalTarget(pid, 'SIGKILL');
  return !isProcessAlive(pid);
}

export async function sweepRunServices(runCwd, { graceMs = TERMINATE_GRACE_MS } = {}) {
  const killed = [];
  const skipped = [];
  for (const root of pidfileRootsFor(runCwd)) {
    for (const instancesDir of pidfileDirsFor(root)) {
      if (!existsSync(instancesDir)) continue;
      let entries = [];
      try {
        entries = readdirSync(instancesDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const pidsDir = path.join(instancesDir, entry.name, 'pids');
        if (!existsSync(pidsDir)) continue;
        for (const f of readdirSync(pidsDir)) {
          if (!f.endsWith('.json')) continue;
          const file = path.join(pidsDir, f);
          const verdict = classifyPidfile(file, root);
          if (verdict.decision !== 'kill') {
            skipped.push(verdict);
            continue;
          }
          const dead = await terminateProcess(verdict.pid, verdict.pgid, graceMs);
          if (dead) {
            try {
              rmSync(file);
            } catch {}
            killed.push(verdict);
          } else {
            skipped.push({ ...verdict, decision: 'skip', reason: `${verdict.reason} (survived SIGKILL)` });
          }
        }
      }
    }
  }
  return { killed, skipped };
}
