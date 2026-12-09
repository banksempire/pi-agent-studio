import path from 'node:path';
import { PROVIDER_ENV_KEYS } from './provider-env-keys.mjs';

export function buildTuiCommand({ sdkDir, root, args = [] }) {
  const agentDir = path.join(root, 'config', 'agent');
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: path.join(root, 'states', 'sessions'),
  };
  for (const name of PROVIDER_ENV_KEYS) delete env[name];
  return {
    command: process.execPath,
    args: [path.join(sdkDir, 'dist', 'bundle', 'cli.js'), '--agent-dir', agentDir, ...args],
    env,
  };
}
