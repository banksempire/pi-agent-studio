import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sdk, typebox } from './sdk-bridge.mjs';

const NEST_SRC = path.dirname(fileURLToPath(import.meta.url));
export const PRODUCT_ROOT = path.resolve(NEST_SRC, '..', '..');

export function isWorkspaceDir(dir) {
  return (
    existsSync(path.join(dir, 'pi-agent-studio')) &&
    existsSync(path.join(dir, 'StudioFramework')) &&
    existsSync(path.join(dir, '.branch'))
  );
}

export function findWorkspaceRoot(start) {
  let dir = path.resolve(start);
  while (path.dirname(dir) !== dir) {
    if (isWorkspaceDir(dir)) return dir;
    dir = path.dirname(dir);
  }
  return undefined;
}

let envWorkspaceRoot;

export function setEnvWorkspaceRoot(dir) {
  const resolved = findWorkspaceRoot(dir);
  if (resolved) envWorkspaceRoot = resolved;
}

export function workspaceRoot() {
  return envWorkspaceRoot ?? findWorkspaceRoot(path.dirname(PRODUCT_ROOT));
}

export function envsRoot() {
  const root = workspaceRoot();
  return root ? path.join(root, '.branch') : null;
}

export function noWorkspaceError() {
  return 'no workspace root resolved — boot the backend with --cwd <sf workspace> or run from a checkout inside it';
}

export const DEFAULT_IMAGE = 'ai_bench-dev:latest';
export const DEFAULT_MEMORY = '8g';

const REPOS = {
  pas: { repo: 'pi-agent-studio', dir: 'pi-agent-studio', copyNodeModules: true },
  sf: { repo: 'StudioFramework', dir: 'StudioFramework' },
  qs: { repo: 'quant-studio', dir: 'quant-studio' },
};

let dockerCache;
export function dockerCliAvailable() {
  if (dockerCache !== undefined) return dockerCache;
  const onPath = spawnSync('which', ['docker'], { encoding: 'utf8' }).status === 0;
  dockerCache = onPath && existsSync('/var/run/docker.sock');
  return dockerCache;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${(r.stderr || r.stdout || '').trim()}`);
  }
  return (r.stdout || '').trim();
}

function reposOf(repo) {
  if (repo === 'pair') return [REPOS.pas, REPOS.sf];
  const hit = REPOS[repo];
  if (!hit) throw new Error(`unknown repo '${repo}' (pair | pas | sf | qs)`);
  return [hit];
}

export function envWorktreePath(name, repoDir) {
  const root = envsRoot();
  if (!root) throw new Error(noWorkspaceError());
  return path.join(root, name, repoDir);
}

export function containerOf(name) {
  return `sf-dev-${name}`;
}

export function planEnvAdd({ name, repo = 'pair', memory = DEFAULT_MEMORY, image = DEFAULT_IMAGE }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name || '')) {
    throw new Error(`env name '${name}' is invalid (letters, digits, - and _)`);
  }
  const root = workspaceRoot();
  if (!root) throw new Error(noWorkspaceError());
  const repos = reposOf(repo);
  const workspaces = repos.map((r) => ({
    repo: r.repo,
    branch: name,
    worktree: envWorktreePath(name, r.dir),
    sourceRepo: path.join(root, r.repo),
    copyNodeModules: !!r.copyNodeModules,
  }));
  return {
    name,
    repos: workspaces,
    container: {
      name: containerOf(name),
      image,
      memory,
      mount: `${root}:/workspace`,
      env: { STUDIO_BOX: 'devbox' },
    },
  };
}

export function planEnvRm(name) {
  const root = workspaceRoot();
  if (!root) throw new Error(noWorkspaceError());
  const repos = Object.values(REPOS).map((r) => ({
    repo: r.repo,
    worktree: envWorktreePath(name, r.dir),
    sourceRepo: path.join(root, r.repo),
    branch: name,
  }));
  return { name, repos, container: containerOf(name) };
}

export function executeEnvAdd(plan) {
  const done = [];
  try {
    for (const w of plan.repos) {
      run('git', ['-C', w.sourceRepo, 'branch', plan.name]);
      done.push({ kind: 'branch', repo: w.repo });
      run('git', ['-C', w.sourceRepo, 'worktree', 'add', w.worktree, plan.name]);
      done.push({ kind: 'worktree', repo: w.repo, path: w.worktree });
      if (w.copyNodeModules) {
        const src = path.join(w.sourceRepo, 'node_modules');
        if (existsSync(src)) {
          cpSync(src, path.join(w.worktree, 'node_modules'), { recursive: true, verbatimSymlinks: true });
          done.push({ kind: 'node_modules', repo: w.repo });
        }
      }
    }
    const c = plan.container;
    const mountSource = process.env.WORKSPACE_HOST_DIR ?? workspaceRoot();
    const containerId = run('docker', [
      'run',
      '-d',
      '--name',
      c.name,
      '-v',
      `${mountSource}:/workspace`,
      '--memory',
      c.memory,
      '-e',
      `STUDIO_BOX=${c.env.STUDIO_BOX}`,
      c.image,
      'sleep',
      'infinity',
    ]);
    done.push({ kind: 'container', id: containerId });
    return {
      name: plan.name,
      repos: plan.repos.map((w) => ({ repo: w.repo, branch: w.branch, worktree: w.worktree })),
      container: c.name,
      image: c.image,
      containerId,
    };
  } catch (e) {
    for (const step of [...done].reverse()) {
      try {
        if (step.kind === 'container') run('docker', ['rm', '-f', plan.container.name]);
        else if (step.kind === 'worktree') {
          run('git', [
            '-C',
            step.path ? path.dirname(step.path) : (workspaceRoot() ?? path.dirname(PRODUCT_ROOT)),
            'worktree',
            'remove',
            '--force',
            step.path,
          ]);
        } else if (step.kind === 'branch')
          run('git', [
            '-C',
            path.join(workspaceRoot() ?? path.dirname(PRODUCT_ROOT), step.repo),
            'branch',
            '-D',
            plan.name,
          ]);
      } catch {}
    }
    throw new Error(`env add '${plan.name}' failed and was rolled back: ${e?.message ?? e}`);
  }
}

export function executeEnvRm(plan) {
  const removed = [];
  const notes = [];
  try {
    run('docker', ['rm', '-f', plan.container]);
    removed.push(plan.container);
  } catch {
    notes.push(`container ${plan.container} absent`);
  }
  for (const w of plan.repos) {
    if (existsSync(w.worktree)) {
      try {
        run('git', ['-C', w.sourceRepo, 'worktree', 'remove', '--force', w.worktree]);
        removed.push(w.worktree);
      } catch (e) {
        notes.push(`worktree ${w.worktree} removal failed: ${e?.message ?? e}`);
        try {
          rmSync(w.worktree, { recursive: true, force: true });
          run('git', ['-C', w.sourceRepo, 'worktree', 'prune']);
          removed.push(`${w.worktree} (forced)`);
        } catch {}
      }
    } else {
      notes.push(`worktree ${w.worktree} absent`);
    }
    try {
      run('git', ['-C', w.sourceRepo, 'branch', '-d', plan.name]);
      removed.push(`${w.repo}:${plan.name}`);
    } catch (e) {
      notes.push(`${w.repo} branch -d: ${(e?.message ?? e).trim()}`);
    }
  }
  const root = envsRoot();
  if (root) {
    const envDir = path.join(root, plan.name);
    if (existsSync(envDir)) {
      const leftovers = readdirSync(envDir);
      if (leftovers.length === 0) {
        rmSync(envDir, { recursive: true, force: true });
        removed.push(envDir);
      } else {
        notes.push(`env dir kept (non-empty): ${leftovers.join(', ')}`);
      }
    }
  }
  return { name: plan.name, removed, notes };
}

export function envList() {
  let names = [];
  const root = envsRoot();
  if (!root) return [];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
  return names.map((name) => {
    let containerState = 'absent';
    try {
      containerState =
        spawnSync('docker', ['inspect', '-f', '{{.State.Status}}', containerOf(name)], {
          encoding: 'utf8',
        }).stdout?.trim() || 'absent';
    } catch {}
    const repos = Object.values(REPOS).map((r) => ({
      repo: r.repo,
      worktree: envWorktreePath(name, r.dir),
      exists: existsSync(envWorktreePath(name, r.dir)),
    }));
    return { name, container: containerOf(name), containerState, repos };
  });
}

export function buildEnvTool() {
  return sdk.defineTool({
    name: 'env',
    label: 'Dev environments',
    description: [
      'Manage dev environments: one environment = a git branch + its worktrees under .branch/<name>/ + a sandbox container sf-dev-<name>.',
      'Commands: add (create branch, worktrees (pair: pi-agent-studio + StudioFramework; repo pas|sf|qs selects one), node_modules copied for the PAS worktree, then docker run the sandbox with the workspace mount, a memory cap and STUDIO_BOX=devbox),',
      'rm (docker rm -f the container, remove the worktrees, git branch -d — git refuses unmerged refs),',
      'ls (each .branch dir with container state and worktree paths).',
      'The coordinator owns environments as it owns merges: create before delegating work on a branch, remove on merge-back or when the user says clean your leftovers.',
    ].join(' '),
    promptSnippet: 'env: create/list/remove dev environments (branch + worktrees + sandbox container)',
    parameters: typebox.Type.Object({
      command: typebox.Type.Union([
        typebox.Type.Literal('add'),
        typebox.Type.Literal('rm'),
        typebox.Type.Literal('ls'),
      ]),
      name: typebox.Type.Optional(typebox.Type.String({ description: 'environment/branch name (add, rm)' })),
      repo: typebox.Type.Optional(
        typebox.Type.Union([
          typebox.Type.Literal('pair'),
          typebox.Type.Literal('pas'),
          typebox.Type.Literal('sf'),
          typebox.Type.Literal('qs'),
        ]),
      ),
      memory: typebox.Type.Optional(
        typebox.Type.String({ description: 'container memory cap, docker syntax (add)' }),
      ),
      image: typebox.Type.Optional(typebox.Type.String({ description: 'sandbox image tag (add)' })),
    }),
    async execute(_callId, params) {
      try {
        if (params.command === 'add') {
          const plan = planEnvAdd({
            name: params.name,
            repo: params.repo ?? 'pair',
            memory: params.memory ?? DEFAULT_MEMORY,
            image: params.image ?? DEFAULT_IMAGE,
          });
          return { content: [{ type: 'text', text: JSON.stringify(executeEnvAdd(plan), null, 2) }] };
        }
        if (params.command === 'rm') {
          if (!params.name) throw new Error('rm requires name');
          return {
            content: [{ type: 'text', text: JSON.stringify(executeEnvRm(planEnvRm(params.name)), null, 2) }],
          };
        }
        return { content: [{ type: 'text', text: JSON.stringify(envList(), null, 2) }] };
      } catch (e) {
        throw new Error(`env ${params.command} failed: ${e?.message ?? e}`);
      }
    },
  });
}
