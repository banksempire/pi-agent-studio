import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { layoutPaths } from './layout.mjs';

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const TIERS = ['high', 'mid', 'low'];
const MODES = ['read', 'write'];

export function defaultTeamPath() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../team.default.json');
}

function roleProblem(role) {
  if (typeof role !== 'object' || role === null || Array.isArray(role))
    return 'each role must be a JSON object';
  if (typeof role.name !== 'string' || !NAME_RE.test(role.name))
    return `role name ${JSON.stringify(role?.name ?? null)} must match ${NAME_RE.source}`;
  if (typeof role.description !== 'string' || !role.description.trim())
    return `role '${role.name}': description must be a non-empty string`;
  if (typeof role.prompt !== 'string' || !role.prompt.trim())
    return `role '${role.name}': prompt must be a non-empty string`;
  if (!TIERS.includes(role.tier)) return `role '${role.name}': tier must be one of ${TIERS.join('|')}`;
  if (role.mode !== undefined && !MODES.includes(role.mode))
    return `role '${role.name}': mode must be one of ${MODES.join('|')}`;
  if (
    role.tools !== undefined &&
    (!Array.isArray(role.tools) || role.tools.some((t) => typeof t !== 'string' || !t.trim()))
  )
    return `role '${role.name}': tools must be an array of tool names`;
  return null;
}

export function loadTeam() {
  const { configDir, teamPath } = layoutPaths();
  const defaultPath = defaultTeamPath();
  mkdirSync(configDir, { recursive: true });
  if (!existsSync(teamPath)) writeFileSync(teamPath, readFileSync(defaultPath));
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(teamPath, 'utf8'));
  } catch (e) {
    throw new Error(`team file ${teamPath} is malformed: invalid JSON (${String(e?.message ?? e)})`);
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Array.isArray(parsed.roles)
  ) {
    throw new Error(`team file ${teamPath} is malformed: must be a JSON object with a "roles" array`);
  }
  const roles = new Map();
  for (const role of parsed.roles) {
    const problem = roleProblem(role);
    if (problem) throw new Error(`team file ${teamPath} is malformed: ${problem}`);
    if (roles.has(role.name))
      throw new Error(`team file ${teamPath} is malformed: duplicate role name '${role.name}'`);
    roles.set(role.name, {
      name: role.name,
      description: role.description,
      prompt: role.prompt,
      tier: role.tier,
      mode: role.mode ?? 'read',
      tools: Array.isArray(role.tools) ? [...role.tools] : [],
    });
  }
  return { path: teamPath, roles, defaultPath };
}
