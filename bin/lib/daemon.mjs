import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensureLayout } from '../../src/pi-nest/src/layout.mjs';
import {
  appendAudit,
  backendPortFor,
  clearDaemonStatus,
  daemonStatusPath,
  deployment,
  pidfilePath,
  serviceNamesFor,
} from './deployment.mjs';
import { alive, delay, readPidfile, withLock } from './proc.mjs';
import { cmdDown, httpJson, upLocked } from './stack.mjs';
import { errSym, okSym, paint, warnSym } from './ui.mjs';

const POLL_MS_DEFAULT = 2000;
const RETRY_MS_DEFAULT = 6000;
const RETRY_BUDGET = 10;
const CALLER = 'pi-agent-studio daemon';

function positiveEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const pollMs = () => positiveEnv('PI_STUDIO_DAEMON_POLL_MS', POLL_MS_DEFAULT);
const retryMs = () => positiveEnv('PI_STUDIO_DAEMON_RETRY_MS', RETRY_MS_DEFAULT);

function errorText(e) {
  return String(e?.message ?? e ?? '').slice(0, 200);
}

function lockHeldByOther(stateDir) {
  const rec = readPidfile(path.join(stateDir, 'lock', 'pid'));
  return rec?.pid && alive(rec.pid) && rec.pid !== process.pid ? rec.pid : null;
}

async function serviceState(service, dep) {
  const rec = readPidfile(pidfilePath(service));
  if (!rec?.pid || !alive(rec.pid)) return { up: false, pid: rec?.pid ?? null, detail: 'process down' };
  const fallback = service === 'backend' ? backendPortFor(dep) : dep.webPort;
  const port = Number.isInteger(Number(rec.port)) && Number(rec.port) > 0 ? Number(rec.port) : fallback;
  const probe = service === 'backend' ? await httpJson(port, '/api/health') : await httpJson(port, '/', 3000);
  const healthy =
    service === 'backend' ? probe.status === 200 && probe.json?.ok === true : probe.status === 200;
  return healthy ? { up: true, pid: rec.pid } : { up: false, pid: rec.pid, detail: 'unhealthy' };
}

async function stackState(dep) {
  const names = serviceNamesFor(dep);
  const states = {};
  for (const service of names) states[service] = await serviceState(service, dep);
  return { states, down: names.filter((s) => !states[s].up) };
}

function describeDown(snap) {
  return snap.down.map((s) => `${s} ${snap.states[s].detail}`).join(', ');
}

async function attemptUp(out, dep) {
  try {
    await withLock(dep.stateDir, async () => {
      await upLocked(out, dep, {});
    });
    return { ok: true };
  } catch (e) {
    if (lockHeldByOther(dep.stateDir)) return { ok: false, stoodDown: true };
    return { ok: false, error: e };
  }
}

function enterGaveUp(out, state, services) {
  state.gaveUp = true;
  const gaveUpAt = new Date().toISOString();
  const firstFailedAt = state.firstFailedAt > 0 ? new Date(state.firstFailedAt).toISOString() : null;
  try {
    fs.mkdirSync(path.dirname(daemonStatusPath()), { recursive: true });
    fs.writeFileSync(
      daemonStatusPath(),
      `${JSON.stringify(
        {
          gaveUp: true,
          pid: process.pid,
          reason: state.reason,
          services,
          attempts: state.consecutive,
          firstFailedAt,
          gaveUpAt,
        },
        null,
        2,
      )}\n`,
    );
  } catch (e) {
    process.stderr.write(
      `daemon: could not write the gave-up status file ${daemonStatusPath()} — ${e?.message ?? e}\n`,
    );
  }
  appendAudit({
    action: 'daemon-gave-up',
    reason: state.reason,
    attempts: state.consecutive,
    firstFailedAt,
    gaveUpAt,
    caller: CALLER,
  });
  out.fail(
    `daemon gave up after ${state.consecutive} consecutive retries (${state.reason}) — an explicit up or a daemon restart re-engages supervision`,
  );
}

async function tick(out, dep, state) {
  if (state.gaveUp) {
    if (!fs.existsSync(daemonStatusPath())) {
      state.gaveUp = false;
      state.consecutive = 0;
      state.firstFailedAt = 0;
      state.reason = null;
      appendAudit({ action: 'daemon-gave-up-cleared', via: 'up', caller: CALLER });
      out.line(`${paint('cyan', 'daemon')}  ${okSym} gave-up cleared — supervision re-engaged`);
    }
    return;
  }
  const snap = await stackState(dep);
  if (snap.down.length === 0) {
    state.consecutive = 0;
    state.firstFailedAt = 0;
    state.reason = null;
    return;
  }
  if (lockHeldByOther(dep.stateDir)) return;
  if (Date.now() - state.lastAttemptAt < retryMs()) return;
  state.lastAttemptAt = Date.now();
  if (state.firstFailedAt === 0) state.firstFailedAt = Date.now();
  state.reason = describeDown(snap);
  const res = await attemptUp(out, dep);
  if (res.ok) {
    appendAudit({ action: 'daemon-up', reason: `supervise:${snap.down.join('+')}`, caller: CALLER });
    out.line(`${paint('cyan', 'daemon')}  ${okSym} brought ${snap.down.join(', ')} back up`);
    state.consecutive = 0;
    state.firstFailedAt = 0;
    state.reason = null;
    return;
  }
  if (res.stoodDown) return;
  state.consecutive += 1;
  appendAudit({
    action: 'daemon-retry-failed',
    attempt: state.consecutive,
    services: snap.down,
    error: errorText(res.error),
    caller: CALLER,
  });
  out.line(
    `${paint('cyan', 'daemon')}  ${errSym} up attempt ${state.consecutive}/${RETRY_BUDGET} failed: ${errorText(res.error)}`,
  );
  if (state.consecutive >= RETRY_BUDGET) enterGaveUp(out, state, snap.down);
}

async function interruptibleDelay(ms, state) {
  const deadline = Date.now() + ms;
  while (!state.shuttingDown && Date.now() < deadline) {
    await delay(Math.min(200, Math.max(1, deadline - Date.now())));
  }
}

async function shutdown(out, signal) {
  appendAudit({ action: 'daemon-shutdown', signal, pid: process.pid, caller: CALLER });
  out.line(`${paint('cyan', 'daemon')}  ${signal} received — stopping the stack`);
  try {
    await cmdDown(out, { yes: true });
  } catch (e) {
    out.fail(`daemon shutdown: stack stop failed — ${errorText(e)}`);
  }
  clearDaemonStatus();
  process.exit(0);
}

export async function cmdDaemon(out) {
  process.removeAllListeners('SIGINT');
  const dep = deployment();
  ensureLayout();
  clearDaemonStatus();
  appendAudit({ action: 'daemon-boot', pid: process.pid, appDir: dep.pairRoot, caller: CALLER });
  out.line(
    dep.serve === 'dist'
      ? `${paint('cyan', 'daemon')}  supervising ${dep.repoRoot} (dist mode: the backend serves :${dep.webPort})`
      : `${paint('cyan', 'daemon')}  supervising ${dep.repoRoot} (web :${dep.webPort}, backend :${dep.backendPort})`,
  );
  const depsMissing =
    dep.serve === 'dist'
      ? !fs.existsSync(path.join(dep.repoRoot, 'node_modules', '@earendil-works', 'pi-coding-agent'))
      : !fs.existsSync(path.join(dep.repoRoot, 'node_modules', '.bin', 'vite'));
  if (depsMissing) {
    out.line(`  ${warnSym} node_modules missing — running npm ci (lockfile assembly)`);
    const res = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dep.repoRoot, stdio: 'inherit' });
    appendAudit({
      action: 'daemon-bootstrap',
      step: 'npm-ci',
      status: res.status === 0 ? 'ok' : 'failed',
      exit: res.status,
      caller: CALLER,
    });
    if (res.status !== 0)
      out.fail(`npm ci failed (exit ${res.status ?? 'none'}) — proceeding to supervision`);
  }
  const state = {
    shuttingDown: false,
    signal: null,
    gaveUp: false,
    consecutive: 0,
    lastAttemptAt: Date.now(),
    firstFailedAt: 0,
    reason: null,
  };
  process.on('SIGTERM', () => {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    state.signal = 'SIGTERM';
  });
  process.on('SIGINT', () => {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    state.signal = 'SIGINT';
  });
  const boot = await attemptUp(out, dep);
  if (boot.ok) {
    appendAudit({ action: 'daemon-up', reason: 'boot', caller: CALLER });
    out.line(`${paint('cyan', 'daemon')}  ${okSym} stack up`);
  } else if (boot.stoodDown) {
    state.reason = 'stack down at boot: CLI operation in flight';
    state.firstFailedAt = Date.now();
  } else {
    state.consecutive = 1;
    state.firstFailedAt = Date.now();
    state.reason = `stack down at boot: ${errorText(boot.error)}`;
    appendAudit({
      action: 'daemon-retry-failed',
      attempt: 1,
      phase: 'boot',
      error: errorText(boot.error),
      caller: CALLER,
    });
  }
  while (!state.shuttingDown) {
    try {
      await tick(out, dep, state);
    } catch (e) {
      out.fail(`daemon supervision error: ${errorText(e)}`);
    }
    if (state.shuttingDown) break;
    await interruptibleDelay(pollMs(), state);
  }
  await shutdown(out, state.signal ?? 'SIGTERM');
}
