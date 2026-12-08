import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function rootDir() {
  return process.env.PI_STUDIO_DIR ?? path.join(os.homedir(), '.pi-agent-studio');
}

export function layoutPaths() {
  const root = rootDir();
  return {
    root,
    configDir: path.join(root, 'config'),
    instancesDir: path.join(root, 'config', 'instances'),
    agentDir: path.join(root, 'config', 'agent'),
    statesDir: path.join(root, 'states'),
    sessionsDir: path.join(root, 'states', 'sessions'),
    dbPath: path.join(root, 'states', 'studio.db'),
    sessionStatesPath: path.join(root, 'states', 'studio-session-states.json'),
    auditLogPath: path.join(root, 'states', 'audit.log'),
    forumDir: path.join(root, 'states', 'forum'),
    cacheDir: path.join(root, 'cache'),
  };
}

export function ensureLayout() {
  const p = layoutPaths();
  for (const dir of [
    p.configDir,
    p.instancesDir,
    p.agentDir,
    p.statesDir,
    p.sessionsDir,
    p.forumDir,
    p.cacheDir,
  ]) {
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
