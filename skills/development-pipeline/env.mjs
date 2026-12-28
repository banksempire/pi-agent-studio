import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRODUCT_ROOT = path.resolve(SKILL_DIR, '..', '..');
const SELF = fileURLToPath(import.meta.url);

export const REPO_ALIASES = {
  pair: ['pi-agent-studio', 'StudioFramework'],
  pas: ['pi-agent-studio'],
  sf: ['StudioFramework'],
  qs: ['quant-studio'],
  wep: ['enhancement-proposals'],
};

const NESTED_PARENTS = ['references'];
const DEFAULT_MEMORY = '8g';
const PORT_TAKEN_RE = /port is already (allocated|in use)/i;
const NAME_CONFLICT_RE = /Conflict\. The container name/;
export const NO_WORKSPACE_ERROR =
  'no workspace root resolved — pass --workspace <root> or run from a checkout inside the workspace';
const USAGE = [
  'usage: env.mjs add <name> [--repo <n>]... [--sandbox|--no-sandbox] [--memory <m>] [--image <tag>] [--publish|--no-publish] [--workspace <root>]',
  '       env.mjs ls [--workspace <root>]',
  '       env.mjs rm <name> [--workspace <root>]',
  '       env.mjs apply <name> [--dry-run] [--workspace <root>]',
  '       env.mjs --self-test | --live',
].join('\n');

function gitChildNames(parent) {
  return readdirSync(parent, { withFileTypes: true })
    .filter(
      (d) => d.isDirectory() && !d.name.startsWith('.') && existsSync(path.join(parent, d.name, '.git')),
    )
    .map((d) => d.name);
}

export function discoverRepositories(root) {
  let top;
  try {
    top = gitChildNames(root);
  } catch (e) {
    throw new Error(`cannot read the workspace root ${root}: ${e?.message ?? e}`);
  }
  const names = new Set(top);
  for (const parent of NESTED_PARENTS) {
    const nestedDir = path.join(root, parent);
    try {
      for (const name of gitChildNames(nestedDir)) names.add(name);
    } catch (e) {
      if (e?.code !== 'ENOENT') {
        throw new Error(`cannot read the nested repositories under ${nestedDir}: ${e?.message ?? e}`);
      }
    }
  }
  return [...names].sort();
}

export function repositoryDir(root, name) {
  const top = path.join(root, name);
  if (existsSync(path.join(top, '.git'))) return top;
  for (const parent of NESTED_PARENTS) {
    const nested = path.join(root, parent, name);
    if (existsSync(path.join(nested, '.git'))) return nested;
  }
  return path.join(root, NESTED_PARENTS[0], name);
}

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

export function resolveWorkspaceRoot(explicit, start = process.cwd()) {
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    const resolved = path.resolve(explicit);
    if (!isWorkspaceDir(resolved)) {
      throw new Error(
        `--workspace ${explicit} is not a workspace root (a directory holding pi-agent-studio/, StudioFramework/ and .branch/)`,
      );
    }
    return realpathSync(resolved);
  }
  const found = findWorkspaceRoot(start);
  if (!found) throw new Error(NO_WORKSPACE_ERROR);
  return realpathSync(found);
}

export function containerOf(name) {
  return `sf-dev-${name}`;
}

export function envWorktreePath(name, repoDir, root) {
  if (!root) throw new Error(NO_WORKSPACE_ERROR);
  return path.join(root, '.branch', name, repoDir);
}

function settingsError(file, why) {
  return new Error(`malformed env-tool settings: ${file} (${why})`);
}

export function readRepoSettings(repoDir) {
  const file = path.join(repoDir, '.pas', 'env-tool.json');
  if (!existsSync(file)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw settingsError(file, e?.message ?? e);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw settingsError(file, 'expected a JSON object');
  }
  const sandbox = parsed.sandbox;
  if (sandbox !== undefined && (typeof sandbox !== 'object' || sandbox === null || Array.isArray(sandbox))) {
    throw settingsError(file, 'sandbox must be an object');
  }
  if (sandbox?.image !== undefined && typeof sandbox.image !== 'string') {
    throw settingsError(file, 'sandbox.image must be a string');
  }
  if (sandbox?.memory !== undefined && typeof sandbox.memory !== 'string') {
    throw settingsError(file, 'sandbox.memory must be a string');
  }
  if (parsed.nodeModules !== undefined && typeof parsed.nodeModules !== 'boolean') {
    throw settingsError(file, 'nodeModules must be a boolean');
  }
  if (parsed.ports !== undefined) {
    if (typeof parsed.ports !== 'object' || parsed.ports === null || Array.isArray(parsed.ports)) {
      throw settingsError(file, 'ports must be an object mapping app names to [lo, hi]');
    }
    for (const [app, range] of Object.entries(parsed.ports)) {
      if (
        !Array.isArray(range) ||
        range.length !== 2 ||
        !Number.isInteger(range[0]) ||
        !Number.isInteger(range[1]) ||
        range[0] < 1 ||
        range[0] > range[1]
      ) {
        throw settingsError(file, `ports.${app} must be [lo, hi] with 1 <= lo <= hi`);
      }
    }
  }
  return parsed;
}

function resolveRepoSelection(repo, discovered) {
  const wanted = Array.isArray(repo) ? repo : [repo];
  if (wanted.length === 0) throw new Error('repo selection is empty');
  const selected = [];
  for (const entry of wanted) {
    if (typeof entry === 'string' && entry.trim().startsWith('[')) {
      let parsed;
      try {
        parsed = JSON.parse(entry);
      } catch {
        parsed = undefined;
      }
      if (Array.isArray(parsed)) {
        throw new Error(
          `repo list arrived as its JSON text '${entry}' — pass repo as an array of names, e.g. ["pair", "wep"]`,
        );
      }
    }
    for (const dir of discovered.includes(entry)
      ? [entry]
      : Object.hasOwn(REPO_ALIASES, entry)
        ? REPO_ALIASES[entry]
        : [entry]) {
      if (!discovered.includes(dir)) {
        throw new Error(`unknown repo '${entry}' (discovered repositories: ${discovered.join(', ')})`);
      }
      if (!selected.includes(dir)) selected.push(dir);
    }
  }
  return selected;
}

function plannedPorts(selected, settingsByRepo, publish) {
  if (!publish) return [];
  const ports = [];
  const owners = new Map();
  for (const dir of selected) {
    for (const [app, range] of Object.entries(settingsByRepo.get(dir)?.ports ?? {})) {
      if (owners.has(app)) {
        throw new Error(
          `duplicate app '${app}' in the env-tool port settings of ${owners.get(app)} and ${dir}`,
        );
      }
      owners.set(app, dir);
      ports.push({ app, range: [range[0], range[1]] });
    }
  }
  return ports;
}

export function assertEnvName(name) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name || '')) {
    throw new Error(`env name '${name}' is invalid (letters, digits, - and _)`);
  }
}

export function planEnvAdd({ name, repo = 'pair', sandbox, memory, image, publish = true, root }) {
  assertEnvName(name);
  if (!root) throw new Error(NO_WORKSPACE_ERROR);
  root = realpathSync(root);
  const selected = resolveRepoSelection(repo, discoverRepositories(root));
  const settingsByRepo = new Map(selected.map((dir) => [dir, readRepoSettings(repositoryDir(root, dir))]));
  const workspaces = selected.map((dir) => ({
    repo: dir,
    branch: name,
    worktree: envWorktreePath(name, dir, root),
    sourceRepo: repositoryDir(root, dir),
    copyNodeModules: settingsByRepo.get(dir).nodeModules === true,
  }));
  const ports = plannedPorts(selected, settingsByRepo, publish);
  const frameworkLink = selected.includes('StudioFramework')
    ? null
    : {
        link: envWorktreePath(name, 'StudioFramework', root),
        target: path.join(root, 'StudioFramework'),
      };
  const firstDeclared = (key) => {
    for (const dir of selected) {
      const value = settingsByRepo.get(dir)?.sandbox?.[key];
      if (value !== undefined) return value;
    }
    return undefined;
  };
  const resolvedImage = image ?? firstDeclared('image');
  const resolvedMemory = memory ?? firstDeclared('memory') ?? DEFAULT_MEMORY;
  const wantContainer = sandbox === undefined ? resolvedImage !== undefined : sandbox === true;
  if (wantContainer && !resolvedImage) {
    throw new Error(
      `no sandbox image declared for ${selected.join(', ')} — set sandbox.image in <repo>/.pas/env-tool.json or pass the image argument`,
    );
  }
  let container = null;
  if (wantContainer) {
    const branchDir = path.join(root, '.branch', name);
    container = {
      name: containerOf(name),
      image: resolvedImage,
      memory: resolvedMemory,
      mounts: [
        { source: branchDir, target: branchDir, readonly: false },
        ...selected.map((dir) => {
          const gitDir = path.join(repositoryDir(root, dir), '.git');
          return { source: gitDir, target: gitDir, readonly: false };
        }),
        {
          source: path.join(root, 'StudioFramework'),
          target: path.join(root, 'StudioFramework'),
          readonly: true,
        },
      ],
      env: { STUDIO_BOX: 'devbox' },
      hooksPath: path.join(branchDir, '.hooks'),
      ports,
    };
  }
  return { name, root, repos: workspaces, frameworkLink, container };
}

export function planEnvRm(name, root) {
  assertEnvName(name);
  if (!root) throw new Error(NO_WORKSPACE_ERROR);
  root = realpathSync(root);
  const repos = discoverRepositories(root).map((dir) => ({
    repo: dir,
    worktree: envWorktreePath(name, dir, root),
    sourceRepo: repositoryDir(root, dir),
    branch: name,
  }));
  return { name, root, repos, container: containerOf(name) };
}

export function resolveMountSource() {
  const fromEnv = process.env.WORKSPACE_HOST_DIR;
  if (fromEnv) return fromEnv;
  const source = pasWorkspaceMountSource();
  if (source) return source;
  throw new Error(
    'cannot resolve the host workspace path: set WORKSPACE_HOST_DIR or run where the pas container publishes its /workspace mount (docker inspect pas)',
  );
}

function pasWorkspaceMountSource() {
  const r = spawnSync('docker', ['inspect', '-f', '{{json .Mounts}}', 'pas'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  try {
    const mounts = JSON.parse((r.stdout || '').trim());
    if (!Array.isArray(mounts)) return null;
    const hit = mounts.find(
      (mt) => mt?.Destination === '/workspace' && typeof mt?.Source === 'string' && mt.Source.length > 0,
    );
    return hit ? hit.Source : null;
  } catch {
    return null;
  }
}

export function hostPath(p, mountSource) {
  const rel = path.relative('/workspace', p);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`the narrowed mount needs cockpit paths under /workspace (got ${p})`);
  }
  return path.join(mountSource, rel);
}

export function hookScript(name, ws) {
  return [
    '#!/bin/bash',
    `branch=${name}`,
    `ws="${ws}"`,
    'common=$(cd "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P) || common=',
    'case "$common" in "$ws"/.branch/*) exit 0 ;; "$ws"/*) ;; *) exit 0 ;; esac',
    'while read -r old new ref; do',
    '  [ -n "$ref" ] || continue',
    '  case "$ref" in refs/heads/"$branch") case "$new" in *[!0]*) ;; *) echo "refused: $ref — the branch itself cannot be deleted or renamed inside this dev container" >&2; exit 1 ;; esac ;; esac',
    '  case "$ref" in refs/heads/"$branch" | refs/heads/"$branch"-task-* | refs/stash | refs/bisect/* | refs/rewritten/*) continue ;; esac',
    '  case "$ref" in */*) ;; *) continue ;; esac',
    "  echo \"refused: $ref — inside this dev container only '$branch', '$branch'-task-* and local scratch refs (stash, bisect) may change\" >&2",
    '  exit 1',
    'done',
    'exit 0',
    '',
  ].join('\n');
}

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

function containerExists(name) {
  if (!dockerCliAvailable()) return false;
  const r = spawnSync('docker', ['inspect', '--type=container', name], { encoding: 'utf8' });
  return r.status === 0;
}

export function dockerRunArgs(container, mountSource, ports) {
  const args = ['run', '-d', '--name', container.name];
  for (const m of container.mounts) {
    args.push('-v', `${hostPath(m.source, mountSource)}:${m.target}${m.readonly ? ':ro' : ''}`);
  }
  for (const port of ports) args.push('-p', `${port}:${port}`);
  if (container.memory) args.push('--memory', container.memory);
  args.push('-e', `STUDIO_BOX=${container.env.STUDIO_BOX}`);
  args.push(
    '-e',
    'GIT_CONFIG_COUNT=1',
    '-e',
    'GIT_CONFIG_KEY_0=core.hooksPath',
    '-e',
    `GIT_CONFIG_VALUE_0=${container.hooksPath}`,
  );
  args.push(container.image, 'sleep', 'infinity');
  return args;
}

function runContainer(container, mountSource) {
  const candidates = (container.ports ?? []).map((p) => ({
    app: p.app,
    range: [...p.range],
    port: p.range[0],
  }));
  for (;;) {
    const r = spawnSync(
      'docker',
      dockerRunArgs(
        container,
        mountSource,
        candidates.map((c) => c.port),
      ),
      { encoding: 'utf8' },
    );
    if (r.status === 0) {
      return {
        containerId: (r.stdout || '').trim(),
        ports: candidates.map((c) => ({ app: c.app, port: c.port })),
      };
    }
    const err = (r.stderr || r.stdout || '').trim();
    const stalled =
      candidates.length > 0 && PORT_TAKEN_RE.test(err)
        ? (candidates.find((c) => new RegExp(`\\b${c.port}\\b`).test(err)) ?? candidates[0])
        : null;
    if (!stalled) throw new Error(`docker run failed: ${err}`);
    spawnSync('docker', ['rm', '-f', container.name], { encoding: 'utf8' });
    if (stalled.port >= stalled.range[1]) {
      throw new Error(`no free port in ${stalled.range[0]}-${stalled.range[1]} for app ${stalled.app}`);
    }
    stalled.port += 1;
  }
}

function gitVerify(sourceRepo, ref) {
  return (
    spawnSync('git', ['-C', sourceRepo, 'rev-parse', '-q', '--verify', ref], { encoding: 'utf8' }).status ===
    0
  );
}

function gitRun(args) {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  return { ok: r.status === 0, stderr: (r.stderr || '').trim(), stdout: (r.stdout || '').trim() };
}

function removeEnvDirOnRollback(root, name) {
  if (!root) return;
  try {
    const envDir = path.join(root, '.branch', name);
    if (!existsSync(envDir)) return;
    if (readdirSync(envDir).some((n) => n !== '.hooks')) return;
    rmSync(envDir, { recursive: true, force: true });
  } catch {}
}

export function executeEnvAdd(plan) {
  if (plan.container && containerExists(plan.container.name)) {
    throw new Error(
      `a container named ${plan.container.name} already exists — rm ${plan.name} first through this skill, or pick another name`,
    );
  }
  const done = [];
  let ranContainer = false;
  try {
    const mountSource = plan.container ? resolveMountSource() : null;
    for (const w of plan.repos) {
      if (gitVerify(w.sourceRepo, 'HEAD')) {
        run('git', ['-C', w.sourceRepo, 'branch', plan.name]);
        done.push({ kind: 'branch', repo: w.repo, sourceRepo: w.sourceRepo });
        run('git', ['-C', w.sourceRepo, 'worktree', 'add', w.worktree, plan.name]);
      } else {
        run('git', ['-C', w.sourceRepo, 'worktree', 'add', '--orphan', '-b', plan.name, w.worktree]);
      }
      done.push({ kind: 'worktree', repo: w.repo, path: w.worktree, sourceRepo: w.sourceRepo });
      if (w.copyNodeModules) {
        const src = path.join(w.sourceRepo, 'node_modules');
        if (existsSync(src)) {
          cpSync(src, path.join(w.worktree, 'node_modules'), { recursive: true, verbatimSymlinks: true });
          done.push({ kind: 'node_modules', repo: w.repo });
        }
      }
    }
    if (plan.frameworkLink) {
      symlinkSync(plan.frameworkLink.target, plan.frameworkLink.link);
      done.push({ kind: 'symlink', path: plan.frameworkLink.link });
    }
    if (!plan.container) {
      return {
        name: plan.name,
        repos: plan.repos.map((w) => ({ repo: w.repo, branch: w.branch, worktree: w.worktree })),
        container: null,
        ports: [],
      };
    }
    const c = plan.container;
    mkdirSync(c.hooksPath, { recursive: true });
    writeFileSync(path.join(c.hooksPath, 'reference-transaction'), hookScript(plan.name, plan.root), {
      mode: 0o755,
    });
    ranContainer = true;
    const { containerId, ports } = runContainer(c, mountSource);
    return {
      name: plan.name,
      repos: plan.repos.map((w) => ({ repo: w.repo, branch: w.branch, worktree: w.worktree })),
      container: c.name,
      image: c.image,
      containerId,
      ports,
    };
  } catch (e) {
    if (ranContainer && !NAME_CONFLICT_RE.test(String(e?.message ?? e))) {
      try {
        run('docker', ['rm', '-f', plan.container.name]);
      } catch {}
    }
    for (const step of [...done].reverse()) {
      try {
        if (step.kind === 'worktree')
          run('git', ['-C', step.sourceRepo, 'worktree', 'remove', '--force', '--force', step.path]);
        else if (step.kind === 'branch') run('git', ['-C', step.sourceRepo, 'branch', '-D', plan.name]);
        else if (step.kind === 'symlink') rmSync(step.path, { force: true });
      } catch {}
    }
    removeEnvDirOnRollback(plan.root, plan.name);
    throw new Error(`env add '${plan.name}' failed and was rolled back: ${e?.message ?? e}`);
  }
}

function removeWorktree(w, removed, notes) {
  try {
    run('git', ['-C', w.sourceRepo, 'worktree', 'remove', '--force', '--force', w.worktree]);
    removed.push(w.worktree);
  } catch (e) {
    notes.push(`worktree ${w.worktree} removal failed: ${e?.message ?? e}`);
    try {
      rmSync(w.worktree, { recursive: true, force: true });
      run('git', ['-C', w.sourceRepo, 'worktree', 'prune']);
      removed.push(`${w.worktree} (forced)`);
    } catch {}
  }
}

function isDirectoryNotSymlink(p) {
  return existsSync(p) && !lstatSync(p).isSymbolicLink();
}

export function executeEnvRm(plan) {
  const removed = [];
  const kept = [];
  const notes = [];
  try {
    run('docker', ['rm', '-f', plan.container]);
    removed.push(plan.container);
  } catch {
    notes.push(`container ${plan.container} absent`);
  }
  for (const w of plan.repos) {
    const worktreeExists = isDirectoryNotSymlink(w.worktree);
    const refExists = gitVerify(w.sourceRepo, `refs/heads/${plan.name}`);
    if (worktreeExists && refExists) {
      const before = gitRun(['-C', w.worktree, 'symbolic-ref', '-q', '--short', 'HEAD']);
      const beforeOid = gitRun(['-C', w.worktree, 'rev-parse', 'HEAD']);
      const detach = gitRun(['-C', w.worktree, 'checkout', '--detach', '-q']);
      if (!detach.ok) {
        kept.push({ repo: w.repo, branch: plan.name, worktree: w.worktree, reason: detach.stderr });
        notes.push(`${w.repo} kept: the worktree could not be detached`);
        continue;
      }
      const deleted = gitRun(['-C', w.sourceRepo, 'branch', '-d', plan.name]);
      if (!deleted.ok) {
        const back =
          before.ok && beforeOid.ok
            ? gitRun(['-C', w.worktree, 'checkout', '-q', before.stdout])
            : gitRun(['-C', w.worktree, 'checkout', '-q', '--detach', beforeOid.stdout]);
        if (!back.ok) notes.push(`${w.repo} re-attach failed: ${back.stderr}`);
        kept.push({ repo: w.repo, branch: plan.name, worktree: w.worktree, reason: deleted.stderr });
        continue;
      }
      removeWorktree(w, removed, notes);
      removed.push(`${w.repo}:${plan.name}`);
      continue;
    }
    if (worktreeExists) {
      removeWorktree(w, removed, notes);
    } else {
      notes.push(`worktree ${w.worktree} absent`);
    }
    if (refExists) {
      try {
        run('git', ['-C', w.sourceRepo, 'branch', '-d', plan.name]);
        removed.push(`${w.repo}:${plan.name}`);
      } catch (e) {
        notes.push(`${w.repo} branch -d: ${(e?.message ?? e).trim()}`);
      }
    } else {
      notes.push(`${w.repo} branch ${plan.name} has no ref (nothing to delete)`);
    }
  }
  if (kept.length > 0) {
    const who = kept.map((k) => k.repo);
    notes.push(
      who.length === 1
        ? `env dir kept: ${who[0]} keeps its branch`
        : `env dir kept: ${who.join(', ')} keep their branches`,
    );
    return { name: plan.name, removed, kept, notes };
  }
  if (plan.root) {
    const envDir = path.join(plan.root, '.branch', plan.name);
    if (existsSync(envDir)) {
      const took = readdirSync(envDir)
        .sort()
        .map((n) => (lstatSync(path.join(envDir, n)).isSymbolicLink() ? `${n} (symlink)` : n));
      for (const w of plan.repos) {
        for (const wt of worktreesUnder(w.sourceRepo, envDir)) {
          try {
            run('git', ['-C', w.sourceRepo, 'worktree', 'remove', '--force', '--force', wt]);
            removed.push(wt);
          } catch (e) {
            notes.push(`worktree ${wt} removal failed: ${(e?.message ?? e).trim()}`);
          }
        }
      }
      rmSync(envDir, { recursive: true, force: true });
      removed.push(envDir);
      if (took.length > 0) notes.push(`env dir removed with: ${took.join(', ')}`);
    }
  }
  return { name: plan.name, removed, kept, notes };
}

function worktreesUnder(sourceRepo, envDir) {
  const r = spawnSync('git', ['-C', sourceRepo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  if (r.status !== 0) return [];
  return (r.stdout || '')
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length))
    .filter((p) => {
      const rel = path.relative(envDir, p);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
}

function repositoryAbove(target, root) {
  let dir = path.dirname(target);
  for (;;) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    if (dir === root) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function listStagedRootFiles(envDir, discovered) {
  const skip = new Set(['tasks', '.hooks', '.branch-state', 'APPLY.md', ...discovered]);
  const files = [];
  const walk = (dir, rel, top) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      const childRel = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isSymbolicLink()) {
        files.push({ staged: childRel, source: child, symlink: true });
        continue;
      }
      if (top && skip.has(entry.name)) continue;
      if (existsSync(path.join(child, '.git'))) continue;
      if (entry.isDirectory()) walk(child, childRel, false);
      else if (entry.isFile()) files.push({ staged: childRel, source: child, symlink: false });
    }
  };
  walk(envDir, '', true);
  return files;
}

export function planEnvApply(name, root) {
  assertEnvName(name);
  if (!root) throw new Error(NO_WORKSPACE_ERROR);
  const physical = realpathSync(root);
  const envDir = path.join(physical, '.branch', name);
  if (!existsSync(envDir)) throw new Error(`no environment directory ${envDir}`);
  return { name, root: physical, envDir };
}

export function executeEnvApply(plan, { dryRun = false } = {}) {
  const staged = listStagedRootFiles(plan.envDir, discoverRepositories(plan.root));
  if (staged.length === 0) {
    return { name: plan.name, envDir: plan.envDir, lines: [`nothing staged under ${plan.envDir}`] };
  }
  const ops = staged.map((f) => {
    if (f.symlink) return { skip: `skipped (symlink) ${f.staged} → ${readlinkSync(f.source)}` };
    const target = path.join(plan.root, f.staged);
    const repoDir = repositoryAbove(target, plan.root);
    if (repoDir) {
      throw new Error(
        `${f.staged} → ${target} is inside the repository ${repoDir} — root files only; repositories merge`,
      );
    }
    return { staged: f.staged, source: f.source, target };
  });
  const lines = [];
  for (const op of ops) {
    if (op.skip) {
      lines.push(op.skip);
      continue;
    }
    let suffix = '(new)';
    if (existsSync(op.target)) {
      suffix = readFileSync(op.target).equals(readFileSync(op.source))
        ? '(exists, identical)'
        : '(exists, differs)';
    }
    if (dryRun) {
      lines.push(`${op.staged} → ${op.target} ${suffix} (dry run)`);
    } else {
      mkdirSync(path.dirname(op.target), { recursive: true });
      cpSync(op.source, op.target);
      lines.push(`${op.staged} → ${op.target} ${suffix}`);
    }
  }
  return { name: plan.name, envDir: plan.envDir, lines };
}

export function publishedPortsOf(raw, configuredRanges = []) {
  let map;
  try {
    map = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return [];
  }
  if (!map || typeof map !== 'object') return [];
  const published = new Set();
  for (const bindings of Object.values(map)) {
    if (!Array.isArray(bindings)) continue;
    for (const b of bindings) {
      const port = Number.parseInt(b?.HostPort, 10);
      if (Number.isFinite(port)) published.add(port);
    }
  }
  const ports = [];
  const seen = new Set();
  for (const port of published) {
    for (const { app, range } of configuredRanges) {
      if (port >= range[0] && port <= range[1] && !seen.has(`${app}:${port}`)) {
        seen.add(`${app}:${port}`);
        ports.push({ app, port });
      }
    }
  }
  return ports.sort((a, b) => a.port - b.port);
}

let settingsWarnings = [];

export function takeSettingsWarnings() {
  const warnings = settingsWarnings;
  settingsWarnings = [];
  return warnings;
}

function configuredPortRanges(root, discovered) {
  const ranges = [];
  for (const dir of discovered) {
    let ports;
    try {
      ports = readRepoSettings(repositoryDir(root, dir))?.ports;
    } catch (e) {
      settingsWarnings.push(`${dir}: ${e?.message ?? e}`);
      continue;
    }
    for (const [app, range] of Object.entries(ports ?? {})) {
      ranges.push({ app, range: [range[0], range[1]] });
    }
  }
  return ranges;
}

function containerPorts(name, configuredRanges) {
  try {
    const r = spawnSync('docker', ['inspect', '-f', '{{json .NetworkSettings.Ports}}', containerOf(name)], {
      encoding: 'utf8',
    });
    if (r.status !== 0) return [];
    return publishedPortsOf(r.stdout, configuredRanges);
  } catch {
    return [];
  }
}

export function envList(root) {
  if (!root) return [];
  root = realpathSync(root);
  const discovered = discoverRepositories(root);
  const configuredRanges = configuredPortRanges(root, discovered);
  const branchRoot = path.join(root, '.branch');
  let names = [];
  try {
    names = readdirSync(branchRoot, { withFileTypes: true })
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
    const repos = discovered
      .map((dir) => {
        const worktree = envWorktreePath(name, dir, root);
        return { repo: dir, worktree, exists: isDirectoryNotSymlink(worktree) };
      })
      .filter((w) => w.exists);
    return {
      name,
      container: containerOf(name),
      containerState,
      ports: containerPorts(name, configuredRanges),
      repos,
    };
  });
}

function parseArgs(argv) {
  const args = {
    command: null,
    name: null,
    repos: [],
    sandbox: undefined,
    memory: undefined,
    image: undefined,
    publish: undefined,
    workspace: undefined,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (flag) => {
      i += 1;
      if (i >= argv.length) throw new Error(`${flag} requires a value`);
      return argv[i];
    };
    if (a === 'add' || a === 'rm' || a === 'ls' || a === 'apply') {
      if (args.command) throw new Error(`unexpected second command '${a}'`);
      args.command = a;
    } else if (a === '--repo' || a.startsWith('--repo=')) {
      const v = a === '--repo' ? value('--repo') : a.slice('--repo='.length);
      if (v.trim().startsWith('[')) {
        args.repos.push(v.trim());
      } else {
        for (const part of v.split(',')) {
          if (part.trim()) args.repos.push(part.trim());
        }
      }
    } else if (a === '--sandbox') {
      args.sandbox = true;
    } else if (a === '--no-sandbox') {
      args.sandbox = false;
    } else if (a === '--memory') {
      args.memory = value('--memory');
    } else if (a.startsWith('--memory=')) {
      args.memory = a.slice('--memory='.length);
    } else if (a === '--image') {
      args.image = value('--image');
    } else if (a.startsWith('--image=')) {
      args.image = a.slice('--image='.length);
    } else if (a === '--publish') {
      args.publish = true;
    } else if (a === '--no-publish') {
      args.publish = false;
    } else if (a === '--dry-run') {
      args.dryRun = true;
    } else if (a === '--workspace') {
      args.workspace = value('--workspace');
    } else if (a.startsWith('--workspace=')) {
      args.workspace = a.slice('--workspace='.length);
    } else if (a === '--help' || a === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else if (!a.startsWith('--') && args.command && args.name === null) {
      args.name = a;
    } else {
      throw new Error(`unknown argument '${a}'`);
    }
  }
  return args;
}

function refuseRmFromInsideBox(name, root) {
  if (process.env.STUDIO_BOX !== 'devbox') return;
  const rel = path.relative(path.join(root, '.branch', name), process.cwd());
  const ownBox = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  throw new Error(
    ownBox
      ? `rm '${name}' refused: this shell runs inside ${name}'s own dev container — rm needs the docker socket on the host; run it from the host shell`
      : `rm '${name}' refused: this shell runs inside a dev container — rm needs the docker socket on the host; run it from the host shell`,
  );
}

function runCli(argv) {
  const args = parseArgs(argv);
  if (!args.command) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  try {
    if (args.command === 'add') {
      if (!args.name) throw new Error('add requires a name');
      const root = resolveWorkspaceRoot(args.workspace);
      const plan = planEnvAdd({
        name: args.name,
        repo: args.repos.length > 0 ? args.repos : 'pair',
        sandbox: args.sandbox,
        memory: args.memory,
        image: args.image,
        publish: args.publish ?? true,
        root,
      });
      console.log(JSON.stringify(executeEnvAdd(plan), null, 2));
      return;
    }
    if (args.command === 'rm') {
      if (!args.name) throw new Error('rm requires a name');
      const root = resolveWorkspaceRoot(args.workspace);
      refuseRmFromInsideBox(args.name, root);
      console.log(JSON.stringify(executeEnvRm(planEnvRm(args.name, root)), null, 2));
      return;
    }
    if (args.command === 'apply') {
      if (!args.name) throw new Error('apply requires a name');
      const root = resolveWorkspaceRoot(args.workspace);
      const dryRun = args.dryRun === true;
      if (!dryRun && process.env.STUDIO_BOX === 'devbox') {
        throw new Error(
          'apply runs from a host shell — the live root is not mounted in the dev container; --dry-run works here',
        );
      }
      const result = executeEnvApply(planEnvApply(args.name, root), { dryRun });
      for (const line of result.lines) console.log(line);
      return;
    }
    const root = resolveWorkspaceRoot(args.workspace);
    const text = JSON.stringify(envList(root), null, 2);
    const warnings = takeSettingsWarnings().map((w) => `warning: ${w}`);
    console.log([text, ...warnings].join('\n'));
  } catch (e) {
    console.error(`env ${args.command} failed: ${e?.message ?? e}`);
    process.exitCode = 1;
  }
}

function productSettings() {
  try {
    return JSON.parse(readFileSync(path.join(PRODUCT_ROOT, '.pas', 'env-tool.json'), 'utf8'));
  } catch {
    return {};
  }
}

function writeDockerStub(root, name, reply, logPath) {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  let body = '';
  let status = 1;
  if (logPath) body += `printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\n`;
  if (reply !== undefined) {
    writeFileSync(path.join(dir, 'reply.json'), reply);
    body += `cat ${path.join(dir, 'reply.json')}\n`;
    status = 0;
  }
  writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\n${body}exit ${status}\n`, { mode: 0o755 });
}

function writeRecordingDockerStub(root, name, logPath, arms) {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  const body = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}`,
    'case "$1" in',
    ...arms,
    '  *) exit 0 ;;',
    'esac',
  ].join('\n');
  writeFileSync(path.join(dir, 'docker'), `${body}\n`, { mode: 0o755 });
}

function fixtureGit(args, cwd) {
  return spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function tmpDir(prefix) {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeReporter() {
  const t = { pass: 0, fail: 0 };
  t.report = (label, ok, detail = '') => {
    if (ok) t.pass++;
    else t.fail++;
    console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  };
  return t;
}

async function selfTest() {
  const t = makeReporter();
  const { report } = t;

  console.log('env-management: repository discovery');
  const fixtureRoot = tmpDir('env-mgmt-ws-');
  process.on('exit', () => {
    try {
      rmSync(fixtureRoot, { recursive: true, force: true });
    } catch {}
  });
  const fixtureRepo = (dir, gitFile = false) => {
    mkdirSync(path.join(fixtureRoot, dir), { recursive: true });
    if (gitFile) writeFileSync(path.join(fixtureRoot, dir, '.git'), '');
    else mkdirSync(path.join(fixtureRoot, dir, '.git'), { recursive: true });
  };
  const fixtureSettings = (dir, content) => {
    mkdirSync(path.join(fixtureRoot, dir, '.pas'), { recursive: true });
    writeFileSync(path.join(fixtureRoot, dir, '.pas', 'env-tool.json'), content);
  };
  mkdirSync(path.join(fixtureRoot, '.branch'), { recursive: true });
  mkdirSync(path.join(fixtureRoot, 'c'));
  fixtureRepo('pi-agent-studio');
  fixtureSettings(
    'pi-agent-studio',
    JSON.stringify({
      sandbox: { image: 'sf-pas-dev:latest', memory: '8g' },
      nodeModules: true,
      ports: { pas: [17002, 17009] },
    }),
  );
  fixtureRepo('StudioFramework', true);
  fixtureRepo('quant-studio');
  fixtureSettings(
    'quant-studio',
    JSON.stringify({ sandbox: { image: 'sf-pas-dev:latest', memory: '8g' }, ports: { qs: [17012, 17019] } }),
  );
  fixtureRepo('a');
  fixtureSettings(
    'a',
    JSON.stringify({
      sandbox: { image: 'img-a:1', memory: '3g' },
      nodeModules: true,
      ports: { alpha: [18000, 18009] },
    }),
  );
  fixtureRepo('b', true);
  fixtureRepo('d');
  fixtureSettings('d', JSON.stringify({ ports: { alpha: [19000, 19009] } }));
  fixtureRepo('e');
  mkdirSync(path.join(fixtureRoot, 'e', '.pas'), { recursive: true });
  writeFileSync(path.join(fixtureRoot, 'e', '.pas', 'env-tool.json'), '{"sandbox": {');
  fixtureRepo('.archive');
  fixtureRepo('references/enhancement-proposals');
  fixtureSettings('references/enhancement-proposals', JSON.stringify({ ports: { wep: [20000, 20009] } }));
  mkdirSync(path.join(fixtureRoot, 'references', 'notes'), { recursive: true });
  fixtureRepo('references/.archive');
  const discovered = discoverRepositories(fixtureRoot);
  report(
    'discovery finds the direct, non-hidden subdirectories holding .git (dir or file) plus the nested ones under references/, sorted by name',
    JSON.stringify(discovered) ===
      JSON.stringify([
        'StudioFramework',
        'a',
        'b',
        'd',
        'e',
        'enhancement-proposals',
        'pi-agent-studio',
        'quant-studio',
      ]),
    JSON.stringify(discovered),
  );
  report(
    'a git-less directory and a hidden one under references/ are not repositories',
    !discovered.includes('notes') && !discovered.includes('.archive'),
    JSON.stringify(discovered),
  );
  let nestedUnknownError = '';
  try {
    planEnvAdd({ name: 'unit-x', repo: 'zzz', root: fixtureRoot });
  } catch (e) {
    nestedUnknownError = String(e);
  }
  report(
    'the unknown-repo error lists the nested repository among the discovered ones',
    nestedUnknownError.includes("unknown repo 'zzz'") && nestedUnknownError.includes('enhancement-proposals'),
    nestedUnknownError.split('\n')[0],
  );
  let unknownError = '';
  try {
    planEnvAdd({ name: 'unit-x', repo: 'c', root: fixtureRoot });
  } catch (e) {
    unknownError = String(e);
  }
  report(
    "repo 'c' without .git is unknown — the error lists the discovered repositories",
    unknownError.includes("unknown repo 'c'") && unknownError.includes('a, b'),
    unknownError.split('\n')[0],
  );

  console.log('env-management: plan shapes');
  const wepPlan = planEnvAdd({ name: 'unit-x', repo: ['pair', 'wep'], root: fixtureRoot });
  report(
    "repo ['pair', 'wep'] plans the pair workspaces and the nested WEP repository under references/",
    JSON.stringify(wepPlan.repos.map((w) => w.repo)) ===
      JSON.stringify(['pi-agent-studio', 'StudioFramework', 'enhancement-proposals']) &&
      wepPlan.repos.find((w) => w.repo === 'enhancement-proposals')?.sourceRepo ===
        path.join(fixtureRoot, 'references', 'enhancement-proposals') &&
      wepPlan.repos.find((w) => w.repo === 'enhancement-proposals')?.worktree ===
        path.join(fixtureRoot, '.branch', 'unit-x', 'enhancement-proposals'),
    JSON.stringify(wepPlan.repos),
  );
  report(
    'the nested repository .pas/env-tool.json port range reaches the plan',
    JSON.stringify(wepPlan.container.ports.find((p) => p.app === 'wep')) ===
      JSON.stringify({ app: 'wep', range: [20000, 20009] }),
    JSON.stringify(wepPlan.container.ports),
  );
  {
    let preMovePlan = null;
    try {
      renameSync(
        path.join(fixtureRoot, 'references', 'enhancement-proposals'),
        path.join(fixtureRoot, 'wep'),
      );
      preMovePlan = planEnvAdd({ name: 'unit-x', repo: 'wep', root: fixtureRoot });
    } finally {
      renameSync(
        path.join(fixtureRoot, 'wep'),
        path.join(fixtureRoot, 'references', 'enhancement-proposals'),
      );
    }
    report(
      'before the host move a top-level wep directory is a discovered name and wins over the alias',
      Boolean(preMovePlan) &&
        preMovePlan.repos.length === 1 &&
        preMovePlan.repos[0].sourceRepo === path.join(fixtureRoot, 'wep') &&
        preMovePlan.repos[0].worktree === path.join(fixtureRoot, '.branch', 'unit-x', 'wep'),
      JSON.stringify(preMovePlan?.repos),
    );
  }
  const plan = planEnvAdd({
    name: 'unit-x',
    repo: 'pair',
    memory: '4g',
    image: 'img:tag',
    root: fixtureRoot,
  });
  report(
    'pair plan: two worktrees under .branch/unit-x with matching branches',
    plan.repos.length === 2 &&
      plan.repos.every(
        (w) => w.branch === 'unit-x' && w.worktree.startsWith(path.join(fixtureRoot, '.branch', 'unit-x')),
      ),
    JSON.stringify(plan.repos.map((w) => w.repo)),
  );
  report(
    'pas worktree flagged for the node_modules copy; sf not',
    plan.repos.find((w) => w.repo === 'pi-agent-studio').copyNodeModules === true &&
      plan.repos.find((w) => w.repo === 'StudioFramework').copyNodeModules !== true,
  );
  const pasLinkPlan = planEnvAdd({ name: 'unit-x', repo: 'pas', root: fixtureRoot });
  report(
    'a pas-only plan links the UI framework beside the worktree: .branch/unit-x/StudioFramework → <root>/StudioFramework, the physical root',
    pasLinkPlan.repos.length === 1 &&
      JSON.stringify(pasLinkPlan.frameworkLink) ===
        JSON.stringify({
          link: path.join(fixtureRoot, '.branch', 'unit-x', 'StudioFramework'),
          target: path.join(fixtureRoot, 'StudioFramework'),
        }),
    JSON.stringify(pasLinkPlan.frameworkLink),
  );
  report(
    'a pair plan — and an sf plan — carries no framework link: the framework worktree already stands there',
    plan.frameworkLink === null &&
      planEnvAdd({ name: 'unit-x', repo: 'sf', root: fixtureRoot }).frameworkLink === null,
  );
  report(
    'container: sf-dev-unit-x, image + memory + the narrowed mounts + STUDIO_BOX=devbox',
    plan.container.name === 'sf-dev-unit-x' &&
      plan.container.image === 'img:tag' &&
      plan.container.memory === '4g' &&
      Array.isArray(plan.container.mounts) &&
      plan.container.mounts[0]?.source === path.join(fixtureRoot, '.branch', 'unit-x') &&
      plan.container.env.STUDIO_BOX === 'devbox',
    JSON.stringify(plan.container),
  );
  let threw = false;
  try {
    planEnvAdd({ name: 'bad name!', repo: 'pair', root: fixtureRoot });
  } catch {
    threw = true;
  }
  report('invalid env name rejected', threw);
  threw = false;
  try {
    planEnvAdd({ name: 'ok', repo: 'nope', root: fixtureRoot });
  } catch (e) {
    threw = String(e).includes('unknown repo');
  }
  report('unknown repo rejected with the option list', threw);

  console.log('env-management: repo argument schema (CLI)');
  for (const form of ['["pair", "wep"]', ['["pair", "wep"]']]) {
    let jsonTextError = '';
    try {
      planEnvAdd({ name: 'unit-x', repo: form, root: fixtureRoot });
    } catch (e) {
      jsonTextError = e.message;
    }
    report(
      "a repo list arriving as its JSON text fails loud naming the encoding, never 'unknown repo'",
      jsonTextError.includes('JSON text') &&
        jsonTextError.includes('["pair", "wep"]') &&
        !jsonTextError.startsWith('unknown repo'),
      jsonTextError.split('\n')[0],
    );
  }
  threw = false;
  try {
    planEnvAdd({ name: 'unit-x', repo: ['pair', 'nope'], root: fixtureRoot });
  } catch (e) {
    threw = e.message.includes("unknown repo 'nope'");
  }
  report('plain unknown names among valid ones are still rejected as unknown repo', threw);
  const cliFixture = tmpDir('env-mgmt-cli-');
  const hostChildEnv = { ...process.env };
  delete hostChildEnv.STUDIO_BOX;
  try {
    mkdirSync(path.join(cliFixture, '.branch'), { recursive: true });
    mkdirSync(path.join(cliFixture, 'references'), { recursive: true });
    for (const dir of ['pi-agent-studio', 'StudioFramework', 'references/enhancement-proposals']) {
      mkdirSync(path.join(cliFixture, dir), { recursive: true });
      fixtureGit(['init', '-q'], path.join(cliFixture, dir));
      fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], path.join(cliFixture, dir));
    }
    const cliName = `cli-${Date.now()}`;
    const commaRun = spawnSync(
      process.execPath,
      [SELF, 'add', cliName, '--repo', 'pair,wep', '--no-sandbox', '--workspace', cliFixture],
      { encoding: 'utf8' },
    );
    let commaRepos = [];
    try {
      commaRepos = JSON.parse(commaRun.stdout).repos.map((w) => w.repo);
    } catch {}
    report(
      'the CLI accepts --repo as a comma-separated value and prints the add result as the tool JSON',
      commaRun.status === 0 &&
        JSON.stringify(commaRepos) ===
          JSON.stringify(['pi-agent-studio', 'StudioFramework', 'enhancement-proposals']) &&
        existsSync(path.join(cliFixture, '.branch', cliName, 'pi-agent-studio')),
      `${commaRun.status} ${commaRun.stderr.split('\n')[0]}`,
    );
    const repeatName = `cli-${Date.now()}-r`;
    const repeatRun = spawnSync(
      process.execPath,
      [SELF, 'add', repeatName, '--repo', 'pair', '--repo', 'wep', '--no-sandbox', '--workspace', cliFixture],
      { encoding: 'utf8' },
    );
    let repeatRepos = [];
    try {
      repeatRepos = JSON.parse(repeatRun.stdout).repos.map((w) => w.repo);
    } catch {}
    report(
      'the CLI accepts repeated --repo flags with the same selection',
      repeatRun.status === 0 && JSON.stringify(repeatRepos) === JSON.stringify(commaRepos),
      `${repeatRun.status} ${repeatRun.stderr.split('\n')[0]}`,
    );
    const jsonTextRun = spawnSync(
      process.execPath,
      [SELF, 'add', 'x', '--repo', '["pair", "wep"]', '--no-sandbox', '--workspace', cliFixture],
      { encoding: 'utf8' },
    );
    report(
      "the CLI surfaces the JSON-text repo error with exit 1 and 'env add failed:' on stderr",
      jsonTextRun.status === 1 &&
        jsonTextRun.stderr.includes('env add failed:') &&
        jsonTextRun.stderr.includes('JSON text'),
      jsonTextRun.stderr.split('\n')[0],
    );
    const unknownRun = spawnSync(
      process.execPath,
      [SELF, 'add', 'x', '--repo', 'nope', '--no-sandbox', '--workspace', cliFixture],
      { encoding: 'utf8' },
    );
    report(
      'the CLI surfaces the unknown-repo error with exit 1 listing the discovered repositories',
      unknownRun.status === 1 &&
        unknownRun.stderr.includes("unknown repo 'nope'") &&
        unknownRun.stderr.includes('enhancement-proposals'),
      unknownRun.stderr.split('\n')[0],
    );
    const lsRun = spawnSync(process.execPath, [SELF, 'ls', '--workspace', cliFixture], {
      encoding: 'utf8',
    });
    let listedNames = [];
    try {
      listedNames = JSON.parse(lsRun.stdout).map((e) => e.name);
    } catch {}
    report(
      'the CLI ls prints the env list as JSON with the created environments',
      lsRun.status === 0 &&
        listedNames.includes(cliName) &&
        listedNames.includes(repeatName) &&
        JSON.parse(lsRun.stdout).every((e) => typeof e.container === 'string' && Array.isArray(e.repos)),
      `${lsRun.status} ${JSON.stringify(listedNames)}`,
    );
    const rmRun = spawnSync(process.execPath, [SELF, 'rm', cliName, '--workspace', cliFixture], {
      encoding: 'utf8',
      env: hostChildEnv,
    });
    let rmRemoved = [];
    try {
      rmRemoved = JSON.parse(rmRun.stdout).removed;
    } catch {}
    report(
      'the CLI rm prints the removal result as the tool JSON and clears the env dir',
      rmRun.status === 0 &&
        rmRemoved.includes(path.join(cliFixture, '.branch', cliName, 'pi-agent-studio')) &&
        rmRemoved.includes(`pi-agent-studio:${cliName}`) &&
        !existsSync(path.join(cliFixture, '.branch', cliName)),
      `${rmRun.status} ${rmRun.stderr.split('\n')[0]}`,
    );
    const rmNameCleanup = spawnSync(process.execPath, [SELF, 'rm', repeatName, '--workspace', cliFixture], {
      encoding: 'utf8',
      env: hostChildEnv,
    });
    report(
      'the CLI rm removes the second environment too',
      rmNameCleanup.status === 0 && !existsSync(path.join(cliFixture, '.branch', repeatName)),
      `${rmNameCleanup.status} ${rmNameCleanup.stderr.split('\n')[0]}`,
    );
    const boxOwnName = `cli-${Date.now()}-own`;
    const boxOtherName = `cli-${Date.now()}-other`;
    for (const n of [boxOwnName, boxOtherName]) {
      spawnSync(
        process.execPath,
        [SELF, 'add', n, '--repo', 'pair', '--no-sandbox', '--workspace', cliFixture],
        { encoding: 'utf8' },
      );
    }
    const ownWorktree = path.join(cliFixture, '.branch', boxOwnName, 'pi-agent-studio');
    const boxChildEnv = { ...process.env, STUDIO_BOX: 'devbox' };
    const ownBoxRm = spawnSync(process.execPath, [SELF, 'rm', boxOwnName, '--workspace', cliFixture], {
      encoding: 'utf8',
      env: boxChildEnv,
      cwd: ownWorktree,
    });
    report(
      'the CLI rm inside its own dev container refuses naming it and touches nothing',
      ownBoxRm.status === 1 &&
        ownBoxRm.stderr.includes(
          `env rm failed: rm '${boxOwnName}' refused: this shell runs inside ${boxOwnName}'s own dev container — rm needs the docker socket on the host; run it from the host shell`,
        ) &&
        existsSync(path.join(cliFixture, '.branch', boxOwnName)) &&
        existsSync(ownWorktree),
      `${ownBoxRm.status} ${(ownBoxRm.stderr ?? '').split('\n')[0]}`,
    );
    const otherBoxRm = spawnSync(process.execPath, [SELF, 'rm', boxOtherName, '--workspace', cliFixture], {
      encoding: 'utf8',
      env: boxChildEnv,
      cwd: ownWorktree,
    });
    report(
      "the CLI rm inside another env's box refuses generically and touches nothing",
      otherBoxRm.status === 1 &&
        otherBoxRm.stderr.includes(
          `env rm failed: rm '${boxOtherName}' refused: this shell runs inside a dev container — rm needs the docker socket on the host; run it from the host shell`,
        ) &&
        existsSync(path.join(cliFixture, '.branch', boxOtherName)) &&
        existsSync(path.join(cliFixture, '.branch', boxOtherName, 'pi-agent-studio')),
      `${otherBoxRm.status} ${(otherBoxRm.stderr ?? '').split('\n')[0]}`,
    );
    const boxCleanupOwn = spawnSync(process.execPath, [SELF, 'rm', boxOwnName, '--workspace', cliFixture], {
      encoding: 'utf8',
      env: hostChildEnv,
    });
    const boxCleanupOther = spawnSync(
      process.execPath,
      [SELF, 'rm', boxOtherName, '--workspace', cliFixture],
      { encoding: 'utf8', env: hostChildEnv },
    );
    report(
      'the CLI rm with STUDIO_BOX dropped from the child env removes the env (the host path)',
      boxCleanupOwn.status === 0 &&
        boxCleanupOther.status === 0 &&
        !existsSync(path.join(cliFixture, '.branch', boxOwnName)) &&
        !existsSync(path.join(cliFixture, '.branch', boxOtherName)),
      `${boxCleanupOwn.status}/${boxCleanupOther.status} ${(boxCleanupOwn.stderr ?? '').split('\n')[0]}`,
    );
  } finally {
    rmSync(cliFixture, { recursive: true, force: true });
  }

  console.log('env-management: apply staged root files through the CLI');
  const applyFixture = tmpDir('env-mgmt-apply-');
  try {
    const applyName = `apply-${Date.now()}`;
    const refuseName = `apply-refuse-${Date.now()}`;
    const emptyName = `apply-empty-${Date.now()}`;
    mkdirSync(path.join(applyFixture, 'pi-agent-studio', '.git'), { recursive: true });
    mkdirSync(path.join(applyFixture, 'StudioFramework', '.git'), { recursive: true });
    mkdirSync(path.join(applyFixture, '.branch'), { recursive: true });
    mkdirSync(path.join(applyFixture, 'references', 'enhancement-proposals', '.git'), { recursive: true });
    const applyEnvDir = path.join(applyFixture, '.branch', applyName);
    for (const d of ['references/agents', '.branch-state', 'tasks', '.hooks', 'pi-agent-studio']) {
      mkdirSync(path.join(applyEnvDir, d), { recursive: true });
    }
    writeFileSync(path.join(applyEnvDir, 'AGENTS.md'), 'staged agents\n');
    writeFileSync(path.join(applyEnvDir, 'APPLY.md'), 'apply list\n');
    writeFileSync(path.join(applyEnvDir, '.branch-state', 'ledger.md'), 'ledger\n');
    writeFileSync(path.join(applyEnvDir, 'tasks', 'plan.md'), 'plan\n');
    writeFileSync(path.join(applyEnvDir, '.hooks', 'reference-transaction'), 'hook\n');
    writeFileSync(path.join(applyEnvDir, 'pi-agent-studio', 'README.md'), 'worktree\n');
    mkdirSync(path.join(applyEnvDir, 'review-1', 'node_modules'), { recursive: true });
    writeFileSync(
      path.join(applyEnvDir, 'review-1', '.git'),
      'gitdir: ../pi-agent-studio/.git/worktrees/review-1\n',
    );
    writeFileSync(path.join(applyEnvDir, 'review-1', 'README.md'), 'review worktree\n');
    writeFileSync(path.join(applyEnvDir, 'review-1', 'node_modules', 'x.js'), '');
    mkdirSync(path.join(applyEnvDir, 'references', 'nested-wt'), { recursive: true });
    writeFileSync(path.join(applyEnvDir, 'references', 'nested-wt', '.git'), 'gitdir: ../../x\n');
    writeFileSync(path.join(applyEnvDir, 'references', 'nested-wt', 'README.md'), 'nested worktree\n');
    writeFileSync(
      path.join(applyEnvDir, 'references', 'agents', 'git-and-root-files.md'),
      'staged reference\n',
    );
    const refuseEnvDir = path.join(applyFixture, '.branch', refuseName);
    mkdirSync(path.join(refuseEnvDir, 'references', 'enhancement-proposals'), { recursive: true });
    writeFileSync(path.join(refuseEnvDir, 'references', 'enhancement-proposals', 'x.md'), 'wep change\n');
    mkdirSync(path.join(applyFixture, '.branch', emptyName), { recursive: true });
    writeFileSync(path.join(applyFixture, 'AGENTS.md'), 'live agents\n');
    symlinkSync(path.join(applyFixture, 'StudioFramework'), path.join(applyEnvDir, 'StudioFramework'));
    mkdirSync(path.join(applyFixture, 'notes-target'), { recursive: true });
    writeFileSync(path.join(applyFixture, 'notes-target', 'x.md'), 'x\n');
    symlinkSync(path.join(applyFixture, 'notes-target'), path.join(applyEnvDir, 'notes'));
    const skipLines = [
      `skipped (symlink) StudioFramework → ${path.join(applyFixture, 'StudioFramework')}`,
      `skipped (symlink) notes → ${path.join(applyFixture, 'notes-target')}`,
    ];
    const applyBoxEnv = { ...process.env, STUDIO_BOX: 'devbox' };
    const dryRunApply = spawnSync(
      process.execPath,
      [SELF, 'apply', applyName, '--dry-run', '--workspace', applyFixture],
      { encoding: 'utf8', env: applyBoxEnv },
    );
    const dryLines = dryRunApply.stdout.trim().split('\n');
    report(
      'apply --dry-run prints the staged mirror lines with (dry run) and creates nothing',
      dryRunApply.status === 0 &&
        dryLines.some(
          (l) => l === `AGENTS.md → ${path.join(applyFixture, 'AGENTS.md')} (exists, differs) (dry run)`,
        ) &&
        dryLines.some(
          (l) =>
            l ===
            `references/agents/git-and-root-files.md → ${path.join(applyFixture, 'references', 'agents', 'git-and-root-files.md')} (new) (dry run)`,
        ) &&
        readFileSync(path.join(applyFixture, 'AGENTS.md'), 'utf8') === 'live agents\n' &&
        !existsSync(path.join(applyFixture, 'references', 'agents')),
      `${dryRunApply.status} ${JSON.stringify(dryLines)}`,
    );
    report(
      'apply --dry-run skips a symlink at the branch root with one line naming its target — the framework link add makes, and any other — and plants nothing',
      dryRunApply.status === 0 &&
        skipLines.every((l) => dryLines.includes(l)) &&
        !existsSync(path.join(applyFixture, 'notes')) &&
        lstatSync(path.join(applyFixture, 'StudioFramework')).isDirectory(),
      JSON.stringify(dryLines),
    );
    report(
      'apply stages neither tasks/, .branch-state/, APPLY.md, .hooks/ nor repository worktree entries',
      dryLines.every(
        (l) =>
          !l.includes('tasks/plan.md') &&
          !l.includes('.branch-state') &&
          !l.includes('APPLY.md') &&
          !l.includes('.hooks') &&
          !l.includes('pi-agent-studio/'),
      ) &&
        !existsSync(path.join(applyFixture, 'tasks', 'plan.md')) &&
        !existsSync(path.join(applyFixture, '.branch-state', 'ledger.md')) &&
        !existsSync(path.join(applyFixture, '.hooks', 'reference-transaction')) &&
        !existsSync(path.join(applyFixture, 'pi-agent-studio', 'README.md')),
      JSON.stringify(dryLines),
    );
    report(
      'a review or task worktree at the branch root or under a staged directory (a .git file, not a discovered repository name) is never staged',
      dryLines.every((l) => !l.startsWith('review-1/') && !l.includes('nested-wt')),
      JSON.stringify(dryLines.filter((l) => l.includes('review-1') || l.includes('nested-wt'))),
    );
    const realApply = spawnSync(process.execPath, [SELF, 'apply', applyName, '--workspace', applyFixture], {
      encoding: 'utf8',
      env: hostChildEnv,
    });
    const realLines = realApply.stdout.trim().split('\n');
    const firstApplyOk =
      realApply.status === 0 &&
      realLines.some((l) => l === `AGENTS.md → ${path.join(applyFixture, 'AGENTS.md')} (exists, differs)`) &&
      realLines.some(
        (l) =>
          l ===
          `references/agents/git-and-root-files.md → ${path.join(applyFixture, 'references', 'agents', 'git-and-root-files.md')} (new)`,
      ) &&
      readFileSync(path.join(applyFixture, 'AGENTS.md'), 'utf8') === 'staged agents\n' &&
      readFileSync(path.join(applyFixture, 'references', 'agents', 'git-and-root-files.md'), 'utf8') ===
        'staged reference\n' &&
      !existsSync(path.join(applyFixture, 'review-1')) &&
      !existsSync(path.join(applyFixture, 'references', 'nested-wt'));
    const secondApply = spawnSync(process.execPath, [SELF, 'apply', applyName, '--workspace', applyFixture], {
      encoding: 'utf8',
      env: hostChildEnv,
    });
    const secondLines = secondApply.stdout.trim().split('\n');
    const copiedLines = (lines) => lines.filter((l) => !l.startsWith('skipped (symlink)'));
    report(
      'apply copies staged root files to the mirror targets (differs → identical on the second run) and prints the same symlink skip lines',
      firstApplyOk &&
        secondApply.status === 0 &&
        copiedLines(secondLines).length === 2 &&
        copiedLines(secondLines).every((l) => l.endsWith('(exists, identical)')) &&
        skipLines.every((l) => realLines.includes(l)) &&
        skipLines.every((l) => secondLines.includes(l)) &&
        !existsSync(path.join(applyFixture, 'notes')) &&
        lstatSync(path.join(applyFixture, 'StudioFramework')).isDirectory(),
      `${realApply.status} ${JSON.stringify(realLines)} | ${JSON.stringify(secondLines)}`,
    );
    const refuseApply = spawnSync(
      process.execPath,
      [SELF, 'apply', refuseName, '--workspace', applyFixture],
      { encoding: 'utf8', env: hostChildEnv },
    );
    report(
      'apply refuses a staged file whose target sits inside a repository and copies nothing',
      refuseApply.status === 1 &&
        refuseApply.stderr.includes(
          `env apply failed: references/enhancement-proposals/x.md → ${path.join(applyFixture, 'references', 'enhancement-proposals', 'x.md')} is inside the repository ${path.join(applyFixture, 'references', 'enhancement-proposals')} — root files only; repositories merge`,
        ) &&
        !existsSync(path.join(applyFixture, 'references', 'enhancement-proposals', 'x.md')),
      `${refuseApply.status} ${refuseApply.stderr.split('\n')[0]}`,
    );
    const boxApply = spawnSync(process.execPath, [SELF, 'apply', applyName, '--workspace', applyFixture], {
      encoding: 'utf8',
      env: applyBoxEnv,
    });
    report(
      'apply refuses the real copy inside a dev container while --dry-run still works',
      boxApply.status === 1 &&
        boxApply.stderr.includes(
          'env apply failed: apply runs from a host shell — the live root is not mounted in the dev container; --dry-run works here',
        ) &&
        readFileSync(path.join(applyFixture, 'AGENTS.md'), 'utf8') === 'staged agents\n',
      `${boxApply.status} ${boxApply.stderr.split('\n')[0]}`,
    );
    const emptyApply = spawnSync(process.execPath, [SELF, 'apply', emptyName, '--workspace', applyFixture], {
      encoding: 'utf8',
      env: hostChildEnv,
    });
    report(
      'apply with nothing staged prints nothing staged and exits 0',
      emptyApply.status === 0 &&
        emptyApply.stdout.trim() === `nothing staged under ${path.join(applyFixture, '.branch', emptyName)}`,
      `${emptyApply.status} ${emptyApply.stdout.trim()}`,
    );
    const missingApply = spawnSync(
      process.execPath,
      [SELF, 'apply', 'no-such-env', '--workspace', applyFixture],
      { encoding: 'utf8', env: hostChildEnv },
    );
    report(
      'apply names a missing environment directory',
      missingApply.status === 1 &&
        missingApply.stderr.includes(
          `env apply failed: no environment directory ${path.join(applyFixture, '.branch', 'no-such-env')}`,
        ),
      `${missingApply.status} ${missingApply.stderr.split('\n')[0]}`,
    );
  } finally {
    rmSync(applyFixture, { recursive: true, force: true });
  }

  console.log('env-management: port plan shapes');
  report(
    'pair plan publishes the pas range from the settings',
    JSON.stringify(plan.container.ports) === JSON.stringify([{ app: 'pas', range: [17002, 17009] }]),
    JSON.stringify(plan.container.ports),
  );
  report(
    'pas-only plan publishes the same pas range',
    JSON.stringify(planEnvAdd({ name: 'unit-x', repo: 'pas', root: fixtureRoot }).container.ports) ===
      JSON.stringify([{ app: 'pas', range: [17002, 17009] }]),
  );
  report(
    'qs plan publishes the qs range 17012-17019',
    JSON.stringify(planEnvAdd({ name: 'unit-x', repo: 'qs', root: fixtureRoot }).container.ports) ===
      JSON.stringify([{ app: 'qs', range: [17012, 17019] }]),
  );
  report(
    'sf-only plan without settings carries no container',
    planEnvAdd({ name: 'unit-x', repo: 'sf', root: fixtureRoot }).container === null,
  );
  report(
    'publish:false publishes nothing but keeps the container',
    JSON.stringify(
      planEnvAdd({ name: 'unit-x', repo: 'pair', publish: false, root: fixtureRoot }).container.ports,
    ) === '[]' &&
      planEnvAdd({ name: 'unit-x', repo: 'pair', publish: false, root: fixtureRoot }).container !== null,
  );

  console.log('env-management: per-repo env-tool settings');
  const aPlan = planEnvAdd({ name: 'unit-x', repo: 'a', root: fixtureRoot });
  report(
    "repo 'a' plan: one workspace with the configured image, memory, ports and node_modules copy",
    aPlan.repos.length === 1 &&
      aPlan.repos[0].sourceRepo === path.join(fixtureRoot, 'a') &&
      aPlan.repos[0].copyNodeModules === true &&
      aPlan.container.image === 'img-a:1' &&
      aPlan.container.memory === '3g' &&
      JSON.stringify(aPlan.container.ports) === JSON.stringify([{ app: 'alpha', range: [18000, 18009] }]),
    JSON.stringify(aPlan.container),
  );
  const bPlan = planEnvAdd({ name: 'unit-x', repo: 'b', root: fixtureRoot });
  report(
    "repo 'b' without settings: no image declared → no container, no node_modules copy",
    bPlan.container === null && bPlan.repos[0].copyNodeModules === false,
  );
  const pasSettingsPlan = planEnvAdd({ name: 'unit-x', repo: 'pas', root: fixtureRoot });
  report(
    'the pas plan takes image and memory from .pas/env-tool.json',
    pasSettingsPlan.container.image === 'sf-pas-dev:latest' && pasSettingsPlan.container.memory === '8g',
    JSON.stringify(pasSettingsPlan.container),
  );
  const overridden = planEnvAdd({
    name: 'unit-x',
    repo: 'a',
    image: 'override:1',
    memory: '9g',
    root: fixtureRoot,
  });
  report(
    'the image and memory arguments override the env-tool settings',
    overridden.container.image === 'override:1' && overridden.container.memory === '9g',
  );
  const pairFirst = planEnvAdd({ name: 'unit-x', repo: ['pi-agent-studio', 'a'], root: fixtureRoot });
  const aFirst = planEnvAdd({ name: 'unit-x', repo: ['a', 'pi-agent-studio'], root: fixtureRoot });
  report(
    'multi-repo plan: first declared image/memory wins in selection order, ports are the union',
    pairFirst.container.image === 'sf-pas-dev:latest' &&
      pairFirst.container.memory === '8g' &&
      JSON.stringify(pairFirst.container.ports) ===
        JSON.stringify([
          { app: 'pas', range: [17002, 17009] },
          { app: 'alpha', range: [18000, 18009] },
        ]) &&
      aFirst.container.image === 'img-a:1' &&
      aFirst.container.memory === '3g' &&
      JSON.stringify(aFirst.container.ports) ===
        JSON.stringify([
          { app: 'alpha', range: [18000, 18009] },
          { app: 'pas', range: [17002, 17009] },
        ]),
    JSON.stringify([pairFirst.container.ports, aFirst.container.ports]),
  );
  threw = false;
  try {
    planEnvAdd({ name: 'unit-x', repo: ['a', 'd'], root: fixtureRoot });
  } catch (e) {
    threw = String(e).includes("duplicate app 'alpha'");
  }
  report('duplicate app names across the selected repositories are an error', threw);
  const noSandbox = planEnvAdd({ name: 'unit-x', repo: 'a', sandbox: false, root: fixtureRoot });
  report(
    'sandbox:false carries no container even when the settings declare an image',
    noSandbox.container === null,
  );
  threw = false;
  try {
    planEnvAdd({ name: 'unit-x', repo: 'b', sandbox: true, root: fixtureRoot });
  } catch (e) {
    threw = String(e).includes('sandbox.image');
  }
  report('sandbox:true without any declared image fails loud naming the settings seam', threw);
  threw = false;
  let malformedError = '';
  try {
    planEnvAdd({ name: 'unit-x', repo: 'e', root: fixtureRoot });
  } catch (e) {
    malformedError = String(e);
    threw = malformedError.includes(path.join(fixtureRoot, 'e', '.pas', 'env-tool.json'));
  }
  report('malformed .pas/env-tool.json fails loud naming the file', threw, malformedError.split('\n')[0]);
  threw = false;
  try {
    discoverRepositories(path.join(fixtureRoot, 'nowhere'));
  } catch (e) {
    threw = String(e).includes('cannot read the workspace root');
  }
  report('an unreadable or missing workspace root fails loud', threw);
  threw = false;
  try {
    planEnvAdd({ name: 'unit-x', repo: 'constructor', root: fixtureRoot });
  } catch (e) {
    threw = String(e).includes("unknown repo 'constructor'");
  }
  report('a repo name that collides with an Object prototype key is an unknown repo, not a TypeError', threw);
  const defaultMemory = planEnvAdd({ name: 'unit-x', repo: 'b', image: 'img-b:1', root: fixtureRoot });
  report(
    'a container whose settings declare no memory gets the tool default cap',
    defaultMemory.container?.memory === '8g',
    JSON.stringify(defaultMemory.container?.memory),
  );
  let listed = null;
  threw = false;
  try {
    listed = envList(fixtureRoot);
  } catch {
    threw = true;
  }
  report('env ls survives a malformed .pas/env-tool.json in the workspace', !threw && Array.isArray(listed));
  mkdirSync(path.join(fixtureRoot, '.branch', 'unit-x', 'enhancement-proposals'), { recursive: true });
  const nestedListed = envList(fixtureRoot).find((e) => e.name === 'unit-x');
  report(
    'env ls lists the nested repository with its worktree path once the worktree exists',
    JSON.stringify(nestedListed?.repos) ===
      JSON.stringify([
        {
          repo: 'enhancement-proposals',
          worktree: path.join(fixtureRoot, '.branch', 'unit-x', 'enhancement-proposals'),
          exists: true,
        },
      ]),
    JSON.stringify(nestedListed?.repos),
  );
  const realRepoDirs = {
    'pi-agent-studio': PRODUCT_ROOT,
    StudioFramework: path.resolve(PRODUCT_ROOT, '..', 'StudioFramework'),
    'quant-studio': path.resolve(PRODUCT_ROOT, '..', 'quant-studio'),
  };
  for (const [dir, repoDir] of Object.entries(realRepoDirs)) {
    const file = path.join(repoDir, '.pas', 'env-tool.json');
    if (!existsSync(file)) {
      report(`${dir}/.pas/env-tool.json is not checked out here — skipped`, dir !== 'pi-agent-studio');
      continue;
    }
    let parsed = null;
    let why = '';
    try {
      parsed = readRepoSettings(repoDir);
    } catch (e) {
      why = String(e);
    }
    const ports = Object.values(parsed?.ports ?? {});
    report(
      `${dir}/.pas/env-tool.json parses with a sandbox image, a memory and well-formed port ranges`,
      typeof parsed?.sandbox?.image === 'string' &&
        typeof parsed?.sandbox?.memory === 'string' &&
        ports.every((r) => Array.isArray(r) && r.length === 2 && r[0] <= r[1]),
      why,
    );
  }

  console.log('env-management: published-port parsing');
  const configuredRanges = [
    { app: 'pas', range: [17002, 17009] },
    { app: 'qs', range: [17012, 17019] },
  ];
  const portsFixture =
    '{"17002/tcp":[{"HostIp":"0.0.0.0","HostPort":"17002"},{"HostIp":"::","HostPort":"17002"}],"22/tcp":null,"17010/tcp":[{"HostIp":"127.0.0.1","HostPort":"17010"}]}';
  report(
    'publishedPortsOf reads a compose-style inspect map: pas for the configured port, other ports ignored',
    JSON.stringify(publishedPortsOf(portsFixture, configuredRanges)) ===
      JSON.stringify([{ app: 'pas', port: 17002 }]),
    JSON.stringify(publishedPortsOf(portsFixture, configuredRanges)),
  );
  report(
    'publishedPortsOf names the qs app for a configured qs binding',
    JSON.stringify(
      publishedPortsOf('{"17012/tcp":[{"HostIp":"0.0.0.0","HostPort":"17012"}]}', configuredRanges),
    ) === JSON.stringify([{ app: 'qs', port: 17012 }]),
  );
  report(
    'publishedPortsOf returns none for unparseable, unpublished or missing maps',
    publishedPortsOf('not-json', configuredRanges).length === 0 &&
      publishedPortsOf(
        '{"22/tcp":null,"5901/tcp":[{"HostIp":"0.0.0.0","HostPort":"5901"}]}',
        configuredRanges,
      ).length === 0 &&
      publishedPortsOf(null, configuredRanges).length === 0,
  );

  console.log('env-management: sandbox-less add and the orphan worktree (failing docker stub on PATH)');
  const orphanRoot = tmpDir('env-mgmt-orphan-');
  const orphanStub = tmpDir('env-mgmt-orphan-stub-');
  const orphanLog = path.join(orphanStub, 'fail', 'argv.log');
  const savedOrphanPath = process.env.PATH;
  try {
    for (const dir of ['pi-agent-studio', 'StudioFramework']) {
      mkdirSync(path.join(orphanRoot, dir), { recursive: true });
    }
    mkdirSync(path.join(orphanRoot, '.branch'), { recursive: true });
    fixtureGit(['init', '-q'], path.join(orphanRoot, 'pi-agent-studio'));
    fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], path.join(orphanRoot, 'pi-agent-studio'));
    fixtureGit(['init', '-q'], path.join(orphanRoot, 'StudioFramework'));
    writeDockerStub(orphanStub, 'fail', undefined, orphanLog);
    process.env.PATH = `${path.join(orphanStub, 'fail')}:${savedOrphanPath}`;
    const normalName = `sandboxless-${Date.now()}`;
    const normalResult = executeEnvAdd(
      planEnvAdd({ name: normalName, repo: 'pas', sandbox: false, root: orphanRoot }),
    );
    report(
      'sandbox-less add succeeds with a docker stub that fails on any call and creates branch + worktree',
      normalResult.container === null &&
        JSON.stringify(normalResult.ports) === '[]' &&
        existsSync(normalResult.repos[0].worktree) &&
        !existsSync(orphanLog),
      JSON.stringify(normalResult),
    );
    report(
      'sandbox-less add created the branch in the source repository',
      fixtureGit(
        ['rev-parse', '-q', '--verify', `refs/heads/${normalName}`],
        path.join(orphanRoot, 'pi-agent-studio'),
      ).status === 0,
    );
    const orphanName = `orphan-${Date.now()}`;
    const orphanResult = executeEnvAdd(
      planEnvAdd({ name: orphanName, repo: 'sf', sandbox: false, root: orphanRoot }),
    );
    report(
      'a repository without commits gets an orphan worktree on the new branch',
      existsSync(orphanResult.repos[0].worktree) &&
        fixtureGit(['branch', '--show-current'], orphanResult.repos[0].worktree).stdout.trim() ===
          orphanName &&
        fixtureGit(['rev-parse', '-q', '--verify', 'HEAD'], orphanResult.repos[0].worktree).status !== 0 &&
        fixtureGit(
          ['branch', '--list', orphanName],
          path.join(orphanRoot, 'StudioFramework'),
        ).stdout.trim() === '',
      JSON.stringify(orphanResult),
    );
    const orphanRm = executeEnvRm(planEnvRm(orphanName, orphanRoot));
    report(
      'env rm removes the orphan worktree and treats the missing branch ref as a note',
      !existsSync(path.join(orphanRoot, '.branch', orphanName)) &&
        orphanRm.removed.includes(orphanResult.repos[0].worktree) &&
        orphanRm.notes.some((n) => n.includes('has no ref')) &&
        fixtureGit(
          ['branch', '--list', orphanName],
          path.join(orphanRoot, 'StudioFramework'),
        ).stdout.trim() === '',
      JSON.stringify({ removed: orphanRm.removed, notes: orphanRm.notes }),
    );
  } finally {
    process.env.PATH = savedOrphanPath;
    rmSync(orphanRoot, { recursive: true, force: true });
    rmSync(orphanStub, { recursive: true, force: true });
  }

  console.log('env-management: rm and ls over a generic repository worktree (docker stub)');
  const manualRoot = tmpDir('env-mgmt-manual-');
  const manualStub = tmpDir('env-mgmt-manual-stub-');
  const manualLog = path.join(manualStub, 'rec', 'argv.log');
  const savedManualPath = process.env.PATH;
  try {
    for (const dir of ['pi-agent-studio', 'StudioFramework']) {
      mkdirSync(path.join(manualRoot, dir), { recursive: true });
    }
    mkdirSync(path.join(manualRoot, '.branch', 'empty'), { recursive: true });
    const gRepo = path.join(manualRoot, 'g');
    mkdirSync(gRepo, { recursive: true });
    fixtureGit(['init', '-q'], gRepo);
    fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], gRepo);
    writeRecordingDockerStub(manualStub, 'rec', manualLog, ['  inspect) exit 1 ;;']);
    fixtureGit(['branch', 'manual'], gRepo);
    fixtureGit(['worktree', 'add', path.join(manualRoot, '.branch', 'manual', 'g'), 'manual'], gRepo);
    process.env.PATH = `${path.join(manualStub, 'rec')}:${savedManualPath}`;
    const listedEnvs = envList(manualRoot);
    const listed = listedEnvs.find((e) => e.name === 'manual');
    report(
      'env ls lists a generic repository worktree with exists:true',
      Boolean(listed) &&
        listed.containerState === 'absent' &&
        JSON.stringify(listed.ports) === '[]' &&
        JSON.stringify(listed.repos) ===
          JSON.stringify([
            { repo: 'g', worktree: path.join(manualRoot, '.branch', 'manual', 'g'), exists: true },
          ]),
      JSON.stringify(listed),
    );
    const emptyListed = listedEnvs.find((e) => e.name === 'empty');
    report(
      'a .branch dir with no repository worktree is listed with repos: []',
      Boolean(emptyListed) &&
        JSON.stringify(emptyListed.repos) === '[]' &&
        emptyListed.containerState === 'absent',
      JSON.stringify(emptyListed),
    );
    const manualRm = executeEnvRm(planEnvRm('manual', manualRoot));
    report(
      'env rm removes the generic worktree, its merged branch and the env dir',
      !existsSync(path.join(manualRoot, '.branch', 'manual')) &&
        manualRm.removed.includes(path.join(manualRoot, '.branch', 'manual', 'g')) &&
        manualRm.removed.includes('g:manual') &&
        fixtureGit(['rev-parse', '-q', '--verify', 'refs/heads/manual'], gRepo).status !== 0,
      JSON.stringify({ removed: manualRm.removed, notes: manualRm.notes }),
    );
  } finally {
    process.env.PATH = savedManualPath;
    rmSync(manualRoot, { recursive: true, force: true });
    rmSync(manualStub, { recursive: true, force: true });
  }

  console.log(
    'env-management: the framework sibling link — pas-only add, ls, apply and rm (fixture workspace)',
  );
  const linkRoot = tmpDir('env-mgmt-link-');
  try {
    const pasRepo = path.join(linkRoot, 'pi-agent-studio');
    const frameworkDir = path.join(linkRoot, 'StudioFramework');
    mkdirSync(path.join(linkRoot, '.branch'), { recursive: true });
    mkdirSync(pasRepo, { recursive: true });
    fixtureGit(['init', '-q'], pasRepo);
    fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], pasRepo);
    mkdirSync(path.join(frameworkDir, '.git'), { recursive: true });
    writeFileSync(path.join(frameworkDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    mkdirSync(path.join(frameworkDir, 'src'), { recursive: true });
    writeFileSync(path.join(frameworkDir, 'src', 'Framework.vue'), '<template />\n');
    const frameworkIntact = () =>
      lstatSync(frameworkDir).isDirectory() &&
      readFileSync(path.join(frameworkDir, '.git', 'HEAD'), 'utf8') === 'ref: refs/heads/main\n' &&
      readFileSync(path.join(frameworkDir, 'src', 'Framework.vue'), 'utf8') === '<template />\n';
    const linkName = `link-${Date.now()}`;
    const envDir = path.join(linkRoot, '.branch', linkName);
    const linkPath = path.join(envDir, 'StudioFramework');
    const linkAdd = executeEnvAdd(
      planEnvAdd({ name: linkName, repo: 'pas', sandbox: false, root: linkRoot }),
    );
    report(
      "add --repo pas creates a symlink at the branch root that resolves to the fixture framework directory (tsconfig's ../StudioFramework)",
      linkAdd.container === null &&
        existsSync(linkPath) &&
        lstatSync(linkPath).isSymbolicLink() &&
        readlinkSync(linkPath) === frameworkDir &&
        realpathSync(linkPath) === realpathSync(frameworkDir) &&
        existsSync(path.join(linkPath, 'src', 'Framework.vue')),
      JSON.stringify({ link: existsSync(linkPath) ? readlinkSync(linkPath) : null, add: linkAdd }),
    );
    const listedLink = envList(linkRoot).find((e) => e.name === linkName);
    report(
      'ls lists only the pas worktree — the framework link is not a worktree',
      JSON.stringify(listedLink?.repos) ===
        JSON.stringify([{ repo: 'pi-agent-studio', worktree: linkAdd.repos[0].worktree, exists: true }]),
      JSON.stringify(listedLink?.repos),
    );
    writeFileSync(path.join(envDir, 'AGENTS.md'), 'staged agents\n');
    const skipLine = `skipped (symlink) StudioFramework → ${frameworkDir}`;
    const dryLink = spawnSync(
      process.execPath,
      [SELF, 'apply', linkName, '--dry-run', '--workspace', linkRoot],
      { encoding: 'utf8', env: { ...process.env, STUDIO_BOX: 'devbox' } },
    );
    const dryLinkLines = dryLink.stdout.trim().split('\n');
    report(
      'apply --dry-run lists every real root file and skips the framework link with one line, copying nothing',
      dryLink.status === 0 &&
        JSON.stringify(dryLinkLines) ===
          JSON.stringify([`AGENTS.md → ${path.join(linkRoot, 'AGENTS.md')} (new) (dry run)`, skipLine]) &&
        !existsSync(path.join(linkRoot, 'AGENTS.md')) &&
        frameworkIntact(),
      `${dryLink.status} ${JSON.stringify(dryLinkLines)}`,
    );
    const realLink = executeEnvApply(planEnvApply(linkName, linkRoot));
    report(
      'apply copies the real root file, prints the same skip line and leaves the framework directory intact',
      JSON.stringify(realLink.lines) ===
        JSON.stringify([`AGENTS.md → ${path.join(linkRoot, 'AGENTS.md')} (new)`, skipLine]) &&
        readFileSync(path.join(linkRoot, 'AGENTS.md'), 'utf8') === 'staged agents\n' &&
        frameworkIntact(),
      JSON.stringify(realLink.lines),
    );
    const linkRm = executeEnvRm(planEnvRm(linkName, linkRoot));
    report(
      'rm of a pas-only environment removes the env dir with its link and leaves the framework directory intact — no worktree removal attempted on the link, the took-note names it as a symlink',
      !existsSync(envDir) &&
        linkRm.kept.length === 0 &&
        linkRm.removed.includes(envDir) &&
        linkRm.removed.includes(linkAdd.repos[0].worktree) &&
        !linkRm.notes.some((n) => n.includes('removal failed')) &&
        linkRm.notes.includes(`worktree ${linkPath} absent`) &&
        linkRm.notes.includes('env dir removed with: AGENTS.md, StudioFramework (symlink)') &&
        frameworkIntact(),
      JSON.stringify({ removed: linkRm.removed, notes: linkRm.notes }),
    );
  } finally {
    rmSync(linkRoot, { recursive: true, force: true });
  }

  console.log('env-management: mount-source resolver (fake docker on PATH)');
  const stubRoot = tmpDir('env-mgmt-docker-stub-');
  const savedPath = process.env.PATH;
  const savedWsDir = process.env.WORKSPACE_HOST_DIR;
  try {
    const pasVolumeMount = {
      Type: 'volume',
      Name: 'pas-config',
      Source: '/var/lib/docker/volumes/pas-config/_data',
      Destination: '/home/user/.config/pi-agent-studio',
      Driver: 'local',
      Mode: 'rw',
      RW: true,
      Propagation: '',
    };
    const mountReply = JSON.stringify([
      {
        Type: 'bind',
        Source: '/host/workspaces/sf',
        Destination: '/workspace',
        Mode: 'rw',
        RW: true,
        Propagation: 'rprivate',
      },
      pasVolumeMount,
    ]);
    const noMountReply = JSON.stringify([pasVolumeMount]);
    writeDockerStub(stubRoot, 'mount', mountReply);
    writeDockerStub(stubRoot, 'nomount', noMountReply);
    writeDockerStub(stubRoot, 'fail');
    const recLog = path.join(stubRoot, 'rec', 'argv.log');
    writeDockerStub(stubRoot, 'rec', mountReply, recLog);
    delete process.env.WORKSPACE_HOST_DIR;
    process.env.PATH = `${path.join(stubRoot, 'mount')}:${savedPath}`;
    report(
      'resolver: pas /workspace mount source wins when the env is unset',
      resolveMountSource() === '/host/workspaces/sf',
      resolveMountSource(),
    );
    process.env.PATH = `${path.join(stubRoot, 'rec')}:${savedPath}`;
    process.env.WORKSPACE_HOST_DIR = '/host/workspaces/from-env';
    rmSync(recLog, { force: true });
    const envValue = resolveMountSource();
    report(
      'resolver: WORKSPACE_HOST_DIR wins without consulting docker',
      envValue === '/host/workspaces/from-env' && !existsSync(recLog),
      existsSync(recLog) ? `docker invoked: ${readFileSync(recLog, 'utf8').trim()}` : envValue,
    );
    delete process.env.WORKSPACE_HOST_DIR;
    rmSync(recLog, { force: true });
    const dockerValue = resolveMountSource();
    const recArgv = existsSync(recLog) ? readFileSync(recLog, 'utf8').trim().split('\n') : [];
    report(
      'resolver: env unset consults docker exactly once with inspect -f <mounts> pas',
      dockerValue === '/host/workspaces/sf' &&
        recArgv.length === 1 &&
        recArgv[0] === 'inspect -f {{json .Mounts}} pas',
      `${dockerValue} argv=${JSON.stringify(recArgv)}`,
    );
    process.env.PATH = `${path.join(stubRoot, 'fail')}:${savedPath}`;
    let resolverError = '';
    try {
      resolveMountSource();
    } catch (e) {
      resolverError = String(e);
    }
    report(
      'resolver: neither source → loud failure naming both',
      resolverError.includes('WORKSPACE_HOST_DIR') && resolverError.includes('pas'),
      resolverError,
    );
    process.env.PATH = `${path.join(stubRoot, 'nomount')}:${savedPath}`;
    resolverError = '';
    try {
      resolveMountSource();
    } catch (e) {
      resolverError = String(e);
    }
    report(
      'resolver: a pas container without a /workspace mount is not a source',
      resolverError.includes('WORKSPACE_HOST_DIR') && resolverError.includes('pas'),
    );
  } finally {
    process.env.PATH = savedPath;
    if (savedWsDir === undefined) delete process.env.WORKSPACE_HOST_DIR;
    else process.env.WORKSPACE_HOST_DIR = savedWsDir;
    rmSync(stubRoot, { recursive: true, force: true });
  }

  console.log('env-management: workspace root resolution');
  const fakeWs = tmpDir('env-mgmt-root-');
  for (const d of ['pi-agent-studio', 'StudioFramework', '.branch']) {
    mkdirSync(path.join(fakeWs, d), { recursive: true });
  }
  mkdirSync(path.join(fakeWs, 'pi-agent-studio', '.git'), { recursive: true });
  mkdirSync(path.join(fakeWs, 'StudioFramework', '.git'), { recursive: true });
  report(
    'resolveWorkspaceRoot accepts a valid workspace and pins the root',
    resolveWorkspaceRoot(fakeWs) === fakeWs &&
      planEnvAdd({ name: 'ovr-x', repo: 'sf', root: resolveWorkspaceRoot(fakeWs) }).repos[0].sourceRepo ===
        path.join(fakeWs, 'StudioFramework'),
  );
  report(
    'resolveWorkspaceRoot without an explicit root does not invent one outside a workspace',
    findWorkspaceRoot(os.tmpdir()) === undefined,
  );
  report(
    'resolveWorkspaceRoot walks up from a checkout inside the workspace',
    resolveWorkspaceRoot(undefined, path.join(fakeWs, 'pi-agent-studio')) === fakeWs,
  );
  {
    const linkPath = path.join(os.tmpdir(), `env-mgmt-link-${Date.now()}`);
    symlinkSync(fakeWs, linkPath);
    try {
      const physical = realpathSync(fakeWs);
      report(
        'a workspace reached through a symlink resolves to the physical root and the hook quotes it',
        resolveWorkspaceRoot(linkPath) === physical &&
          hookScript('unit-x', resolveWorkspaceRoot(linkPath)).includes(`ws="${physical}"`),
        `${resolveWorkspaceRoot(linkPath)} vs ${physical}`,
      );
    } finally {
      rmSync(linkPath, { force: true });
    }
  }
  threw = false;
  try {
    resolveWorkspaceRoot(path.join(os.tmpdir(), 'env-mgmt-not-a-ws'));
  } catch (e) {
    threw = String(e).includes('is not a workspace root');
  }
  report('an explicit --workspace that is not a workspace root fails loud', threw);

  console.log('env-management: root-less add fails loud (code outside any workspace)');
  const alienRoot = tmpDir('env-mgmt-alien-');
  try {
    report(
      'code outside any workspace resolves no root (no silent wrong fallback)',
      findWorkspaceRoot(alienRoot) === undefined && envList(undefined).length === 0,
    );
    threw = false;
    try {
      planEnvAdd({ name: 'img-x', repo: 'sf' });
    } catch (e) {
      threw = String(e).includes('no workspace root resolved');
    }
    report('root-less env add fails loudly instead of doubling paths', threw);
    threw = false;
    try {
      planEnvRm('img-x');
    } catch (e) {
      threw = String(e).includes('no workspace root resolved');
    }
    report('root-less env rm fails loudly with the same message', threw);
    report(
      'an explicit root fixes the resolution (the --workspace override)',
      planEnvAdd({ name: 'img-x', repo: 'sf', root: fakeWs }).repos[0].sourceRepo ===
        path.join(fakeWs, 'StudioFramework'),
    );
  } finally {
    rmSync(alienRoot, { recursive: true, force: true });
    rmSync(fakeWs, { recursive: true, force: true });
  }

  console.log(
    'env-management: narrowed mount, hook and ghost rollback (docker stubs, fixture under the workspace .branch)',
  );
  const stamp = Date.now();
  const selfTestWs = scratchRoot(
    findWorkspaceRoot(process.cwd()) ?? '/workspace',
    `.env-mgmt-selftest-${stamp}`,
  );
  const runStub = tmpDir('env-mgmt-run-stub-');
  const ghostStub = tmpDir('env-mgmt-ghost-stub-');
  const savedMountPath = process.env.PATH;
  const savedMountWsDir = process.env.WORKSPACE_HOST_DIR;
  const DEFAULT_IMAGE = productSettings().sandbox?.image ?? 'sf-pas-dev:latest';
  let hostPathError = '';
  try {
    mkdirSync(path.join(selfTestWs, 'pi-agent-studio'), { recursive: true });
    mkdirSync(path.join(selfTestWs, 'StudioFramework'), { recursive: true });
    mkdirSync(path.join(selfTestWs, '.branch'), { recursive: true });
    for (const dir of ['pi-agent-studio', 'StudioFramework']) {
      fixtureGit(['init', '-q'], path.join(selfTestWs, dir));
      fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], path.join(selfTestWs, dir));
    }
    mkdirSync(path.join(selfTestWs, 'pi-agent-studio', '.pas'), { recursive: true });
    writeFileSync(
      path.join(selfTestWs, 'pi-agent-studio', '.pas', 'env-tool.json'),
      JSON.stringify({
        sandbox: { image: 'sf-pas-dev:latest', memory: '8g' },
        nodeModules: true,
        ports: { pas: [17002, 17009] },
      }),
    );
    process.env.WORKSPACE_HOST_DIR = '/host/env-mgmt-selftest';
    threw = false;
    try {
      hostPath('/tmp/somewhere/.branch/x', '/host/env-mgmt-selftest');
    } catch (e) {
      hostPathError = String(e);
      threw = true;
    }
    report(
      'hostPath refuses workspace paths outside /workspace instead of guessing the daemon-side path',
      threw && hostPathError.includes('the narrowed mount needs cockpit paths under /workspace'),
      hostPathError.split('\n')[0],
    );
    report(
      'hostPath maps a /workspace path onto the mount source',
      hostPath('/workspace/sf/.branch/x', '/host/mnt/codes') === '/host/mnt/codes/sf/.branch/x',
    );

    const mountName = `mounts-${Date.now()}`;
    const runLog = path.join(runStub, 'ok', 'argv.log');
    writeRecordingDockerStub(runStub, 'ok', runLog, ['  inspect) exit 1 ;;']);
    process.env.PATH = `${path.join(runStub, 'ok')}:${savedMountPath}`;
    const mountPlan = planEnvAdd({ name: mountName, repo: 'pair', root: selfTestWs });
    const branchDir = path.join(selfTestWs, '.branch', mountName);
    report(
      'the narrowed mount plan holds the branch dir (rw), each selected repository .git (rw) and the UI framework source (ro) — always',
      JSON.stringify(mountPlan.container.mounts) ===
        JSON.stringify([
          { source: branchDir, target: branchDir, readonly: false },
          {
            source: path.join(selfTestWs, 'pi-agent-studio', '.git'),
            target: path.join(selfTestWs, 'pi-agent-studio', '.git'),
            readonly: false,
          },
          {
            source: path.join(selfTestWs, 'StudioFramework', '.git'),
            target: path.join(selfTestWs, 'StudioFramework', '.git'),
            readonly: false,
          },
          {
            source: path.join(selfTestWs, 'StudioFramework'),
            target: path.join(selfTestWs, 'StudioFramework'),
            readonly: true,
          },
        ]) && mountPlan.container.hooksPath === path.join(branchDir, '.hooks'),
      JSON.stringify(mountPlan.container.mounts),
    );
    const sfOnlyPlan = planEnvAdd({
      name: `sfonly-${Date.now()}`,
      repo: 'sf',
      root: selfTestWs,
      image: DEFAULT_IMAGE,
    });
    report(
      'the UI framework source mount is planned even when it is the selected repository itself (source ro, .git rw)',
      sfOnlyPlan.container.mounts.some(
        (m) => m.readonly === true && m.target === path.join(selfTestWs, 'StudioFramework'),
      ) &&
        sfOnlyPlan.container.mounts.some(
          (m) => m.readonly === false && m.target === path.join(selfTestWs, 'StudioFramework', '.git'),
        ),
      JSON.stringify(sfOnlyPlan.container.mounts),
    );
    const mountAdd = executeEnvAdd(mountPlan);
    report(
      'the stubbed add succeeds and returns the tool JSON shape (container name, published port at the range low, worktrees)',
      mountAdd.container === `sf-dev-${mountName}` &&
        JSON.stringify(mountAdd.ports) === JSON.stringify([{ app: 'pas', port: 17002 }]) &&
        mountAdd.repos.length === 2 &&
        existsSync(mountAdd.repos[0].worktree),
      JSON.stringify(mountAdd),
    );
    const runArgv = existsSync(runLog) ? readFileSync(runLog, 'utf8').trim().split('\n') : [];
    const runLine = runArgv.find((l) => l.startsWith(`run -d --name sf-dev-${mountName} `)) ?? '';
    const hostBase = hostPath(selfTestWs, '/host/env-mgmt-selftest');
    report(
      'docker run argv carries exactly the D2 mounts (branch dir rw, each .git rw, UI framework source :ro), the ports, the memory cap, STUDIO_BOX, the GIT_CONFIG hooksPath override and sleep infinity',
      JSON.stringify(runLine.split(' ')) ===
        JSON.stringify([
          'run',
          '-d',
          '--name',
          `sf-dev-${mountName}`,
          '-v',
          `${hostBase}/.branch/${mountName}:${branchDir}`,
          '-v',
          `${hostBase}/pi-agent-studio/.git:${path.join(selfTestWs, 'pi-agent-studio', '.git')}`,
          '-v',
          `${hostBase}/StudioFramework/.git:${path.join(selfTestWs, 'StudioFramework', '.git')}`,
          '-v',
          `${hostBase}/StudioFramework:${path.join(selfTestWs, 'StudioFramework')}:ro`,
          '-p',
          '17002:17002',
          '--memory',
          '8g',
          '-e',
          'STUDIO_BOX=devbox',
          '-e',
          'GIT_CONFIG_COUNT=1',
          '-e',
          'GIT_CONFIG_KEY_0=core.hooksPath',
          '-e',
          `GIT_CONFIG_VALUE_0=${path.join(branchDir, '.hooks')}`,
          'sf-pas-dev:latest',
          'sleep',
          'infinity',
        ]),
      runLine,
    );
    const hookPath = path.join(branchDir, '.hooks', 'reference-transaction');
    let hookStat = null;
    let hookText = '';
    try {
      hookStat = statSync(hookPath);
      hookText = readFileSync(hookPath, 'utf8');
    } catch {}
    report(
      'add writes the reference-transaction hook before docker run: bash shebang, executable, branch and quoted physical workspace baked in',
      Boolean(hookStat) &&
        (hookStat.mode & 0o111) !== 0 &&
        hookText.startsWith('#!/bin/bash') &&
        hookText.includes(`branch=${mountName}`) &&
        hookText.includes(`ws="${selfTestWs}"`),
      hookPath,
    );
    const hookRun = (cwd, line) => spawnSync(hookPath, [], { cwd, input: `${line}\n`, encoding: 'utf8' });
    const worktree = path.join(branchDir, 'pi-agent-studio');
    const sourceRepo = path.join(selfTestWs, 'pi-agent-studio');
    report(
      'hook: refs/heads/<branch>, refs/heads/<branch>-task-* and top-level pseudo-refs pass in a repository under the workspace root',
      hookRun(
        worktree,
        `0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 refs/heads/${mountName}`,
      ).status === 0 &&
        hookRun(
          worktree,
          `0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 refs/heads/${mountName}-task-x`,
        ).status === 0 &&
        hookRun(
          worktree,
          `0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 HEAD`,
        ).status === 0 &&
        hookRun(
          worktree,
          `0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 ORIG_HEAD`,
        ).status === 0,
    );
    for (const ref of ['refs/stash', 'refs/bisect/start', 'refs/bisect/good-abcdef', 'refs/rewritten/onto']) {
      report(
        `hook: the local scratch ref ${ref} passes (git stash and git bisect stay usable in the box)`,
        hookRun(
          worktree,
          `0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 ${ref}`,
        ).status === 0,
      );
    }
    const deletion = hookRun(
      worktree,
      `1111111111111111111111111111111111111111 0000000000000000000000000000000000000000 refs/heads/${mountName}`,
    );
    report(
      'hook: deleting refs/heads/<branch> (new oid all zeros — what a rename of the branch presents) is refused with the ref named',
      deletion.status === 1 &&
        deletion.stderr.includes(`refused: refs/heads/${mountName}`) &&
        deletion.stderr.includes('cannot be deleted or renamed'),
      `${deletion.status} ${deletion.stderr.trim().split('\n')[0]}`,
    );
    const taskDeletion = hookRun(
      worktree,
      `1111111111111111111111111111111111111111 0000000000000000000000000000000000000000 refs/heads/${mountName}-task-x`,
    );
    report(
      'hook: deleting a task branch refs/heads/<branch>-task-* still passes (task worktrees are the coordinator to remove)',
      taskDeletion.status === 0,
      `${taskDeletion.status} ${taskDeletion.stderr.trim().split('\n')[0]}`,
    );
    for (const ref of [
      'refs/heads/main',
      'refs/heads/other',
      'refs/remotes/o/m',
      'refs/tags/v',
      'refs/heads/other-task-x',
    ]) {
      const r = hookRun(
        worktree,
        `0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 ${ref}`,
      );
      report(
        `hook: ${ref} is refused with the ref named on stderr`,
        r.status === 1 && r.stderr.includes('refused:') && r.stderr.includes(ref),
        `${r.status} ${r.stderr.trim().split('\n')[0]}`,
      );
    }
    report(
      'hook: the scope check enforces only under the workspace root — the source repository under it is guarded too',
      hookRun(
        sourceRepo,
        `0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 refs/heads/main`,
      ).status === 1,
    );
    const outsideRepo = tmpDir('env-mgmt-hook-outside-');
    try {
      fixtureGit(['init', '-q'], outsideRepo);
      fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], outsideRepo);
      report(
        'hook: a repository outside the workspace root (test fixtures) is untouched — refs/heads/main passes',
        hookRun(
          outsideRepo,
          `0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 refs/heads/main`,
        ).status === 0,
      );
    } finally {
      rmSync(outsideRepo, { recursive: true, force: true });
    }
    const branchFixtureRepo = path.join(selfTestWs, '.branch', '.hook-fixture');
    mkdirSync(branchFixtureRepo, { recursive: true });
    try {
      fixtureGit(['init', '-q'], branchFixtureRepo);
      fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], branchFixtureRepo);
      const fixtureRun = hookRun(
        branchFixtureRepo,
        `0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 refs/heads/main`,
      );
      report(
        'hook: a repository with its own .git under the workspace .branch/ (a fixture inside the mount) is untouched — refs/heads/main passes',
        fixtureRun.status === 0,
        `${fixtureRun.status} ${fixtureRun.error?.message ?? fixtureRun.stderr?.trim() ?? ''}`,
      );
    } finally {
      rmSync(branchFixtureRepo, { recursive: true, force: true });
    }
    const mountRm = executeEnvRm(planEnvRm(mountName, selfTestWs));
    report(
      'rm removes the whole env dir with a note naming what it took',
      !existsSync(branchDir) &&
        mountRm.removed.includes(branchDir) &&
        mountRm.removed.includes(`sf-dev-${mountName}`) &&
        mountRm.removed.includes(`pi-agent-studio:${mountName}`) &&
        mountRm.kept.length === 0 &&
        mountRm.notes.some((n) => n === 'env dir removed with: .hooks'),
      JSON.stringify({ removed: mountRm.removed, notes: mountRm.notes }),
    );

    const ghostName = `ghost-${Date.now()}`;
    const ghostLog = path.join(ghostStub, 'failrun', 'argv.log');
    writeRecordingDockerStub(ghostStub, 'failrun', ghostLog, [
      '  inspect) exit 1 ;;',
      '  run) echo "docker: Error response from daemon: OCI runtime create failed: executable file not found" >&2; exit 125 ;;',
    ]);
    process.env.PATH = `${path.join(ghostStub, 'failrun')}:${savedMountPath}`;
    let ghostError = '';
    try {
      executeEnvAdd(
        planEnvAdd({ name: ghostName, repo: 'sf', memory: '512m', image: DEFAULT_IMAGE, root: selfTestWs }),
      );
      ghostError = 'executeEnvAdd unexpectedly succeeded';
    } catch (e) {
      ghostError = String(e);
    }
    const ghostArgv = existsSync(ghostLog) ? readFileSync(ghostLog, 'utf8').trim().split('\n') : [];
    const branchListed = fixtureGit(
      ['branch', '--list', ghostName],
      path.join(selfTestWs, 'StudioFramework'),
    ).stdout.trim();
    report(
      'stub ghost: docker run attempted and the add failed with the rollback message',
      ghostArgv.some((l) => l.startsWith(`run -d --name sf-dev-${ghostName} `)) &&
        ghostError.includes(`env add '${ghostName}' failed and was rolled back`) &&
        ghostError.includes('docker run failed'),
      ghostError.split('\n')[0],
    );
    report(
      'stub ghost: rollback issued rm -f sf-dev-<name>',
      ghostArgv.includes(`rm -f sf-dev-${ghostName}`),
      JSON.stringify(ghostArgv),
    );
    report(
      'stub ghost: rollback removed the worktree, branch and the half-created env dir',
      !existsSync(path.join(selfTestWs, '.branch', ghostName)) &&
        branchListed === '' &&
        !existsSync(envWorktreePath(ghostName, 'StudioFramework', selfTestWs)),
      JSON.stringify({ branchListed, envDir: path.join(selfTestWs, '.branch', ghostName) }),
    );
    const seededName = `seeded-${Date.now()}`;
    const seededDir = path.join(selfTestWs, '.branch', seededName);
    mkdirSync(path.join(seededDir, '.branch-state'), { recursive: true });
    writeFileSync(path.join(seededDir, '.branch-state', 'ledger.md'), 'ledger\n');
    writeFileSync(path.join(seededDir, 'APPLY.md'), 'apply\n');
    let seededError = '';
    try {
      executeEnvAdd(
        planEnvAdd({ name: seededName, repo: 'sf', memory: '512m', image: DEFAULT_IMAGE, root: selfTestWs }),
      );
      seededError = 'executeEnvAdd unexpectedly succeeded';
    } catch (e) {
      seededError = String(e);
    }
    const seededBranch = fixtureGit(
      ['branch', '--list', seededName],
      path.join(selfTestWs, 'StudioFramework'),
    ).stdout.trim();
    report(
      'stub ghost: a rollback keeps a pre-seeded env dir — the worktree and branch go, the files that were there before the add stay',
      seededError.includes('rolled back') &&
        existsSync(path.join(seededDir, 'APPLY.md')) &&
        existsSync(path.join(seededDir, '.branch-state', 'ledger.md')) &&
        !existsSync(envWorktreePath(seededName, 'StudioFramework', selfTestWs)) &&
        seededBranch === '',
      JSON.stringify({
        error: seededError.split('\n')[0],
        entries: existsSync(seededDir) ? readdirSync(seededDir) : null,
        seededBranch,
      }),
    );
    const pasGhostName = `pasghost-${Date.now()}`;
    let pasGhostError = '';
    try {
      executeEnvAdd(
        planEnvAdd({
          name: pasGhostName,
          repo: 'pas',
          memory: '512m',
          image: DEFAULT_IMAGE,
          root: selfTestWs,
        }),
      );
      pasGhostError = 'executeEnvAdd unexpectedly succeeded';
    } catch (e) {
      pasGhostError = String(e);
    }
    const pasGhostDir = path.join(selfTestWs, '.branch', pasGhostName);
    report(
      'stub ghost: a pas-only add whose docker run fails rolls the framework link back with the env dir, the worktree and the branch',
      pasGhostError.includes(`env add '${pasGhostName}' failed and was rolled back`) &&
        !existsSync(pasGhostDir) &&
        fixtureGit(
          ['branch', '--list', pasGhostName],
          path.join(selfTestWs, 'pi-agent-studio'),
        ).stdout.trim() === '' &&
        lstatSync(path.join(selfTestWs, 'StudioFramework')).isDirectory(),
      JSON.stringify({
        error: pasGhostError.split('\n')[0],
        entries: existsSync(pasGhostDir) ? readdirSync(pasGhostDir) : null,
      }),
    );
    if (dockerCliAvailable()) {
      report(
        'stub ghost: pre-flight consulted the stub for the container name',
        ghostArgv.includes(`inspect --type=container sf-dev-${ghostName}`),
        JSON.stringify(ghostArgv),
      );
    }
  } finally {
    process.env.PATH = savedMountPath;
    if (savedMountWsDir === undefined) delete process.env.WORKSPACE_HOST_DIR;
    else process.env.WORKSPACE_HOST_DIR = savedMountWsDir;
    rmSync(selfTestWs, { recursive: true, force: true });
    rmSync(runStub, { recursive: true, force: true });
    rmSync(ghostStub, { recursive: true, force: true });
  }

  console.log('env-management: rm whole folder and the unmerged-branch guard (fixture repositories)');
  const rmGuardWs = scratchRoot(
    findWorkspaceRoot(process.cwd()) ?? '/workspace',
    `.env-mgmt-rmguard-${Date.now()}`,
  );
  try {
    mkdirSync(path.join(rmGuardWs, 'pi-agent-studio'), { recursive: true });
    mkdirSync(path.join(rmGuardWs, 'StudioFramework'), { recursive: true });
    mkdirSync(path.join(rmGuardWs, '.branch'), { recursive: true });
    const guardName = `guard-${Date.now()}`;
    const gRepo = path.join(rmGuardWs, 'g');
    const hRepo = path.join(rmGuardWs, 'h');
    for (const repo of [gRepo, hRepo]) {
      mkdirSync(repo, { recursive: true });
      fixtureGit(['init', '-q', '-b', 'main'], repo);
      writeFileSync(path.join(repo, 'base.txt'), 'base\n');
      fixtureGit(['add', '.'], repo);
      fixtureGit(['commit', '-q', '-m', 'init'], repo);
    }
    fixtureGit(['checkout', '-q', '-b', guardName], gRepo);
    writeFileSync(path.join(gRepo, 'work.txt'), 'unmerged\n');
    fixtureGit(['add', '.'], gRepo);
    fixtureGit(['commit', '-q', '-m', 'unmerged work'], gRepo);
    fixtureGit(['checkout', '-q', 'main'], gRepo);
    fixtureGit(['branch', guardName], hRepo);
    const kRepo = path.join(rmGuardWs, 'k');
    mkdirSync(kRepo, { recursive: true });
    fixtureGit(['init', '-q', '-b', 'main'], kRepo);
    writeFileSync(path.join(kRepo, 'base.txt'), 'base\n');
    fixtureGit(['add', '.'], kRepo);
    fixtureGit(['commit', '-q', '-m', 'init'], kRepo);
    fixtureGit(['checkout', '-q', '-b', guardName], kRepo);
    fixtureGit(['commit', '-q', '--allow-empty', '-m', 'unmerged too'], kRepo);
    fixtureGit(['checkout', '-q', '-b', 'other', 'main'], kRepo);
    fixtureGit(['checkout', '-q', 'main'], kRepo);
    const guardEnvDir = path.join(rmGuardWs, '.branch', guardName);
    const gWorktree = path.join(guardEnvDir, 'g');
    const hWorktree = path.join(guardEnvDir, 'h');
    const kWorktree = path.join(guardEnvDir, 'k');
    fixtureGit(['worktree', 'add', gWorktree, guardName], gRepo);
    fixtureGit(['worktree', 'add', hWorktree, guardName], hRepo);
    fixtureGit(['worktree', 'lock', hWorktree], hRepo);
    fixtureGit(['worktree', 'add', kWorktree, 'other'], kRepo);
    const dirtyFile = path.join(gWorktree, 'dirty.txt');
    writeFileSync(dirtyFile, 'uncommitted\n');
    const guardRm = executeEnvRm(planEnvRm(guardName, rmGuardWs));
    report(
      "rm keeps an unmerged branch: the worktree re-attached, the dirty file intact, the env dir kept with git's refusal as the reason",
      guardRm.kept.length === 2 &&
        guardRm.kept[0].repo === 'g' &&
        guardRm.kept[0].branch === guardName &&
        guardRm.kept[0].worktree === gWorktree &&
        guardRm.kept[0].reason.includes('not fully merged') &&
        fixtureGit(['branch', '--show-current'], gWorktree).stdout.trim() === guardName &&
        existsSync(dirtyFile) &&
        readFileSync(dirtyFile, 'utf8') === 'uncommitted\n' &&
        existsSync(guardEnvDir) &&
        guardRm.notes.some((n) => n === 'env dir kept: g, k keep their branches'),
      JSON.stringify({ kept: guardRm.kept, removed: guardRm.removed, notes: guardRm.notes }),
    );
    report(
      'a kept worktree that sat on another branch is put back on it, not on the env branch',
      guardRm.kept[1]?.repo === 'k' &&
        fixtureGit(['branch', '--show-current'], kWorktree).stdout.trim() === 'other' &&
        existsSync(kWorktree),
      JSON.stringify({
        kept: guardRm.kept[1],
        on: fixtureGit(['branch', '--show-current'], kWorktree).stdout,
      }),
    );
    report(
      'rm removes a merged sibling worktree and its ref in the same pass — a locked worktree too, with no stale entry left behind',
      guardRm.removed.includes(hWorktree) &&
        guardRm.removed.includes(`h:${guardName}`) &&
        !guardRm.removed.includes(gWorktree) &&
        !existsSync(hWorktree) &&
        !fixtureGit(['worktree', 'list', '--porcelain'], hRepo).stdout.includes(hWorktree) &&
        fixtureGit(['rev-parse', '-q', '--verify', `refs/heads/${guardName}`], hRepo).status !== 0,
      JSON.stringify({
        removed: guardRm.removed,
        hWorktrees: fixtureGit(['worktree', 'list', '--porcelain'], hRepo).stdout,
      }),
    );
    fixtureGit(['checkout', '--detach', '-q'], gWorktree);
    fixtureGit(['branch', '-D', guardName], gRepo);
    fixtureGit(['checkout', '-q', '--detach'], kWorktree);
    fixtureGit(['branch', '-D', guardName], kRepo);
    const taskWorktree = path.join(guardEnvDir, 'tasks', 't1');
    fixtureGit(['worktree', 'add', '-q', '-b', 'task-t1', taskWorktree], gRepo);
    const siblingWorktree = path.join(rmGuardWs, '.branch', 'sibling-env', 'tasks', 's9');
    fixtureGit(['worktree', 'add', '-q', '-b', 'sibling-task', siblingWorktree], gRepo);
    rmSync(siblingWorktree, { recursive: true, force: true });
    const finishedRm = executeEnvRm(planEnvRm(guardName, rmGuardWs));
    report(
      "rm clears the folder once every kept branch is finished, removing the task worktrees that lived in it and touching no other environment's worktree entry",
      finishedRm.kept.length === 0 &&
        finishedRm.removed.includes(gWorktree) &&
        finishedRm.removed.includes(kWorktree) &&
        finishedRm.removed.includes(taskWorktree) &&
        finishedRm.notes.some((n) => n.includes('has no ref')) &&
        !existsSync(guardEnvDir) &&
        !fixtureGit(['worktree', 'list', '--porcelain'], gRepo).stdout.includes(`${taskWorktree}\n`) &&
        !fixtureGit(['worktree', 'list', '--porcelain'], kRepo).stdout.includes(`${kWorktree}\n`) &&
        fixtureGit(['worktree', 'list', '--porcelain'], gRepo).stdout.includes(`${siblingWorktree}\n`),
      JSON.stringify({
        kept: finishedRm.kept,
        removed: finishedRm.removed,
        notes: finishedRm.notes,
        gWorktrees: fixtureGit(['worktree', 'list', '--porcelain'], gRepo).stdout,
      }),
    );
    fixtureGit(['branch', '-D', 'task-t1'], gRepo);
    fixtureGit(['worktree', 'prune'], gRepo);
    fixtureGit(['branch', '-D', 'sibling-task'], gRepo);
    let badNameError = '';
    try {
      planEnvRm('bad name!', rmGuardWs);
    } catch (e) {
      badNameError = String(e);
    }
    let badApplyError = '';
    try {
      planEnvApply('bad name!', rmGuardWs);
    } catch (e) {
      badApplyError = String(e);
    }
    report(
      'rm and apply validate the env name as add does',
      badNameError.includes("env name 'bad name!' is invalid") &&
        badApplyError.includes("env name 'bad name!' is invalid"),
      JSON.stringify([badNameError, badApplyError]),
    );
    const wholeName = `whole-${Date.now()}`;
    const wholeDir = path.join(rmGuardWs, '.branch', wholeName);
    mkdirSync(path.join(wholeDir, '.hooks'), { recursive: true });
    mkdirSync(path.join(wholeDir, '.branch-state'), { recursive: true });
    writeFileSync(path.join(wholeDir, '.hooks', 'reference-transaction'), 'hook\n');
    writeFileSync(path.join(wholeDir, '.branch-state', 'ledger.md'), 'ledger\n');
    writeFileSync(path.join(wholeDir, 'APPLY.md'), 'apply\n');
    writeFileSync(path.join(wholeDir, 'AGENTS.md'), 'agents\n');
    const wholeRm = executeEnvRm(planEnvRm(wholeName, rmGuardWs));
    report(
      'rm removes the whole env dir with a note naming what it took',
      wholeRm.kept.length === 0 &&
        !existsSync(wholeDir) &&
        wholeRm.removed.includes(wholeDir) &&
        wholeRm.notes.some((n) => n === 'env dir removed with: .branch-state, .hooks, AGENTS.md, APPLY.md'),
      JSON.stringify({ removed: wholeRm.removed, notes: wholeRm.notes }),
    );
    const cliWholeName = `whole-cli-${Date.now()}`;
    const cliWholeDir = path.join(rmGuardWs, '.branch', cliWholeName);
    mkdirSync(path.join(cliWholeDir, '.hooks'), { recursive: true });
    mkdirSync(path.join(cliWholeDir, '.branch-state'), { recursive: true });
    writeFileSync(path.join(cliWholeDir, '.hooks', 'reference-transaction'), 'hook\n');
    writeFileSync(path.join(cliWholeDir, '.branch-state', 'ledger.md'), 'ledger\n');
    writeFileSync(path.join(cliWholeDir, 'APPLY.md'), 'apply\n');
    writeFileSync(path.join(cliWholeDir, 'AGENTS.md'), 'agents\n');
    const cliWholeRm = spawnSync(process.execPath, [SELF, 'rm', cliWholeName, '--workspace', rmGuardWs], {
      encoding: 'utf8',
      env: hostChildEnv,
    });
    let cliWholeRemoved = [];
    let cliWholeNotes = [];
    try {
      const parsedWhole = JSON.parse(cliWholeRm.stdout);
      cliWholeRemoved = parsedWhole.removed;
      cliWholeNotes = parsedWhole.notes;
    } catch {}
    report(
      'the CLI rm clears a staged env dir and notes what the folder took',
      cliWholeRm.status === 0 &&
        !existsSync(cliWholeDir) &&
        cliWholeRemoved.includes(cliWholeDir) &&
        cliWholeNotes.some((n) => n === 'env dir removed with: .branch-state, .hooks, AGENTS.md, APPLY.md'),
      `${cliWholeRm.status} ${cliWholeRm.stderr.split('\n')[0]}`,
    );
  } finally {
    rmSync(rmGuardWs, { recursive: true, force: true });
  }

  rmSync(fixtureRoot, { recursive: true, force: true });
  console.log(
    t.fail === 0
      ? `env-management self-test OK (${t.pass} ✓)`
      : `env-management self-test FAILED (${t.fail} ✗)`,
  );
  return t.fail === 0 ? 0 : 1;
}

function dockerExec(container, { workdir = null, command }) {
  return spawnSync(
    'docker',
    ['exec', ...(workdir ? ['-w', workdir] : []), container, 'bash', '-lc', command],
    { encoding: 'utf8' },
  );
}

function scratchRoot(ws, label) {
  const branchBase = realpathSync(path.join(ws, '.branch'));
  const rel = path.relative(branchBase, realpathSync(process.cwd()));
  const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (inside) {
    const branch = rel.split(path.sep)[0];
    return path.join(branchBase, branch, label);
  }
  return path.join(branchBase, label);
}

function liveFixtureRoot(ws) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return scratchRoot(ws, `.env-live-${stamp}`);
}

async function runLive() {
  const t = makeReporter();
  const { report } = t;
  const stamp = Date.now();
  const settings = productSettings();
  const image = settings.sandbox?.image;
  const dockerOk = dockerCliAvailable();
  const imageOk =
    dockerOk &&
    Boolean(image) &&
    spawnSync('docker', ['image', 'inspect', image], { encoding: 'utf8' }).status === 0;
  if (!dockerOk || !imageOk) {
    console.log(
      `SKIP: --live needs docker with the dev image (docker=${dockerOk} image=${image ?? 'unset'} present=${imageOk})`,
    );
    return 0;
  }
  let fixture = null;
  const name = `env-live-${Date.now()}`;
  try {
    fixture = liveFixtureRoot(resolveWorkspaceRoot());
    mkdirSync(path.join(fixture, 'pi-agent-studio', '.pas'), { recursive: true });
    mkdirSync(path.join(fixture, 'StudioFramework'), { recursive: true });
    mkdirSync(path.join(fixture, '.branch'), { recursive: true });
    writeFileSync(path.join(fixture, 'pi-agent-studio', 'README.md'), 'live fixture\n');
    writeFileSync(path.join(fixture, 'StudioFramework', 'README.md'), 'live fixture\n');
    for (const dir of ['pi-agent-studio', 'StudioFramework']) {
      fixtureGit(['init', '-q'], path.join(fixture, dir));
      fixtureGit(['add', '.'], path.join(fixture, dir));
      fixtureGit(['commit', '-q', '-m', 'init'], path.join(fixture, dir));
    }
    writeFileSync(
      path.join(fixture, 'pi-agent-studio', '.pas', 'env-tool.json'),
      JSON.stringify({ sandbox: { image, memory: '8g' }, ports: { pas: [17002, 17009] } }),
    );
    const base = fixtureGit(['rev-parse', 'HEAD'], path.join(fixture, 'pi-agent-studio')).stdout.trim();
    const addRun = spawnSync(
      process.execPath,
      [SELF, 'add', name, '--repo', 'pas', '--memory', '512m', '--workspace', fixture],
      { encoding: 'utf8' },
    );
    let add = null;
    try {
      add = JSON.parse(addRun.stdout);
    } catch {}
    report(
      'live: env add through the CLI creates the worktree and the container',
      addRun.status === 0 &&
        add?.container === `sf-dev-${name}` &&
        existsSync(add?.repos?.[0]?.worktree ?? ''),
      `${addRun.status} ${addRun.stderr.split('\n')[0]}`,
    );
    if (!add || addRun.status !== 0) {
      console.log(`env-management live FAILED (${t.fail} ✗)`);
      return 1;
    }
    const worktree = add.repos[0].worktree;
    const branchCheck = dockerExec(`sf-dev-${name}`, {
      command: `git -C ${worktree} branch --show-current && touch ${worktree}/.live-write && rm ${worktree}/.live-write`,
    });
    report(
      'live: the branch worktree is visible inside the box and writable',
      branchCheck.status === 0 && branchCheck.stdout.trim() === name,
      `${branchCheck.status} ${branchCheck.stderr.split('\n')[0]}`,
    );
    const mainGit = dockerExec(`sf-dev-${name}`, {
      command: `ls ${path.join(fixture, 'pi-agent-studio', '.git')}`,
    });
    const mainTree = dockerExec(`sf-dev-${name}`, {
      command: `ls ${path.join(fixture, 'pi-agent-studio', 'README.md')}`,
    });
    report(
      'live: the main checkout is mounted .git-only — its working tree is absent',
      mainGit.status === 0 && mainTree.status !== 0,
      `git=${mainGit.status} tree=${mainTree.status}`,
    );
    const roTouch = dockerExec(`sf-dev-${name}`, {
      command: `touch ${path.join(fixture, 'StudioFramework', '.live-ro')}`,
    });
    report(
      'live: the UI framework source is read-only inside the box',
      roTouch.status !== 0,
      `${roTouch.status}`,
    );
    const refuse = dockerExec(`sf-dev-${name}`, {
      workdir: worktree,
      command: 'git update-ref refs/heads/main HEAD',
    });
    report(
      'live: the reference-transaction hook refuses refs/heads/main with the ref named',
      refuse.status !== 0 && `${refuse.stderr}${refuse.stdout}`.includes('refused: refs/heads/main'),
      `${refuse.status} ${refuse.stderr.trim().split('\n')[0]}`,
    );
    const commit = dockerExec(`sf-dev-${name}`, {
      workdir: worktree,
      command: 'git -c user.name=t -c user.email=t@t commit --allow-empty -q -m live',
    });
    report('live: an empty commit on the branch passes the hook', commit.status === 0, `${commit.status}`);
    const restore = dockerExec(`sf-dev-${name}`, {
      workdir: worktree,
      command: `git update-ref refs/heads/${name} ${base}`,
    });
    report(
      'live: a branch-ref update on the branch passes the hook (branch reset to base for a clean rm)',
      restore.status === 0,
      `${restore.status} ${restore.stderr.split('\n')[0]}`,
    );
    const rmRun = spawnSync(process.execPath, [SELF, 'rm', name, '--workspace', fixture], {
      encoding: 'utf8',
    });
    let rm = null;
    try {
      rm = JSON.parse(rmRun.stdout);
    } catch {}
    const containerGone =
      spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', `sf-dev-${name}`], {
        encoding: 'utf8',
      }).status !== 0;
    const branchGone =
      fixtureGit(['branch', '--list', name], path.join(fixture, 'pi-agent-studio')).stdout.trim() === '';
    report(
      'live: env rm removes the container, the worktrees, the branch and the env dir',
      rmRun.status === 0 &&
        containerGone &&
        !existsSync(path.join(fixture, '.branch', name)) &&
        branchGone &&
        (rm?.removed ?? []).includes(`sf-dev-${name}`),
      JSON.stringify({ removed: rm?.removed, notes: rm?.notes }),
    );
    report(
      'live: the pas box published one review port inside its range and the add result lists it',
      (add.ports ?? []).length === 1 &&
        add.ports[0].app === 'pas' &&
        add.ports[0].port >= 17002 &&
        add.ports[0].port <= 17009,
      JSON.stringify(add.ports ?? null),
    );
    const pasName = `env-live-pas-${Date.now()}`;
    try {
      const pasRun = spawnSync(
        process.execPath,
        [SELF, 'add', pasName, '--repo', 'pas', '--memory', '512m', '--workspace', fixture],
        { encoding: 'utf8' },
      );
      let pasAdd = null;
      try {
        pasAdd = JSON.parse(pasRun.stdout);
      } catch {}
      const pasLs = spawnSync(process.execPath, [SELF, 'ls', '--workspace', fixture], { encoding: 'utf8' });
      let pasListed = null;
      try {
        pasListed = JSON.parse(pasLs.stdout).find((e) => e.name === pasName) ?? null;
      } catch {}
      report(
        'live: a live box lists as running with the port the add result published',
        pasRun.status === 0 &&
          (pasAdd?.ports ?? []).length === 1 &&
          pasListed?.containerState === 'running' &&
          JSON.stringify(pasListed?.ports ?? null) === JSON.stringify(pasAdd?.ports ?? null),
        `${pasRun.status} ${JSON.stringify([pasAdd?.ports ?? null, pasListed?.ports ?? null, pasListed?.containerState])}`,
      );
    } finally {
      spawnSync(process.execPath, [SELF, 'rm', pasName, '--workspace', fixture], { encoding: 'utf8' });
    }
    const holders = [];
    const exName = `env-live-exhaust-${Date.now()}`;
    try {
      for (let p = 17002; p <= 17009; p++) {
        const holder = `env-live-holder-${p}-${stamp % 1000}`;
        spawnSync('docker', ['run', '-d', '--name', holder, '-p', `${p}:${p}`, image, 'sleep', 'infinity'], {
          encoding: 'utf8',
        });
        holders.push(holder);
      }
      const exRun = spawnSync(
        process.execPath,
        [SELF, 'add', exName, '--repo', 'pas', '--memory', '512m', '--workspace', fixture],
        { encoding: 'utf8' },
      );
      const exBranch = fixtureGit(
        ['branch', '--list', exName],
        path.join(fixture, 'pi-agent-studio'),
      ).stdout.trim();
      report(
        'live: an exhausted port range fails loud naming the range and rolls back clean',
        exRun.status !== 0 &&
          /no free port in 17002-17009/.test(exRun.stderr) &&
          exRun.stderr.includes('rolled back') &&
          !existsSync(path.join(fixture, '.branch', exName)) &&
          exBranch === '' &&
          spawnSync('docker', ['inspect', `sf-dev-${exName}`], { encoding: 'utf8' }).status !== 0,
        `${exRun.status} ${exRun.stderr.trim().split('\n')[0]} holders=${holders.length}`,
      );
    } finally {
      for (const holder of holders) spawnSync('docker', ['rm', '-f', holder], { encoding: 'utf8' });
      spawnSync(process.execPath, [SELF, 'rm', exName, '--workspace', fixture], { encoding: 'utf8' });
    }
    const ghostName = `env-live-ghost-${Date.now()}`;
    const ghostContainer = `sf-dev-${ghostName}`;
    const holderRun = spawnSync(
      'docker',
      ['run', '-d', '--name', ghostContainer, image, 'sleep', 'infinity'],
      {
        encoding: 'utf8',
      },
    );
    try {
      const ghostRun = spawnSync(
        process.execPath,
        [SELF, 'add', ghostName, '--repo', 'pas', '--memory', '512m', '--workspace', fixture],
        { encoding: 'utf8' },
      );
      const holderState = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', ghostContainer], {
        encoding: 'utf8',
      });
      report(
        'live: a pre-existing container named sf-dev-<name> blocks env add — loud, holder untouched, nothing created',
        holderRun.status === 0 &&
          ghostRun.status !== 0 &&
          ghostRun.stderr.includes(`a container named ${ghostContainer} already exists`) &&
          holderState.status === 0 &&
          holderState.stdout.trim() === 'true' &&
          !existsSync(path.join(fixture, '.branch', ghostName)) &&
          fixtureGit(['branch', '--list', ghostName], path.join(fixture, 'pi-agent-studio')).stdout.trim() ===
            '',
        `${ghostRun.status} ${ghostRun.stderr.trim().split('\n')[0]} holder=${holderState.stdout.trim()}`,
      );
    } finally {
      spawnSync('docker', ['rm', '-f', ghostContainer], { encoding: 'utf8' });
    }
  } finally {
    try {
      spawnSync('docker', ['rm', '-f', `sf-dev-${name}`], { encoding: 'utf8' });
    } catch {}
    if (fixture) rmSync(fixture, { recursive: true, force: true });
  }
  console.log(
    t.fail === 0 ? `env-management live OK (${t.pass} ✓)` : `env-management live FAILED (${t.fail} ✗)`,
  );
  return t.fail === 0 ? 0 : 1;
}

const argv = process.argv.slice(2);
const invokedAsMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsMain) {
  if (argv.includes('--self-test')) {
    selfTest().then(
      (code) => {
        process.exitCode = code;
      },
      (e) => {
        console.error(`env self-test failed: ${e?.message ?? e}`);
        process.exitCode = 1;
      },
    );
  } else if (argv.includes('--live')) {
    runLive().then(
      (code) => {
        process.exitCode = code;
      },
      (e) => {
        console.error(`env live failed: ${e?.message ?? e}`);
        process.exitCode = 1;
      },
    );
  } else {
    try {
      runCli(argv);
    } catch (e) {
      console.error(`env failed: ${e?.message ?? e}`);
      process.exitCode = 1;
    }
  }
}
