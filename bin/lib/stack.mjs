import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CliError } from './cli-error.mjs';
import {
  appendAudit,
  BACKEND_WATCH_PATHS,
  backendPortFor,
  clearDaemonStatus,
  deployment,
  logPath,
  pidfilePath,
  SERVICE_NAMES,
  serviceNamesFor,
} from './deployment.mjs';

export { CliError };

import {
  alive,
  clearPidfile,
  delay,
  newestMtime,
  procStartMs,
  readPidfile,
  spawnDetached,
  terminate,
  withLock,
} from './proc.mjs';
import { errSym, formatBytes, formatDuration, makeOut, okSym, paint, printTable, warnSym } from './ui.mjs';

const DRAIN_MS_DEFAULT = 45_000;
const drainGrace = () => Number(process.env.PI_STUDIO_DRAIN_MS ?? DRAIN_MS_DEFAULT) + 20_000;
const GRACE = { web: 5000, backend: drainGrace() };

function noWebService() {
  return "serve mode 'dist' has no web service — the backend serves the built dist on the web port (PI_STUDIO_SERVE env / settings serve)";
}

export async function pingBackend(port, timeoutMs = 2000) {
  const r = await httpJson(port, '/api/health', timeoutMs);
  return { ok: r.status === 200 && r.json?.ok === true };
}

export async function listStatesSafe(port) {
  const r = await httpJson(port, '/api/agent-states', 2500);
  return r.status === 200 && Array.isArray(r.json?.states) ? r.json.states : null;
}

export function postJson(port, p, body, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body ?? {});
    const req = http.request(
      {
        host: '127.0.0.1',
        port: Number(port),
        path: p,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(out);
          } catch {}
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('error', () => resolve({ status: 0, json: null }));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ status: 0, json: null });
    });
    req.end(payload);
  });
}

export function httpJson(port, pathname = '/api/health', timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: Number(port), path: pathname }, (res) => {
      let out = '';
      res.on('data', (c) => (out += c));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(out);
        } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', () => resolve({ status: 0, json: null }));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ status: 0, json: null });
    });
  });
}

async function waitUntil(fn, timeoutMs, label, pid = null) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (pid != null && !alive(pid)) {
      throw new CliError(`${label} exited during startup`, 3);
    }
    try {
      const r = await fn();
      if (r) return r;
    } catch (e) {
      lastErr = e;
    }
    await delay(250);
  }
  throw new CliError(`${label} not healthy after ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ''}`, 3);
}

export async function confirm(question, defYes = false) {
  let inFd;
  let outFd;
  try {
    inFd = fs.openSync('/dev/tty', 'r');
    outFd = fs.openSync('/dev/tty', 'w');
  } catch {
    return false;
  }
  const rl = readline.createInterface({
    input: fs.createReadStream('/dev/tty', { fd: inFd }),
    output: fs.createWriteStream('/dev/tty', { fd: outFd }),
  });
  const answer = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      rl.close();
      resolve('');
    }, 60000);
    rl.on('error', () => {
      clearTimeout(timer);
      resolve('');
      rl.close();
    });
    rl.question(`${question} [${defYes ? 'Y/n' : 'y/N'}] `, (ans) => {
      clearTimeout(timer);
      resolve(ans);
    });
  });
  try {
    rl.close();
  } catch {}
  const t = answer.trim().toLowerCase();
  if (t === '') return defYes;
  return t === 'y' || t === 'yes';
}

async function serviceHealth(service, port) {
  if (!port) return { ok: false };
  if (service === 'backend') {
    const r = await httpJson(port, '/api/health');
    return { ok: r.status === 200 && r.json?.ok === true, json: r.json };
  }
  const r = await httpJson(port, '/', 3000);
  return { ok: r.status === 200 };
}

export function portHeld(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(true));
    srv.listen(Number(port), host, () => srv.close(() => resolve(false)));
  });
}

function pidPort(rec, fallback) {
  const port = Number(rec?.port);
  return Number.isInteger(port) && port > 0 ? port : fallback;
}

export function backendLivePid() {
  const rec = readPidfile(pidfilePath('backend'));
  return rec?.pid && alive(rec.pid) ? rec : null;
}

async function tryAdopt(out, dep, service) {
  const rec = readPidfile(pidfilePath(service));
  if (!rec?.pid || !alive(rec.pid)) return null;
  const expected = service === 'backend' ? backendPortFor(dep) : dep.webPort;
  const port = pidPort(rec, expected);
  const recServe = rec.serve ?? 'source';
  if (recServe !== dep.serve || port !== expected) {
    throw new CliError(
      `recorded ${service} stack (pid ${rec.pid}, :${port}, serve '${recServe}') does not match this deployment (serve '${dep.serve}', :${expected}) — run down first`,
      4,
    );
  }
  await waitUntil(async () => (await serviceHealth(service, port)).ok, 15000, service, rec.pid);
  out.event({
    event: 'up',
    service,
    pid: rec.pid,
    port,
    message: `${paint('cyan', service)}  ${okSym} already up (pid ${rec.pid}, :${port})`,
  });
  return { pid: rec.pid, port };
}

async function ensureBackend(out, dep, { ports, spawned }) {
  const adopted = await tryAdopt(out, dep, 'backend');
  if (adopted) {
    ports.backend = adopted.port;
    return;
  }
  const dist = dep.serve === 'dist';
  const bindPort = backendPortFor(dep);
  const bindHost = dist ? '0.0.0.0' : '127.0.0.1';
  if (await portHeld(bindPort, bindHost)) {
    throw new CliError(
      dist
        ? `web port ${bindPort} is held by a foreign process — refusing to start (settings webPort / PI_STUDIO_WEB_PORT / --port web=<port>)`
        : `backend port ${dep.backendPort} is held by a foreign process — refusing to start (settings backendPort / PI_STUDIO_PORT / --port backend=<port>)`,
      4,
    );
  }
  const args = [
    '--heapsnapshot-near-heap-limit=2',
    'src/pi-studio/server/index.mjs',
    '--port',
    String(bindPort),
    '--host',
    bindHost,
    '--sessions',
    dep.sessionsDir,
    '--db',
    dep.dbPath,
    '--spill',
    dep.spillPath,
  ];
  if (dep.cwd) args.push('--cwd', dep.cwd);
  const pid = spawnDetached({
    cmd: 'node',
    args,
    cwd: dep.repoRoot,
    env: dist ? { PI_STUDIO_SERVE_DIST: '1' } : {},
    logFile: logPath('backend'),
    pidfile: pidfilePath('backend'),
    record: { service: 'backend', port: bindPort, serve: dep.serve, sessionsDir: dep.sessionsDir },
  });
  spawned.push(pid);
  out.event({
    event: 'starting',
    service: 'backend',
    pid,
    port: bindPort,
    message: `${paint('cyan', 'backend')}  starting pid ${pid} :${bindPort}${dist ? ' (serves dist)' : ''}`,
  });
  await waitUntil(async () => (await serviceHealth('backend', bindPort)).ok, 15000, 'backend', pid);
  ports.backend = bindPort;
  out.event({
    event: 'up',
    service: 'backend',
    pid,
    port: bindPort,
    message: `${paint('cyan', 'backend')}  ${okSym} /api/health ok :${bindPort}`,
  });
}

function writeAllowHostsConfig(dep, repo, hosts) {
  const wrapper = path.join(dep.stateDir, 'vite.config.allow-hosts.mjs');
  fs.mkdirSync(path.dirname(wrapper), { recursive: true });
  fs.writeFileSync(
    wrapper,
    `import baseConfig from ${JSON.stringify(path.join(repo, 'vite.config.ts'))};\n` +
      `const extra = ${JSON.stringify(hosts)};\n` +
      `const base = Array.isArray(baseConfig?.server?.allowedHosts) ? baseConfig.server.allowedHosts : [];\n` +
      `export default {\n` +
      `  ...baseConfig,\n` +
      `  server: { ...baseConfig.server, allowedHosts: [...new Set([...base, ...extra])] },\n` +
      `};\n`,
  );
  return wrapper;
}

async function ensureWeb(out, dep, { ports, spawned, opts }) {
  const adopted = await tryAdopt(out, dep, 'web');
  if (adopted) {
    ports.web = adopted.port;
    return;
  }
  if (await portHeld(dep.webPort, dep.host)) {
    throw new CliError(
      `web port ${dep.webPort} is held by a foreign process — refusing to start (settings webPort / PI_STUDIO_WEB_PORT / --port web=<port>)`,
      4,
    );
  }
  if (!ports.backend) {
    const rec = readPidfile(pidfilePath('backend'));
    const backendPort = pidPort(rec, dep.backendPort);
    const health = await serviceHealth('backend', backendPort);
    if (!health.ok) {
      throw new CliError(
        `backend not healthy on :${backendPort} — start the pair first: pi-agent-studio up backend`,
        3,
      );
    }
    ports.backend = backendPort;
  }
  const allowHosts = Array.isArray(opts.allowHosts)
    ? opts.allowHosts.filter((h) => typeof h === 'string' && h)
    : [];
  const configArgs = allowHosts.length
    ? ['--config', writeAllowHostsConfig(dep, dep.repoRoot, allowHosts), '--configLoader', 'runner']
    : ['--config', 'vite.config.ts'];
  const pid = spawnDetached({
    cmd: 'node',
    args: [
      path.join('node_modules', '.bin', 'vite'),
      ...configArgs,
      '--host',
      dep.host,
      '--port',
      String(dep.webPort),
      '--strictPort',
    ],
    cwd: dep.repoRoot,
    env: {},
    logFile: logPath('web'),
    pidfile: pidfilePath('web'),
    record: { service: 'web', port: dep.webPort, host: dep.host, backendPort: ports.backend, allowHosts },
  });
  spawned.push(pid);
  out.event({
    event: 'starting',
    service: 'web',
    pid,
    port: dep.webPort,
    message: `${paint('cyan', 'web')}  starting pid ${pid} :${dep.webPort}`,
  });
  await waitUntil(async () => (await serviceHealth('web', dep.webPort)).ok, 15000, 'web', pid);
  ports.web = dep.webPort;
  out.event({
    event: 'up',
    service: 'web',
    pid,
    port: dep.webPort,
    message: `${paint('cyan', 'web')}  ${okSym} http://127.0.0.1:${dep.webPort}`,
  });
}

function clearPidfileIfDead(service) {
  const file = pidfilePath(service);
  const rec = readPidfile(file);
  if (rec?.pid != null && !alive(rec.pid)) clearPidfile(file);
}

export async function cmdUp(out, opts = {}) {
  const dep = deployment(opts);
  return withLock(dep.stateDir, async () => {
    const result = await upLocked(out, dep, opts);
    clearDaemonStatus();
    return result;
  });
}

export async function upLocked(out, dep, opts = {}) {
  if (opts.service && !SERVICE_NAMES.includes(opts.service)) {
    throw new CliError(`unknown service '${opts.service}' (backend | web)`, 2);
  }
  if (dep.serve === 'dist' && opts.service === 'web') {
    throw new CliError(noWebService(), 2);
  }
  const repo = dep.repoRoot;
  if (!fs.existsSync(path.join(repo, 'package.json'))) {
    throw new CliError(
      `deployment repo not found at ${repo} — check PI_STUDIO_APP_DIR and the settings appDir`,
      1,
    );
  }
  if (dep.serve === 'dist') {
    if (!fs.existsSync(path.join(repo, 'node_modules', '@earendil-works', 'pi-coding-agent'))) {
      throw new CliError(`node_modules missing in ${repo} — run npm install`, 1);
    }
    if (!fs.existsSync(path.join(repo, 'dist', 'index.html'))) {
      throw new CliError(`built dist/ missing in ${repo} — run npm run build`, 1);
    }
  } else {
    if (!fs.existsSync(path.join(repo, 'node_modules', '.bin', 'vite'))) {
      throw new CliError(`node_modules missing in ${repo} — run npm install`, 1);
    }
    if (!fs.existsSync(path.join(dep.sfRoot, 'src'))) {
      throw new CliError(
        `StudioFramework checkout missing at ${dep.sfRoot} — the @sf alias needs it as a sibling of the repo`,
        1,
      );
    }
  }
  fs.mkdirSync(dep.sessionsDir, { recursive: true });
  const only = opts.service ?? null;
  const ports = {};
  const spawned = [];
  out.event({ event: 'begin', service: only });
  try {
    if (!only || only === 'backend') {
      await ensureBackend(out, dep, { ports, spawned });
    }
    if (dep.serve !== 'dist' && (!only || only === 'web')) {
      await ensureWeb(out, dep, { ports, spawned, opts });
    }
  } catch (e) {
    for (const pid of spawned.reverse()) {
      appendAudit({
        action: 'terminate',
        reason: 'up-failure',
        pid,
        caller: process.argv.slice(1).join(' '),
      });
      await terminate(pid, 1500);
    }
    for (const svc of serviceNamesFor(dep)) clearPidfileIfDead(svc);
    throw e;
  }
  out.event({ event: 'done', ports });
}

export async function guardBackend(out, { yes = false, action = 'restart' } = {}) {
  const live = backendLivePid();
  if (!live) return;
  const dep = deployment();
  const port = pidPort(live, backendPortFor(dep));
  const states = await listStatesSafe(port);
  const busy = (states ?? []).filter((s) => s.status === 'running' || s.queueDepth > 0);
  if (action === 'restart') {
    const repo = dep.repoRoot;
    const newest = Math.max(...BACKEND_WATCH_PATHS.map((rel) => newestMtime(path.join(repo, rel))));
    const startMs = procStartMs(live.pid);
    if (newest > 0 && startMs != null && newest <= startMs) {
      if (!yes) {
        out.line(
          `  ${warnSym} no changes under ${BACKEND_WATCH_PATHS.join(' | ')} since backend started (started ${new Date(startMs).toLocaleString()}, last edit ${new Date(newest).toLocaleString()})`,
        );
        throw new CliError('refused: backend code unchanged since start (--yes overrides)', 5);
      }
    }
    if (busy.length > 0) {
      const drainMs = Number(process.env.PI_STUDIO_DRAIN_MS ?? 45_000);
      out.line(
        `  ${warnSym} draining ${busy.length} busy agent(s) before restart (grace ${Math.round(drainMs / 1000)}s; running prompts abort at the deadline and queued ones are spilled and restored)`,
      );
    }
    return;
  }
  if (yes) return;
  if (busy.length > 0) {
    for (const s of busy) {
      const dur = s.runningSinceMs > 0 ? formatDuration(Date.now() - s.runningSinceMs) : '';
      out.line(
        `  ${warnSym} ${path.basename(s.agentId)} ${s.status}${dur ? ` ${dur}` : ''} queue=${s.queueDepth}`,
      );
    }
    const okToKill = await confirm(`${action} kills ${busy.length} live agent(s). Continue?`, false);
    if (!okToKill) throw new CliError('refused: live agents on backend', 5);
  }
}

async function stopService(out, service, { immediate = false } = {}) {
  const file = pidfilePath(service);
  const rec = readPidfile(file);
  if (!rec?.pid || !alive(rec.pid)) {
    clearPidfile(file);
    out.event({
      event: 'skip',
      service,
      message: `${paint('cyan', service)}  not running`,
    });
    return;
  }
  appendAudit({
    action: 'terminate',
    reason: immediate ? 'kill' : 'stop',
    service,
    pid: rec.pid,
    caller: process.argv.slice(1).join(' '),
  });
  const stoppedOk = await terminate(rec.pid, GRACE[service] ?? 8000, immediate);
  out.event({
    event: stoppedOk ? 'stopped' : 'failed',
    service,
    pid: rec.pid,
    message: `${paint('cyan', service)}  ${stoppedOk ? okSym : errSym} stopped pid ${rec.pid}`,
  });
  if (!stoppedOk) {
    throw new CliError(
      `failed to stop ${service} (pid ${rec.pid}) — try kill ${service}, then read the state home logs`,
      1,
    );
  }
  clearPidfile(file);
}

export async function cmdDown(out, opts = {}) {
  if (opts.service && !SERVICE_NAMES.includes(opts.service)) {
    throw new CliError(`unknown service '${opts.service}' (backend | web)`, 2);
  }
  const dep = deployment(opts);
  if (dep.serve === 'dist' && opts.service === 'web') {
    throw new CliError(noWebService(), 2);
  }
  return withLock(dep.stateDir, async () => downLocked(out, dep, opts));
}

async function downLocked(out, dep, opts = {}) {
  const explicit = opts.service ?? null;
  let targets;
  if (dep.serve === 'dist') {
    targets = ['backend'];
  } else if (explicit === 'backend') {
    targets = opts.cascade === false ? ['backend'] : ['web', 'backend'];
  } else if (explicit) {
    targets = [explicit];
  } else {
    targets = ['web', 'backend'];
  }
  if (targets.includes('backend')) {
    await guardBackend(out, { yes: opts.yes, action: 'stop' });
  }
  for (const service of targets) {
    await stopService(out, service, { immediate: opts.force });
  }
}
function spawnRestartFinisher(oldPid, graceMs) {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'pi-agent-studio.mjs');
  const child = spawn(
    process.execPath,
    [cli, '__finish-restart', '--old-pid', String(oldPid), '--deadline-ms', String(graceMs + 60_000)],
    { cwd: path.dirname(cli), env: { ...process.env }, detached: true, stdio: 'ignore' },
  );
  child.unref();
  return child.pid;
}

export async function cmdFinishRestart({ oldPid = 0, deadlineMs = 0 } = {}) {
  const quiet = makeOut({ quiet: true });
  const dep = deployment();
  const deadline = Date.now() + (deadlineMs > 0 ? deadlineMs : 120_000);
  let lastError = null;
  while (Date.now() < deadline) {
    if (oldPid > 0 && alive(oldPid)) {
      await delay(250);
      continue;
    }
    const live = backendLivePid();
    if (oldPid > 0 && live) return;
    if (live?.port != null) {
      const port = pidPort(live, backendPortFor(dep));
      const health = await serviceHealth('backend', port);
      if (health.ok && !health.json?.draining) return;
      if (health.json?.draining) {
        await delay(250);
        continue;
      }
    }
    try {
      await withLock(dep.stateDir, async () => {
        await upLocked(quiet, dep, { service: 'backend' });
      });
      return;
    } catch (e) {
      lastError = e;
      await delay(250);
    }
  }
  appendAudit({
    action: 'note',
    reason: 'restart-finisher-timeout',
    service: 'backend',
    pid: oldPid,
    caller: `pi-agent-studio __finish-restart ${lastError ? String(lastError.message).slice(0, 120) : ''}`,
  });
  throw new CliError('restart finisher timed out', 1);
}

export async function cmdRestart(out, opts = {}) {
  const service = opts.service;
  if (!service) throw new CliError('restart requires a service: backend | web', 2);
  if (!SERVICE_NAMES.includes(service)) {
    throw new CliError(`unknown service '${service}' (backend | web)`, 2);
  }
  const dep = deployment(opts);
  if (dep.serve === 'dist' && service === 'web') {
    throw new CliError(noWebService(), 2);
  }
  if (service !== 'backend') {
    await cmdDown(out, { service, force: opts.force, cascade: false, yes: true });
    await cmdUp(out, opts);
    return;
  }
  GRACE.backend = drainGrace();
  await guardBackend(out, { yes: opts.yes, action: 'restart' });
  const oldPid = backendLivePid()?.pid ?? 0;
  spawnRestartFinisher(oldPid, GRACE.backend);
  await withLock(dep.stateDir, async () => {
    await downLocked(out, dep, { service, force: opts.force, cascade: false, yes: true });
    await upLocked(out, dep, opts);
  });
}

export async function cmdKill(out, opts = {}) {
  const service = opts.service;
  if (!service) throw new CliError('kill requires a service: backend | web', 2);
  if (!SERVICE_NAMES.includes(service)) {
    throw new CliError(`unknown service '${service}' (backend | web)`, 2);
  }
  const dep = deployment(opts);
  if (dep.serve === 'dist' && service === 'web') {
    throw new CliError(noWebService(), 2);
  }
  return withLock(dep.stateDir, async () => {
    if (service === 'backend') {
      await guardBackend(out, { yes: opts.yes, action: 'kill' });
    }
    await stopService(out, service, { immediate: true });
  });
}

export async function cmdStatus(out, opts = {}) {
  if (opts.service && !SERVICE_NAMES.includes(opts.service)) {
    throw new CliError(`unknown service '${opts.service}' (backend | web)`, 2);
  }
  const dep = deployment(opts);
  if (dep.serve === 'dist' && opts.service === 'web') {
    throw new CliError(noWebService(), 2);
  }
  const services = {};
  for (const service of serviceNamesFor(dep)) {
    if (opts.service && service !== opts.service) continue;
    const rec = readPidfile(pidfilePath(service));
    const pid = rec?.pid && alive(rec.pid) ? rec.pid : null;
    const port = pidPort(rec, null);
    let state = 'stopped';
    let detail = '';
    if (pid) {
      state = 'up';
      const health = port ? await serviceHealth(service, port) : { ok: false };
      if (!health.ok) state = 'degraded';
      if (service === 'backend') {
        const parts = [];
        const states = await listStatesSafe(port);
        if (states) {
          const running = states.filter((s) => s.status === 'running').length;
          parts.push(
            `${states.length} agent${states.length === 1 ? '' : 's'}${running ? ` (${running} running)` : ''}`,
          );
        }
        if (health.json) {
          const mem = health.json.mem ?? {};
          if (mem.rss != null) parts.push(`rss ${formatBytes(mem.rss)}`);
          if (health.json.sseClients != null) parts.push(`${health.json.sseClients} sse`);
        }
        detail = parts.join(' · ');
      } else {
        detail = `http://${dep.host === '0.0.0.0' ? '127.0.0.1' : dep.host}:${port}`;
      }
    }
    services[service] = { state, pid, port, detail };
  }
  if (out.json) {
    out.raw(`${JSON.stringify({ serve: dep.serve, services })}\n`);
    return;
  }
  out.line(paint('gray', dep.repoRoot));
  if (dep.serve === 'dist')
    out.line(paint('gray', `serve mode: dist — the backend serves the web port :${dep.webPort}`));
  const rows = serviceNamesFor(dep)
    .filter((s) => services[s])
    .map((s) => [
      s,
      services[s].pid ? String(services[s].pid) : '—',
      services[s].state,
      services[s].port ? `:${services[s].port}` : '—',
      services[s].detail,
    ]);
  printTable(['SERVICE', 'PID', 'STATE', 'PORT', 'DETAIL'], rows);
}

export async function cmdAgents(out) {
  const live = backendLivePid();
  if (!live?.port) {
    throw new CliError('backend is not running — start the stack first: pi-agent-studio up', 1);
  }
  const port = pidPort(live, backendPortFor(deployment()));
  const states = await listStatesSafe(port);
  if (states == null) throw new CliError(`backend unreachable on :${port}`, 1);
  if (out.json) {
    out.raw(`${JSON.stringify({ states })}\n`);
    return;
  }
  if (states.length === 0) {
    out.line('no live agents');
    return;
  }
  const rows = states.map((s) => [
    s.agentId,
    s.status || '-',
    String(s.queueDepth),
    s.runningSinceMs > 0 ? formatDuration(Date.now() - s.runningSinceMs) : '',
    s.lastEventAtMs > 0 ? `${formatDuration(Date.now() - s.lastEventAtMs)} ago` : '',
    s.lastError || '',
  ]);
  printTable(['AGENT', 'STATUS', 'QUEUE', 'RUNNING', 'LAST EVENT', 'ERROR'], rows);
}

export async function cmdAbort(out, agentId) {
  const live = backendLivePid();
  if (!live?.port) {
    throw new CliError('backend is not running — start the stack first: pi-agent-studio up', 1);
  }
  const port = pidPort(live, backendPortFor(deployment()));
  const r = await postJson(port, '/api/abort', { file: agentId });
  if (r.status !== 200) throw new CliError(`abort failed (${r.status})`, 1);
  out.line(`${okSym} abort sent: ${agentId}`);
}

export async function cmdLogs(out, opts = {}) {
  if (opts.service && !SERVICE_NAMES.includes(opts.service)) {
    throw new CliError(`unknown service '${opts.service}' (backend | web)`, 2);
  }
  const dep = deployment(opts);
  if (dep.serve === 'dist' && opts.service === 'web') {
    throw new CliError(noWebService(), 2);
  }
  const services = opts.service ? [opts.service] : serviceNamesFor(dep);
  const files = services.map((s) => ({ service: s, file: logPath(s) }));
  const n = opts.lines ?? 40;
  for (const f of files) {
    if (!fs.existsSync(f.file)) continue;
    const lines = fs.readFileSync(f.file, 'utf8').split('\n').filter(Boolean);
    const tail = lines.slice(-n);
    for (const line of tail) {
      out.raw(`${services.length > 1 ? paint('gray', `[${f.service}] `) : ''}${line}\n`);
    }
  }
  if (!opts.follow) return;
  const offsets = new Map(
    files.map((f) => [f.service, fs.existsSync(f.file) ? fs.statSync(f.file).size : 0]),
  );
  await new Promise((resolve) => {
    const timer = setInterval(async () => {
      for (const f of files) {
        let st;
        try {
          st = fs.statSync(f.file);
        } catch {
          continue;
        }
        const off = offsets.get(f.service) ?? 0;
        if (st.size > off) {
          const fd = fs.openSync(f.file, 'r');
          const buf = Buffer.alloc(st.size - off);
          fs.readSync(fd, buf, 0, buf.length, off);
          fs.closeSync(fd);
          offsets.set(f.service, st.size);
          const text = buf.toString();
          out.raw(
            text
              .split('\n')
              .filter(Boolean)
              .map((l) => `${services.length > 1 ? paint('gray', `[${f.service}] `) : ''}${l}`)
              .join('\n'),
          );
          if (text.endsWith('\n')) out.raw('\n');
        } else if (st.size < off) {
          offsets.set(f.service, 0);
        }
      }
    }, 500);
    const stop = () => {
      clearInterval(timer);
      resolve();
    };
    process.on('SIGINT', stop);
  });
}
