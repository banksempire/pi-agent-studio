import path from 'node:path';

export function buildTuiCommand({ sdkDir, root, args = [] }) {
  const agentDir = path.join(root, 'config', 'agent');
  return {
    command: process.execPath,
    args: [path.join(sdkDir, 'dist', 'bundle', 'cli.js'), '--agent-dir', agentDir, ...args],
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: path.join(root, 'states', 'sessions'),
    },
  };
}
