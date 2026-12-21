import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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

const DEFAULT_MEMORY = '8g';

const REPO_ALIASES = {
  pair: ['pi-agent-studio', 'StudioFramework'],
  pas: ['pi-agent-studio'],
  sf: ['StudioFramework'],
  qs: ['quant-studio'],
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

export function discoverRepositories(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (e) {
    throw new Error(`cannot read the workspace root ${root}: ${e?.message ?? e}`);
  }
  return entries
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && existsSync(path.join(root, d.name, '.git')))
    .map((d) => d.name)
    .sort();
}

function settingsError(file, why) {
  return new Error(`malformed env-tool settings: ${file} (${why})`);
}

function readRepoSettings(repoDir) {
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
    for (const dir of Object.hasOwn(REPO_ALIASES, entry) ? REPO_ALIASES[entry] : [entry]) {
      if (!discovered.includes(dir)) {
        throw new Error(`unknown repo '${entry}' (discovered repositories: ${discovered.join(', ')})`);
      }
      if (!selected.includes(dir)) selected.push(dir);
    }
  }
  return selected;
}

export function envWorktreePath(name, repoDir) {
  const root = envsRoot();
  if (!root) throw new Error(noWorkspaceError());
  return path.join(root, name, repoDir);
}

export function containerOf(name) {
  return `sf-dev-${name}`;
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

export function planEnvAdd({ name, repo = 'pair', sandbox, memory, image, publish = true }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name || '')) {
    throw new Error(`env name '${name}' is invalid (letters, digits, - and _)`);
  }
  const root = workspaceRoot();
  if (!root) throw new Error(noWorkspaceError());
  const selected = resolveRepoSelection(repo, discoverRepositories(root));
  const settingsByRepo = new Map(selected.map((dir) => [dir, readRepoSettings(path.join(root, dir))]));
  const workspaces = selected.map((dir) => ({
    repo: dir,
    branch: name,
    worktree: envWorktreePath(name, dir),
    sourceRepo: path.join(root, dir),
    copyNodeModules: settingsByRepo.get(dir).nodeModules === true,
  }));
  const ports = plannedPorts(selected, settingsByRepo, publish);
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
    container = {
      name: containerOf(name),
      image: resolvedImage,
      mount: `${root}:/workspace`,
      env: { STUDIO_BOX: 'devbox' },
      ports,
    };
    container.memory = resolvedMemory;
  }
  return { name, repos: workspaces, container };
}

export function planEnvRm(name) {
  const root = workspaceRoot();
  if (!root) throw new Error(noWorkspaceError());
  const repos = discoverRepositories(root).map((dir) => ({
    repo: dir,
    worktree: envWorktreePath(name, dir),
    sourceRepo: path.join(root, dir),
    branch: name,
  }));
  return { name, repos, container: containerOf(name) };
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

const PORT_TAKEN_RE = /port is already (allocated|in use)/i;
const NAME_CONFLICT_RE = /Conflict\. The container name/;

function containerExists(name) {
  if (!dockerCliAvailable()) return false;
  const r = spawnSync('docker', ['inspect', '--type=container', name], { encoding: 'utf8' });
  return r.status === 0;
}

function dockerRunArgs(container, mountSource, ports) {
  const args = ['run', '-d', '--name', container.name, '-v', `${mountSource}:/workspace`];
  for (const port of ports) args.push('-p', `${port}:${port}`);
  if (container.memory) args.push('--memory', container.memory);
  args.push('-e', `STUDIO_BOX=${container.env.STUDIO_BOX}`, container.image, 'sleep', 'infinity');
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

export function executeEnvAdd(plan) {
  if (plan.container && containerExists(plan.container.name)) {
    throw new Error(
      `a container named ${plan.container.name} already exists — env rm ${plan.name} first, or pick another name`,
    );
  }
  const done = [];
  let ranContainer = false;
  try {
    for (const w of plan.repos) {
      if (gitVerify(w.sourceRepo, 'HEAD')) {
        run('git', ['-C', w.sourceRepo, 'branch', plan.name]);
        done.push({ kind: 'branch', repo: w.repo });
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
    if (!plan.container) {
      return {
        name: plan.name,
        repos: plan.repos.map((w) => ({ repo: w.repo, branch: w.branch, worktree: w.worktree })),
        container: null,
        ports: [],
      };
    }
    const c = plan.container;
    const mountSource = resolveMountSource();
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
          run('git', ['-C', step.sourceRepo, 'worktree', 'remove', '--force', step.path]);
        else if (step.kind === 'branch')
          run('git', [
            '-C',
            path.join(workspaceRoot() ?? path.dirname(PRODUCT_ROOT), step.repo),
            'branch',
            '-D',
            plan.name,
          ]);
      } catch {}
    }
    const root = envsRoot();
    if (root) {
      try {
        const envDir = path.join(root, plan.name);
        if (existsSync(envDir) && readdirSync(envDir).length === 0)
          rmSync(envDir, { recursive: true, force: true });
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
    if (gitVerify(w.sourceRepo, `refs/heads/${plan.name}`)) {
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
      ports = readRepoSettings(path.join(root, dir))?.ports;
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

export function envList() {
  const root = workspaceRoot();
  if (!root) return [];
  const discovered = discoverRepositories(root);
  const configuredRanges = configuredPortRanges(root, discovered);
  const branchRoot = envsRoot();
  if (!branchRoot) return [];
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
        const worktree = envWorktreePath(name, dir);
        return { repo: dir, worktree, exists: existsSync(worktree) };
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

export function buildEnvTool() {
  return sdk.defineTool({
    name: 'env',
    label: 'Dev environments',
    description: [
      'Manage dev environments: one environment = a git branch + its worktrees under .branch/<name>/ + an optional sandbox container sf-dev-<name>.',
      'Repositories are discovered, not a fixed list: every direct, non-hidden subdirectory of the workspace root containing .git is one (sorted by name).',
      'repo (add) selects them by directory name — a list (a single name is accepted too); pair is the alias for pi-agent-studio + StudioFramework and is the default; pas, sf and qs stay as aliases; an unknown name fails loud listing the discovered repositories.',
      'Each repository may carry .pas/env-tool.json (all fields optional): {"sandbox": {"image": "<tag>", "memory": "<docker syntax>"}, "nodeModules": true, "ports": {"<app>": [lo, hi]}} — a missing file means no settings, malformed JSON fails loud naming the file.',
      'add creates the branch and the worktrees (a repository without commits gets an orphan worktree via git worktree add --orphan -b), copies node_modules into the worktrees whose settings declare nodeModules:true, then docker runs the sandbox with the workspace mount and STUDIO_BOX=devbox.',
      'The container image comes from the first repository setting that declares one and the memory from the first that declares one, else the tool default (8g) — the image and memory arguments override; no repository declares an image → no container; the sandbox argument overrides that default (false → no container, no mount resolution, no docker call; the result carries container: null and ports: []).',
      'Ports come from the settings of the selected repositories (union across the set; duplicate app names are an error) — add publishes one review port per app, the lowest of its range the engine accepts (-p p:p, same number inside and outside); publish:false publishes nothing.',
      'The /workspace mount source resolves as WORKSPACE_HOST_DIR, else the /workspace mount of the running pas container — add fails loud when neither resolves (container adds only).',
      'rm (docker rm -f the container, remove the worktrees, git branch -d — git refuses unmerged refs; a branch without a ref, e.g. an orphan worktree never committed, is a note),',
      'ls (each .branch dir with container state, its existing worktrees and the published ports classified against the configured ranges).',
      'The consultant and the coordinator companion own environments: create before working on a branch, remove on merge-back or when the user says clean your leftovers.',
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
        typebox.Type.Array(typebox.Type.String(), {
          description:
            'repository directory names under the workspace root; a single name is accepted too (pair, pas, sf, qs are aliases)',
        }),
      ),
      sandbox: typebox.Type.Optional(
        typebox.Type.Boolean({
          description:
            'create the sandbox container (add; default follows the env-tool settings — container iff an image is declared; false means no container and no docker call)',
        }),
      ),
      memory: typebox.Type.Optional(
        typebox.Type.String({
          description: 'container memory cap, docker syntax (add, overrides the env-tool settings)',
        }),
      ),
      image: typebox.Type.Optional(
        typebox.Type.String({ description: 'sandbox image tag (add, overrides the env-tool settings)' }),
      ),
      publish: typebox.Type.Optional(
        typebox.Type.Boolean({
          description: 'publish review ports for the apps in the box (add, default true)',
        }),
      ),
    }),
    async execute(_callId, params) {
      try {
        if (params.command === 'add') {
          const plan = planEnvAdd({
            name: params.name,
            repo: params.repo ?? 'pair',
            sandbox: params.sandbox,
            memory: params.memory,
            image: params.image,
            publish: params.publish ?? true,
          });
          return { content: [{ type: 'text', text: JSON.stringify(executeEnvAdd(plan), null, 2) }] };
        }
        if (params.command === 'rm') {
          if (!params.name) throw new Error('rm requires name');
          return {
            content: [{ type: 'text', text: JSON.stringify(executeEnvRm(planEnvRm(params.name)), null, 2) }],
          };
        }
        const text = JSON.stringify(envList(), null, 2);
        const warnings = takeSettingsWarnings().map((w) => `warning: ${w}`);
        return { content: [{ type: 'text', text: [text, ...warnings].join('\n') }] };
      } catch (e) {
        throw new Error(`env ${params.command} failed: ${e?.message ?? e}`);
      }
    },
  });
}
