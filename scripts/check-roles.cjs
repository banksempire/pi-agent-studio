const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');
const { leakRefs } = require('./lib/skill-guard.cjs');
const { SHIPPED_ROLES, shippedSkillPath } = require('./lib/shipped-roles.cjs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-'));
Object.assign(process.env, xdgIsolationEnv(TMP));
delete process.env.PI_SDK_DIR;

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const PROJ = path.join(TMP, 'proj');
const PROJECT_SKILLS = path.join(PROJ, '.pi', 'skills');
const USER_SKILLS = path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio', 'agent', 'skills');
const SESSIONS_ROOT = path.join(TMP, 'sessions');
const PDCA_ROLES = path.join(PRODUCT_ROOT, 'skills', 'pdca', 'roles.json');
const DEBUG_ROLES = path.join(PRODUCT_ROOT, 'skills', 'debug', 'roles.json');

const SHIPPED_TIERS = Object.fromEntries(
  Object.entries(SHIPPED_ROLES).map(([roleName, role]) => [roleName, role.tier]),
);
const skillPathFor = (roleName) => shippedSkillPath(roleName, PRODUCT_ROOT);

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
const errorOf = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return String(e?.message ?? e);
  }
};
const errorOfAsync = async (promise) => {
  try {
    await promise;
    return null;
  } catch (e) {
    return String(e?.message ?? e);
  }
};

function writeSkill(root, name, description) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${name}\n`,
  );
  return dir;
}

function findCompanionTranscripts(root, companion) {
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
}

function findWorkTranscripts(root) {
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
}

(async () => {
  console.log(
    'check:roles — roles live in skills (package, project and user skill discovery, re-read per call, collisions, malformed files, validateSpec, ask, leaks, no team file)',
  );

  const { discoverSkills, loadRoles } = await import(pathToFileURL(path.join(NEST, 'roles.mjs')).href);
  const engine = await import(pathToFileURL(path.join(NEST, 'workflow-engine.mjs')).href);

  fs.mkdirSync(PROJ, { recursive: true });
  writeSkill(PROJECT_SKILLS, 'proj-probe', 'project fixture skill');
  writeSkill(USER_SKILLS, 'user-probe', 'user fixture skill');

  const skills = discoverSkills({ cwd: PROJ });
  const byName = new Map(skills.map((s) => [s.name, s]));
  const productNames = ['pdca', 'debug', 'forum', 'pi-studio-services'];
  report(
    'discoverSkills finds the four product skills with filePath under the package skills directory',
    productNames.every((n) => byName.get(n)?.filePath === path.join(PRODUCT_ROOT, 'skills', n, 'SKILL.md')),
    JSON.stringify([...byName.keys()].sort()),
  );
  report(
    'discoverSkills finds the project fixture skill',
    byName.get('proj-probe')?.filePath === path.join(PROJECT_SKILLS, 'proj-probe', 'SKILL.md'),
    byName.get('proj-probe')?.filePath ?? 'missing',
  );
  report(
    'discoverSkills finds the user fixture skill',
    byName.get('user-probe')?.filePath === path.join(USER_SKILLS, 'user-probe', 'SKILL.md'),
    byName.get('user-probe')?.filePath ?? 'missing',
  );

  const sessionOnlyDir = path.join(TMP, 'session-only');
  fs.mkdirSync(sessionOnlyDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionOnlyDir, 'roles.json'),
    JSON.stringify({
      roles: [
        {
          name: 'session-role',
          description: 'session probe',
          prompt: 'SESSION-ROLE-CONTRACT-TEXT',
          tier: 'mid',
        },
      ],
    }),
  );
  const sessionOnlySkill = {
    name: 'session-only',
    description: 'd',
    filePath: path.join(sessionOnlyDir, 'SKILL.md'),
    baseDir: sessionOnlyDir,
  };
  const sessionLoader = { getSkills: () => ({ skills: [sessionOnlySkill], diagnostics: [] }) };
  const sessionSkills = discoverSkills({ cwd: PROJ, resourceLoader: sessionLoader });
  const sessionRoles = loadRoles({ cwd: PROJ, resourceLoader: sessionLoader }).roles;
  report(
    'a session resource loader is preferred over the public enumeration',
    JSON.stringify(sessionSkills) === JSON.stringify([sessionOnlySkill]) &&
      sessionRoles.size === 1 &&
      sessionRoles.get('session-role')?.tier === 'mid' &&
      sessionRoles.get('session-role')?.skill === sessionOnlySkill.filePath &&
      loadRoles({ cwd: PROJ, resourceLoader: { getSkills: () => ({ skills: [], diagnostics: [] }) } }).roles
        .size === 0,
    JSON.stringify([...sessionRoles.entries()]),
  );

  const { roles } = loadRoles({ cwd: PROJ });
  report(
    'loadRoles returns exactly the ten shipped roles with their tiers',
    JSON.stringify([...roles.keys()].sort()) === JSON.stringify(Object.keys(SHIPPED_TIERS).sort()) &&
      Object.entries(SHIPPED_TIERS).every(([k, t]) => roles.get(k)?.tier === t),
    JSON.stringify([...roles.keys()].sort()),
  );
  report(
    'every shipped role carries a non-empty description and prompt and its owning SKILL.md path',
    [...roles.values()].every(
      (r) =>
        r.description.trim().length > 0 && r.prompt.trim().length > 0 && r.skill === skillPathFor(r.name),
    ),
    JSON.stringify([...roles.values()].filter((r) => r.skill !== skillPathFor(r.name)).map((r) => r.name)),
  );
  const coordinator = roles.get('pdca-coordinator');
  report(
    'the pdca-coordinator role is mode write with tools containing workflow',
    coordinator?.mode === 'write' &&
      Array.isArray(coordinator?.tools) &&
      coordinator.tools.includes('workflow'),
    JSON.stringify(coordinator ?? null),
  );
  const librarian = roles.get('pdca-librarian');
  report(
    'the pdca-librarian role is read with the url-read grant and a prompt naming its tool and citations',
    librarian?.mode === 'read' &&
      JSON.stringify(librarian?.tools) === '["url-read"]' &&
      librarian?.prompt.includes('url-read') &&
      librarian?.prompt.includes('forum://post/'),
    JSON.stringify(librarian ?? null),
  );
  report(
    'every shipped role other than pdca-coordinator and pdca-librarian is read mode with no tools',
    [...roles.values()]
      .filter((r) => r.name !== 'pdca-coordinator' && r.name !== 'pdca-librarian')
      .every((r) => r.mode === 'read' && Array.isArray(r.tools) && r.tools.length === 0),
    JSON.stringify([...roles.values()].map((r) => [r.name, r.mode, r.tools])),
  );

  const lateDir = writeSkill(PROJECT_SKILLS, 'late', 'late fixture skill');
  report(
    'loadRoles sees no fixture role while the skill has no roles.json',
    !loadRoles({ cwd: PROJ }).roles.has('late-role'),
  );
  fs.writeFileSync(
    path.join(lateDir, 'roles.json'),
    JSON.stringify({
      roles: [
        { name: 'late-role', description: 'late probe', prompt: 'LATE-ROLE-CONTRACT-TEXT', tier: 'low' },
      ],
    }),
  );
  const withLate = loadRoles({ cwd: PROJ }).roles;
  report(
    'a role written to a fixture roles.json is present on the next loadRoles (re-read per call)',
    withLate.get('late-role')?.tier === 'low' &&
      withLate.get('late-role')?.skill === path.join(lateDir, 'SKILL.md'),
    JSON.stringify(withLate.get('late-role') ?? null),
  );
  fs.rmSync(path.join(lateDir, 'roles.json'));
  report(
    'a role removed from the fixture roles.json disappears on the next loadRoles',
    !loadRoles({ cwd: PROJ }).roles.has('late-role'),
  );

  const clashRoles = JSON.stringify({
    roles: [{ name: 'clash', description: 'clash probe', prompt: 'CLASH-ROLE-CONTRACT-TEXT', tier: 'mid' }],
  });
  const twinA = writeSkill(PROJECT_SKILLS, 'twin-a', 'twin a fixture skill');
  fs.writeFileSync(path.join(twinA, 'roles.json'), clashRoles);
  const twinB = writeSkill(USER_SKILLS, 'twin-b', 'twin b fixture skill');
  fs.writeFileSync(path.join(twinB, 'roles.json'), clashRoles);
  const clashError = errorOf(() => loadRoles({ cwd: PROJ }));
  report(
    'two skills defining the same role fail the load naming both SKILL.md paths',
    clashError?.includes('defined by two skills') &&
      clashError.includes(path.join(twinA, 'SKILL.md')) &&
      clashError.includes(path.join(twinB, 'SKILL.md')),
    clashError ?? 'no throw',
  );
  fs.rmSync(path.join(twinB, 'roles.json'));
  const afterTwinB = loadRoles({ cwd: PROJ }).roles;
  report(
    'after one definition is removed the load succeeds with exactly one clash',
    afterTwinB.get('clash')?.skill === path.join(twinA, 'SKILL.md'),
    JSON.stringify(afterTwinB.get('clash') ?? null),
  );
  fs.rmSync(path.join(twinA, 'roles.json'));

  const brokenDir = writeSkill(PROJECT_SKILLS, 'broken', 'broken fixture skill');
  const brokenRolesPath = path.join(brokenDir, 'roles.json');
  const malformedCases = [
    ['invalid JSON', '{not json', 'invalid JSON'],
    ['roles not an array', '{"roles": null}', 'must be a JSON object with a "roles" array'],
    ['non-object role', '{"roles": [1]}', 'each role must be a JSON object'],
    [
      'bad name',
      '{"roles": [{"name": "Nope", "description": "d", "prompt": "p", "tier": "low"}]}',
      'must match',
    ],
    [
      'empty description',
      '{"roles": [{"name": "no-desc", "description": "", "prompt": "p", "tier": "low"}]}',
      'description must be a non-empty string',
    ],
    [
      'empty prompt',
      '{"roles": [{"name": "no-prompt", "description": "d", "prompt": "", "tier": "low"}]}',
      'prompt must be a non-empty string',
    ],
    [
      'bad tier',
      '{"roles": [{"name": "bad-tier", "description": "d", "prompt": "p", "tier": "huge"}]}',
      'tier must be one of high|mid|low',
    ],
    [
      'bad mode',
      '{"roles": [{"name": "bad-mode", "description": "d", "prompt": "p", "tier": "low", "mode": "rw"}]}',
      'mode must be one of read|write',
    ],
    [
      'bad tools',
      '{"roles": [{"name": "bad-tools", "description": "d", "prompt": "p", "tier": "low", "tools": "read"}]}',
      'tools must be an array of tool names',
    ],
    [
      'duplicate name',
      '{"roles": [{"name": "dup", "description": "d", "prompt": "p", "tier": "low"}, {"name": "dup", "description": "d", "prompt": "p", "tier": "high"}]}',
      "duplicate role name 'dup'",
    ],
  ];
  for (const [label, text, fragment] of malformedCases) {
    const err = errorOf(() => {
      fs.writeFileSync(brokenRolesPath, text);
      loadRoles({ cwd: PROJ });
    });
    report(
      `malformed roles file fails the load: ${label}`,
      err?.startsWith(`roles file ${brokenRolesPath} is malformed:`) && err.includes(fragment),
      err ?? 'no throw',
    );
  }
  fs.writeFileSync(
    brokenRolesPath,
    JSON.stringify({
      roles: [
        {
          name: 'broken-role',
          description: 'broken probe',
          prompt: 'BROKEN-ROLE-CONTRACT-TEXT',
          tier: 'low',
        },
      ],
    }),
  );
  const restored = loadRoles({ cwd: PROJ }).roles;
  report(
    'a restored roles.json loads again (malformed → fixed → recovers)',
    restored.get('broken-role')?.tier === 'low' &&
      restored.get('broken-role')?.skill === path.join(brokenDir, 'SKILL.md'),
    JSON.stringify(restored.get('broken-role') ?? null),
  );
  fs.rmSync(brokenRolesPath);

  writeSkill(PROJECT_SKILLS, 'bare', 'bare fixture skill');
  const withBare = loadRoles({ cwd: PROJ }).roles;
  report(
    'a skill directory without roles.json is discovered and contributes nothing',
    JSON.stringify([...withBare.keys()].sort()) === JSON.stringify(Object.keys(SHIPPED_TIERS).sort()) &&
      !withBare.has('bare'),
    JSON.stringify([...withBare.keys()].sort()),
  );

  const vRole = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 'pdca-checker' }] }, withBare);
  report(
    'validateSpec resolves a shipped role (prompt as roleContract, tier, no roleMode/roleTools fields)',
    vRole.ok &&
      vRole.normalized.nodes[0].role === 'pdca-checker' &&
      vRole.normalized.nodes[0].roleContract === withBare.get('pdca-checker').prompt &&
      vRole.normalized.nodes[0].roleTier === 'high' &&
      !('roleMode' in vRole.normalized.nodes[0]) &&
      !('roleTools' in vRole.normalized.nodes[0]),
    vRole.error ?? JSON.stringify(vRole.normalized?.nodes?.[0]),
  );
  const vGhost = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 'no-such-role' }] }, withBare);
  report(
    'an unknown role fails listing the shipped roles with their SKILL.md paths',
    !vGhost.ok &&
      vGhost.error.includes("unknown role 'no-such-role'") &&
      vGhost.error.includes(`pdca-checker (${path.join(PRODUCT_ROOT, 'skills', 'pdca', 'SKILL.md')})`) &&
      vGhost.error.includes(`debug-verifier (${path.join(PRODUCT_ROOT, 'skills', 'debug', 'SKILL.md')})`),
    vGhost.error ?? 'accepted',
  );
  const vNone = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 'no-such-role' }] }, new Map());
  report(
    'validateSpec with no roles lists none',
    !vNone.ok && vNone.error.includes('roles: none'),
    vNone.error ?? 'accepted',
  );
  const vCustom = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 'custom' }] }, withBare);
  report(
    'custom alone fails validation (satisfies nothing)',
    !vCustom.ok && vCustom.error.includes('a tier, or a role'),
    vCustom.error ?? 'accepted',
  );
  const vType = engine.validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 7 }] }, withBare);
  report(
    'a non-string role is rejected',
    !vType.ok && vType.error.includes('role must be a string'),
    vType.error ?? 'accepted',
  );

  const { createSubagentManager } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
  const tierFixture = () => ({
    high: { model: 'stub/stub-pro', thinking: 'high' },
    mid: null,
    low: { model: 'stub/stub-flash', thinking: 'low' },
  });
  const askManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === 'p1' ? { sessionManager: { getCwd: () => PROJ } } : null),
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    resolveTierConfig: tierFixture,
  });
  const askTool = askManager.toolsFor('p1').find((t) => t.name === 'ask');
  fs.writeFileSync(
    path.join(lateDir, 'roles.json'),
    JSON.stringify({
      roles: [
        { name: 'late-role', description: 'late probe', prompt: 'LATE-ROLE-CONTRACT-TEXT', tier: 'low' },
      ],
    }),
  );
  const askError = await errorOfAsync(
    askTool.execute('c1', { companion: 'scout', message: 'hi', role: 'nope' }),
  );
  report(
    'the ask tool rejects an unknown role listing the discoverable roles with their SKILL.md paths',
    askError?.startsWith("unknown role 'nope' (roles: ") &&
      askError.includes(`late-role (${path.join(lateDir, 'SKILL.md')})`) &&
      askError.includes(`pdca-coder (${path.join(PRODUCT_ROOT, 'skills', 'pdca', 'SKILL.md')})`),
    askError ?? 'no throw',
  );
  report(
    'the failed ask created no companion transcript',
    findCompanionTranscripts(SESSIONS_ROOT, 'scout').length === 0,
    JSON.stringify(findCompanionTranscripts(SESSIONS_ROOT, 'scout')),
  );
  fs.rmSync(path.join(lateDir, 'roles.json'));

  fs.writeFileSync(
    path.join(sessionOnlyDir, 'SKILL.md'),
    '---\nname: session-only\ndescription: "session-only fixture skill"\n---\n\n# session-only\n',
  );
  fs.writeFileSync(
    path.join(sessionOnlyDir, 'roles.json'),
    JSON.stringify({
      roles: [
        {
          name: 'session-role',
          description: 'session probe',
          prompt: 'SESSION-ROLE-CONTRACT-TEXT',
          tier: 'high',
        },
      ],
    }),
  );
  const sessionParent = {
    sessionManager: { getCwd: () => PROJ },
    resourceLoader: { getSkills: () => ({ skills: [sessionOnlySkill], diagnostics: [] }) },
  };
  const manager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === 'p2' ? sessionParent : null),
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    resolveTierConfig: tierFixture,
  });
  const sessionAskTool = manager.toolsFor('p2').find((t) => t.name === 'ask');
  const sessionAskError = await errorOfAsync(
    sessionAskTool.execute('c2', { companion: 'scout2', message: 'hi', role: 'nope' }),
  );
  report(
    "the ask tool resolves roles through the parent session's own resource loader",
    sessionAskError === `unknown role 'nope' (roles: session-role (${sessionOnlySkill.filePath}))` &&
      findCompanionTranscripts(SESSIONS_ROOT, 'scout2').length === 0,
    sessionAskError ?? 'no throw',
  );
  const sessionWfError = await errorOfAsync(
    manager.runWorkflow('p2', { nodes: [{ id: 'a', prompt: 'x', role: 'nope' }] }),
  );
  report(
    "runWorkflow resolves roles through the parent session's own resource loader",
    typeof sessionWfError === 'string' &&
      sessionWfError.includes("unknown role 'nope' (roles: session-role (") &&
      !sessionWfError.includes('pdca-coder') &&
      findWorkTranscripts(SESSIONS_ROOT).length === 0,
    sessionWfError ?? 'no throw',
  );

  const pdcaRolesText = fs.readFileSync(PDCA_ROLES, 'utf8');
  const debugRolesText = fs.readFileSync(DEBUG_ROLES, 'utf8');
  report(
    'the shipped pdca roles.json is free of machine/workspace leaks',
    leakRefs('pdca', pdcaRolesText).length === 0,
    leakRefs('pdca', pdcaRolesText).join(', '),
  );
  report(
    'the shipped debug roles.json is free of machine/workspace leaks',
    leakRefs('debug', debugRolesText).length === 0,
    leakRefs('debug', debugRolesText).join(', '),
  );
  const leakyDir = writeSkill(PROJECT_SKILLS, 'leaky', 'leaky fixture skill');
  const leakyRolesPath = path.join(leakyDir, 'roles.json');
  fs.writeFileSync(
    leakyRolesPath,
    JSON.stringify({
      roles: [{ name: 'leaky-role', description: 'lives in /workspace/x', prompt: 'p', tier: 'low' }],
    }),
  );
  const leakyHits = leakRefs('leaky', fs.readFileSync(leakyRolesPath, 'utf8'));
  report(
    'a fixture roles.json containing a workspace path is reported by the leak guard (red/green probe)',
    leakyHits.includes('/workspace/ path'),
    JSON.stringify(leakyHits),
  );
  fs.rmSync(leakyDir, { recursive: true, force: true });

  const shadowDir = writeSkill(
    PROJECT_SKILLS,
    'forum',
    'project fixture shadowing the role-less product forum skill',
  );
  const captured = [];
  const realConsoleError = console.error;
  console.error = (...args) => captured.push(args.map((a) => String(a)).join(' '));
  let shadowedRoles = null;
  try {
    shadowedRoles = loadRoles({ cwd: PROJ }).roles;
  } finally {
    console.error = realConsoleError;
  }
  const collisionLines = captured.filter((line) => line.includes('shadowed by'));
  report(
    'a skill-name collision in the harness enumeration is logged once naming both skills, and the roles set is unaffected when the shadowed skill ships no roles',
    collisionLines.length === 1 &&
      collisionLines[0].includes(path.join(PRODUCT_ROOT, 'skills', 'forum', 'SKILL.md')) &&
      collisionLines[0].includes(path.join(shadowDir, 'SKILL.md')) &&
      JSON.stringify([...shadowedRoles.keys()].sort()) === JSON.stringify(Object.keys(SHIPPED_ROLES).sort()),
    JSON.stringify({ lines: captured, roles: [...shadowedRoles.keys()].sort() }),
  );
  const userShadowDir = writeSkill(
    USER_SKILLS,
    'forum',
    'user fixture shadowing both the project and the product forum skills',
  );
  const capturedAgain = [];
  console.error = (...args) => capturedAgain.push(args.map((a) => String(a)).join(' '));
  let doublyShadowedRoles = null;
  try {
    doublyShadowedRoles = loadRoles({ cwd: PROJ }).roles;
    loadRoles({ cwd: PROJ });
  } finally {
    console.error = realConsoleError;
  }
  const secondLines = capturedAgain.filter((line) => line.includes('shadowed by'));
  report(
    'a same-named collision with different paths is logged again, and a re-read adds no line (the once-only key carries the paths)',
    secondLines.length === 2 &&
      secondLines.every((line) => line.includes(path.join(userShadowDir, 'SKILL.md'))) &&
      secondLines.some((line) =>
        line.includes(`${path.join(PRODUCT_ROOT, 'skills', 'forum', 'SKILL.md')} is shadowed by`),
      ) &&
      secondLines.some((line) => line.includes(`${path.join(shadowDir, 'SKILL.md')} is shadowed by`)) &&
      JSON.stringify([...doublyShadowedRoles.keys()].sort()) ===
        JSON.stringify(Object.keys(SHIPPED_ROLES).sort()),
    JSON.stringify({ lines: capturedAgain, roles: [...doublyShadowedRoles.keys()].sort() }),
  );
  fs.rmSync(shadowDir, { recursive: true, force: true });
  fs.rmSync(userShadowDir, { recursive: true, force: true });

  const debugShadowDir = writeSkill(
    PROJECT_SKILLS,
    'debug',
    'project fixture shadowing the role-shipping product debug skill',
  );
  const productDebugSkill = path.join(PRODUCT_ROOT, 'skills', 'debug', 'SKILL.md');
  const projectDebugSkill = path.join(debugShadowDir, 'SKILL.md');
  const shadowNote = `shadowed skills: debug - ${productDebugSkill} is shadowed by ${projectDebugSkill}, its roles are not loaded`;
  console.error = () => {};
  let shadowedLoad = null;
  let shadowV = null;
  let shadowAskError = null;
  let shadowWfError = null;
  try {
    shadowedLoad = loadRoles({ cwd: PROJ });
    shadowV = engine.validateSpec(
      { nodes: [{ id: 'a', prompt: 'x', role: 'debug-fixer' }] },
      shadowedLoad.roles,
      shadowedLoad.shadowed,
    );
    shadowAskError = await errorOfAsync(
      askTool.execute('c3', { companion: 'scout3', message: 'hi', role: 'debug-fixer' }),
    );
    shadowWfError = await errorOfAsync(
      askManager.runWorkflow('p1', { nodes: [{ id: 'a', prompt: 'x', role: 'debug-fixer' }] }),
    );
  } finally {
    console.error = realConsoleError;
  }
  report(
    'a same-named skill shadowing a role-shipping skill removes its roles and reports the shadowing',
    !shadowedLoad.roles.has('debug-fixer') &&
      JSON.stringify(shadowedLoad.shadowed) ===
        JSON.stringify([{ name: 'debug', winnerPath: projectDebugSkill, loserPath: productDebugSkill }]),
    JSON.stringify(shadowedLoad.shadowed),
  );
  report(
    'validateSpec names the shadowing in the unknown-role error',
    !shadowV.ok && shadowV.error.includes("unknown role 'debug-fixer'") && shadowV.error.includes(shadowNote),
    shadowV.error ?? 'accepted',
  );
  report(
    'the ask tool names the shadowing in the unknown-role error and creates no companion',
    shadowAskError?.includes("unknown role 'debug-fixer'") &&
      shadowAskError.includes(shadowNote) &&
      findCompanionTranscripts(SESSIONS_ROOT, 'scout3').length === 0,
    shadowAskError ?? 'no throw',
  );
  report(
    'runWorkflow names the shadowing in the unknown-role error and creates no child',
    typeof shadowWfError === 'string' &&
      shadowWfError.includes('invalid workflow spec:') &&
      shadowWfError.includes(shadowNote) &&
      findWorkTranscripts(SESSIONS_ROOT).length === 0,
    shadowWfError ?? 'no throw',
  );
  fs.rmSync(debugShadowDir, { recursive: true, force: true });

  const quietDir = path.join(PROJECT_SKILLS, 'quiet');
  fs.mkdirSync(quietDir, { recursive: true });
  const quietSkillPath = path.join(quietDir, 'SKILL.md');
  fs.writeFileSync(quietSkillPath, '---\nname: quiet\n---\n\n# quiet\n');
  const capturedWarning = [];
  console.error = (...args) => capturedWarning.push(args.map((a) => String(a)).join(' '));
  try {
    loadRoles({ cwd: PROJ });
  } finally {
    console.error = realConsoleError;
  }
  const warningLines = capturedWarning.filter((line) => line.startsWith('[pi-nest] skill diagnostic:'));
  report(
    'a skill the harness drops with a warning (no description) is logged once naming its SKILL.md',
    warningLines.length === 1 && warningLines[0].includes(quietSkillPath),
    JSON.stringify(capturedWarning),
  );
  fs.rmSync(quietDir, { recursive: true, force: true });

  report(
    'no team file was written under the isolated config home',
    !fs.existsSync(path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio', 'team.json')),
    fs.existsSync(path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio'))
      ? JSON.stringify(fs.readdirSync(path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio')))
      : 'no config dir',
  );
  report(
    'the team defaults, loader and suite entry are gone',
    !fs.existsSync(path.join(PRODUCT_ROOT, 'team.default.json')) &&
      !fs.existsSync(path.join(NEST, 'team.mjs')) &&
      !fs.existsSync(path.join(PRODUCT_ROOT, 'scripts', 'check-team.cjs')),
  );
  const { layoutPaths } = await import(pathToFileURL(path.join(NEST, 'layout.mjs')).href);
  report(
    'layoutPaths has no teamPath key',
    !('teamPath' in layoutPaths()),
    JSON.stringify(Object.keys(layoutPaths())),
  );
  const pkg = JSON.parse(fs.readFileSync(path.join(PRODUCT_ROOT, 'package.json'), 'utf8'));
  report(
    'package.json runs check:roles and no check:team',
    pkg.scripts['check:roles'] === 'node scripts/check-roles.cjs' && !('check:team' in pkg.scripts),
    JSON.stringify([pkg.scripts['check:roles'] ?? null, pkg.scripts['check:team'] ?? null]),
  );

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? 'check:roles FAILED' : 'check:roles OK');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  fs.rmSync(TMP, { recursive: true, force: true });
  console.error(err);
  process.exit(1);
});
