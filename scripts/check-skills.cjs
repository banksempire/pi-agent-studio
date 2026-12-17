const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { leakRefs, crossSkillRoleRefs } = require('./lib/skill-guard.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const PRODUCT_SKILLS = path.join(PRODUCT_ROOT, 'skills');

const SKILLS = ['pdca', 'debug', 'pi-studio-services', 'forum'];
const ROLE_SKILLS = SKILLS.filter((name) => fs.existsSync(path.join(PRODUCT_SKILLS, name, 'roles.json')));

function makeReporter() {
  let failed = false;
  const report = (name, ok, extra = '') => {
    console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) failed = true;
  };
  return { report, isFailed: () => failed };
}

function frontmatterOf(content) {
  const m = String(content).match(/^---\n([\s\S]*?)\n---/);
  if (!m) return null;
  const fm = {};
  const raw = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^(name|description):\s*(.*)$/);
    if (kv) {
      raw[kv[1]] = kv[2].trim();
      fm[kv[1]] = kv[2].trim().replace(/^"(.*)"$/, '$1');
    }
  }
  return { fm, raw };
}

function ancestorProjectSkillDirs(startDir) {
  const dirs = [];
  let cur = path.dirname(path.resolve(startDir));
  while (true) {
    const candidate = path.join(cur, '.pi', 'skills');
    if (fs.existsSync(candidate)) dirs.push(candidate);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

(async () => {
  const { report, isFailed } = makeReporter();
  const ancestorSkillDirs = ancestorProjectSkillDirs(PRODUCT_ROOT);
  console.log('pi-agent-studio product skills guard');
  console.log(
    'rules: product skills must have valid frontmatter, pass workspace/machine leak checks,',
    'ship a valid leak-free roles.json where declared, reference only their own roles,',
    'and never be shadowed by duplicate copies under an ancestor .pi/skills directory',
  );

  for (const name of SKILLS) {
    const productPath = path.join(PRODUCT_SKILLS, name, 'SKILL.md');
    report(`${name}: product SKILL.md exists`, fs.existsSync(productPath), productPath);
    if (!fs.existsSync(productPath)) continue;

    const product = fs.readFileSync(productPath, 'utf-8');
    const parsed = frontmatterOf(product);
    const fm = parsed?.fm ?? null;
    const rawDesc = parsed?.raw?.description ?? '';
    report(`${name}: frontmatter name matches dir`, fm?.name === name, `name=${fm?.name}`);
    report(
      `${name}: frontmatter description non-empty`,
      typeof fm?.description === 'string' && fm.description.trim() !== '',
    );
    const colonSafe = !rawDesc.includes(': ') || (rawDesc.startsWith('"') && rawDesc.endsWith('"'));
    report(
      `${name}: frontmatter description YAML-safe (quoted when containing ': ')`,
      colonSafe,
      colonSafe ? '' : rawDesc.slice(0, 80),
    );
    const refs = leakRefs(name, product);
    report(`${name}: product SKILL.md free of machine/workspace leaks`, refs.length === 0, refs.join(', '));

    const shadows = ancestorSkillDirs
      .flatMap((dir) => [path.join(dir, name, 'SKILL.md')])
      .filter((p) => fs.existsSync(p));
    report(
      `${name}: no duplicate copy in ancestor .pi/skills shadowing the product skill`,
      shadows.length === 0,
      shadows.join(', '),
    );
  }

  console.log('roles.json guards');
  const { readRolesFile } = await import(
    pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'roles.mjs')).href
  );
  const ownership = new Map();
  const rolesText = new Map();
  for (const name of ROLE_SKILLS) {
    const rolesPath = path.join(PRODUCT_SKILLS, name, 'roles.json');
    const exists = fs.existsSync(rolesPath);
    report(`${name}: roles.json exists`, exists, rolesPath);
    let entries = null;
    let readError = null;
    if (exists) {
      try {
        entries = readRolesFile(rolesPath);
      } catch (e) {
        readError = e;
      }
    }
    report(
      `${name}: roles.json valid with at least one role`,
      Array.isArray(entries) && entries.length >= 1,
      readError ? String(readError.message ?? readError) : `${entries?.length ?? 0} roles`,
    );
    const text = exists ? fs.readFileSync(rolesPath, 'utf-8') : '';
    rolesText.set(name, text);
    const roleRefs = leakRefs(name, text);
    report(`${name}: roles.json free of machine/workspace leaks`, roleRefs.length === 0, roleRefs.join(', '));
    for (const entry of entries ?? []) ownership.set(entry.name, name);
  }

  for (const name of SKILLS) {
    const skillPath = path.join(PRODUCT_SKILLS, name, 'SKILL.md');
    if (!fs.existsSync(skillPath)) continue;
    const rolesJson = rolesText.get(name);
    const text = rolesJson
      ? `${fs.readFileSync(skillPath, 'utf-8')}\n${rolesJson}`
      : fs.readFileSync(skillPath, 'utf-8');
    const roleHits = crossSkillRoleRefs(text, ownership, name);
    report(
      `${name}: references no other skill's role (SKILL.md and roles.json)`,
      roleHits.length === 0,
      JSON.stringify(roleHits),
    );
  }

  const probeOwnership = new Map([['pdca-coder', 'pdca']]);
  const probeHits = crossSkillRoleRefs('spawn pdca-coder now', probeOwnership, 'debug');
  report(
    "the guard flags another skill's role name in a text",
    probeHits.length === 1 && probeHits[0].role === 'pdca-coder' && probeHits[0].owner === 'pdca',
    JSON.stringify(probeHits),
  );
  report(
    'the guard passes a routing mention of another skill (planned work → the pdca skill)',
    crossSkillRoleRefs('planned work → the pdca skill', probeOwnership, 'debug').length === 0,
  );
  report(
    "the guard passes a skill's own role name",
    crossSkillRoleRefs('use pdca-coder', probeOwnership, 'pdca').length === 0,
  );

  process.exit(isFailed() ? 1 : 0);
})();
