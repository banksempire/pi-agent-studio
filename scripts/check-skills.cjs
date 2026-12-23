const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { leakRefs, crossSkillRoleRefs, GENERIC_NON_PRODUCT_PAIR_SKILLS } = require('./lib/skill-guard.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const PRODUCT_SKILLS = path.join(PRODUCT_ROOT, 'skills');

const SKILLS = ['development-pipeline', 'instruction-writing', 'pi-studio-services', 'forum'];
const ROLE_SKILLS = SKILLS.filter((name) => fs.existsSync(path.join(PRODUCT_SKILLS, name, 'roles')));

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

function listRoleFiles(skillDir) {
  const rolesDir = path.join(skillDir, 'roles');
  if (!fs.existsSync(rolesDir)) return [];
  return fs
    .readdirSync(rolesDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name)
    .sort()
    .map((name) => path.join(rolesDir, name));
}

function listReferenceFiles(skillDir) {
  const referenceDir = path.join(skillDir, 'reference');
  if (!fs.existsSync(referenceDir)) return [];
  return fs
    .readdirSync(referenceDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name)
    .sort()
    .map((name) => path.join(referenceDir, name));
}

function ancestorProjectSkillDirs(startDir) {
  const dirs = [];
  let cur = path.dirname(path.resolve(startDir));
  while (true) {
    for (const leaf of ['.pi', '.agents']) {
      const candidate = path.join(cur, leaf, 'skills');
      if (fs.existsSync(candidate)) dirs.push(candidate);
    }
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
    'rules: product skills must have valid frontmatter, pass workspace/machine leak checks, ship',
    'markdown role files that parse and pass the leak guard, keep reference files leak-free, reference',
    'only their own roles, and never be shadowed by duplicate copies under an ancestor .pi/skills or',
    '.agents/skills directory',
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
      `${name}: no duplicate copy in ancestor .pi/skills or .agents/skills shadowing the product skill`,
      shadows.length === 0,
      shadows.join(', '),
    );
  }

  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'check-skills-ancestor-'));
  try {
    const agentSkills = path.join(probeRoot, 'repo', '.agents', 'skills', 'demo');
    fs.mkdirSync(agentSkills, { recursive: true });
    fs.writeFileSync(
      path.join(agentSkills, 'SKILL.md'),
      '---\nname: demo\ndescription: probe\n---\n\nprobe\n',
    );
    const found = ancestorProjectSkillDirs(path.join(probeRoot, 'repo', 'src'));
    report(
      'the ancestor walk sees a copy under an ancestor .agents/skills',
      found.includes(path.join(probeRoot, 'repo', '.agents', 'skills')),
      JSON.stringify(found),
    );
  } finally {
    fs.rmSync(probeRoot, { recursive: true, force: true });
  }

  console.log('markdown role-file guards');
  const retired = SKILLS.map((name) => path.join(PRODUCT_SKILLS, name, 'roles.json')).filter((p) =>
    fs.existsSync(p),
  );
  report('no product skill ships a roles.json (retired format)', retired.length === 0, retired.join(', '));

  const shippedRoleFiles = [
    ...listRoleFiles(PRODUCT_ROOT),
    ...SKILLS.flatMap((name) => listRoleFiles(path.join(PRODUCT_SKILLS, name))),
  ];
  const rolesJsonHits = shippedRoleFiles
    .filter((file) => fs.readFileSync(file, 'utf-8').includes('roles.json'))
    .map((file) => path.relative(PRODUCT_ROOT, file));
  report(
    'no shipped role file (roles/, skills/*/roles/) mentions the retired roles.json',
    rolesJsonHits.length === 0,
    rolesJsonHits.join(', '),
  );

  const { readRoleFile } = await import(
    pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'roles.mjs')).href
  );
  const ownership = new Map();
  for (const name of ROLE_SKILLS) {
    const files = listRoleFiles(path.join(PRODUCT_SKILLS, name));
    report(
      `${name}: roles/ directory carries at least one role file`,
      files.length >= 1,
      `${files.length} files`,
    );
    for (const file of files) {
      const stem = path.basename(file, path.extname(file));
      const text = fs.readFileSync(file, 'utf-8');
      let entry = null;
      let error = null;
      try {
        entry = readRoleFile(file, path.join(PRODUCT_SKILLS, name, 'SKILL.md'));
      } catch (e) {
        error = e;
      }
      report(
        `${name}: role file ${stem} parses through readRoleFile`,
        entry !== null,
        error ? String(error.message ?? error) : '',
      );
      if (entry) {
        report(
          `${name}: role file ${stem} name equals the file stem`,
          entry.name === stem,
          `name=${entry.name}`,
        );
        ownership.set(entry.name, name);
      }
      const roleRefs = leakRefs(name, text);
      report(
        `${name}: role file ${stem} free of machine/workspace leaks`,
        roleRefs.length === 0,
        roleRefs.join(', '),
      );
    }
  }

  for (const name of SKILLS) {
    const skillPath = path.join(PRODUCT_SKILLS, name, 'SKILL.md');
    if (!fs.existsSync(skillPath)) continue;
    const parts = [fs.readFileSync(skillPath, 'utf-8')];
    for (const file of listRoleFiles(path.join(PRODUCT_SKILLS, name))) {
      parts.push(fs.readFileSync(file, 'utf-8'));
    }
    for (const file of listReferenceFiles(path.join(PRODUCT_SKILLS, name))) {
      const text = fs.readFileSync(file, 'utf-8');
      parts.push(text);
      const refs = leakRefs(name, text);
      report(
        `${name}: reference file ${path.basename(file)} free of machine/workspace leaks`,
        refs.length === 0,
        refs.join(', '),
      );
    }
    const roleHits = crossSkillRoleRefs(parts.join('\n'), ownership, name);
    report(
      `${name}: references no other skill's role (SKILL.md and role files)`,
      roleHits.length === 0,
      JSON.stringify(roleHits),
    );
  }

  const probeOwnership = new Map([['coder', 'development-pipeline']]);
  const probeHits = crossSkillRoleRefs('spawn coder now', probeOwnership, 'forum');
  report(
    "the guard flags another skill's role name in a text",
    probeHits.length === 1 && probeHits[0].role === 'coder' && probeHits[0].owner === 'development-pipeline',
    JSON.stringify(probeHits),
  );
  report(
    'the guard passes a routing mention of another skill (planned work → the development-pipeline skill)',
    crossSkillRoleRefs('planned work → the development-pipeline skill', probeOwnership, 'forum').length === 0,
  );
  report(
    "the guard passes a skill's own role name",
    crossSkillRoleRefs('use coder', probeOwnership, 'development-pipeline').length === 0,
  );
  const leakProbe = leakRefs('development-pipeline', 'built with StudioFramework');
  report(
    'the leak guard flags a StudioFramework reference in every generic skill and not in the product-pair skill',
    [...GENERIC_NON_PRODUCT_PAIR_SKILLS].every((name) =>
      leakRefs(name, 'built with StudioFramework').includes('StudioFramework reference in generic skill'),
    ) && leakRefs('pi-studio-services', 'built with StudioFramework').length === 0,
    JSON.stringify(leakProbe),
  );

  process.exit(isFailed() ? 1 : 0);
})();
