import { existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverRepositories } from './repositories.mjs';

const NEST_SRC = path.dirname(fileURLToPath(import.meta.url));
const PRODUCT_ROOT = path.resolve(NEST_SRC, '..', '..');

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

export function containerOf(name) {
  return `sf-dev-${name}`;
}

export function primaryWorktreeFor(env) {
  const root = workspaceRoot();
  if (!root) return null;
  const branchDir = path.join(root, '.branch', env);
  const discovered = discoverRepositories(root);
  const present = discovered.filter((name) => {
    const worktree = path.join(branchDir, name);
    return existsSync(worktree) && !lstatSync(worktree).isSymbolicLink();
  });
  if (present.includes('pi-agent-studio')) return path.join(branchDir, 'pi-agent-studio');
  return present.length > 0 ? path.join(branchDir, present[0]) : null;
}
