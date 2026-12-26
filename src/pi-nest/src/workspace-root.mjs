import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
