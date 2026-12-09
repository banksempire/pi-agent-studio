import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { dockerCliAvailable, envsRoot } from './env-manager.mjs';
import { sdk, typebox } from './sdk-bridge.mjs';

export function resolveSandboxContainer(cwd) {
  if (!cwd) return null;
  const root = envsRoot();
  if (!root) return null;
  const rel = path.relative(root, path.resolve(cwd));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const [env] = rel.split(path.sep);
  if (!env || rel === env) return null;
  return `sf-dev-${env}`;
}

export function buildSandboxCommand({ cwd, container, command }) {
  return { command: 'docker', args: ['exec', '-w', path.resolve(cwd), container, 'bash', '-lc', command] };
}

function containerState(container) {
  const r = spawnSync('docker', ['inspect', '-f', '{{.State.Status}}', container], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

export function buildSandboxTool(cwd) {
  return sdk.defineTool({
    name: 'sandbox',
    label: 'Dev sandbox exec',
    description: [
      'Run a shell command in your branch dev sandbox container (the disposable dev box for this branch).',
      'The container is auto-resolved from your working directory (.branch/<branch>/… → sf-dev-<branch>); pass container explicitly only to target another branch box.',
      'Your cwd is preserved inside the container; output is prefixed with the box marker.',
      'Use it for suites, builds and dev servers — anything that spawns processes. Quick git/probes stay in bash.',
      'Missing sandbox → ask the coordinator to run env add first. Never falls back to the cockpit.',
    ].join(' '),
    promptSnippet: 'sandbox: run a shell command in your branch dev sandbox container (auto-resolved)',
    parameters: typebox.Type.Object({
      command: typebox.Type.String({ description: 'shell command to run inside the sandbox' }),
      container: typebox.Type.Optional(typebox.Type.String({ description: 'override container name' })),
    }),
    async execute(_callId, params) {
      const container = params.container || resolveSandboxContainer(cwd);
      if (!container) {
        throw new Error(
          `sandbox: cannot resolve a dev box from '${cwd}' — the rule is a session cwd under ${envsRoot() ?? '<workspace>/.branch'}/<branch>/… → sf-dev-<branch>; pass container explicitly or ask the coordinator to run env add`,
        );
      }
      const state = containerState(container);
      if (state !== 'running') {
        throw new Error(
          `sandbox ${container} is not running (${state ?? 'absent'}) — the coordinator must run env add first`,
        );
      }
      const built = buildSandboxCommand({ cwd, container, command: params.command });
      const r = spawnSync(built.command, built.args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const text = [
        `[${container}]`,
        (r.stdout || '').trim(),
        (r.stderr || '').trim(),
        r.status !== 0 ? `exit ${r.status}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      return { content: [{ type: 'text', text }] };
    },
  });
}

export { dockerCliAvailable };
