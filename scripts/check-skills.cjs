const fs = require('node:fs');
const path = require('node:path');

const PRODUCT_ROOT = path.join(__dirname, '..');
const PRODUCT_SKILLS = path.join(PRODUCT_ROOT, 'skills');

const SKILLS = ['pdca', 'debug', 'pi-studio-services', 'forum'];
const GENERIC_NON_PRODUCT_PAIR_SKILLS = new Set(['pdca', 'debug', 'forum']);
const ROLE_SKILLS = ['pdca', 'debug'];
const VALID_TIERS = new Set(['high', 'mid', 'low']);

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

function leakRefs(name, content) {
  const hits = [];
  if (content.includes('/workspace/')) hits.push('/workspace/ path');
  if (content.includes('/home/')) hits.push('/home/ path');
  if (/\bmbp\b/.test(content)) hits.push('machine hostname mbp');
  if (/PI_STUDIO_FORUM_DIR|PI_STUDIO_SESSIONS|PI_STUDIO_STATE_DIR|PI_STUDIO_CONFIG_DIR/.test(content))
    hits.push('removed path-type env var');
  if (/1700\d|1701\d|7494|8494|8495/.test(content)) hits.push('hardcoded port');
  if (/quant-studio|qs-server|\bQS_/.test(content)) hits.push('quant-studio reference');
  if (/states\/forum/.test(content)) hits.push('stale states/forum path');
  if (/(?<!git )worktree (?:add-task|rm-task|add\b|rm\b)/.test(content))
    hits.push('removed CLI worktree command');
  if (/biome check/.test(content)) hits.push('workspace-specific biome check');
  if (GENERIC_NON_PRODUCT_PAIR_SKILLS.has(name) && /StudioFramework/.test(content))
    hits.push('StudioFramework reference in generic skill');
  return hits;
}

(async () => {
  const { report, isFailed } = makeReporter();
  const ancestorSkillDirs = ancestorProjectSkillDirs(PRODUCT_ROOT);
  console.log('pi-agent-studio product skills guard');
  console.log(
    'rules: product skills must have valid frontmatter, pass workspace/machine leak checks, ship valid roles.json',
    'where declared, and never be shadowed by duplicate copies under an ancestor .pi/skills directory',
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
      .flatMap((dir) => [path.join(dir, name, 'SKILL.md'), path.join(dir, name, 'roles.json')])
      .filter((p) => fs.existsSync(p));
    report(
      `${name}: no duplicate copy in ancestor .pi/skills shadowing the product skill`,
      shadows.length === 0,
      shadows.join(', '),
    );

    if (ROLE_SKILLS.includes(name)) {
      const productRoles = path.join(PRODUCT_SKILLS, name, 'roles.json');
      report(`${name}: product roles.json exists`, fs.existsSync(productRoles), productRoles);
      if (fs.existsSync(productRoles)) {
        const rawRoles = fs.readFileSync(productRoles, 'utf-8');
        let rolesObj = null;
        let parseErr = '';
        try {
          rolesObj = JSON.parse(rawRoles);
        } catch (err) {
          parseErr = String(err?.message ?? err);
        }
        const entries =
          rolesObj && typeof rolesObj.roles === 'object' && rolesObj.roles !== null
            ? Object.entries(rolesObj.roles)
            : [];
        const validEntries =
          entries.length > 0 &&
          entries.every(
            ([, entry]) =>
              entry &&
              typeof entry === 'object' &&
              VALID_TIERS.has(entry.tier) &&
              typeof entry.contract === 'string' &&
              entry.contract.trim() !== '',
          );
        report(
          `${name}: product roles.json valid with non-empty role entries`,
          parseErr === '' && validEntries,
          parseErr || `roles=${entries.map(([k]) => k).join(',')}`,
        );
        const roleRefs = leakRefs(name, rawRoles);
        report(
          `${name}: product roles.json free of machine/workspace leaks`,
          roleRefs.length === 0,
          roleRefs.join(', '),
        );
      }
    }
  }

  process.exit(isFailed() ? 1 : 0);
})();
