import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appDir, layoutPaths } from '../../src/pi-nest/src/layout.mjs';
import { CliError } from './cli-error.mjs';

export const PRODUCT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SERVICE_NAMES = ['backend', 'web'];
export const BACKEND_WATCH_PATHS = ['src/pi-nest', 'src/pi-studio/server'];
export const DEFAULT_WEB_PORT = 17000;
export const DEFAULT_BACKEND_PORT = 7494;

export function workspaceRootDir() {
  const segs = PRODUCT_ROOT.split(path.sep);
  const bi = segs.indexOf('.branch');
  return bi > 0 ? segs.slice(0, bi).join(path.sep) : path.dirname(PRODUCT_ROOT);
}

export function workspaceHooksDir() {
  return path.join(workspaceRootDir(), 'hooks');
}

export function workspaceRepos() {
  const root = workspaceRootDir();
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter(
      (d) => d.isDirectory() && !d.name.startsWith('.') && fs.existsSync(path.join(root, d.name, '.git')),
    )
    .map((d) => path.join(root, d.name))
    .sort();
}

export function readSettings() {
  const file = layoutPaths().settingsPath;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new CliError(
      `settings.json is malformed — ${file}: ${e?.message ?? e} (fix or delete the file, then re-run)`,
      2,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(
      `settings.json must be a JSON object — ${file} (fix or delete the file, then re-run)`,
      2,
    );
  }
  return parsed;
}

export function resolveServeMode(settings) {
  const raw = process.env.PI_STUDIO_SERVE ?? settings.serve;
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') return 'source';
  if (value === 'source' || value === 'dist') return value;
  throw new CliError(
    `unknown serve mode '${value}' (source | dist) — set PI_STUDIO_SERVE env or the settings 'serve' key`,
    2,
  );
}

function portValue(value) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

function firstPort(values) {
  for (const value of values) {
    if (value == null || value === '') continue;
    const port = portValue(value);
    if (port != null) return port;
  }
  return null;
}

function settingsHost(settings) {
  return typeof settings.host === 'string' && settings.host.trim() !== '' ? settings.host : null;
}

export function deployment(opts = {}) {
  const settings = readSettings();
  const layout = layoutPaths();
  const webPort =
    firstPort([opts.port?.web, process.env.PI_STUDIO_WEB_PORT, settings.webPort]) ?? DEFAULT_WEB_PORT;
  const backendPort =
    firstPort([opts.port?.backend, process.env.PI_STUDIO_PORT, settings.backendPort]) ?? DEFAULT_BACKEND_PORT;
  const host = opts.host ?? process.env.PI_STUDIO_WEB_HOST ?? settingsHost(settings) ?? '0.0.0.0';
  const cwd = typeof settings.cwd === 'string' && path.isAbsolute(settings.cwd) ? settings.cwd : null;
  const pairRoot = appDir();
  return {
    pairRoot,
    repoRoot: path.join(pairRoot, 'pi-agent-studio'),
    sfRoot: path.join(pairRoot, 'StudioFramework'),
    webPort,
    backendPort,
    host,
    cwd,
    serve: resolveServeMode(settings),
    stateDir: layout.stateDir,
    sessionsDir: opts.sessions ? path.resolve(opts.sessions) : layout.sessionsDir,
    dbPath: layout.dbPath,
    spillPath: layout.spillPath,
  };
}

export function pidfilePath(service) {
  return path.join(layoutPaths().stateDir, 'pids', `${service}.json`);
}

export function serviceNamesFor(dep) {
  return dep.serve === 'dist' ? ['backend'] : SERVICE_NAMES;
}

export function backendPortFor(dep) {
  return dep.serve === 'dist' ? dep.webPort : dep.backendPort;
}

export function logPath(service) {
  return path.join(layoutPaths().stateDir, 'logs', `${service}.log`);
}

export function auditPath() {
  return layoutPaths().auditLogPath;
}

export function daemonStatusPath() {
  return path.join(layoutPaths().stateDir, 'daemon-status.json');
}

export function clearDaemonStatus() {
  try {
    fs.rmSync(daemonStatusPath());
  } catch {}
}

export function appendAudit(meta) {
  try {
    fs.mkdirSync(path.dirname(auditPath()), { recursive: true });
    fs.appendFileSync(auditPath(), `${JSON.stringify({ ts: new Date().toISOString(), ...meta })}\n`);
  } catch {}
}
