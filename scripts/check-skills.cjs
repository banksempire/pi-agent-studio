const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PRODUCT_ROOT = path.join(__dirname, '..');
const PRODUCT_SKILLS = path.join(PRODUCT_ROOT, 'skills');
const AGENTS_SKILLS = path.join(PRODUCT_ROOT, '.agents', 'skills');
const GUARD = path.join(PRODUCT_SKILLS, 'instruction-writing', 'guard', 'check-skill-docs.mjs');
const LEAKS = path.join(PRODUCT_ROOT, 'scripts', 'skill-leaks.json');

function makeReporter() {
  let failed = false;
  const report = (name, ok, extra = '') => {
    console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) failed = true;
  };
  return { report, isFailed: () => failed };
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

function skillDirs() {
  return fs
    .readdirSync(PRODUCT_SKILLS, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(PRODUCT_SKILLS, e.name, 'SKILL.md')))
    .map((e) => path.join(PRODUCT_SKILLS, e.name))
    .sort();
}

function shippedRoleFiles() {
  const files = [];
  const productRoles = path.join(PRODUCT_ROOT, 'roles');
  if (fs.existsSync(productRoles)) {
    for (const e of fs.readdirSync(productRoles, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.md')) files.push(path.join(productRoles, e.name));
    }
  }
  for (const dir of skillDirs()) {
    const rolesDir = path.join(dir, 'roles');
    if (!fs.existsSync(rolesDir)) continue;
    for (const e of fs.readdirSync(rolesDir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.md')) files.push(path.join(rolesDir, e.name));
    }
  }
  return files.sort();
}

function runGuard(args) {
  const run = spawnSync(process.execPath, [GUARD, ...args], { encoding: 'utf8' });
  if (run.stdout) process.stdout.write(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  return run;
}

function writeSkill(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: "probe"\n---\n\n${body}\n`);
}

(async () => {
  const { report, isFailed } = makeReporter();
  console.log('pi-agent-studio product skills guard');
  console.log(
    'rules: the portable guard runs over skills/ with scripts/skill-leaks.json (structure, roles.json,',
    'cross-skill roles, forbidden terms — default-deny, the product-pair exception as data); this runner',
    'keeps the product checks: no duplicate copy under an ancestor .pi/skills or .agents/skills, no',
    'shipped role file mentioning the retired roles.json, and the leak probe over the data',
  );

  const ancestorSkillDirs = ancestorProjectSkillDirs(PRODUCT_ROOT);
  for (const dir of skillDirs()) {
    const name = path.basename(dir);
    const shadows = ancestorSkillDirs
      .flatMap((d) => path.join(d, name, 'SKILL.md'))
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

  const mentions = shippedRoleFiles().filter((file) => fs.readFileSync(file, 'utf8').includes('roles.json'));
  report(
    'no shipped role file (roles/, skills/*/roles/) mentions the retired roles.json',
    mentions.length === 0,
    mentions.join(', '),
  );

  const guardInputs = [PRODUCT_SKILLS];
  if (fs.existsSync(AGENTS_SKILLS)) guardInputs.push(AGENTS_SKILLS);
  const guard = runGuard(['--self-test', '--forbid-file', LEAKS, ...guardInputs]);
  report(
    'the portable guard passes over the product skills (structure, roles.json, cross-skill roles, forbidden terms from the data)',
    guard.status === 0,
    guard.error ? String(guard.error.message ?? guard.error) : `exit ${guard.status}`,
  );
  report(
    "the repository's .agents/skills are guarded with the product skills — frontmatter, the description cap, indexed references",
    !fs.existsSync(AGENTS_SKILLS) ||
      (guard.status === 0 &&
        /description within 600 characters — .*doc-management[/\\]SKILL\.md/.test(guard.stdout)),
    fs.existsSync(AGENTS_SKILLS)
      ? 'the description-cap line covers .agents/skills/doc-management'
      : 'no .agents/skills in this checkout',
  );

  const leakRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'check-skills-leak-'));
  try {
    const container = path.join(leakRoot, 'skills');
    writeSkill(
      path.join(container, 'generic-probe'),
      'generic-probe',
      'Built with StudioFramework and lives in /workspace/x.',
    );
    writeSkill(
      path.join(container, 'pi-studio-services'),
      'pi-studio-services',
      'Built with StudioFramework; the product pair.',
    );
    const probe = runGuard(['--forbid-file', LEAKS, container]);
    const lines = probe.stdout.split('\n');
    const flagged = (skill) => lines.filter((l) => l.includes('✗ FAIL') && l.includes(`${skill}/SKILL.md`));
    report(
      'the leak probe: a generic skill text naming a forbidden term is flagged by the data',
      flagged('generic-probe').length === 2 &&
        flagged('generic-probe').some((l) => l.includes('"/workspace/"')) &&
        flagged('generic-probe').some((l) => l.includes('"StudioFramework"')),
      flagged('generic-probe').join(' | '),
    );
    report(
      'the leak probe: the product-pair exception carries its excepted term unflagged',
      flagged('pi-studio-services').length === 0,
      flagged('pi-studio-services').join(' | ') || 'no failure on pi-studio-services',
    );
  } finally {
    fs.rmSync(leakRoot, { recursive: true, force: true });
  }

  process.exit(isFailed() ? 1 : 0);
})();
