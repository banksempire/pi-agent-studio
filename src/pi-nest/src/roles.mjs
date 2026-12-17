import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { layoutPaths } from './layout.mjs';
import { sdk } from './sdk-bridge.mjs';
import { sessionSkillPaths } from './skills-injection.mjs';

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const TIERS = ['high', 'mid', 'low'];
const MODES = ['read', 'write'];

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

const LOGGED_DIAGNOSTICS = new Set();

function logSkillDiagnostics(diagnostics) {
  for (const d of Array.isArray(diagnostics) ? diagnostics : []) {
    if (!d || typeof d.message !== 'string') continue;
    const key = `${d.type}|${d.message}|${d.collision?.winnerPath ?? ''}|${d.collision?.loserPath ?? ''}|${d.path ?? ''}`;
    if (LOGGED_DIAGNOSTICS.has(key)) continue;
    LOGGED_DIAGNOSTICS.add(key);
    if (d.type === 'collision') {
      console.error(
        `[pi-nest] skill name collision: ${d.message} - ${d.collision?.loserPath ?? ''} is shadowed by ${d.collision?.winnerPath ?? ''}; only the winning skill is discovered`,
      );
    } else if (d.type === 'error' || d.type === 'warning') {
      console.error(`[pi-nest] skill diagnostic: ${d.message} (${d.path ?? ''})`);
    }
  }
}

export function discoverSkillsWithDiagnostics({ cwd = process.cwd(), resourceLoader = null } = {}) {
  let result;
  if (resourceLoader && typeof resourceLoader.getSkills === 'function') {
    result = resourceLoader.getSkills();
  } else {
    if (typeof sdk.loadSkills !== 'function') {
      throw new Error('pi SDK exposes no loadSkills - roles cannot be discovered');
    }
    result = sdk.loadSkills({
      cwd,
      agentDir: layoutPaths().agentDir,
      skillPaths: sessionSkillPaths(),
      includeDefaults: true,
    });
  }
  logSkillDiagnostics(result?.diagnostics);
  return {
    skills: Array.isArray(result?.skills) ? result.skills : [],
    diagnostics: Array.isArray(result?.diagnostics) ? result.diagnostics : [],
  };
}

export function discoverSkills(options = {}) {
  return discoverSkillsWithDiagnostics(options).skills;
}

export function shadowedSkills(diagnostics) {
  const out = [];
  for (const d of Array.isArray(diagnostics) ? diagnostics : []) {
    const c = d?.collision;
    if (d?.type !== 'collision' || typeof c?.winnerPath !== 'string' || typeof c?.loserPath !== 'string')
      continue;
    out.push({ name: c.name, winnerPath: c.winnerPath, loserPath: c.loserPath });
  }
  return out;
}

export function readRolesFile(filePath) {
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (e) {
    throw new Error(`roles file ${filePath} is malformed: invalid JSON (${String(e?.message ?? e)})`);
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Array.isArray(parsed.roles)
  ) {
    throw new Error(`roles file ${filePath} is malformed: must be a JSON object with a "roles" array`);
  }
  const entries = [];
  const seen = new Set();
  for (const role of parsed.roles) {
    const problem = roleProblem(role);
    if (problem) throw new Error(`roles file ${filePath} is malformed: ${problem}`);
    if (seen.has(role.name))
      throw new Error(`roles file ${filePath} is malformed: duplicate role name '${role.name}'`);
    seen.add(role.name);
    entries.push({
      name: role.name,
      description: role.description,
      prompt: role.prompt,
      tier: role.tier,
      mode: role.mode ?? 'read',
      tools: Array.isArray(role.tools) ? [...role.tools] : [],
    });
  }
  return entries;
}

export function mergeSkillRoles(skills) {
  const roles = new Map();
  for (const skill of skills) {
    const filePath = path.join(skill.baseDir, 'roles.json');
    if (!existsSync(filePath)) continue;
    for (const entry of readRolesFile(filePath)) {
      const owner = roles.get(entry.name);
      if (owner) {
        throw new Error(
          `role '${entry.name}' is defined by two skills: ${owner.skill} and ${skill.filePath} - a role name belongs to one skill (no override, no shadowing)`,
        );
      }
      roles.set(entry.name, { ...entry, skill: skill.filePath });
    }
  }
  return roles;
}

export function loadRoles({ cwd = process.cwd(), resourceLoader = null, skills = null } = {}) {
  if (skills) return { roles: mergeSkillRoles(skills), shadowed: [] };
  const discovered = discoverSkillsWithDiagnostics({ cwd, resourceLoader });
  return {
    roles: mergeSkillRoles(discovered.skills),
    shadowed: shadowedSkills(discovered.diagnostics),
  };
}
