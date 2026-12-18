import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { layoutPaths } from './layout.mjs';
import { sdk } from './sdk-bridge.mjs';
import { productRolesDir, productSkillsDir, sessionSkillPaths } from './skills-injection.mjs';

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const TIERS = ['high', 'mid', 'low'];
const MODES = ['read', 'write'];

const LOGGED_DIAGNOSTICS = new Set();

function logOnce(key, line) {
  if (LOGGED_DIAGNOSTICS.has(key)) return;
  LOGGED_DIAGNOSTICS.add(key);
  console.error(line);
}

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

function malformed(filePath, problem) {
  return new Error(`role file ${filePath} is malformed: ${problem}`);
}

export function readRoleFile(filePath, skill = null) {
  const stem = path.basename(filePath, path.extname(filePath));
  let content;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (e) {
    throw malformed(filePath, `unreadable (${String(e?.message ?? e)})`);
  }
  const normalized = content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  if (!normalized.startsWith('---')) throw malformed(filePath, 'no frontmatter');
  if (normalized.indexOf('\n---', 3) === -1) {
    throw malformed(filePath, 'unterminated frontmatter (no closing ---)');
  }
  let parsed;
  try {
    parsed = sdk.parseFrontmatter(normalized) ?? {};
  } catch (e) {
    throw malformed(filePath, `invalid frontmatter YAML (${String(e?.message ?? e)})`);
  }
  const fm =
    parsed && typeof parsed.frontmatter === 'object' && parsed.frontmatter !== null ? parsed.frontmatter : {};
  const body = typeof parsed.body === 'string' ? parsed.body : '';
  if (typeof fm.name !== 'string' || !fm.name.trim()) {
    throw malformed(filePath, `frontmatter 'name' must be a non-empty string`);
  }
  if (!NAME_RE.test(fm.name)) {
    throw malformed(filePath, `frontmatter 'name' ${JSON.stringify(fm.name)} must match ${NAME_RE.source}`);
  }
  if (fm.name !== stem) {
    throw malformed(filePath, `frontmatter 'name' '${fm.name}' must equal the file stem '${stem}'`);
  }
  if (typeof fm.description !== 'string' || !fm.description.trim()) {
    throw malformed(filePath, `frontmatter 'description' must be a non-empty string`);
  }
  if (!TIERS.includes(fm.tier)) {
    throw malformed(filePath, `frontmatter 'tier' must be one of ${TIERS.join('|')}`);
  }
  if (fm.mode !== undefined && !MODES.includes(fm.mode)) {
    throw malformed(filePath, `frontmatter 'mode' must be one of ${MODES.join('|')}`);
  }
  if (
    fm.tools !== undefined &&
    (!Array.isArray(fm.tools) || fm.tools.some((t) => typeof t !== 'string' || !t.trim()))
  ) {
    throw malformed(filePath, `frontmatter 'tools' must be an array of tool names`);
  }
  if (!body.trim()) throw malformed(filePath, 'prompt body must be a non-empty string');
  return {
    name: fm.name,
    description: fm.description,
    prompt: body,
    tier: fm.tier,
    mode: fm.mode ?? 'read',
    tools: Array.isArray(fm.tools) ? [...fm.tools] : [],
    file: filePath,
    skill: skill ?? null,
  };
}

function listRoleMdFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { files: [], problem: null };
    return {
      files: [],
      problem: { file: dir, message: `unreadable roles directory (${e?.code ?? String(e?.message ?? e)})` },
    };
  }
  const files = [];
  for (const entry of entries) {
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        isFile = statSync(path.join(dir, entry.name)).isFile();
      } catch {
        isFile = false;
      }
    }
    if (isFile && entry.name.endsWith('.md')) files.push(path.join(dir, entry.name));
  }
  files.sort();
  return { files, problem: null };
}

export function workspaceRoleDirs(cwd) {
  const dirs = [];
  let dir = path.resolve(cwd);
  for (;;) {
    dirs.push(path.join(dir, '.pas', 'roles'));
    if (existsSync(path.join(dir, '.git'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirs;
}

function skillLevelOf(skill) {
  const base = typeof skill?.baseDir === 'string' ? skill.baseDir : '';
  const productDir = productSkillsDir();
  if (base && (base === productDir || base.startsWith(productDir + path.sep))) return 'product';
  const agentDir = layoutPaths().agentDir;
  if (base && (base === agentDir || base.startsWith(agentDir + path.sep))) return 'user';
  if (skill?.sourceInfo?.scope === 'user') return 'user';
  return 'workspace';
}

function problemMessageOf(e, filePath) {
  const prefix = `role file ${filePath} is malformed: `;
  const text = String(e?.message ?? e);
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

export function loadRoles({ cwd = process.cwd(), resourceLoader = null } = {}) {
  if (typeof sdk.parseFrontmatter !== 'function') {
    throw new Error('pi SDK exposes no parseFrontmatter - role files cannot be read');
  }
  const discovered = discoverSkillsWithDiagnostics({ cwd, resourceLoader });
  const workspaceSkills = [];
  const userSkills = [];
  const productSkills = [];
  for (const skill of discovered.skills) {
    const level = skillLevelOf(skill);
    if (level === 'product') productSkills.push(skill);
    else if (level === 'user') userSkills.push(skill);
    else workspaceSkills.push(skill);
  }
  const sources = [];
  for (const dir of workspaceRoleDirs(cwd)) sources.push({ dir, skill: null });
  for (const skill of workspaceSkills) {
    sources.push({ dir: path.join(skill.baseDir, 'roles'), skill: skill.filePath });
  }
  sources.push({ dir: layoutPaths().userRolesDir, skill: null });
  for (const skill of userSkills) {
    sources.push({ dir: path.join(skill.baseDir, 'roles'), skill: skill.filePath });
  }
  sources.push({ dir: productRolesDir(), skill: null });
  for (const skill of productSkills) {
    sources.push({ dir: path.join(skill.baseDir, 'roles'), skill: skill.filePath });
  }
  const roles = new Map();
  const shadowedRoles = [];
  const problems = [];
  for (const source of sources) {
    const listed = listRoleMdFiles(source.dir);
    if (listed.problem) {
      const { file, message } = listed.problem;
      problems.push({ file, message });
      logOnce(`role-problem|${file}|${message}`, `[pi-nest] role file ${file} is malformed: ${message}`);
    }
    for (const file of listed.files) {
      let entry;
      try {
        entry = readRoleFile(file, source.skill);
      } catch (e) {
        const message = problemMessageOf(e, file);
        problems.push({ file, message });
        logOnce(`role-problem|${file}|${message}`, `[pi-nest] role file ${file} is malformed: ${message}`);
        continue;
      }
      const owner = roles.get(entry.name);
      if (owner) {
        shadowedRoles.push({ name: entry.name, winnerPath: owner.file, loserPath: file });
        logOnce(
          `role-shadow|${entry.name}|${owner.file}|${file}`,
          `[pi-nest] role '${entry.name}' - ${file} is shadowed by ${owner.file}`,
        );
        continue;
      }
      roles.set(entry.name, entry);
    }
  }
  return {
    roles,
    shadowed: shadowedSkills(discovered.diagnostics),
    shadowedRoles,
    problems,
  };
}
