import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const REPO_ALIASES = {
  pair: ['pi-agent-studio', 'StudioFramework'],
  pas: ['pi-agent-studio'],
  sf: ['StudioFramework'],
  qs: ['quant-studio'],
  wep: ['enhancement-proposals'],
};

const NESTED_PARENTS = ['references'];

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
