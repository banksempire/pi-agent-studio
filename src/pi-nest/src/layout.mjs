import { mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function absoluteEnvValue(name) {
  const value = process.env[name];
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : null;
}

function baseDir(name, fallback) {
  return absoluteEnvValue(name) ?? path.join(os.homedir(), fallback);
}

let warnedMalformedSettings = false;

function readAppDirSetting() {
  const file = path.join(configBaseDir(), 'pi-agent-studio', 'settings.json');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const settings = JSON.parse(text);
    if (typeof settings?.appDir === 'string' && path.isAbsolute(settings.appDir)) return settings.appDir;
  } catch (e) {
    if (!warnedMalformedSettings) {
      warnedMalformedSettings = true;
      console.error(
        `[layout] settings.json is malformed — ${file}: ${e?.message ?? e} (using the default app dir)`,
      );
    }
  }
  return null;
}

export function configBaseDir() {
  return baseDir('XDG_CONFIG_HOME', '.config');
}

export function dataBaseDir() {
  return baseDir('XDG_DATA_HOME', path.join('.local', 'share'));
}

export function stateBaseDir() {
  return baseDir('XDG_STATE_HOME', path.join('.local', 'state'));
}

export function cacheBaseDir() {
  return baseDir('XDG_CACHE_HOME', '.cache');
}

export function appDir() {
  const fromEnv = absoluteEnvValue('PI_STUDIO_APP_DIR');
  if (fromEnv) return fromEnv;
  return readAppDirSetting() ?? path.join(os.homedir(), '.pi-agent-studio', 'app');
}

export function layoutPaths() {
  const configDir = path.join(configBaseDir(), 'pi-agent-studio');
  const dataDir = path.join(dataBaseDir(), 'pi-agent-studio');
  const stateDir = path.join(stateBaseDir(), 'pi-agent-studio');
  return {
    configDir,
    agentDir: path.join(configDir, 'agent'),
    userRolesDir: path.join(configDir, 'agent', 'roles'),
    settingsPath: path.join(configDir, 'settings.json'),
    dataDir,
    sessionsDir: path.join(dataDir, 'sessions'),
    dbPath: path.join(dataDir, 'studio.db'),
    spillPath: path.join(dataDir, 'backend-spill.json'),
    sessionStatesPath: path.join(dataDir, 'studio-session-states.json'),
    forumDir: path.join(dataDir, 'forum'),
    stateDir,
    auditLogPath: path.join(stateDir, 'audit.log'),
    cacheDir: path.join(cacheBaseDir(), 'pi-agent-studio'),
    appDir: appDir(),
  };
}

export function ensureLayout() {
  const p = layoutPaths();
  for (const dir of [p.configDir, p.agentDir, p.dataDir, p.sessionsDir, p.forumDir, p.stateDir, p.cacheDir]) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {}
  }
}

export function setProfileEnv() {
  const p = layoutPaths();
  process.env.PI_CODING_AGENT_DIR = p.agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = p.sessionsDir;
}
