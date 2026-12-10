import { spawn } from 'node:child_process';
import { CliError } from './stack.mjs';

export async function tuiCommand(args = [], { agentDir, sessionsDir, sdkDir } = {}) {
  if (!sdkDir) {
    throw new CliError(
      'pi-coding-agent SDK not found — set PI_SDK_DIR to the SDK checkout or install the pinned dependency',
      1,
    );
  }
  const [{ layoutPaths }, { buildTuiCommand }] = await Promise.all([
    import('../../src/pi-nest/src/layout.mjs'),
    import('../../src/pi-nest/src/tui-spawn.mjs'),
  ]);
  const layout = layoutPaths();
  return buildTuiCommand({
    sdkDir,
    agentDir: agentDir ?? layout.agentDir,
    sessionsDir: sessionsDir ?? layout.sessionsDir,
    args,
  });
}

export async function cmdTui(args = []) {
  const { findSdkDir } = await import('../../src/pi-nest/src/sdk-bridge.mjs');
  const cmd = await tuiCommand(args, { sdkDir: findSdkDir() });
  const child = spawn(cmd.command, cmd.args, { stdio: 'inherit', env: cmd.env });
  return await new Promise((resolve) => {
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', (err) => {
      process.stderr.write(`tui: failed to spawn the pi CLI: ${err.message}\n`);
      resolve(1);
    });
  });
}
