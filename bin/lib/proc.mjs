import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export function alive(pid) {
  if (!pid || Number.isNaN(Number(pid))) return false;
  try {
    process.kill(Number(pid), 0);
  } catch (e) {
    return e?.code === 'EPERM';
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[0];
    return state !== 'Z';
  } catch {
    return true;
  }
}

export function readPidfile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function writePidfile(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
}

export function clearPidfile(file) {
  if (fs.existsSync(file)) fs.rmSync(file);
}

let bootTimeMsCache = null;
function bootTimeMs() {
  if (bootTimeMsCache != null) return bootTimeMsCache;
  for (const line of fs.readFileSync('/proc/stat', 'utf8').split('\n')) {
    const m = line.match(/^btime (\d+)$/);
    if (m) {
      bootTimeMsCache = Number(m[1]) * 1000;
      break;
    }
  }
  return bootTimeMsCache ?? 0;
}

export function procStartMs(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const tail = stat.slice(stat.lastIndexOf(')') + 2);
    const parts = tail.split(/\s+/);
    const starttime = Number(parts[19]);
    return bootTimeMs() + (starttime * 1000) / 100;
  } catch {
    return null;
  }
}

export function spawnDetached({ cmd, args, cwd, env = {}, logFile, pidfile, record }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  fs.closeSync(fd);
  writePidfile(pidfile, {
    pid: child.pid,
    pgid: child.pid,
    startedAt: Date.now(),
    argv: [cmd, ...args],
    cwd,
    ...record,
  });
  return child.pid;
}

export async function terminate(pid, graceMs = 8000, immediate = false) {
  if (!alive(pid)) return true;
  const killGroup = (sig) => {
    try {
      process.kill(-Number(pid), sig);
      return;
    } catch {
      try {
        process.kill(Number(pid), sig);
      } catch {}
    }
  };
  killGroup('SIGTERM');
  const grace = immediate ? 400 : graceMs;
  const deadline = Date.now() + grace;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await delay(120);
  }
  killGroup('SIGKILL');
  for (let i = 0; i < 40; i++) {
    if (!alive(pid)) return true;
    await delay(100);
  }
  return !alive(pid);
}

export function newestMtime(dir) {
  let newest = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let st;
    try {
      st = fs.statSync(cur);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      const base = path.basename(cur);
      if (base === 'node_modules' || base === '.git' || base === 'dist') continue;
      let entries;
      try {
        entries = fs.readdirSync(cur);
      } catch {
        continue;
      }
      for (const e of entries) stack.push(path.join(cur, e));
    } else if (st.mtimeMs > newest) {
      newest = st.mtimeMs;
    }
  }
  return newest;
}

export async function withLock(dir, fn) {
  const lockDir = path.join(dir, 'lock');
  fs.mkdirSync(dir, { recursive: true });
  const holder = path.join(lockDir, 'pid');
  if (fs.existsSync(lockDir)) {
    const held = Number(readPidfile(holder)?.pid ?? 0);
    if (held && alive(held) && held !== process.pid) {
      throw new Error(`another pi-agent-studio command is running (pid ${held})`);
    }
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
  fs.mkdirSync(lockDir);
  writePidfile(holder, { pid: process.pid, startedAt: Date.now() });
  try {
    return await fn();
  } finally {
    try {
      fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {}
  }
}
