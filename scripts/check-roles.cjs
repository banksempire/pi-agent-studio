const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');
const { leakRefs } = require('./lib/skill-guard.cjs');
const { SHIPPED_ROLES, shippedRolePath } = require('./lib/shipped-roles.cjs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-'));
Object.assign(process.env, xdgIsolationEnv(TMP));
delete process.env.PI_SDK_DIR;

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const REPO = path.join(TMP, 'repo');
const REPO_ROLES = path.join(REPO, '.pas', 'roles');
const PROJ = path.join(REPO, 'proj');
const PROJECT_SKILLS = path.join(PROJ, '.pi', 'skills');
const AGENT_DIR = path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio', 'agent');
const USER_SKILLS = path.join(AGENT_DIR, 'skills');
const USER_ROLES = path.join(AGENT_DIR, 'roles');
const ABOVE_ROLES = path.join(TMP, '.pas', 'roles');
const INJ_PROJ = path.join(REPO, 'injection-proj');
const SESSIONS_ROOT = path.join(TMP, 'sessions');
const PRODUCT_CONSULTANT = path.join(PRODUCT_ROOT, 'roles', 'consultant.md');
const PRODUCT_LIBRARIAN = path.join(PRODUCT_ROOT, 'roles', 'librarian.md');

const CONSULTANT_FIRST_SENTENCE =
  "You are the owner's consultant: the main agent of this pi-agent-studio session.";
const CONSULTANT_CONTRACT_PHRASES = [
  'Judge the size',
  'Small work',
  'no sub-agents',
  'A direction change',
  'interview',
  'same page',
  'record it on the forum',
  'go or no-go',
  'tag flip',
  'coordinator companion',
  'development-pipeline',
  'exit report',
  'symptom and the environment facts',
  "owner's order",
  'Check the code, the EPs, the conventions and the forum before asking',
  'Stop and report',
  'Never merge a dev branch into main on your own initiative',
  'plain English',
  'emoji',
  'rides the report',
];
const WORKSPACE_CONSULTANT_BODY = 'WORKSPACE-CONSULTANT-CONTRACT-TEXT';
const INJECTION_CONSULTANT_BODY = 'WORKSPACE-INJECTION-CONSULTANT-CONTRACT-TEXT';
const BROKEN_YAML = '---\nname: consultant\ndescription: "unterminated\n---\n\nbroken\n';

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
const errorOfAsync = async (promise) => {
  try {
    await promise;
    return null;
  } catch (e) {
    return String(e?.message ?? e);
  }
};
const captureRun = async (fn) => {
  const lines = [];
  const realConsoleError = console.error;
  console.error = (...args) => lines.push(args.map((a) => String(a)).join(' '));
  let result = null;
  let error = null;
  try {
    result = await fn();
  } catch (e) {
    error = String(e?.message ?? e);
  } finally {
    console.error = realConsoleError;
  }
  return { result, error, lines };
};
const roleMd = ({ name, description, tier, mode, tools, body }) => {
  const lines = ['---', `name: ${name}`, `description: ${JSON.stringify(description)}`, `tier: ${tier}`];
  if (mode !== undefined) lines.push(`mode: ${mode}`);
  if (tools !== undefined) lines.push(`tools: [${tools.map((t) => JSON.stringify(t)).join(', ')}]`);
  lines.push('---', '', body, '');
  return lines.join('\n');
};
const writeRoleFile = (dir, fileName, spec = {}) => {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, fileName);
  fs.writeFileSync(file, roleMd({ name: path.basename(fileName, '.md'), ...spec }));
  return file;
};
const writeSkill = (root, name, description) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${name}\n`,
  );
  return dir;
};
const findCompanionTranscripts = (root, companion) => {
  const target = `comp.${companion}.jsonl`;
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name === target) hits.push(p);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return hits;
};
const findWorkTranscripts = (root) => {
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.startsWith('work.')) hits.push(p);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return hits;
};
const tierFixture = () => ({
  high: { model: 'stub/stub-pro', thinking: 'high' },
  mid: null,
  low: { model: 'stub/stub-flash', thinking: 'low' },
});

(async () => {
  console.log(
    'check:roles — roles are markdown files (four locations, precedence and shadowing, re-read per call, malformed files, unknown-role errors, leak guard, session-role injection, no team file)',
  );

  const { discoverSkills, loadRoles, readRoleFile } = await import(
    pathToFileURL(path.join(NEST, 'roles.mjs')).href
  );
  const engine = await import(pathToFileURL(path.join(NEST, 'workflow-engine.mjs')).href);
  const injection = await import(pathToFileURL(path.join(NEST, 'skills-injection.mjs')).href);
  const { layoutPaths } = await import(pathToFileURL(path.join(NEST, 'layout.mjs')).href);
  const { createSubagentManager, mainAgentToolNames } = await import(
    pathToFileURL(path.join(NEST, 'subagents.mjs')).href
  );
  const { sdk } = await import(pathToFileURL(path.join(NEST, 'sdk-bridge.mjs')).href);

  fs.mkdirSync(path.join(REPO, '.git'), { recursive: true });
  fs.mkdirSync(PROJ, { recursive: true });
  fs.mkdirSync(INJ_PROJ, { recursive: true });
  fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
  writeSkill(PROJECT_SKILLS, 'proj-probe', 'project fixture skill');
  writeSkill(USER_SKILLS, 'user-probe', 'user fixture skill');

  report(
    'the suite runs on the real SDK (parseFrontmatter and DefaultResourceLoader present)',
    typeof sdk.parseFrontmatter === 'function' && typeof sdk.DefaultResourceLoader === 'function',
    JSON.stringify([typeof sdk.parseFrontmatter, typeof sdk.DefaultResourceLoader]),
  );

  const skills = discoverSkills({ cwd: PROJ });
  const byName = new Map(skills.map((s) => [s.name, s]));
  const productNames = ['development-pipeline', 'forum', 'pi-studio-services'];
  report(
    'discoverSkills finds the three product skills with filePath under the package skills directory',
    productNames.every((n) => byName.get(n)?.filePath === path.join(PRODUCT_ROOT, 'skills', n, 'SKILL.md')),
    JSON.stringify([...byName.keys()].sort()),
  );
  report(
    'discoverSkills finds the project fixture skill (.pi/skills)',
    byName.get('proj-probe')?.filePath === path.join(PROJECT_SKILLS, 'proj-probe', 'SKILL.md'),
    byName.get('proj-probe')?.filePath ?? 'missing',
  );
  report(
    'discoverSkills finds the user fixture skill (agent/skills)',
    byName.get('user-probe')?.filePath === path.join(USER_SKILLS, 'user-probe', 'SKILL.md'),
    byName.get('user-probe')?.filePath ?? 'missing',
  );

  const shippedNames = Object.keys(SHIPPED_ROLES).sort();
  const clean = loadRoles({ cwd: PROJ });
  report(
    'loadRoles resolves exactly the six shipped roles',
    Object.keys(SHIPPED_ROLES).length === 6 &&
      JSON.stringify([...clean.roles.keys()].sort()) === JSON.stringify(shippedNames),
    JSON.stringify([...clean.roles.keys()].sort()),
  );
  report(
    'every shipped role matches its SHIPPED_ROLES tier and its shippedRolePath file',
    shippedNames.every(
      (n) =>
        clean.roles.get(n)?.tier === SHIPPED_ROLES[n].tier &&
        clean.roles.get(n)?.file === shippedRolePath(n, PRODUCT_ROOT),
    ),
    JSON.stringify(shippedNames.filter((n) => clean.roles.get(n)?.file !== shippedRolePath(n, PRODUCT_ROOT))),
  );
  report(
    'every shipped role carries a non-empty description and prompt',
    shippedNames.every(
      (n) =>
        clean.roles.get(n)?.description.trim().length > 0 && clean.roles.get(n)?.prompt.trim().length > 0,
    ),
    JSON.stringify(shippedNames.filter((n) => !clean.roles.get(n)?.description.trim())),
  );
  report(
    'the consultant contract opens with its first sentence in the loaded role and the product file',
    clean.roles.get('consultant')?.prompt.startsWith(CONSULTANT_FIRST_SENTENCE) &&
      readRoleFile(PRODUCT_CONSULTANT).prompt.startsWith(CONSULTANT_FIRST_SENTENCE),
    JSON.stringify(clean.roles.get('consultant')?.prompt.slice(0, 80)),
  );
  report(
    'the consultant contract is carried in full by the loaded consultant prompt',
    CONSULTANT_CONTRACT_PHRASES.every((phrase) => clean.roles.get('consultant')?.prompt.includes(phrase)),
    JSON.stringify(
      CONSULTANT_CONTRACT_PHRASES.filter((phrase) => !clean.roles.get('consultant')?.prompt.includes(phrase)),
    ),
  );
  const coordinator = clean.roles.get('coordinator');
  report(
    'the coordinator role is tier high, mode write, with every main-agent tool except ask',
    coordinator?.tier === 'high' &&
      coordinator?.mode === 'write' &&
      JSON.stringify([...(coordinator?.tools ?? [])].sort()) ===
        JSON.stringify(
          mainAgentToolNames()
            .filter((n) => n !== 'ask')
            .sort(),
        ),
    JSON.stringify(coordinator ?? null),
  );
  const librarian = clean.roles.get('librarian');
  report(
    'the librarian role is read with the url-read grant and a prompt naming its tool and citations',
    librarian?.mode === 'read' &&
      JSON.stringify(librarian?.tools) === '["url-read"]' &&
      librarian?.prompt.includes('url-read') &&
      librarian?.prompt.includes('forum://post/'),
    JSON.stringify(librarian ?? null),
  );
  report(
    'every shipped role other than the coordinator and the librarian is read mode with no tools',
    shippedNames
      .filter((n) => n !== 'coordinator' && n !== 'librarian')
      .every((n) => {
        const entry = clean.roles.get(n);
        return entry?.mode === 'read' && Array.isArray(entry?.tools) && entry.tools.length === 0;
      }),
    JSON.stringify(shippedNames.map((n) => [n, clean.roles.get(n)?.mode, clean.roles.get(n)?.tools])),
  );
  report(
    'shadowedRoles, shadowed skills and problems are empty for a cwd with no workspace roles',
    clean.shadowedRoles.length === 0 && clean.shadowed.length === 0 && clean.problems.length === 0,
    JSON.stringify({
      shadowedRoles: clean.shadowedRoles,
      shadowed: clean.shadowed,
      problems: clean.problems,
    }),
  );

  const wsRoles = path.join(PROJ, '.pas', 'roles');
  const cwdRoleFile = writeRoleFile(wsRoles, 'cwd-role.md', {
    description: 'cwd role',
    tier: 'low',
    body: 'CWD-ROLE-CONTRACT-TEXT',
  });
  const wsConsultantFile = writeRoleFile(wsRoles, 'consultant.md', {
    description: 'workspace consultant',
    tier: 'high',
    body: WORKSPACE_CONSULTANT_BODY,
  });
  const bothCwdFile = writeRoleFile(wsRoles, 'both-levels.md', {
    description: 'cwd level',
    tier: 'low',
    body: 'CWD-LEVEL-CONTRACT-TEXT',
  });
  const everywhereCwdFile = writeRoleFile(wsRoles, 'everywhere.md', {
    description: 'workspace level',
    tier: 'low',
    body: 'WORKSPACE-LEVEL-CONTRACT-TEXT',
  });
  const ancestorRoleFile = writeRoleFile(REPO_ROLES, 'ancestor-role.md', {
    description: 'ancestor role',
    tier: 'low',
    body: 'ANCESTOR-ROLE-CONTRACT-TEXT',
  });
  const bothAncestorFile = writeRoleFile(REPO_ROLES, 'both-levels.md', {
    description: 'ancestor level',
    tier: 'low',
    body: 'ANCESTOR-LEVEL-CONTRACT-TEXT',
  });
  const aboveRoleFile = writeRoleFile(ABOVE_ROLES, 'above-role.md', {
    description: 'above the repo root',
    tier: 'low',
    body: 'ABOVE-ROLE-CONTRACT-TEXT',
  });
  const userLibrarianFile = writeRoleFile(USER_ROLES, 'librarian.md', {
    description: 'user librarian',
    tier: 'mid',
    body: 'USER-LIBRARIAN-CONTRACT-TEXT',
  });
  const everywhereUserFile = writeRoleFile(USER_ROLES, 'everywhere.md', {
    description: 'user level',
    tier: 'low',
    body: 'USER-LEVEL-CONTRACT-TEXT',
  });
  const projSkillRoleFile = writeRoleFile(
    path.join(PROJECT_SKILLS, 'proj-probe', 'roles'),
    'proj-skill-role.md',
    {
      description: 'project skill role',
      tier: 'mid',
      body: 'PROJECT-SKILL-ROLE-CONTRACT-TEXT',
    },
  );
  const userSkillRoleFile = writeRoleFile(
    path.join(USER_SKILLS, 'user-probe', 'roles'),
    'user-skill-role.md',
    {
      description: 'user skill role',
      tier: 'mid',
      body: 'USER-SKILL-ROLE-CONTRACT-TEXT',
    },
  );
  const clashProjSkill = writeSkill(
    PROJECT_SKILLS,
    'clash-proj',
    'project fixture skill for the skill-level role clash',
  );
  const clashUserSkill = writeSkill(
    USER_SKILLS,
    'clash-user',
    'user fixture skill for the skill-level role clash',
  );
  const clashProjRoleFile = writeRoleFile(path.join(clashProjSkill, 'roles'), 'skill-clash.md', {
    description: 'project level',
    tier: 'low',
    body: 'PROJECT-CLASH-CONTRACT-TEXT',
  });
  const clashUserRoleFile = writeRoleFile(path.join(clashUserSkill, 'roles'), 'skill-clash.md', {
    description: 'user level',
    tier: 'low',
    body: 'USER-CLASH-CONTRACT-TEXT',
  });

  const firstRun = await captureRun(async () => loadRoles({ cwd: PROJ }));
  const secondRun = await captureRun(async () => loadRoles({ cwd: PROJ }));
  const first = firstRun.result;
  const roles = first.roles;
  const roleShadowLines = firstRun.lines.filter((line) => line.startsWith("[pi-nest] role '"));
  report(
    'skill roles load from a project skill, a user skill and the product skills with their SKILL.md owner',
    roles.get('proj-skill-role')?.file === projSkillRoleFile &&
      roles.get('proj-skill-role')?.skill === path.join(PROJECT_SKILLS, 'proj-probe', 'SKILL.md') &&
      roles.get('user-skill-role')?.file === userSkillRoleFile &&
      roles.get('user-skill-role')?.skill === path.join(USER_SKILLS, 'user-probe', 'SKILL.md') &&
      roles.get('explorer')?.file === shippedRolePath('explorer', PRODUCT_ROOT) &&
      roles.get('explorer')?.skill ===
        path.join(PRODUCT_ROOT, 'skills', 'development-pipeline', 'SKILL.md') &&
      roles.get('reviewer')?.file === shippedRolePath('reviewer', PRODUCT_ROOT) &&
      roles.get('reviewer')?.skill === path.join(PRODUCT_ROOT, 'skills', 'development-pipeline', 'SKILL.md'),
    JSON.stringify({ proj: roles.get('proj-skill-role'), user: roles.get('user-skill-role') }),
  );
  report(
    'workspace .pas/roles loads from cwd and from an ancestor inside the repo (closest-first)',
    roles.get('cwd-role')?.file === cwdRoleFile &&
      roles.get('ancestor-role')?.file === ancestorRoleFile &&
      roles.get('both-levels')?.file === bothCwdFile,
    JSON.stringify([
      roles.get('cwd-role')?.file,
      roles.get('ancestor-role')?.file,
      roles.get('both-levels')?.file,
    ]),
  );
  report(
    'a .pas/roles in an ancestor above the .git repository root is not seen',
    !roles.has('above-role') && fs.existsSync(aboveRoleFile),
    roles.has('above-role') ? roles.get('above-role').file : 'absent',
  );
  report(
    'user agent/roles loads and beats the product roles dir (librarian)',
    roles.get('librarian')?.file === userLibrarianFile &&
      roles.get('librarian')?.prompt === 'USER-LIBRARIAN-CONTRACT-TEXT',
    JSON.stringify(roles.get('librarian')?.file),
  );
  report(
    'workspace .pas/roles/consultant.md replaces the product consultant',
    roles.get('consultant')?.file === wsConsultantFile &&
      roles.get('consultant')?.prompt === WORKSPACE_CONSULTANT_BODY,
    JSON.stringify(roles.get('consultant')?.file),
  );
  report(
    'first-found-wins: workspace beats user beats product (everywhere resolves at the cwd path)',
    roles.get('everywhere')?.file === everywhereCwdFile,
    JSON.stringify(roles.get('everywhere')?.file),
  );
  const shadowPairs = new Map(first.shadowedRoles.map((s) => [s.name, s]));
  report(
    'shadowedRoles names loser and winner for consultant, librarian, both-levels, everywhere and skill-clash',
    first.shadowedRoles.length === 5 &&
      shadowPairs.get('consultant')?.winnerPath === wsConsultantFile &&
      shadowPairs.get('consultant')?.loserPath === PRODUCT_CONSULTANT &&
      shadowPairs.get('librarian')?.winnerPath === userLibrarianFile &&
      shadowPairs.get('librarian')?.loserPath === PRODUCT_LIBRARIAN &&
      shadowPairs.get('both-levels')?.winnerPath === bothCwdFile &&
      shadowPairs.get('both-levels')?.loserPath === bothAncestorFile &&
      shadowPairs.get('everywhere')?.winnerPath === everywhereCwdFile &&
      shadowPairs.get('everywhere')?.loserPath === everywhereUserFile,
    JSON.stringify(first.shadowedRoles),
  );
  report(
    'each shadowed role is logged once naming loser and winner',
    roleShadowLines.length === 5 &&
      first.shadowedRoles.every((s) => {
        const matching = roleShadowLines.filter((line) =>
          line.includes(`${s.loserPath} is shadowed by ${s.winnerPath}`),
        );
        return matching.length === 1;
      }),
    JSON.stringify(roleShadowLines),
  );
  report(
    'the shadow line is not repeated on re-read',
    secondRun.lines.filter((line) => line.startsWith("[pi-nest] role '")).length === 0,
    JSON.stringify(secondRun.lines),
  );
  report(
    'a skill-level collision resolves by the skill level (project skill role beats a user skill role)',
    roles.get('skill-clash')?.file === clashProjRoleFile &&
      first.shadowedRoles.some(
        (s) =>
          s.name === 'skill-clash' && s.winnerPath === clashProjRoleFile && s.loserPath === clashUserRoleFile,
      ),
    JSON.stringify(first.shadowedRoles.filter((s) => s.name === 'skill-clash')),
  );

  const brokenSkill = writeSkill(PROJECT_SKILLS, 'broken', 'broken fixture skill');
  const brokenRoles = path.join(brokenSkill, 'roles');
  const malformedCases = [
    ['c1-no-frontmatter.md', 'plain text without frontmatter\n', 'no frontmatter'],
    [
      'c2-invalid-yaml.md',
      '---\nname: c2-invalid-yaml\ndescription: "unterminated\n---\n\nbody\n',
      'invalid frontmatter YAML',
    ],
    [
      'c3-no-name.md',
      '---\ndescription: "d"\ntier: low\n---\n\nbody\n',
      "frontmatter 'name' must be a non-empty string",
    ],
    [
      'c4-bad-name.md',
      '---\nname: Bad_Name\ndescription: "d"\ntier: low\n---\n\nbody\n',
      'frontmatter \'name\' "Bad_Name" must match',
    ],
    [
      'c5-stem-mismatch.md',
      '---\nname: other-name\ndescription: "d"\ntier: low\n---\n\nbody\n',
      'must equal the file stem',
    ],
    [
      'c6-no-description.md',
      '---\nname: c6-no-description\ntier: low\n---\n\nbody\n',
      "frontmatter 'description' must be a non-empty string",
    ],
    [
      'c7-bad-tier.md',
      '---\nname: c7-bad-tier\ndescription: "d"\ntier: huge\n---\n\nbody\n',
      "frontmatter 'tier' must be one of",
    ],
    [
      'c8-bad-mode.md',
      '---\nname: c8-bad-mode\ndescription: "d"\ntier: low\nmode: rw\n---\n\nbody\n',
      "frontmatter 'mode' must be one of",
    ],
    [
      'c9-bad-tools.md',
      '---\nname: c9-bad-tools\ndescription: "d"\ntier: low\ntools: url-read\n---\n\nbody\n',
      "frontmatter 'tools' must be an array of tool names",
    ],
    [
      'c10-empty-body.md',
      '---\nname: c10-empty-body\ndescription: "d"\ntier: low\n---\n\n   \n',
      'prompt body must be a non-empty string',
    ],
    [
      'c11-leading-blank.md',
      '\n---\nname: c11-leading-blank\ndescription: "d"\ntier: low\n---\n\nbody\n',
      'no frontmatter',
    ],
  ];
  const underRoot = process.getuid?.() === 0;
  const unreadableFile = writeRoleFile(brokenRoles, 'c0-unreadable.md', {
    description: 'unreadable probe',
    tier: 'low',
    body: 'C0-CONTRACT-TEXT',
  });
  const brokenFiles = [];
  if (underRoot) {
    report('an unreadable role file lands in problems (skipped under root)', true, 'skipped under root');
  } else {
    fs.chmodSync(unreadableFile, 0o000);
    brokenFiles.push({ file: unreadableFile, fragment: 'unreadable' });
  }
  for (const [fileName, content, fragment] of malformedCases) {
    const file = path.join(brokenRoles, fileName);
    fs.writeFileSync(file, content);
    brokenFiles.push({ file, fragment });
  }
  const quirkyRoles = path.join(writeSkill(PROJECT_SKILLS, 'quirky', 'quirky fixture skill'), 'roles');
  fs.mkdirSync(quirkyRoles, { recursive: true });
  const bomFile = path.join(quirkyRoles, 'bom.md');
  fs.writeFileSync(bomFile, `\uFEFF---\nname: bom\ndescription: "d"\ntier: low\n---\n\nBOM-CONTRACT-TEXT\n`);
  const crlfFile = path.join(quirkyRoles, 'crlf.md');
  fs.writeFileSync(
    crlfFile,
    '---\r\nname: crlf\r\ndescription: "d"\r\ntier: low\r\n---\r\n\r\nCRLF-CONTRACT-TEXT\r\n',
  );
  const loneCrFile = path.join(quirkyRoles, 'lone-cr.md');
  fs.writeFileSync(
    loneCrFile,
    '---\rname: lone-cr\rdescription: "d"\rtier: low\r---\r\rLONE-CR-CONTRACT-TEXT\r',
  );

  const brokenRun = await captureRun(async () => loadRoles({ cwd: PROJ }));
  const brokenAgainRun = await captureRun(async () => loadRoles({ cwd: PROJ }));
  const brokenLoad = brokenRun.result;
  const problemByFile = new Map(brokenLoad.problems.map((p) => [p.file, p.message]));
  report(
    'each malformed role file lands in problems with a distinguishing message and its role is absent',
    brokenLoad.problems.length === brokenFiles.length &&
      brokenFiles.every(({ file, fragment }) => (problemByFile.get(file) ?? '').includes(fragment)) &&
      brokenFiles.every(({ file }) => !brokenLoad.roles.has(path.basename(file, '.md'))),
    JSON.stringify(brokenLoad.problems),
  );
  report(
    'each malformed role file is logged once across two loads',
    brokenRun.lines.filter((line) => line.startsWith('[pi-nest] role file')).length === brokenFiles.length &&
      brokenFiles.every(({ file }) => brokenRun.lines.filter((line) => line.includes(file)).length === 1),
    JSON.stringify(brokenRun.lines),
  );
  report(
    'a re-read over the same broken files adds no role-file problem line',
    brokenAgainRun.lines.filter((line) => line.startsWith('[pi-nest] role file')).length === 0,
    JSON.stringify(brokenAgainRun.lines),
  );
  report(
    'problems arrive in discovery order with the first broken file first',
    brokenLoad.problems[0]?.file === brokenFiles[0].file,
    JSON.stringify(brokenLoad.problems[0]),
  );
  report(
    'a BOM-prefixed, a CRLF and a lone-CR role file parse like the SDK parses them (roles, not problems)',
    ['bom', 'crlf', 'lone-cr'].every(
      (n) =>
        brokenLoad.roles.get(n)?.file === path.join(quirkyRoles, `${n}.md`) &&
        brokenLoad.roles.get(n)?.prompt.endsWith('CONTRACT-TEXT') &&
        !brokenLoad.problems.some((p) => p.file === path.join(quirkyRoles, `${n}.md`)),
    ),
    JSON.stringify(['bom', 'crlf', 'lone-cr'].map((n) => brokenLoad.roles.get(n)?.prompt)),
  );
  fs.rmSync(path.join(PROJECT_SKILLS, 'quirky'), { recursive: true, force: true });

  const askManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === 'p1' ? { sessionManager: { getCwd: () => PROJ } } : null),
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    resolveTierConfig: tierFixture,
  });
  const askTool = askManager.toolsFor('p1').find((t) => t.name === 'ask');
  const wfMalformedError = await errorOfAsync(
    askManager.runWorkflow('p1', { nodes: [{ id: 'a', prompt: 'x', role: 'explorer' }] }),
  );
  const askMalformedError = await errorOfAsync(
    askTool.execute('c1', { companion: 'scout', message: 'hi', role: 'explorer' }),
  );
  report(
    'runWorkflow throws role file(s) malformed naming the first problem file',
    wfMalformedError ===
      `role file(s) malformed: ${brokenLoad.problems[0].file}: ${brokenLoad.problems[0].message}`,
    wfMalformedError ?? 'no throw',
  );
  report(
    'the ask tool throws role file(s) malformed naming the first problem file and creates no companion transcript',
    askMalformedError ===
      `role file(s) malformed: ${brokenLoad.problems[0].file}: ${brokenLoad.problems[0].message}` &&
      findCompanionTranscripts(SESSIONS_ROOT, 'scout').length === 0,
    askMalformedError ?? 'no throw',
  );

  fs.chmodSync(unreadableFile, 0o644);
  for (const [fileName] of malformedCases) {
    fs.writeFileSync(
      path.join(brokenRoles, fileName),
      roleMd({
        name: path.basename(fileName, '.md'),
        description: 'recovered probe',
        tier: 'low',
        body: `${path.basename(fileName, '.md').toUpperCase()}-CONTRACT-TEXT`,
      }),
    );
  }
  const recovered = loadRoles({ cwd: PROJ });
  report(
    'the load recovers after every broken file is fixed (problems empty, roles resolve)',
    recovered.problems.length === 0 &&
      recovered.roles.get('c0-unreadable')?.file === unreadableFile &&
      recovered.roles.get('c10-empty-body')?.file === path.join(brokenRoles, 'c10-empty-body.md'),
    JSON.stringify(recovered.problems),
  );
  fs.rmSync(brokenSkill, { recursive: true, force: true });

  const lateSkill = writeSkill(PROJECT_SKILLS, 'late', 'late fixture skill');
  const lateRoles = path.join(lateSkill, 'roles');
  report(
    'loadRoles sees no late-role while the fixture skill has no roles directory',
    !loadRoles({ cwd: PROJ }).roles.has('late-role'),
  );
  const lateRoleFile = writeRoleFile(lateRoles, 'late-role.md', {
    description: 'late probe',
    tier: 'low',
    body: 'LATE-ROLE-CONTRACT-TEXT',
  });
  const withLate = loadRoles({ cwd: PROJ }).roles;
  report(
    'a role file written into a fixture skill roles directory resolves on the next loadRoles (re-read per call)',
    withLate.get('late-role')?.file === lateRoleFile &&
      withLate.get('late-role')?.tier === 'low' &&
      withLate.get('late-role')?.skill === path.join(lateSkill, 'SKILL.md'),
    JSON.stringify(withLate.get('late-role')),
  );
  fs.rmSync(lateRoleFile);
  report(
    'a role file removed from a fixture skill roles directory disappears on the next loadRoles',
    !loadRoles({ cwd: PROJ }).roles.has('late-role'),
  );
  writeRoleFile(lateRoles, 'late-role.md', {
    description: 'late probe',
    tier: 'low',
    body: 'LATE-ROLE-CONTRACT-TEXT',
  });

  const symlinkSource = writeRoleFile(path.join(TMP, 'symlink-src'), 'linked-role.md', {
    description: 'symlink source role',
    tier: 'low',
    body: 'LINKED-ROLE-CONTRACT-TEXT',
  });
  const linkedRoleFile = path.join(lateRoles, 'linked-role.md');
  fs.symlinkSync(symlinkSource, linkedRoleFile);
  const withLinked = loadRoles({ cwd: PROJ }).roles;
  report(
    'a symlinked role file resolves like the file it points to',
    withLinked.get('linked-role')?.file === linkedRoleFile &&
      withLinked.get('linked-role')?.skill === path.join(lateSkill, 'SKILL.md') &&
      withLinked.get('linked-role')?.name === 'linked-role' &&
      withLinked.get('linked-role')?.prompt === 'LINKED-ROLE-CONTRACT-TEXT',
    JSON.stringify(withLinked.get('linked-role')),
  );
  fs.rmSync(linkedRoleFile);
  fs.rmSync(symlinkSource);
  if (underRoot) {
    report(
      'an unreadable roles directory lands in problems (skipped under root)',
      true,
      'skipped under root',
    );
  } else {
    fs.chmodSync(REPO_ROLES, 0o000);
    let unreadableDirRun = null;
    try {
      unreadableDirRun = await captureRun(async () => loadRoles({ cwd: PROJ }));
    } finally {
      fs.chmodSync(REPO_ROLES, 0o755);
    }
    report(
      'an unreadable roles directory lands in problems with unreadable roles directory',
      unreadableDirRun.result.problems.some(
        (p) => p.file === REPO_ROLES && p.message.includes('unreadable roles directory'),
      ),
      JSON.stringify(unreadableDirRun.result.problems),
    );
  }

  const listing = loadRoles({ cwd: PROJ });
  const vRole = engine.validateSpec(
    { nodes: [{ id: 'a', prompt: 'x', role: 'reviewer' }] },
    listing.roles,
    listing.shadowed,
    listing.shadowedRoles,
  );
  report(
    'validateSpec resolves a shipped role (prompt as roleContract, tier, no roleMode/roleTools fields)',
    vRole.ok &&
      vRole.normalized.nodes[0].role === 'reviewer' &&
      vRole.normalized.nodes[0].roleContract === listing.roles.get('reviewer').prompt &&
      vRole.normalized.nodes[0].roleTier === 'high' &&
      !('roleMode' in vRole.normalized.nodes[0]) &&
      !('roleTools' in vRole.normalized.nodes[0]),
    vRole.error ?? JSON.stringify(vRole.normalized?.nodes?.[0]),
  );
  const vGhost = engine.validateSpec(
    { nodes: [{ id: 'a', prompt: 'x', role: 'no-such-role' }] },
    listing.roles,
    listing.shadowed,
    listing.shadowedRoles,
  );
  report(
    'an unknown role fails listing shipped roles with their shippedRolePath files',
    !vGhost.ok &&
      vGhost.error.includes("unknown role 'no-such-role'") &&
      vGhost.error.includes(`explorer (${shippedRolePath('explorer', PRODUCT_ROOT)})`) &&
      vGhost.error.includes(`reviewer (${shippedRolePath('reviewer', PRODUCT_ROOT)})`),
    vGhost.error ?? 'accepted',
  );
  report(
    'the unknown-role listing names fixture roles with their role file paths',
    !vGhost.ok &&
      vGhost.error.includes(`late-role (${lateRoleFile})`) &&
      vGhost.error.includes(`consultant (${wsConsultantFile})`),
    vGhost.error ?? 'accepted',
  );
  const vNone = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 'no-such-role' }] }, new Map());
  report(
    'validateSpec with no roles lists none',
    !vNone.ok && vNone.error.includes('roles: none'),
    vNone.error ?? 'accepted',
  );
  const vCustom = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 'custom' }] }, listing.roles);
  report(
    'custom alone fails validation (satisfies nothing)',
    !vCustom.ok && vCustom.error.includes('a tier, or a role'),
    vCustom.error ?? 'accepted',
  );
  const vType = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 7 }] }, listing.roles);
  report(
    'a non-string role is rejected',
    !vType.ok && vType.error.includes('role must be a string'),
    vType.error ?? 'accepted',
  );

  const askUnknownError = await errorOfAsync(
    askTool.execute('c2', { companion: 'scout2', message: 'hi', role: 'nope' }),
  );
  report(
    'the ask tool rejects an unknown role listing discoverable roles with their files',
    askUnknownError?.startsWith("unknown role 'nope' (roles: ") &&
      askUnknownError.includes(`late-role (${lateRoleFile})`) &&
      askUnknownError.includes(`coder (${shippedRolePath('coder', PRODUCT_ROOT)})`),
    askUnknownError ?? 'no throw',
  );
  report(
    'the failed unknown-role ask created no companion transcript',
    findCompanionTranscripts(SESSIONS_ROOT, 'scout2').length === 0,
    JSON.stringify(findCompanionTranscripts(SESSIONS_ROOT, 'scout2')),
  );

  const sessionOnlyDir = path.join(TMP, 'session-only');
  const sessionRoleFile = writeRoleFile(path.join(sessionOnlyDir, 'roles'), 'session-role.md', {
    description: 'session probe',
    tier: 'high',
    body: 'SESSION-ROLE-CONTRACT-TEXT',
  });
  fs.writeFileSync(
    path.join(sessionOnlyDir, 'SKILL.md'),
    '---\nname: session-only\ndescription: "session-only fixture skill"\n---\n\n# session-only\n',
  );
  const sessionOnlySkill = {
    name: 'session-only',
    description: 'd',
    filePath: path.join(sessionOnlyDir, 'SKILL.md'),
    baseDir: sessionOnlyDir,
  };
  const sessionLoader = { getSkills: () => ({ skills: [sessionOnlySkill], diagnostics: [] }) };
  const sessionRoles = loadRoles({ cwd: PROJ, resourceLoader: sessionLoader }).roles;
  report(
    'a session resource loader is preferred over the public enumeration (its skill roles load, no product skill roles)',
    JSON.stringify(discoverSkills({ cwd: PROJ, resourceLoader: sessionLoader })) ===
      JSON.stringify([sessionOnlySkill]) &&
      sessionRoles.get('session-role')?.file === sessionRoleFile &&
      sessionRoles.get('session-role')?.skill === sessionOnlySkill.filePath &&
      !sessionRoles.has('explorer') &&
      !sessionRoles.has('reviewer'),
    JSON.stringify([...sessionRoles.entries()]),
  );
  const sessionParent = {
    sessionManager: { getCwd: () => PROJ },
    resourceLoader: sessionLoader,
  };
  const sessionAskManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === 'p2' ? sessionParent : null),
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    resolveTierConfig: tierFixture,
  });
  const sessionAskTool = sessionAskManager.toolsFor('p2').find((t) => t.name === 'ask');
  const sessionAskError = await errorOfAsync(
    sessionAskTool.execute('c3', { companion: 'scout3', message: 'hi', role: 'nope' }),
  );
  report(
    "the ask tool resolves roles through the parent session's own resource loader",
    sessionAskError?.startsWith("unknown role 'nope' (roles: ") &&
      sessionAskError.includes(`session-role (${sessionRoleFile})`) &&
      !sessionAskError.includes('coder') &&
      findCompanionTranscripts(SESSIONS_ROOT, 'scout3').length === 0,
    sessionAskError ?? 'no throw',
  );
  const sessionWfError = await errorOfAsync(
    sessionAskManager.runWorkflow('p2', { nodes: [{ id: 'a', prompt: 'x', role: 'nope' }] }),
  );
  report(
    "runWorkflow resolves roles through the parent session's own resource loader and creates no child transcript",
    typeof sessionWfError === 'string' &&
      sessionWfError.includes("unknown role 'nope' (roles: ") &&
      sessionWfError.includes(`session-role (${sessionRoleFile})`) &&
      !sessionWfError.includes('coder') &&
      findWorkTranscripts(SESSIONS_ROOT).length === 0,
    sessionWfError ?? 'no throw',
  );

  const pipelineShadowSkill = writeSkill(
    PROJECT_SKILLS,
    'development-pipeline',
    'project fixture shadowing the role-shipping product development-pipeline skill',
  );
  const productPipelineSkill = path.join(PRODUCT_ROOT, 'skills', 'development-pipeline', 'SKILL.md');
  const projectPipelineSkill = path.join(pipelineShadowSkill, 'SKILL.md');
  const shadowNote = `shadowed skills: development-pipeline - ${productPipelineSkill} is shadowed by ${projectPipelineSkill}, its roles are not loaded`;
  const shadowedRun = await captureRun(async () => loadRoles({ cwd: PROJ }));
  const shadowedLoad = shadowedRun.result;
  report(
    'a same-named project skill shadowing the product development-pipeline skill removes its roles and is reported',
    !shadowedLoad.roles.has('coder') &&
      JSON.stringify(shadowedLoad.shadowed) ===
        JSON.stringify([
          { name: 'development-pipeline', winnerPath: projectPipelineSkill, loserPath: productPipelineSkill },
        ]),
    JSON.stringify(shadowedLoad.shadowed),
  );
  const shadowV = engine.validateSpec(
    { nodes: [{ id: 'a', prompt: 'x', role: 'coder' }] },
    shadowedLoad.roles,
    shadowedLoad.shadowed,
    shadowedLoad.shadowedRoles,
  );
  report(
    'validateSpec names the shadowed skill alongside the shadowed roles in the unknown-role error',
    !shadowV.ok &&
      shadowV.error.includes("unknown role 'coder'") &&
      shadowV.error.includes(shadowNote) &&
      shadowV.error.includes('shadowed roles:'),
    shadowV.error ?? 'accepted',
  );
  const shadowAskError = await errorOfAsync(
    askTool.execute('c4', { companion: 'scout4', message: 'hi', role: 'coder' }),
  );
  report(
    'the ask tool names the shadowing in the unknown-role error and creates no companion',
    shadowAskError?.includes("unknown role 'coder'") &&
      shadowAskError.includes(shadowNote) &&
      shadowAskError.includes('shadowed roles:') &&
      findCompanionTranscripts(SESSIONS_ROOT, 'scout4').length === 0,
    shadowAskError ?? 'no throw',
  );
  const shadowWfError = await errorOfAsync(
    askManager.runWorkflow('p1', { nodes: [{ id: 'a', prompt: 'x', role: 'coder' }] }),
  );
  report(
    'runWorkflow names the shadowing in the unknown-role error and creates no child',
    typeof shadowWfError === 'string' &&
      shadowWfError.includes('invalid workflow spec:') &&
      shadowWfError.includes(shadowNote) &&
      shadowWfError.includes('shadowed roles:') &&
      findWorkTranscripts(SESSIONS_ROOT).length === 0,
    shadowWfError ?? 'no throw',
  );
  fs.rmSync(pipelineShadowSkill, { recursive: true, force: true });

  const leakFailures = [];
  for (const [roleName, entry] of Object.entries(SHIPPED_ROLES)) {
    const file = shippedRolePath(roleName, PRODUCT_ROOT);
    const hits = leakRefs(entry.skill ?? roleName, fs.readFileSync(file, 'utf8'));
    if (hits.length > 0) leakFailures.push(`${roleName}: ${hits.join(', ')}`);
  }
  report(
    'every shipped role file (product roles/*.md and skills/*/roles/*.md) passes the leak guard',
    leakFailures.length === 0,
    JSON.stringify(leakFailures),
  );
  const leakySkill = writeSkill(PROJECT_SKILLS, 'leaky', 'leaky fixture skill');
  const leakyRoleFile = writeRoleFile(path.join(leakySkill, 'roles'), 'leaky-role.md', {
    description: 'lives in /workspace/x',
    tier: 'low',
    body: 'LEAKY-CONTRACT-TEXT',
  });
  report(
    'a fixture role file containing a workspace path is reported by the leak guard (red/green probe)',
    leakRefs('leaky', fs.readFileSync(leakyRoleFile, 'utf8')).includes('/workspace/ path'),
    JSON.stringify(leakRefs('leaky', fs.readFileSync(leakyRoleFile, 'utf8'))),
  );
  fs.rmSync(leakySkill, { recursive: true, force: true });

  const forumShadowSkill = writeSkill(
    PROJECT_SKILLS,
    'forum',
    'project fixture shadowing the role-less product forum skill',
  );
  const productForumSkill = path.join(PRODUCT_ROOT, 'skills', 'forum', 'SKILL.md');
  const projectForumSkill = path.join(forumShadowSkill, 'SKILL.md');
  const forumRun = await captureRun(async () => loadRoles({ cwd: PROJ }));
  report(
    'a skill-name collision is logged once naming both skills and the roles set is unaffected',
    forumRun.lines.filter((line) => line.includes('is shadowed by')).length === 1 &&
      forumRun.lines[0]?.includes(projectForumSkill) &&
      forumRun.lines[0]?.includes(`${productForumSkill} is shadowed by`) &&
      shippedNames.every((n) => forumRun.result.roles.has(n)) &&
      forumRun.result.roles.get('consultant')?.file === wsConsultantFile,
    JSON.stringify(forumRun.lines),
  );
  const userForumSkill = writeSkill(
    USER_SKILLS,
    'forum',
    'user fixture shadowing both the project and the product forum skills',
  );
  const forumAgainRun = await captureRun(async () => {
    await loadRoles({ cwd: PROJ });
    await loadRoles({ cwd: PROJ });
  });
  report(
    'a collision with different paths is logged again per pair and a re-read adds no line',
    forumAgainRun.lines.filter((line) => line.includes('is shadowed by')).length === 2 &&
      forumAgainRun.lines.every((line) => line.includes(userForumSkill)) &&
      forumAgainRun.lines.some((line) => line.includes(`${productForumSkill} is shadowed by`)) &&
      forumAgainRun.lines.some((line) => line.includes(`${projectForumSkill} is shadowed by`)),
    JSON.stringify(forumAgainRun.lines),
  );
  fs.rmSync(forumShadowSkill, { recursive: true, force: true });
  fs.rmSync(userForumSkill, { recursive: true, force: true });

  const quietDir = path.join(PROJECT_SKILLS, 'quiet');
  fs.mkdirSync(quietDir, { recursive: true });
  const quietSkillPath = path.join(quietDir, 'SKILL.md');
  fs.writeFileSync(quietSkillPath, '---\nname: quiet\n---\n\n# quiet\n');
  const quietRun = await captureRun(async () => loadRoles({ cwd: PROJ }));
  report(
    'a skill the harness drops with a warning (no description) is logged once naming its SKILL.md',
    quietRun.lines.filter((line) => line.startsWith('[pi-nest] skill diagnostic:')).length === 1 &&
      quietRun.lines.some((line) => line.includes(quietSkillPath)),
    JSON.stringify(quietRun.lines),
  );
  fs.rmSync(quietDir, { recursive: true, force: true });

  report(
    'no team file was written under the isolated config home',
    !fs.existsSync(path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio', 'team.json')),
    JSON.stringify(fs.readdirSync(path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio'))),
  );
  report(
    'the team defaults, loader and suite entry are gone',
    !fs.existsSync(path.join(PRODUCT_ROOT, 'team.default.json')) &&
      !fs.existsSync(path.join(NEST, 'team.mjs')) &&
      !fs.existsSync(path.join(PRODUCT_ROOT, 'scripts', 'check-team.cjs')),
  );
  const lp = layoutPaths();
  report(
    'layoutPaths has userRolesDir at <configDir>/pi-agent-studio/agent/roles and no teamPath',
    lp.userRolesDir === path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio', 'agent', 'roles') &&
      !('teamPath' in lp),
    JSON.stringify([lp.userRolesDir, Object.keys(lp)]),
  );
  const pkg = JSON.parse(fs.readFileSync(path.join(PRODUCT_ROOT, 'package.json'), 'utf8'));
  report(
    'package.json runs check:roles and no check:team',
    pkg.scripts['check:roles'] === 'node scripts/check-roles.cjs' && !('check:team' in pkg.scripts),
    JSON.stringify([pkg.scripts['check:roles'] ?? null, pkg.scripts['check:team'] ?? null]),
  );

  const expectedConsultantPrompt = readRoleFile(shippedRolePath('consultant', PRODUCT_ROOT)).prompt;
  const injRoles = path.join(INJ_PROJ, '.pas', 'roles');
  const baseRun = await captureRun(async () => injection.buildMainSessionResourceOptions(INJ_PROJ));
  const baseOptions = baseRun.result;
  const baseAppends = baseOptions.resourceLoader.getAppendSystemPrompt();
  report(
    'buildMainSessionResourceOptions appends the product consultant body to the system prompt',
    Array.isArray(baseAppends) && baseAppends[baseAppends.length - 1] === expectedConsultantPrompt,
    JSON.stringify([baseAppends.length, String(baseAppends[baseAppends.length - 1]).slice(0, 60)]),
  );
  const injConsultantFile = writeRoleFile(injRoles, 'consultant.md', {
    description: 'injection workspace consultant',
    tier: 'high',
    body: INJECTION_CONSULTANT_BODY,
  });
  const wsRun = await captureRun(async () => injection.buildMainSessionResourceOptions(INJ_PROJ));
  const wsOptions = wsRun.result;
  const wsAppends = wsOptions.resourceLoader.getAppendSystemPrompt();
  report(
    'a workspace .pas/roles/consultant.md body wins over the product consultant body',
    Array.isArray(wsAppends) && wsAppends[wsAppends.length - 1] === INJECTION_CONSULTANT_BODY,
    JSON.stringify([wsAppends.length, String(wsAppends[wsAppends.length - 1]).slice(0, 60)]),
  );
  fs.writeFileSync(injConsultantFile, BROKEN_YAML);
  const wsBroken = await captureRun(async () => injection.buildMainSessionResourceOptions(INJ_PROJ));
  report(
    'a malformed workspace consultant rejects the session start naming the file',
    wsBroken.error?.startsWith(`role file ${injConsultantFile} is malformed:`),
    wsBroken.error ?? 'no throw',
  );
  fs.rmSync(injConsultantFile);
  const userConsultantFile = path.join(USER_ROLES, 'consultant.md');
  fs.writeFileSync(userConsultantFile, BROKEN_YAML);
  const userBroken = await captureRun(async () => injection.buildMainSessionResourceOptions(INJ_PROJ));
  report(
    'a malformed user agent/roles/consultant.md rejects the session start naming the file',
    userBroken.error?.startsWith(`role file ${userConsultantFile} is malformed:`),
    userBroken.error ?? 'no throw',
  );
  fs.rmSync(userConsultantFile);
  const brokenOtherFile = writeRoleFile(injRoles, 'broken-other.md', {
    description: 'broken other',
    tier: 'low',
    body: 'X',
  });
  fs.writeFileSync(brokenOtherFile, BROKEN_YAML);
  const unrelatedRun = await captureRun(async () => injection.buildMainSessionResourceOptions(INJ_PROJ));
  report(
    'a malformed unrelated workspace role file is logged and does not fail the session start',
    unrelatedRun.error === null &&
      unrelatedRun.result.resourceLoader.getAppendSystemPrompt().at(-1) === expectedConsultantPrompt &&
      unrelatedRun.lines.some((line) =>
        line.startsWith(`[pi-nest] role file ${brokenOtherFile} is malformed`),
      ),
    JSON.stringify([unrelatedRun.error, unrelatedRun.lines]),
  );
  fs.rmSync(brokenOtherFile);
  fs.rmSync(injRoles, { recursive: true, force: true });
  const plainOptions = await injection.buildSessionResourceOptions(INJ_PROJ);
  const plainAppends = plainOptions.resourceLoader.getAppendSystemPrompt();
  report(
    'buildSessionResourceOptions carries no consultant body',
    Array.isArray(plainAppends) && plainAppends.length === 0,
    JSON.stringify(plainAppends),
  );

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? 'check:roles FAILED' : 'check:roles OK');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  fs.rmSync(TMP, { recursive: true, force: true });
  console.error(err);
  process.exit(1);
});
