import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appDir, layoutPaths } from '../../src/pi-nest/src/layout.mjs';

export const PRODUCT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SF_ROOT = path.join(path.dirname(PRODUCT_ROOT), 'StudioFramework');
export const QS_ROOT = path.join(path.dirname(PRODUCT_ROOT), 'quant-studio');
export const SERVICE_NAMES = ['backend', 'web'];
export const BACKEND_WATCH_PATHS = ['src/pi-nest', 'src/pi-studio/server'];
export const DEFAULT_WEB_PORT = 17000;
export const DEFAULT_BACKEND_PORT = 7494;

export function workspaceHooksDir() {
  const segs = PRODUCT_ROOT.split(path.sep);
  const bi = segs.indexOf('.branch');
  const wsRoot = bi > 0 ? segs.slice(0, bi).join(path.sep) : path.dirname(PRODUCT_ROOT);
  return path.join(wsRoot, 'hooks');
}

export function readSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(layoutPaths().settingsPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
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
    stateDir: layout.stateDir,
    sessionsDir: opts.sessions ? path.resolve(opts.sessions) : layout.sessionsDir,
    dbPath: layout.dbPath,
    spillPath: layout.spillPath,
  };
}

export function pidfilePath(service) {
  return path.join(layoutPaths().stateDir, 'pids', `${service}.json`);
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
