const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');
const { transcriptFacts } = require('./lib/transcript-facts.cjs');
const { SHIPPED_ROLES, shippedRolePath } = require('./lib/shipped-roles.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'companions-'));
const SESSIONS_ROOT = path.join(TMP, 'sessions');
const STUB_STATE_DIR = path.join(TMP, 'stub-state');
const WRAPPER_SDK = path.join(TMP, 'wrapper-sdk');
const GATE_MARKER = 'comp.gatewindow.jsonl';

process.env.PI_SDK_DIR = WRAPPER_SDK;
process.env.STUB_STATE_DIR = STUB_STATE_DIR;
process.env.PI_NEST_IDLE_EVICT_MS = '1';
process.env.PI_NEST_STALE_RUN_MS = '50';
Object.assign(process.env, xdgIsolationEnv(TMP));

const STUB_INDEX_URL = pathToFileURL(path.join(STUB_SDK, 'dist', 'index.js')).href;
fs.mkdirSync(path.join(WRAPPER_SDK, 'dist'), { recursive: true });
fs.writeFileSync(
  path.join(WRAPPER_SDK, 'dist', 'index.js'),
  [
    `import * as stub from ${JSON.stringify(STUB_INDEX_URL)};`,
    'const delay = (ms) => new Promise((r) => setTimeout(r, ms));',
    `const GATE_MARKER = ${JSON.stringify(GATE_MARKER)};`,
    'export async function createAgentSession(options = {}) {',
    "  const file = String(options?.sessionManager?.file ?? '');",
    '  if (file.includes(GATE_MARKER)) await delay(400);',
    '  return stub.createAgentSession(options);',
    '}',
    `export * from ${JSON.stringify(STUB_INDEX_URL)};`,
    '',
  ].join('\n'),
);

const FIXTURE_SKILL_DIR = path.join(TMP, '.pi', 'skills', 'fixture');
const FIXTURE_ROLES = [
  {
    name: 'librarian',
    description: 'test librarian',
    prompt: 'LIBRARIAN-CONTRACT-TEXT',
    tier: 'high',
    mode: 'read',
    tools: ['url-read'],
  },
  {
    name: 'runner',
    description: 'test runner',
    prompt: 'RUNNER-CONTRACT-TEXT',
    tier: 'low',
    mode: 'read',
    tools: ['workflow'],
  },
  {
    name: 'archivist',
    description: 'test archivist',
    prompt: 'ARCHIVIST-CONTRACT-TEXT',
    tier: 'mid',
    mode: 'read',
    tools: [],
  },
  {
    name: 'greedy',
    description: 'test greedy',
    prompt: 'GREEDY-CONTRACT-TEXT',
    tier: 'high',
    mode: 'read',
    tools: ['env'],
  },
  {
    name: 'dreamer',
    description: 'test dreamer',
    prompt: 'DREAMER-CONTRACT-TEXT',
    tier: 'high',
    mode: 'read',
    tools: ['time-travel'],
  },
  {
    name: 'writer',
    description: 'test writer',
    prompt: 'WRITER-CONTRACT-TEXT',
    tier: 'high',
    mode: 'write',
    tools: [],
  },
];

const FIXTURE_ROLES_DIR = path.join(FIXTURE_SKILL_DIR, 'roles');
const roleMdText = (role) =>
  [
    '---',
    `name: ${role.name}`,
    `description: "${role.description}"`,
    `tier: ${role.tier}`,
    `mode: ${role.mode}`,
    ...(role.tools.length > 0 ? [`tools: ${JSON.stringify(role.tools)}`] : []),
    '---',
    '',
    role.prompt,
    '',
  ].join('\n');
const writeFixtureRole = (role) => {
  fs.mkdirSync(FIXTURE_ROLES_DIR, { recursive: true });
  fs.writeFileSync(path.join(FIXTURE_ROLES_DIR, `${role.name}.md`), roleMdText(role));
};
const removeFixtureRole = (name) => fs.rmSync(path.join(FIXTURE_ROLES_DIR, `${name}.md`), { force: true });
const writeFixtureRoles = () => {
  for (const role of FIXTURE_ROLES) writeFixtureRole(role);
};

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const errorOf = async (promise) => {
  try {
    await promise;
    return null;
  } catch (e) {
    return String(e?.message ?? e);
  }
};
const textOf = (res) => String(res?.content?.[0]?.text ?? '');

const fakeRegistrySession = () => ({
  thinkingLevel: null,
  subs: [],
  subscribe(cb) {
    this.subs.push(cb);
  },
  emit(ev) {
    for (const cb of this.subs) cb(ev);
  },
  dispose() {},
  prompt() {
    return Promise.resolve();
  },
  abort() {},
});

async function main() {
  fs.mkdirSync(FIXTURE_SKILL_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(FIXTURE_SKILL_DIR, 'SKILL.md'),
    '---\nname: fixture\ndescription: "fixture skill providing the companions suite roles"\n---\n\n# fixture\n',
  );
  writeFixtureRoles();
  fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
  fs.mkdirSync(STUB_STATE_DIR, { recursive: true });

  const {
    createSubagentManager,
    CHILD_READ_TOOLS,
    CHILD_TOOLS,
    CHILD_TOOLS_WRITE,
    REPAIR_PROMPT,
    mainAgentToolNames,
  } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const { setDockerPresenceResolver } = await import(
    pathToFileURL(path.join(NEST, 'container-bash.mjs')).href
  );
  setDockerPresenceResolver(() => true);
  const { AgentRegistry } = await import(pathToFileURL(path.join(NEST, 'registry.mjs')).href);
  const { RequestPool } = await import(pathToFileURL(path.join(NEST, 'request-pool.mjs')).href);
  const stub = await import(pathToFileURL(path.join(STUB_SDK, 'dist', 'index.js')).href);
  const stubPro = stub.STUB_RUNTIME_MODELS.find((m) => `${m.provider}/${m.id}` === 'stub/stub-pro');
  if (!stubPro) throw new Error('stub SDK: STUB_RUNTIME_MODELS has no stub/stub-pro model');

  const appendChildRule = (rule) => {
    fs.appendFileSync(path.join(STUB_STATE_DIR, 'subagent-script.jsonl'), `${JSON.stringify(rule)}\n`);
  };
  const childSessions = () => {
    const file = path.join(STUB_STATE_DIR, 'subagent-sessions.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  };
  const childPromptsFor = (file) => {
    const log = path.join(STUB_STATE_DIR, 'subagent-prompts.jsonl');
    if (!fs.existsSync(log)) return [];
    return fs
      .readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((p) => p.file === file);
  };
  const flatResults = (parentFolder) => {
    const dir = path.join(SESSIONS_ROOT, '_subagents', parentFolder);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('work.') && f.endsWith('.jsonl'))
      .map((f) => {
        const facts = transcriptFacts(path.join(dir, f));
        return { parent: facts.parent, prompt: facts.prompt, status: facts.status };
      });
  };
  const compFileFor = (name) => path.join(SESSIONS_ROOT, '_subagents', 'parent-1', `comp.${name}.jsonl`);
  const customEntry = (file) =>
    fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find((e) => e?.type === 'custom' && e?.customType === 'companion-role');
  const userCount = (file) =>
    fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => {
        if (!line.trim()) return false;
        try {
          return JSON.parse(line)?.message?.role === 'user';
        } catch {
          return false;
        }
      }).length;

  const parentId = path.join(SESSIONS_ROOT, '--tmp--', 'parent-1.jsonl');
  const parentSession = {
    model: stub.STUB_RUNTIME_MODELS[0],
    thinkingLevel: 'low',
    modelRuntime: {
      getAvailableSnapshot: () => stub.STUB_RUNTIME_MODELS,
      getAvailable: async () => stub.STUB_RUNTIME_MODELS,
    },
    sessionManager: { getCwd: () => TMP },
  };
  const tierFixture = () => ({
    high: { model: 'stub/stub-pro', thinking: 'high' },
    mid: { model: 'stub/stub-mini', thinking: 'off' },
    low: { model: 'stub/stub-flash', thinking: 'low' },
  });
  const movedTierFixture = () => ({
    high: { model: 'stub/stub-flash', thinking: 'low' },
    mid: { model: 'stub/stub-mini', thinking: 'off' },
    low: { model: 'stub/stub-flash', thinking: 'low' },
  });
  const manager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    resolveTierConfig: tierFixture,
  });

  const tools = manager.toolsFor(parentId);
  const askTool = tools.find((t) => t.name === 'ask');
  const workflowTool = tools.find((t) => t.name === 'workflow');

  console.log('tool registration');
  report(
    'toolsFor names exactly workflow,forum-read,forum-write,url-read,ask',
    JSON.stringify(tools.map((t) => t.name)) ===
      JSON.stringify(['workflow', 'forum-read', 'forum-write', 'url-read', 'ask']),
    tools.map((t) => t.name).join(','),
  );
  report(
    'ask is last in toolsFor',
    tools[tools.length - 1]?.name === 'ask',
    tools.map((t) => t.name).join(','),
  );
  report(
    'the main session carries exactly mainAgentToolNames()',
    JSON.stringify(tools.map((t) => t.name).sort()) === JSON.stringify(mainAgentToolNames().sort()),
    `${tools.map((t) => t.name).join(',')} | ${mainAgentToolNames().join(',')}`,
  );
  report(
    "ask stays out of the base child tool lists and reaches a child only through its role's tools",
    !CHILD_TOOLS.includes('ask') && !CHILD_TOOLS_WRITE.includes('ask'),
    `${CHILD_TOOLS.join(',')} | ${CHILD_TOOLS_WRITE.join(',')}`,
  );
  const askProps = askTool?.parameters?.properties ?? {};
  const commandLiterals = (askProps.command?.anyOf ?? []).map((v) => v?.const ?? v?.literal ?? null);
  const requiredNames = Array.isArray(askTool.parameters.required) ? askTool.parameters.required : [];
  report(
    'the ask schema gains command ask|ls|show with companion, message, role and env optional',
    JSON.stringify(commandLiterals) === JSON.stringify(['ask', 'ls', 'show']) &&
      askProps.companion?.type === 'string' &&
      askProps.message?.type === 'string' &&
      askProps.role !== undefined &&
      askProps.env !== undefined &&
      !requiredNames.some((r) => r === 'role' || r === 'companion' || r === 'message' || r === 'env'),
    JSON.stringify([commandLiterals, askTool?.parameters?.required ?? null]),
  );
  report(
    'the ask tool declares sequential execution (one main turn runs its asks one at a time)',
    askTool.executionMode === 'sequential',
    String(askTool.executionMode),
  );

  console.log('first ask, role resolution, transcript');
  const noRoleErr = await errorOf(askTool.execute('a1', { companion: 'librarian', message: 'hello there' }));
  report(
    'first ask without role fails with the first-ask message',
    noRoleErr === 'ask failed for librarian: a new companion needs a role (first ask)',
    noRoleErr ?? 'no throw',
  );
  const fixtureRoleMd = (name) => path.join(FIXTURE_SKILL_DIR, 'roles', `${name}.md`);
  const fixtureRoleNames = FIXTURE_ROLES.map((r) => r.name);
  const rolesLabel = [
    ...FIXTURE_ROLES.map((r) => [r.name, fixtureRoleMd(r.name)]),
    ...Object.keys(SHIPPED_ROLES)
      .filter((n) => !fixtureRoleNames.includes(n))
      .map((n) => [n, shippedRolePath(n, PRODUCT_ROOT)]),
  ]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, rolePath]) => `${name} (${rolePath})`)
    .join(', ');
  const shadowedLibrarian = `librarian - ${shippedRolePath('librarian', PRODUCT_ROOT)} is shadowed by ${fixtureRoleMd(
    'librarian',
  )}`;
  const unknownErr = await errorOf(
    askTool.execute('a2', { companion: 'scout', message: 'probe', role: 'nope', env: 'main' }),
  );
  report(
    'the fixture librarian shadows the product librarian: the listing shows the fixture md path, not the product one',
    rolesLabel.includes(`librarian (${fixtureRoleMd('librarian')})`) &&
      !rolesLabel.includes(shippedRolePath('librarian', PRODUCT_ROOT)),
    rolesLabel,
  );
  report(
    'unknown role fails listing the roles with their files (the fixture six and the five shipped, librarian through the fixture path)',
    unknownErr === `unknown role 'nope' (roles: ${rolesLabel}; shadowed roles: ${shadowedLibrarian})`,
    unknownErr ?? 'no throw',
  );
  report('no transcript for the unknown role', !fs.existsSync(compFileFor('scout')));
  const unsetTierManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    resolveTierConfig: () => ({ ...tierFixture(), mid: null }),
  });
  const unsetTierAsk = unsetTierManager.toolsFor(parentId).find((t) => t.name === 'ask');
  const tierErr = await errorOf(
    unsetTierAsk.execute('a3', { companion: 'archivist', message: 'probe', role: 'archivist', env: 'main' }),
  );
  report(
    'an unset role tier blocks the ask with the delegation-blocked message',
    tierErr ===
      "ask failed: delegation blocked: Model Configs incomplete: tier 'mid' is not set — set Model Configs in the Models panel",
    tierErr ?? 'no throw',
  );
  report('no transcript for the unset tier', !fs.existsSync(compFileFor('archivist')));
  const unsetLs = textOf(await unsetTierAsk.execute('a3b', { command: 'ls' }));
  report(
    'ask ls is not delegation and stays available while a tier is unset',
    typeof unsetLs === 'string' && unsetLs.includes('companions ('),
    unsetLs.slice(0, 80),
  );
  console.log('the ask gate covers an existing companion');
  let mutableTiers = tierFixture();
  const gateManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    resolveTierConfig: () => mutableTiers,
  });
  const gateAsk = gateManager.toolsFor(parentId).find((t) => t.name === 'ask');
  const gateFirstErr = await errorOf(
    gateAsk.execute('g1', { companion: 'pivot', message: 'probe', role: 'writer', env: 'main' }),
  );
  report('the first ask with full tiers creates the companion', gateFirstErr === null, gateFirstErr ?? 'ok');
  mutableTiers = { ...tierFixture(), mid: null };
  const gateSecondErr = await errorOf(gateAsk.execute('g2', { companion: 'pivot', message: 'probe again' }));
  report(
    'an existing companion is refused while a tier is unset',
    gateSecondErr ===
      "ask failed: delegation blocked: Model Configs incomplete: tier 'mid' is not set — set Model Configs in the Models panel",
    gateSecondErr ?? 'no throw',
  );
  mutableTiers = tierFixture();
  const gateThirdErr = await errorOf(
    gateAsk.execute('g3', { companion: 'pivot', message: 'probe once more' }),
  );
  report('the tiers restored, the third ask proceeds', gateThirdErr === null, gateThirdErr ?? 'no throw');
  const pivotFile = compFileFor('pivot');
  if (fs.existsSync(pivotFile)) fs.rmSync(pivotFile);
  const greedyFile = compFileFor('greedy');
  const greedyErr = await errorOf(
    askTool.execute('a4', { companion: 'greedy', message: 'probe', role: 'greedy', env: 'main' }),
  );
  report(
    'a role granting the removed env tool fails: the ask names env as the unknown tool',
    greedyErr === "ask failed for greedy: unknown tool 'env' for role 'greedy'",
    greedyErr ?? 'no throw',
  );
  report('no transcript for the env-granting role', !fs.existsSync(greedyFile));
  const toolErr = await errorOf(
    askTool.execute('a5', { companion: 'dreamer', message: 'probe', role: 'dreamer', env: 'main' }),
  );
  report(
    'an unknown tool grant fails naming the tool and the role',
    toolErr === "ask failed for dreamer: unknown tool 'time-travel' for role 'dreamer'",
    toolErr ?? 'no throw',
  );
  report('no transcript for the unknown-tool role', !fs.existsSync(compFileFor('dreamer')));

  const compFile = compFileFor('librarian');
  const longReply = `LIBRARIAN-REPLY ${'corpus detail.'.repeat(24)}`;
  appendChildRule({ match: 'hello librarian', behavior: 'reply', reply: longReply });
  const first = await askTool.execute('a6', {
    companion: 'librarian',
    message: 'hello librarian, show me the corpus',
    role: 'librarian',
    env: 'main',
  });
  report(
    'first ask with role returns the stub reply in full',
    textOf(first) === longReply,
    JSON.stringify(textOf(first).slice(0, 60)),
  );
  report(
    'the companion transcript exists under _subagents/<parentSessionId>/',
    fs.existsSync(compFile),
    compFile,
  );
  const entry = customEntry(compFile);
  report(
    'the transcript carries the companion-role custom entry',
    entry?.type === 'custom' &&
      entry?.customType === 'companion-role' &&
      entry?.data?.role === 'librarian' &&
      entry?.data?.mode === 'read' &&
      JSON.stringify(entry?.data?.tools) === '["url-read"]',
    JSON.stringify(entry),
  );
  report(
    'the companion-role entry records the frozen tier, model and thinking',
    entry?.data?.tier === 'high' &&
      entry?.data?.model === 'stub/stub-pro' &&
      entry?.data?.thinking === 'high',
    JSON.stringify(entry?.data),
  );
  report('one user message after the first ask', userCount(compFile) === 1, String(userCount(compFile)));
  const records = () => childSessions().filter((s) => s.file === compFile);
  report(
    'createAgentSession recorded the companion with the role tools, custom tool and contract order',
    records().length === 1 &&
      JSON.stringify(records()[0].tools) === '["read","grep","find","ls","url-read"]' &&
      JSON.stringify((records()[0].customTools ?? []).map((t) => t.name)) === '["url-read"]' &&
      (records()[0].contract ?? '').includes('companion agent') &&
      (records()[0].contract ?? '').includes('LIBRARIAN-CONTRACT-TEXT') &&
      (records()[0].contract ?? '').indexOf('companion agent') <
        (records()[0].contract ?? '').indexOf('LIBRARIAN-CONTRACT-TEXT'),
    JSON.stringify([records()[0]?.tools, records()[0]?.contract?.slice(0, 80)]),
  );
  report(
    'the companion receives the tier model as a runtime object, not the stored string',
    records()[0].model === 'stub/stub-pro' && records()[0].thinkingLevel === 'high',
    JSON.stringify([records()[0]?.model, records()[0]?.thinkingLevel]),
  );
  report(
    'the companion session inherits the parent modelRuntime',
    records()[0].modelRuntime === true,
    String(records()[0].modelRuntime),
  );

  const second = await askTool.execute('a7', { companion: 'librarian', message: 'what changed today' });
  report(
    'second ask without role continues the companion and returns the stub reply',
    textOf(second).startsWith('stub sub-agent result:'),
    textOf(second),
  );
  report(
    'the same file gained one more user message',
    userCount(compFile) === 2 && records().length === 1,
    JSON.stringify([userCount(compFile), records().length]),
  );
  const compSiblings = fs.readdirSync(path.dirname(compFile)).filter((f) => f.startsWith('comp.'));
  report(
    'still exactly one companion transcript',
    compSiblings.join(',') === 'comp.librarian.jsonl',
    JSON.stringify(compSiblings),
  );
  const roleAgainErr = await errorOf(
    askTool.execute('a8', {
      companion: 'librarian',
      message: 'again with role',
      role: 'librarian',
      env: 'main',
    }),
  );
  report(
    'a second ask with role fails with the exists message',
    roleAgainErr === 'ask failed for librarian: companion exists; role is only for the first ask',
    roleAgainErr ?? 'no throw',
  );

  console.log('roles come from the fixture skill directory');
  report(
    'the fixture roles come from the fixture skill directory (no team file is written)',
    !fs.existsSync(path.join(TMP, 'config', 'pi-agent-studio', 'team.json')),
  );
  writeFixtureRole({
    name: 'late-bloomer',
    description: 'late',
    prompt: 'LATE-BLOOMER-CONTRACT-TEXT',
    tier: 'low',
    mode: 'read',
    tools: [],
  });
  const lateManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    resolveTierConfig: tierFixture,
  });
  const lateAsk = lateManager.toolsFor(parentId).find((t) => t.name === 'ask');
  appendChildRule({ match: 'late bloomer probe', behavior: 'reply', reply: 'late bloomer done' });
  const lateReply = await lateAsk.execute('ab1', {
    companion: 'lateone',
    message: 'late bloomer probe',
    role: 'late-bloomer',
    env: 'main',
  });
  report(
    'a role file added to the fixture roles directory resolves on the next ask (re-read per call)',
    textOf(lateReply) === 'late bloomer done',
    textOf(lateReply),
  );
  const lateEntry = customEntry(compFileFor('lateone'));
  report(
    'the appended role is recorded as the companion-role entry of its transcript',
    lateEntry?.data?.role === 'late-bloomer',
    JSON.stringify(lateEntry),
  );
  removeFixtureRole('late-bloomer');

  const reopenManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    resolveTierConfig: movedTierFixture,
  });
  const reopenAsk = reopenManager.toolsFor(parentId).find((t) => t.name === 'ask');
  const reopened = await reopenAsk.execute('a9', { companion: 'librarian', message: 'reopen cold' });
  report(
    'ask without role reopens the companion from the recorded entry and returns the stub reply',
    textOf(reopened).startsWith('stub sub-agent result:'),
    textOf(reopened),
  );
  report(
    'the reopen appended its user message and created a fresh session',
    userCount(compFile) === 3 && records().length === 2,
    JSON.stringify([userCount(compFile), records().length]),
  );
  report(
    'the reopened session carries the recorded role config',
    (records()[1].contract ?? '').includes('LIBRARIAN-CONTRACT-TEXT') &&
      JSON.stringify(records()[1].tools) === '["read","grep","find","ls","url-read"]',
    JSON.stringify([records()[1]?.tools, records()[1]?.contract?.slice(0, 80)]),
  );
  report(
    'the reopened companion keeps its frozen creation-time model and thinking, not the moved tier',
    records()[1].model === 'stub/stub-pro' && records()[1].thinkingLevel === 'high',
    JSON.stringify([records()[1]?.model, records()[1]?.thinkingLevel]),
  );

  const legacyFile = compFileFor('legacy');
  fs.writeFileSync(
    legacyFile,
    `${fs
      .readFileSync(compFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const parsed = JSON.parse(line);
        if (parsed?.type === 'custom' && parsed?.customType === 'companion-role') {
          delete parsed.data.model;
          delete parsed.data.tier;
          delete parsed.data.thinking;
        }
        return JSON.stringify(parsed);
      })
      .join('\n')}\n`,
  );
  const legacyRecords = () => childSessions().filter((s) => s.file === legacyFile);
  const legacyErr = await errorOf(askTool.execute('a9b', { companion: 'legacy', message: 'legacy probe' }));
  report(
    'a later ask on a legacy companion without a recorded model fails loud',
    legacyErr === 'ask failed for legacy: companion has no recorded model',
    legacyErr ?? 'no throw',
  );
  report(
    'the legacy failure created no session for the companion',
    legacyRecords().length === 0,
    JSON.stringify(legacyRecords().map((r) => [r.model, r.thinkingLevel])),
  );

  console.log('companion holding workflow');
  appendChildRule({ match: 'nested child probe', behavior: 'reply', reply: 'nested done' });
  appendChildRule({
    match: 'delegate probe please',
    behavior: 'call-tool',
    tool: 'workflow',
    args: {
      spec: {
        name: 'from-companion',
        nodes: [{ id: 'a', prompt: 'nested child probe', model: 'stub/stub-pro', thinking: 'off' }],
      },
    },
    reply: 'delegated',
  });
  const delegated = await askTool.execute('a10', {
    companion: 'runner',
    message: 'delegate probe please',
    role: 'runner',
    env: 'main',
  });
  report('the workflow-granting companion answers', textOf(delegated) === 'delegated', textOf(delegated));
  const runnerFile = compFileFor('runner');
  const runnerRecords = childSessions().filter((s) => s.file === runnerFile);
  report(
    'the companion session carries the workflow tool',
    runnerRecords.length === 1 &&
      runnerRecords[0].tools.includes('workflow') &&
      (runnerRecords[0].customTools ?? []).some((t) => t.name === 'workflow') &&
      (runnerRecords[0].contract ?? '').includes('RUNNER-CONTRACT-TEXT'),
    JSON.stringify(runnerRecords[0]?.customTools?.map((t) => t.name)),
  );
  const nestedRuns = flatResults('parent-1').filter((r) => r.prompt === 'nested child probe');
  report(
    'the workflow child of the companion is parented to the main session',
    nestedRuns.length === 1 && nestedRuns[0].parent === parentId && nestedRuns[0].status === 'completed',
    JSON.stringify(nestedRuns.map((r) => [r.parent, r.status])),
  );
  report(
    'a companion ask leaves no result, report or run-transcript files',
    !fs.existsSync(path.join(path.dirname(runnerFile), 'comp-runner-1.result.json')) &&
      !fs.existsSync(path.join(path.dirname(runnerFile), 'comp-runner-1.report.txt')) &&
      !fs.existsSync(path.join(path.dirname(runnerFile), 'comp-runner-1.jsonl')),
  );
  appendChildRule({ match: 'writer probe one', behavior: 'reply', reply: 'wrote it' });
  await askTool.execute('a11', {
    companion: 'writer',
    message: 'writer probe one',
    role: 'writer',
    env: 'main',
  });
  const writerFile = compFileFor('writer');
  const writerRecords = childSessions().filter((s) => s.file === writerFile);
  report(
    'a write-mode role gets the write builtins and the write contract',
    JSON.stringify(writerRecords[0].tools) === '["read","grep","find","ls","edit","write","bash"]' &&
      (writerRecords[0].contract ?? '').includes('hands-on companion agent') &&
      (writerRecords[0].contract ?? '').includes('WRITER-CONTRACT-TEXT'),
    JSON.stringify(writerRecords[0]?.tools),
  );

  console.log('provider errors and empty replies');
  appendChildRule({ match: 'provider error probe', behavior: 'provider-error' });
  const providerErr = await errorOf(
    askTool.execute('a12', {
      companion: 'oracle',
      message: 'provider error probe',
      role: 'librarian',
      env: 'main',
    }),
  );
  report(
    'an empty reply with a provider error fails naming the error',
    providerErr === 'ask failed for oracle: provider error: 401 authentication_error api_key_expired',
    providerErr ?? 'no throw',
  );
  appendChildRule({ match: 'empty probe please', behavior: 'tool-then-empty' });
  appendChildRule({ match: 'You used tools', behavior: 'tool-then-empty' });
  const emptyErr = await errorOf(
    askTool.execute('a13', {
      companion: 'empty-one',
      message: 'empty probe please',
      role: 'librarian',
      env: 'main',
    }),
  );
  report(
    'an empty reply even after the repair prompt fails',
    emptyErr === 'ask failed for empty-one: companion produced no reply',
    emptyErr ?? 'no throw',
  );
  const emptyPrompts = childPromptsFor(compFileFor('empty-one'));
  report(
    'the repair prompt was sent once before failing',
    emptyPrompts.length === 2 && emptyPrompts[1].message === REPAIR_PROMPT,
    JSON.stringify(emptyPrompts.map((p) => p.message?.slice(0, 30))),
  );

  console.log('busy, abort, pool stays empty');
  const pool = new RequestPool({ globalMax: 1, providerMax: 1, modelMax: 1 });
  pool.attach({});
  const slotManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    requestPool: pool,
    resolveTierConfig: tierFixture,
  });
  const slotAsk = slotManager.toolsFor(parentId).find((t) => t.name === 'ask');
  appendChildRule({ match: 'hang forever probe', behavior: 'hang' });
  const hangPromise = slotAsk.execute('a14', {
    companion: 'watcher',
    message: 'hang forever probe',
    role: 'librarian',
    env: 'main',
  });
  hangPromise.catch(() => {});
  await delay(300);
  const watcherRow = slotManager.list({}).find((r) => r.id === 'comp.watcher');
  report(
    'the in-flight companion lists as kind companion status running',
    watcherRow?.kind === 'companion' && watcherRow?.status === 'running' && watcherRow?.label === 'watcher',
    JSON.stringify(watcherRow),
  );
  const watcherSessions = () => childSessions().filter((s) => s.file === compFileFor('watcher'));
  report(
    'an in-flight ask carries the sub-class runtime',
    watcherSessions().length === 1 && watcherSessions()[0].modelRuntimeClass === 'sub',
    JSON.stringify(watcherSessions().map((s) => s.modelRuntimeClass)),
  );
  report(
    'an in-flight ask holds no per-run slot and no request slot',
    pool.size === 0 && pool.stats().queued.sub === 0,
    JSON.stringify([pool.size, pool.stats().queued.sub]),
  );
  const busyErr = await errorOf(
    slotAsk.execute('a15', { companion: 'watcher', message: 'concurrent probe' }),
  );
  report(
    'a concurrent ask to the same companion fails busy',
    busyErr === 'ask failed for watcher: companion busy',
    busyErr ?? 'no throw',
  );
  report('abortForParent reaches the companion run', slotManager.abortForParent(parentId) === 1);
  const hangErr = await errorOf(hangPromise);
  report(
    'the aborted ask fails with parent aborted',
    hangErr === 'ask failed for watcher: parent aborted',
    hangErr ?? 'no throw',
  );
  appendChildRule({ match: 'scribe probe', behavior: 'reply', reply: 'scribe done' });
  const afterAbort = await slotAsk.execute('a16', {
    companion: 'scribe',
    message: 'scribe probe',
    role: 'librarian',
    env: 'main',
  });
  report(
    'a following ask on another name proceeds without waiting',
    textOf(afterAbort) === 'scribe done',
    textOf(afterAbort),
  );
  report(
    'the pool is still empty after the ask settles',
    pool.size === 0 && pool.stats().queued.sub === 0,
    JSON.stringify([pool.size, pool.stats().queued.sub]),
  );
  const idleRow = slotManager.list({}).find((r) => r.id === 'comp.watcher');
  report(
    'the companion lists as idle after the ask settles',
    idleRow?.kind === 'companion' && idleRow?.status === 'idle' && idleRow?.role === null,
    JSON.stringify(idleRow),
  );

  console.log('abort during session creation');
  const gatePromise = askTool.execute('aw1', {
    companion: 'gatewindow',
    message: 'gate window probe',
    role: 'librarian',
    env: 'main',
  });
  gatePromise.catch(() => {});
  await delay(250);
  report(
    'abortForParent reaches the ask while its session creation is still awaited',
    manager.abortForParent(parentId) === 1,
    String(manager.list({}).find((r) => r.id === 'comp.gatewindow')?.status),
  );
  const gateErr = await errorOf(gatePromise);
  report(
    'an abort issued during session creation fails the ask with parent aborted',
    gateErr === 'ask failed for gatewindow: parent aborted',
    gateErr ?? 'no throw',
  );
  const gateFile = compFileFor('gatewindow');
  report(
    'no user message reached the companion transcript during the creation window',
    fs.existsSync(gateFile) && userCount(gateFile) === 0,
    String(fs.existsSync(gateFile) ? userCount(gateFile) : 'no file'),
  );

  console.log('sweepInterrupted leaves a live run alone');
  appendChildRule({ match: 'sweep hang probe', behavior: 'hang' });
  const sweepWf = workflowTool.execute('sw1', {
    spec: {
      name: 'sweep-live',
      nodes: [{ id: 'hang-node', prompt: 'sweep hang probe', model: 'stub/stub-pro', thinking: 'off' }],
    },
    env: 'main',
  });
  sweepWf.catch(() => {});
  await delay(300);
  const liveRun = manager.list({}).find((r) => r.status === 'running' && r.id.startsWith('work.'));
  report(
    'the sweep hang leaves a live workflow run',
    Boolean(liveRun),
    JSON.stringify(manager.list({}).map((r) => [r.id, r.status])),
  );
  const sweepDir = path.join(SESSIONS_ROOT, '_subagents', 'parent-1');
  report(
    'the live run has a transcript-only stem',
    Boolean(liveRun) &&
      fs.existsSync(path.join(sweepDir, `${liveRun.id}.jsonl`)) &&
      !fs.existsSync(path.join(sweepDir, `${liveRun.id}.result.json`)),
    liveRun?.id ?? 'none',
  );
  const swept = manager.sweepInterrupted();
  report(
    'sweepInterrupted skips the live stem and writes no result file for it',
    Boolean(liveRun) && swept === 0 && !fs.existsSync(path.join(sweepDir, `${liveRun.id}.result.json`)),
    String(swept),
  );
  manager.abortForParent(parentId);
  await errorOf(sweepWf);

  console.log('releaseCompanions and gc vs the live cache');
  appendChildRule({ match: 'keeper probe', behavior: 'reply', reply: 'keeper done' });
  await askTool.execute('a17', {
    companion: 'keeper',
    message: 'keeper probe',
    role: 'librarian',
    env: 'main',
  });
  const keeperFile = compFileFor('keeper');
  const keeperRecords = () => childSessions().filter((s) => s.file === keeperFile);
  report(
    'the keeper companion is cached and on disk',
    keeperRecords().length === 1 && fs.existsSync(keeperFile),
    JSON.stringify([keeperRecords().length, fs.existsSync(keeperFile)]),
  );
  manager.releaseCompanions(parentId);
  appendChildRule({ match: 'keeper probe two', behavior: 'reply', reply: 'keeper done two' });
  const keeperReopen = await askTool.execute('a18', { companion: 'keeper', message: 'keeper probe two' });
  report(
    'ask after releaseCompanions reopens the companion from disk',
    textOf(keeperReopen) === 'keeper done two',
    textOf(keeperReopen),
  );
  report(
    'the reopen built a new session object carrying the recorded role',
    keeperRecords().length === 2 &&
      (keeperRecords()[1].contract ?? '').includes('LIBRARIAN-CONTRACT-TEXT') &&
      JSON.stringify(keeperRecords()[1].tools) === '["read","grep","find","ls","url-read"]',
    JSON.stringify([keeperRecords().length, keeperRecords()[1]?.tools]),
  );

  appendChildRule({ match: 'cache probe one', behavior: 'reply', reply: 'cache one done' });
  await askTool.execute('a19', {
    companion: 'cached',
    message: 'cache probe one',
    role: 'librarian',
    env: 'main',
  });
  const cachedFile = compFileFor('cached');
  const cachedRecords = () => childSessions().filter((s) => s.file === cachedFile);
  report(
    'the cached companion is on disk before gc',
    cachedRecords().length === 1 && fs.existsSync(cachedFile),
    JSON.stringify([cachedRecords().length, fs.existsSync(cachedFile)]),
  );
  const gcOut = manager.gc({ session: parentId });
  report(
    'gc removes the companion transcript',
    gcOut.ok && gcOut.removed.some((r) => r.id === 'comp.cached'),
    JSON.stringify(gcOut.removed.map((r) => r.id)),
  );
  report('the companion file is gone after gc', !fs.existsSync(cachedFile));
  const firstAgainErr = await errorOf(
    askTool.execute('a20', { companion: 'cached', message: 'cache probe two' }),
  );
  report(
    'an ask after gc fails with the first-ask message (the transcript file is gone)',
    firstAgainErr === 'ask failed for cached: a new companion needs a role (first ask)',
    firstAgainErr ?? 'no throw',
  );
  appendChildRule({ match: 'cache probe two', behavior: 'reply', reply: 'cache two done' });
  await askTool.execute('a21', {
    companion: 'cached',
    message: 'cache probe two',
    role: 'librarian',
    env: 'main',
  });
  report(
    'the ask after gc created a new session object and re-recorded the role',
    cachedRecords().length === 2 && customEntry(cachedFile)?.data?.role === 'librarian',
    JSON.stringify([cachedRecords().length, customEntry(cachedFile)?.data]),
  );

  console.log('live parent session id (stub manager header path)');
  const liveParentFile = path.join(SESSIONS_ROOT, '--tmp--', 'live-parent.jsonl');
  const liveSm = new stub.SessionManager(TMP, path.dirname(liveParentFile), liveParentFile, true);
  const liveHeader = JSON.parse(fs.readFileSync(liveParentFile, 'utf8').split('\n', 1)[0]);
  const liveId1 = liveSm.getSessionId();
  const liveId2 = liveSm.getSessionId();
  report(
    'the stub SessionManager writes a session header first and returns a stable id',
    liveHeader?.type === 'session' &&
      liveHeader?.cwd === TMP &&
      typeof liveId1 === 'string' &&
      liveId1.length > 0 &&
      liveId1 === liveId2 &&
      liveHeader?.id === liveId1,
    JSON.stringify(liveHeader),
  );
  const liveSession = { ...parentSession, sessionManager: liveSm };
  const liveManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === liveParentFile ? liveSession : null),
    resolveTierConfig: tierFixture,
  });
  const liveAsk = liveManager.toolsFor(liveParentFile).find((t) => t.name === 'ask');
  appendChildRule({ match: 'rover probe', behavior: 'reply', reply: 'rover done' });
  await liveAsk.execute('a22', {
    companion: 'rover',
    message: 'rover probe',
    role: 'librarian',
    env: 'main',
  });
  const liveDir = path.join(SESSIONS_ROOT, '_subagents', liveSm.getSessionId());
  report(
    'the companion folder is named by the live manager getSessionId, not the file stem',
    fs.existsSync(path.join(liveDir, 'comp.rover.jsonl')) &&
      !fs.existsSync(path.join(SESSIONS_ROOT, '_subagents', 'live-parent')),
    liveDir,
  );
  const roverFile = path.join(liveDir, 'comp.rover.jsonl');
  report(
    'the companion transcript starts with its session header (header first, then entries)',
    JSON.parse(fs.readFileSync(roverFile, 'utf8').split('\n', 1)[0])?.type === 'session' &&
      customEntry(roverFile)?.customType === 'companion-role',
    fs.readFileSync(roverFile, 'utf8').split('\n', 1)[0],
  );

  console.log('one companion set: nested ask, asker record, busy');
  writeFixtureRole({
    name: 'asker',
    description: 'test asker',
    prompt: 'ASKER-CONTRACT-TEXT',
    tier: 'high',
    mode: 'read',
    tools: ['ask'],
  });
  const entriesOf = (file) => {
    try {
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        });
    } catch {
      return [];
    }
  };
  const userTextOf = (e) => e?.message?.content?.find((c) => c?.type === 'text')?.text ?? '';
  const lastUserIdxOf = (entries) => entries.map((e) => e?.message?.role === 'user').lastIndexOf(true);
  const parentDir = path.dirname(compFileFor('sage'));
  const compsBeforeSet = new Set(
    fs.existsSync(parentDir) ? fs.readdirSync(parentDir).filter((f) => f.startsWith('comp.')) : [],
  );
  appendChildRule({
    match: 'SET-NESTED',
    behavior: 'call-tool',
    tool: 'ask',
    args: { companion: 'sage', message: 'nested hello' },
  });
  const sageReply = await askTool.execute('cs1', {
    companion: 'sage',
    message: 'hello sage',
    role: 'librarian',
    env: 'main',
  });
  report(
    'the main first ask of sage returns the stub reply',
    textOf(sageReply).startsWith('stub sub-agent result:'),
    textOf(sageReply).slice(0, 40),
  );
  const nestedReply = await askTool.execute('cs2', {
    companion: 'asker',
    message: 'SET-NESTED please',
    role: 'asker',
    env: 'main',
  });
  report(
    'the companion holding ask answers through its nested ask',
    textOf(nestedReply).startsWith('stub sub-agent result:'),
    textOf(nestedReply).slice(0, 40),
  );
  const sageEntries = entriesOf(compFileFor('sage'));
  const nestedAskIdx = sageEntries.findIndex(
    (e) => e?.type === 'custom' && e?.customType === 'companion-ask' && e?.data?.from === 'comp.asker',
  );
  report(
    'sage records the nested asker and the prefixed message right behind it',
    nestedAskIdx >= 0 &&
      sageEntries[nestedAskIdx + 1]?.message?.role === 'user' &&
      userTextOf(sageEntries[nestedAskIdx + 1]).startsWith('[from asker] nested hello'),
    JSON.stringify([nestedAskIdx, userTextOf(sageEntries[nestedAskIdx + 1] ?? {})]),
  );
  report(
    'sage has exactly two user entries after the nested ask',
    userCount(compFileFor('sage')) === 2,
    String(userCount(compFileFor('sage'))),
  );
  const compsAfterNested = fs.readdirSync(parentDir).filter((f) => f.startsWith('comp.'));
  const newCompFiles = compsAfterNested.filter((f) => !compsBeforeSet.has(f)).sort();
  report(
    'the nested ask created no private copy: the new comp files are exactly sage and asker',
    JSON.stringify(newCompFiles) === JSON.stringify(['comp.asker.jsonl', 'comp.sage.jsonl']),
    JSON.stringify(newCompFiles),
  );
  const askerRecords = () => childSessions().filter((s) => s.file === compFileFor('asker'));
  report(
    'the asker companion carries ask in tools and custom tools and the contract sentences',
    askerRecords().length === 1 &&
      askerRecords()[0].tools.includes('ask') &&
      (askerRecords()[0].customTools ?? []).some((t) => t.name === 'ask') &&
      (askerRecords()[0].contract ?? '').includes('ASKER-CONTRACT-TEXT') &&
      (askerRecords()[0].contract ?? '').includes('reaches the same companion set'),
    JSON.stringify([askerRecords()[0]?.tools, (askerRecords()[0]?.customTools ?? []).map((t) => t.name)]),
  );
  appendChildRule({
    match: 'SET-CREATE',
    behavior: 'call-tool',
    tool: 'ask',
    args: { companion: 'scribe2', message: 'make me', role: 'librarian', env: 'main' },
  });
  await askTool.execute('cs3', { companion: 'asker', message: 'SET-CREATE please' });
  const scribe2Entries = entriesOf(compFileFor('scribe2'));
  const scribe2FirstUser = scribe2Entries.find((e) => e?.message?.role === 'user');
  const scribe2AskIdx = scribe2Entries.findIndex(
    (e) => e?.type === 'custom' && e?.customType === 'companion-ask',
  );
  report(
    'a nested first ask creates the new companion in the main set from the named role',
    fs.existsSync(compFileFor('scribe2')) && customEntry(compFileFor('scribe2'))?.data?.role === 'librarian',
    JSON.stringify(customEntry(compFileFor('scribe2'))?.data ?? null),
  );
  report(
    'the created companion records the asker on its first user message and companion-ask entry',
    userTextOf(scribe2FirstUser ?? {}).startsWith('[from asker] make me') &&
      scribe2AskIdx >= 0 &&
      scribe2Entries[scribe2AskIdx]?.data?.from === 'comp.asker',
    JSON.stringify([userTextOf(scribe2FirstUser ?? {}), scribe2Entries[scribe2AskIdx]?.data ?? null]),
  );

  console.log('ask ls and ask show');
  const stubProWindow = stubPro.contextWindow;
  const stubTurnTokens = stub.stubTurnUsage().totalTokens;
  const stubTurnPct = ((stubTurnTokens / stubProWindow) * 100).toFixed(1);
  const lsRowFor = (text, name) => text.split('\n').find((l) => l.startsWith(`${name} | `));
  const lsText = textOf(await askTool.execute('l1', { command: 'ls' }));
  const lsLines = lsText.split('\n');
  report('ask ls opens with the companions count line', /^companions \(\d+\)$/.test(lsLines[0]), lsLines[0]);
  report(
    'the sage row pins role, mode, tier, context percent, asks, last asker and state',
    lsRowFor(lsText, 'sage') === `sage | librarian | read | high | ${stubTurnPct}% | 2 | comp.asker | idle`,
    lsRowFor(lsText, 'sage') ?? 'missing',
  );
  report(
    'the asker row pins its own role record and the main asker',
    lsRowFor(lsText, 'asker') === `asker | asker | read | high | ${stubTurnPct}% | 2 | main | idle`,
    lsRowFor(lsText, 'asker') ?? 'missing',
  );
  const lsNames = lsLines.slice(1).map((l) => l.split(' | ')[0]);
  report(
    'ask ls rows are sorted by name',
    JSON.stringify(lsNames) === JSON.stringify([...lsNames].sort()),
    JSON.stringify(lsNames),
  );
  appendChildRule({ match: 'ORACLE-TWO', behavior: 'provider-error' });
  const oracle2Err = await errorOf(
    askTool.execute('l2', { companion: 'oracle2', message: 'ORACLE-TWO', role: 'librarian', env: 'main' }),
  );
  report(
    'the provider-error ask fails with the provider message',
    oracle2Err === 'ask failed for oracle2: provider error: 401 authentication_error api_key_expired',
    oracle2Err ?? 'no throw',
  );
  const lsTextAfterOracle = textOf(await askTool.execute('l3', { command: 'ls' }));
  const oracle2Row = lsRowFor(lsTextAfterOracle, 'oracle2');
  report(
    'a companion whose only turn failed lists a dash context and one main ask',
    /^oracle2 \| librarian \| read \| high \| - \| 1 \| main \| idle$/.test(oracle2Row ?? ''),
    oracle2Row ?? 'missing',
  );
  const oracle2Show = textOf(await askTool.execute('s5', { command: 'show', companion: 'oracle2' })).split(
    '\n',
  );
  report(
    'the provider-error companion shows no context turn and lists idle',
    oracle2Show.includes('context used: - (no turn yet)') &&
      oracle2Show[oracle2Show.length - 1] === 'state: idle',
    JSON.stringify([
      oracle2Show.find((l) => l.startsWith('context used:')),
      oracle2Show[oracle2Show.length - 1],
    ]),
  );
  const noWindowManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) =>
      id === parentId ? { ...parentSession, modelRuntime: { getAvailableSnapshot: () => [] } } : null,
    resolveTierConfig: tierFixture,
  });
  const noWindowAsk = noWindowManager.toolsFor(parentId).find((t) => t.name === 'ask');
  const noWindowLs = textOf(await noWindowAsk.execute('l4', { command: 'ls' }));
  const noWindowSageRow = lsRowFor(noWindowLs, 'sage');
  report(
    'without a context window snapshot the sage row shows ? in the context column',
    /^sage \| librarian \| read \| high \| \? \| 2 \| comp\.asker \| idle$/.test(noWindowSageRow ?? ''),
    noWindowSageRow ?? 'missing',
  );
  const noWindowShow = textOf(await noWindowAsk.execute('s6', { command: 'show', companion: 'sage' })).split(
    '\n',
  );
  report(
    'without a context window snapshot the sage show renders the unknown-window context line',
    noWindowShow.includes(`context used: ${stubTurnTokens} tokens (?% - context window unknown)`),
    noWindowShow.find((l) => l.startsWith('context used:')) ?? 'missing',
  );
  const emptyManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: () => null,
    resolveTierConfig: tierFixture,
  });
  const emptyAsk = emptyManager
    .toolsFor(path.join(SESSIONS_ROOT, '--tmp--', 'ls-empty.jsonl'))
    .find((t) => t.name === 'ask');
  const emptyLs = textOf(await emptyAsk.execute('l5', { command: 'ls' }));
  report(
    'an unknown parent with no folder lists an empty set',
    emptyLs === 'companions (0)',
    JSON.stringify(emptyLs),
  );
  const showLines = textOf(await askTool.execute('s1', { command: 'show', companion: 'sage' })).split('\n');
  const showBad = [];
  if (showLines.length !== 14) showBad.push(`lines ${showLines.length} != 14`);
  const expectAt = (i, value) => {
    if (showLines[i] !== value) showBad.push(`[${i}] ${showLines[i]}`);
  };
  expectAt(0, 'sage');
  expectAt(1, 'role: librarian');
  expectAt(2, 'tier: high');
  expectAt(3, 'model: stub/stub-pro');
  expectAt(4, 'thinking: high');
  expectAt(5, 'mode: read');
  expectAt(6, 'env: main (host bash)');
  expectAt(7, 'granted tools: url-read');
  if (!(showLines[8]?.startsWith('created: ') && Number.isFinite(Date.parse(showLines[8].slice(9)))))
    showBad.push(`[8] ${showLines[8]}`);
  expectAt(9, 'asks: 2');
  const lastAskRest = showLines[10]?.startsWith('last ask: ') ? showLines[10].slice(10) : null;
  if (
    !lastAskRest?.endsWith(' from comp.asker') ||
    !Number.isFinite(Date.parse(lastAskRest.slice(0, -' from comp.asker'.length)))
  )
    showBad.push(`[10] ${showLines[10]}`);
  expectAt(11, `context used: ${stubTurnTokens} tokens (${stubTurnPct}% of ${stubProWindow})`);
  expectAt(12, `transcript size: ${fs.statSync(compFileFor('sage')).size} bytes`);
  expectAt(13, 'state: idle');
  report(
    'ask show renders sage line by line in the documented order (env binding included)',
    showBad.length === 0,
    showBad.join(' ; ').slice(0, 160),
  );
  const showNoName = await errorOf(askTool.execute('s2', { command: 'show' }));
  report(
    'show without a companion fails with the required message',
    showNoName === 'ask failed: companion is required',
    showNoName ?? 'no throw',
  );
  const showUnknown = await errorOf(askTool.execute('s3', { command: 'show', companion: 'nobody-here' }));
  report(
    'show of an unknown companion fails naming ask ls',
    showUnknown === 'ask failed for nobody-here: no such companion (ask ls lists them)',
    showUnknown ?? 'no throw',
  );
  const showBadName = await errorOf(askTool.execute('s4', { command: 'show', companion: 'Bad Name' }));
  report(
    'show with an invalid name fails the invalid-name message',
    showBadName === "ask failed: invalid companion name 'Bad Name'",
    showBadName ?? 'no throw',
  );

  console.log('companions bound to a dev environment (fake docker on PATH)');
  const { setEnvWorkspaceRoot, containerOf } = await import(
    pathToFileURL(path.join(NEST, 'workspace-root.mjs')).href
  );
  const DOCKER_STUB_DIR = path.join(TMP, 'docker-stub');
  const DOCKER_STATE = path.join(STUB_STATE_DIR, 'docker-state');
  const DOCKER_ARGV_LOG = path.join(STUB_STATE_DIR, 'docker-argv.log');
  fs.rmSync(DOCKER_ARGV_LOG, { force: true });
  fs.mkdirSync(DOCKER_STUB_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(DOCKER_STUB_DIR, 'docker'),
    [
      '#!/bin/sh',
      'case "$1" in',
      '  inspect)',
      `    if [ -f ${JSON.stringify(DOCKER_STATE)} ]; then cat ${JSON.stringify(DOCKER_STATE)}; exit 0; fi`,
      '    exit 1',
      '    ;;',
      '  exec)',
      `    printf '%s\\n' "$*" >> ${JSON.stringify(DOCKER_ARGV_LOG)}`,
      '    exit 0',
      '    ;;',
      '  *) exit 0 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const prevPath = process.env.PATH;
  process.env.PATH = `${DOCKER_STUB_DIR}:${prevPath}`;
  const setDockerState = (state) => {
    if (state === null) fs.rmSync(DOCKER_STATE, { force: true });
    else fs.writeFileSync(DOCKER_STATE, `${state}\n`);
  };
  fs.mkdirSync(path.join(TMP, 'pi-agent-studio', '.git'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'StudioFramework', '.git'), { recursive: true });
  fs.mkdirSync(path.join(TMP, '.branch'), { recursive: true });
  const envWorktree = path.join(TMP, '.branch', 'x', 'pi-agent-studio');
  fs.mkdirSync(envWorktree, { recursive: true });
  setEnvWorkspaceRoot(TMP);
  const dockerArgvLines = () =>
    fs.existsSync(DOCKER_ARGV_LOG)
      ? fs.readFileSync(DOCKER_ARGV_LOG, 'utf8').split('\n').filter(Boolean)
      : [];

  setDockerState(null);
  const noEnvErr = await errorOf(
    askTool.execute('env0', { companion: 'noenv', message: 'probe', role: 'librarian' }),
  );
  report(
    "first ask without env fails before creation naming the 'main' default",
    noEnvErr ===
      "ask failed for noenv: a new companion needs env (first ask) — 'main' for the main checkouts, or a running dev environment's name" &&
      !fs.existsSync(compFileFor('noenv')),
    noEnvErr ?? 'no throw',
  );
  const nopeErr = await errorOf(
    askTool.execute('env1', { companion: 'nope-c', message: 'probe', role: 'librarian', env: 'nope' }),
  );
  report(
    "env with an absent container fails naming sf-dev-<env> and the procedure (development-pipeline's env.mjs add)",
    nopeErr ===
      "ask failed for nope-c: env 'nope' has no running container sf-dev-nope (absent) — create it through development-pipeline's env.mjs add first" &&
      !fs.existsSync(compFileFor('nope-c')),
    nopeErr ?? 'no throw',
  );
  setDockerState('exited');
  const deadErr = await errorOf(
    askTool.execute('env1b', { companion: 'dead-c', message: 'probe', role: 'librarian', env: 'dead' }),
  );
  report(
    'env with a stopped container fails naming sf-dev-<env> and the state',
    deadErr ===
      "ask failed for dead-c: env 'dead' has no running container sf-dev-dead (exited) — create it through development-pipeline's env.mjs add first" &&
      !fs.existsSync(compFileFor('dead-c')),
    deadErr ?? 'no throw',
  );
  setDockerState('running');
  const goneErr = await errorOf(
    askTool.execute('env1c', { companion: 'gone-c', message: 'probe', role: 'librarian', env: 'gone' }),
  );
  report(
    'env with a running container but no worktree fails naming the branch path',
    goneErr ===
      `ask failed for gone-c: env 'gone' has no repository worktree under ${path.join(TMP, '.branch', 'gone')}/` &&
      !fs.existsSync(compFileFor('gone-c')),
    goneErr ?? 'no throw',
  );
  appendChildRule({
    match: 'bash in the box please',
    behavior: 'call-tool',
    tool: 'bash',
    args: { command: 'echo inherited' },
  });
  appendChildRule({
    match: 'BASH IN THE COMPANION DIR',
    behavior: 'call-tool',
    tool: 'bash',
    args: { command: 'echo inherited-cwd' },
  });
  appendChildRule({
    match: 'ENV-INHERIT',
    behavior: 'call-tool',
    tool: 'workflow',
    args: {
      spec: {
        name: 'env-inherit',
        nodes: [
          {
            id: 'b',
            prompt: 'bash in the box please',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
            cwd: path.join(TMP, '.branch', 'other', 'tasks', 't2'),
          },
          {
            id: 'c',
            prompt: 'BASH IN THE COMPANION DIR',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
          },
        ],
      },
    },
    reply: 'inherited',
  });
  const envFirst = await askTool.execute('env2', {
    companion: 'envcompanion',
    message: 'hello envcompanion',
    role: 'runner',
    env: 'x',
  });
  const envInherited = await askTool.execute('env2b', {
    companion: 'envcompanion',
    message: 'ENV-INHERIT please',
  });
  report(
    'the env-bound companion answers through its inherited workflow',
    textOf(envInherited) === 'inherited',
    textOf(envInherited),
  );
  const envFile = compFileFor('envcompanion');
  const envHeader = JSON.parse(fs.readFileSync(envFile, 'utf8').split('\n', 1)[0]);
  const envEntry = customEntry(envFile);
  const envRecs = () => childSessions().filter((s) => s.file === envFile);
  report(
    "first ask with env 'x' and a running box creates the companion in the worktree",
    textOf(envFirst).startsWith('stub sub-agent result:') &&
      envHeader?.cwd === envWorktree &&
      envEntry?.data?.env === 'x' &&
      envRecs().length === 1,
    JSON.stringify([textOf(envFirst).slice(0, 40), envHeader?.cwd, envEntry?.data ?? null]),
  );
  report(
    'the env-bound read companion carries bash in tools and the workflow and container-bash custom tools',
    envRecs()[0].tools.includes('bash') &&
      JSON.stringify((envRecs()[0].customTools ?? []).map((t) => t.name).sort()) ===
        JSON.stringify(['bash', 'workflow']),
    JSON.stringify([envRecs()[0].tools, (envRecs()[0].customTools ?? []).map((t) => t.name)]),
  );
  const envChildFiles = fs
    .readdirSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1'))
    .filter((f) => f.startsWith('work.') && f.endsWith('.jsonl'));
  const envChildRun = envChildFiles
    .map((f) => ({
      f,
      run: fs
        .readFileSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1', f), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .find((e) => e?.type === 'custom' && e?.customType === 'subagent-run'),
    }))
    .find((r) => r.run?.data?.label === 'env-inherit:b');
  const envChildEntries = envChildRun
    ? fs
        .readFileSync(path.join(SESSIONS_ROOT, '_subagents', 'parent-1', envChildRun.f), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
    : [];
  const envChildBashResult = envChildEntries.find(
    (e) => e?.message?.role === 'toolResult' && e?.message?.toolName === 'bash',
  );
  const inheritArgv = dockerArgvLines().find((l) =>
    /^exec -e PI_SANDBOX_EXEC_ID=[0-9a-f-]{36} -w .+ sf-dev-x bash -lc echo inherited$/.test(l),
  );
  report(
    "the companion's workflow child inherits the binding: its bash lands in sf-dev-x even from another env dir",
    Boolean(envChildRun) &&
      envChildRun.run.data.container === 'sf-dev-x' &&
      Boolean(inheritArgv) &&
      String(envChildBashResult?.message?.content?.[0]?.text ?? '').startsWith('[sf-dev-x]'),
    JSON.stringify([
      envChildRun?.run?.data ?? null,
      inheritArgv ?? null,
      envChildBashResult?.message ?? null,
    ]),
  );
  const inheritCwdRe = new RegExp(
    `^exec -e PI_SANDBOX_EXEC_ID=[0-9a-f-]{36} -w ${envWorktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} sf-dev-x bash -lc echo inherited-cwd$`,
  );
  const inheritCwdArgv = dockerArgvLines().find((l) => inheritCwdRe.test(l));
  report(
    "a companion's workflow child without a cwd runs in the companion's worktree, not the main session's",
    Boolean(inheritCwdArgv),
    JSON.stringify(dockerArgvLines().filter((l) => l.includes('inherited-cwd'))),
  );
  const writerRecs = childSessions().filter((s) => s.file === compFileFor('writer'));
  report(
    'a main-bound write companion keeps the built-in bash and carries no custom bash',
    writerRecs.length === 1 &&
      writerRecs[0].tools.includes('bash') &&
      !(writerRecs[0].customTools ?? []).some((t) => t.name === 'bash'),
    JSON.stringify([writerRecs[0]?.tools, (writerRecs[0]?.customTools ?? []).map((t) => t.name)]),
  );
  const childTranscriptsFor = (labelRe) => {
    const dir = path.join(SESSIONS_ROOT, '_subagents', 'parent-1');
    return fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('work.') && f.endsWith('.jsonl'))
      .map((f) => ({
        f: path.join(dir, f),
        entries: fs
          .readFileSync(path.join(dir, f), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          }),
      }))
      .map((t) => ({
        ...t,
        book: t.entries.find((e) => e?.type === 'custom' && e?.customType === 'subagent-run'),
      }))
      .filter((t) => labelRe.test(String(t.book?.data?.label ?? '')));
  };
  const argvBeforeRefusal = dockerArgvLines().length;
  appendChildRule({
    match: 'ENV-REFUSED',
    behavior: 'call-tool',
    tool: 'workflow',
    args: {
      spec: {
        name: 'env-refused',
        nodes: [{ id: 'b', prompt: 'never runs', model: 'stub/stub-pro', thinking: 'off' }],
      },
      env: 'y',
    },
    reply: 'refused',
  });
  const envRefusedReply = await askTool.execute('env2c', {
    companion: 'envcompanion',
    message: 'ENV-REFUSED please',
  });
  const refusedRuns = childTranscriptsFor(/^env-refused/);
  const refusedCompMsgs = fs
    .readFileSync(compFileFor('envcompanion'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((e) => e?.message?.role === 'toolResult' && e?.message?.toolName === 'workflow');
  const refusedResult = refusedCompMsgs.at(-1)?.message;
  report(
    "a bound companion's workflow call passing env is refused naming its binding before any node runs",
    textOf(envRefusedReply) === 'refused' &&
      refusedRuns.length === 0 &&
      refusedResult?.isError === true &&
      refusedResult?.content?.[0]?.text ===
        "workflow failed: env is refused — this caller is bound to 'x'; its children inherit the binding." &&
      dockerArgvLines().length === argvBeforeRefusal,
    JSON.stringify([
      textOf(envRefusedReply),
      refusedRuns.length,
      refusedResult ?? null,
      dockerArgvLines().length,
      argvBeforeRefusal,
    ]),
  );
  console.log('a main-bound companion opens the main lane for its workflow children');
  writeFixtureRole({
    name: 'mainrunner',
    description: 'test main runner',
    prompt: 'MAINRUNNER-CONTRACT-TEXT',
    tier: 'low',
    mode: 'read',
    tools: ['workflow'],
  });
  appendChildRule({ match: 'MAINLANE hello', behavior: 'reply', reply: 'mainlane hello done' });
  await askTool.execute('ml1', {
    companion: 'mainlane',
    message: 'MAINLANE hello',
    role: 'mainrunner',
    env: 'main',
  });
  const mlFile = compFileFor('mainlane');
  const mlRecs = () => childSessions().filter((s) => s.file === mlFile);
  appendChildRule({
    match: 'MAINLANE KIDS',
    behavior: 'call-tool',
    tool: 'workflow',
    args: {
      spec: {
        name: 'mainlane-kids',
        nodes: [
          { id: 'r', prompt: 'MAINLANE READ KID', model: 'stub/stub-pro', thinking: 'off' },
          {
            id: 'w',
            prompt: 'MAINLANE WRITE KID',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
          },
        ],
      },
    },
    reply: 'mainlane kids done',
  });
  appendChildRule({ match: 'MAINLANE READ KID', behavior: 'reply', reply: 'read kid done' });
  appendChildRule({
    match: 'MAINLANE WRITE KID',
    behavior: 'call-tool',
    tool: 'bash',
    args: { command: 'echo mainlane-echo' },
    reply: 'write kid done',
  });
  const mlKidsReply = await askTool.execute('ml2', {
    companion: 'mainlane',
    message: 'MAINLANE KIDS please',
  });
  const mlReadRec = childSessions().find((s) => path.basename(String(s.file ?? '')).startsWith('work.r.'));
  const mlWriteRecs = childSessions().filter((s) =>
    path.basename(String(s.file ?? '')).startsWith('work.w.'),
  );
  const mlWriteRec = mlWriteRecs.at(-1);
  const mlWriteTranscript = mlWriteRec
    ? fs
        .readFileSync(mlWriteRec.file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
    : [];
  const mlWriteBash = mlWriteTranscript.find(
    (e) => e?.message?.role === 'toolResult' && e?.message?.toolName === 'bash',
  );
  report(
    'a main-bound companion keeps the read shape itself and its workflow children run on the main lane',
    textOf(mlKidsReply) === 'mainlane kids done' &&
      mlRecs().length === 1 &&
      !mlRecs()[0].tools.includes('bash') &&
      JSON.stringify((mlRecs()[0].customTools ?? []).map((t) => t.name)) === '["workflow"]',
    JSON.stringify([
      textOf(mlKidsReply),
      mlRecs().length,
      mlRecs()[0]?.tools,
      (mlRecs()[0]?.customTools ?? []).map((t) => t.name),
    ]),
  );
  report(
    "the main-lane read child carries no bash in tools and no custom bash, and both children's cwd is the companion's session cwd",
    JSON.stringify(mlReadRec?.tools) === JSON.stringify(CHILD_READ_TOOLS) &&
      JSON.stringify((mlReadRec?.customTools ?? []).map((t) => t.name)) === '[]' &&
      mlReadRec?.cwd === mlRecs()[0].cwd &&
      mlWriteRec?.cwd === mlRecs()[0].cwd,
    JSON.stringify([
      mlReadRec?.tools,
      (mlReadRec?.customTools ?? []).map((t) => t.name),
      mlReadRec?.cwd,
      mlWriteRec?.cwd,
      mlRecs()[0]?.cwd,
    ]),
  );
  report(
    'the main-lane write child keeps the builtin bash and no custom bash, and its bash genuinely ran on the host',
    JSON.stringify(mlWriteRec?.tools) === JSON.stringify(CHILD_TOOLS_WRITE) &&
      JSON.stringify((mlWriteRec?.customTools ?? []).map((t) => t.name)) === '[]' &&
      String(mlWriteBash?.message?.content?.[0]?.text ?? '').includes('mainlane-echo'),
    JSON.stringify([
      mlWriteRec?.tools,
      (mlWriteRec?.customTools ?? []).map((t) => t.name),
      mlWriteBash?.message ?? null,
    ]),
  );
  console.log('re-binding a companion to a new env on a later ask');
  const re = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const latestRoleEntry = (file) => {
    const entries = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((e) => e?.type === 'custom' && e?.customType === 'companion-role');
    return entries.at(-1) ?? null;
  };
  const lastToolText = (file, toolName) => {
    const msgs = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((e) => e?.message?.role === 'toolResult' && e?.message?.toolName === toolName);
    return String(msgs.at(-1)?.message?.content?.[0]?.text ?? '');
  };
  fs.mkdirSync(path.join(TMP, '.branch', 'y', 'pi-agent-studio'), { recursive: true });
  const yWorktree = path.join(TMP, '.branch', 'y', 'pi-agent-studio');
  fs.rmSync(DOCKER_ARGV_LOG, { force: true });
  appendChildRule({
    match: 'REBIND-BASH',
    behavior: 'call-tool',
    tool: 'bash',
    args: { command: 'echo rebind' },
  });
  const rebindReply = await askTool.execute('env3', {
    companion: 'envcompanion',
    message: 'REBIND-BASH please',
    env: 'y',
  });
  const rebindArgv = dockerArgvLines().find((l) =>
    new RegExp(
      `^exec -e PI_SANDBOX_EXEC_ID=[0-9a-f-]{36} -w ${re(yWorktree)} sf-dev-y bash -lc echo rebind$`,
    ).test(l),
  );
  report(
    'a later ask passing a new running env re-binds: the latest record carries the new env and the bash lands in the new box at its primary worktree',
    textOf(rebindReply).startsWith('stub sub-agent result:') &&
      latestRoleEntry(envFile)?.data?.env === 'y' &&
      Boolean(rebindArgv) &&
      lastToolText(envFile, 'bash').split('\n')[0] === `[sf-dev-y] ${yWorktree}` &&
      envRecs().length === 1,
    JSON.stringify([
      textOf(rebindReply).slice(0, 40),
      latestRoleEntry(envFile)?.data ?? null,
      rebindArgv ?? null,
      lastToolText(envFile, 'bash').split('\n')[0],
      envRecs().length,
    ]),
  );
  const rebindShow = textOf(await askTool.execute('env3d', { command: 'show', companion: 'envcompanion' }));
  report(
    'ask show after a re-bind renders the new env',
    rebindShow.split('\n').includes(`env: y (${containerOf('y')})`),
    rebindShow.split('\n').find((l) => l.startsWith('env:')) ?? 'missing',
  );
  appendChildRule({
    match: 'REBIND-INHERIT',
    behavior: 'call-tool',
    tool: 'workflow',
    args: {
      spec: {
        name: 'rebind-inherit',
        nodes: [
          {
            id: 'b',
            prompt: 'REBOUND-BASH please',
            model: 'stub/stub-pro',
            thinking: 'off',
            mode: 'write',
          },
        ],
      },
    },
    reply: 'rebound',
  });
  appendChildRule({
    match: 'REBOUND-BASH',
    behavior: 'call-tool',
    tool: 'bash',
    args: { command: 'echo rebound' },
  });
  const rebindInheritReply = await askTool.execute('env3e', {
    companion: 'envcompanion',
    message: 'REBIND-INHERIT please',
  });
  const rebindInheritArgv = dockerArgvLines().find((l) =>
    new RegExp(
      `^exec -e PI_SANDBOX_EXEC_ID=[0-9a-f-]{36} -w ${re(yWorktree)} sf-dev-y bash -lc echo rebound$`,
    ).test(l),
  );
  report(
    "the re-bound companion's workflow children follow the new binding: a child without a cwd runs in sf-dev-y at y's primary worktree",
    textOf(rebindInheritReply) === 'rebound' && Boolean(rebindInheritArgv),
    JSON.stringify([textOf(rebindInheritReply).slice(0, 40), rebindInheritArgv ?? null]),
  );
  setDockerState('exited');
  const rebindDeadErr = await errorOf(
    askTool.execute('env3b', { companion: 'envcompanion', message: 'dead?', env: 'deady' }),
  );
  report(
    're-binding to a dead env fails loud and leaves the latest record unchanged',
    rebindDeadErr ===
      "ask failed for envcompanion: env 'deady' has no running container sf-dev-deady (exited) — create it through development-pipeline's env.mjs add first" &&
      latestRoleEntry(envFile)?.data?.env === 'y',
    JSON.stringify([rebindDeadErr ?? 'no throw', latestRoleEntry(envFile)?.data ?? null]),
  );
  setDockerState('running');
  const rebindBackReply = await askTool.execute('env3c', {
    companion: 'envcompanion',
    message: 'back to x please',
    env: 'x',
  });
  report(
    're-binding back to the earlier env re-records it and keeps a single session object',
    textOf(rebindBackReply).startsWith('stub sub-agent result:') &&
      latestRoleEntry(envFile)?.data?.env === 'x' &&
      envRecs().length === 1,
    JSON.stringify([textOf(rebindBackReply).slice(0, 40), latestRoleEntry(envFile)?.data ?? null]),
  );
  const laterReply = await askTool.execute('env4', { companion: 'envcompanion', message: 'still there?' });
  report(
    'a later ask without env re-derives the recorded binding and proceeds while the box runs',
    textOf(laterReply).startsWith('stub sub-agent result:'),
    textOf(laterReply).slice(0, 40),
  );
  setDockerState(null);
  const boxGoneErr = await errorOf(askTool.execute('env5', { companion: 'envcompanion', message: 'now?' }));
  report(
    'a later ask fails loud when the recorded box is gone',
    boxGoneErr ===
      "ask failed for envcompanion: env 'x' has no running container sf-dev-x (absent) — create it through development-pipeline's env.mjs add first",
    boxGoneErr ?? 'no throw',
  );
  setDockerState('running');
  fs.rmSync(DOCKER_ARGV_LOG, { force: true });
  appendChildRule({
    match: 'ENV-COLD-BASH',
    behavior: 'call-tool',
    tool: 'bash',
    args: { command: 'echo cold' },
  });
  manager.releaseCompanions(parentId);
  const coldReply = await askTool.execute('env6', {
    companion: 'envcompanion',
    message: 'ENV-COLD-BASH please',
  });
  const coldArgv = dockerArgvLines().find((l) =>
    new RegExp(
      `^exec -e PI_SANDBOX_EXEC_ID=[0-9a-f-]{36} -w ${envWorktree.replace(/[-/\\]/g, (c) => `\\${c}`)} sf-dev-x bash -lc echo cold$`,
    ).test(l),
  );
  report(
    'the reopened companion re-derives cwd and container from the record',
    textOf(coldReply).startsWith('stub sub-agent result:') && Boolean(coldArgv),
    JSON.stringify([textOf(coldReply).slice(0, 40), coldArgv ?? null]),
  );
  const envShow = textOf(await askTool.execute('env7', { command: 'show', companion: 'envcompanion' }));
  report(
    'ask show renders the env binding of an env-bound companion',
    envShow.split('\n').includes(`env: x (${containerOf('x')})`),
    envShow.split('\n').find((l) => l.startsWith('env:')) ?? 'missing',
  );
  const oldCoordFile = compFileFor('oldcoord');
  fs.writeFileSync(
    oldCoordFile,
    [
      JSON.stringify({
        type: 'session',
        id: 'stub-oldcoord',
        timestamp: new Date().toISOString(),
        cwd: TMP,
      }),
      JSON.stringify({
        type: 'custom',
        id: 'stub-oldcoord-role',
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: 'companion-role',
        data: {
          role: 'writer',
          mode: 'write',
          tools: ['sandbox', 'env'],
          tier: 'high',
          model: 'stub/stub-pro',
          thinking: 'high',
        },
      }),
      '',
    ].join('\n'),
  );
  const oldCoordShow = textOf(await askTool.execute('env8', { command: 'show', companion: 'oldcoord' }));
  const oldCoordErr = await errorOf(
    askTool.execute('env9', { companion: 'oldcoord', message: 'pre-change probe' }),
  );
  report(
    'a pre-change coordinator record whose grants are gone cannot be resumed: the ask fails naming the remedy, and show says so',
    oldCoordShow
      .split('\n')
      .includes('env: - (recorded before env bindings existed; ask a new name with env)') &&
      /recorded before env bindings existed — ask a new name with env/.test(oldCoordErr ?? ''),
    JSON.stringify([
      oldCoordShow.split('\n').find((l) => l.startsWith('env:')) ?? 'missing',
      oldCoordErr ?? 'no throw',
    ]),
  );
  const preChangeFile = compFileFor('cached');
  fs.writeFileSync(
    preChangeFile,
    `${fs
      .readFileSync(preChangeFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const parsed = JSON.parse(line);
        if (parsed?.type === 'custom' && parsed?.customType === 'companion-role') delete parsed.data.env;
        return JSON.stringify(parsed);
      })
      .join('\n')}\n`,
  );
  const preChangeReply = await askTool.execute('env9b', {
    companion: 'cached',
    message: 'pre-change probe',
  });
  const preChangeShow = textOf(await askTool.execute('env9c', { command: 'show', companion: 'cached' }));
  const preChangeRec = childSessions()
    .filter((s) => s.file === preChangeFile)
    .at(-1);
  report(
    'a pre-change record whose grants all still exist resumes main-bound: the ask re-records env main, show renders it, and the shape is the main one',
    textOf(preChangeReply).startsWith('stub sub-agent result: pre-change probe') &&
      latestRoleEntry(preChangeFile)?.data?.env === 'main' &&
      customEntry(preChangeFile)?.data?.env === undefined &&
      preChangeShow.split('\n').includes('env: main (host bash)') &&
      JSON.stringify(preChangeRec?.tools) === '["read","grep","find","ls","url-read"]' &&
      JSON.stringify((preChangeRec?.customTools ?? []).map((t) => t.name)) === '["url-read"]',
    JSON.stringify([
      textOf(preChangeReply).slice(0, 40),
      latestRoleEntry(preChangeFile)?.data ?? null,
      preChangeShow.split('\n').find((l) => l.startsWith('env:')) ?? 'missing',
      preChangeRec?.tools ?? null,
      (preChangeRec?.customTools ?? []).map((t) => t.name),
    ]),
  );

  console.log('re-creating a write companion across main and env bindings');
  writeFixtureRole({
    name: 'envwriter',
    description: 'test env writer',
    prompt: 'ENVWRITER-CONTRACT-TEXT',
    tier: 'high',
    mode: 'write',
    tools: ['workflow'],
  });
  appendChildRule({ match: 'ENVWRITER one', behavior: 'reply', reply: 'envwriter one done' });
  await askTool.execute('ew1', {
    companion: 'envwriter',
    message: 'ENVWRITER one',
    role: 'envwriter',
    env: 'x',
  });
  const ewFile = compFileFor('envwriter');
  const ewRecs = () => childSessions().filter((s) => s.file === ewFile);
  const ewHeaderCwd = JSON.parse(fs.readFileSync(ewFile, 'utf8').split('\n', 1)[0])?.cwd;
  report(
    'the env-bound write companion carries the plug beside the workflow tool in the env worktree',
    ewRecs().length === 1 &&
      ewHeaderCwd === envWorktree &&
      JSON.stringify(ewRecs()[0].tools) === '["read","grep","find","ls","edit","write","bash","workflow"]' &&
      JSON.stringify(ewRecs()[0].customTools.map((t) => t.name)) === '["workflow","bash"]',
    JSON.stringify([
      ewRecs().length,
      ewHeaderCwd,
      ewRecs()[0]?.tools,
      ewRecs()[0]?.customTools?.map((t) => t.name),
    ]),
  );
  appendChildRule({
    match: 'ENVWRITER two',
    behavior: 'call-tool',
    tool: 'workflow',
    args: {
      spec: {
        name: 'ew-cwd',
        nodes: [{ id: 'c', prompt: 'ENVWRITER two child', model: 'stub/stub-pro', thinking: 'off' }],
      },
    },
    reply: 'envwriter two done',
  });
  const ewMainReply = await askTool.execute('ew2', {
    companion: 'envwriter',
    message: 'ENVWRITER two',
    env: 'main',
  });
  const ewChildDir = path.join(SESSIONS_ROOT, '_subagents', 'parent-1');
  const ewChildFile = fs
    .readdirSync(ewChildDir)
    .filter((f) => f.startsWith('work.c.') && f.endsWith('.jsonl'))
    .sort()
    .at(-1);
  const ewChildCwd = ewChildFile
    ? JSON.parse(fs.readFileSync(path.join(ewChildDir, ewChildFile), 'utf8').split('\n', 1)[0])?.cwd
    : null;
  report(
    're-binding a write companion x → main recreates the session with the built-in bash and no custom bash, its cwd unchanged',
    textOf(ewMainReply) === 'envwriter two done' &&
      ewRecs().length === 2 &&
      JSON.stringify(ewRecs()[1].tools) === '["read","grep","find","ls","edit","write","bash","workflow"]' &&
      JSON.stringify(ewRecs()[1].customTools.map((t) => t.name)) === '["workflow"]' &&
      ewChildCwd === ewHeaderCwd &&
      ewHeaderCwd === envWorktree,
    JSON.stringify([
      textOf(ewMainReply).slice(0, 40),
      ewRecs().length,
      ewRecs()[1]?.tools,
      ewRecs()[1]?.customTools?.map((t) => t.name),
      ewChildCwd,
      ewHeaderCwd,
    ]),
  );
  fs.rmSync(DOCKER_ARGV_LOG, { force: true });
  appendChildRule({
    match: 'ENVWRITER three',
    behavior: 'call-tool',
    tool: 'bash',
    args: { command: 'echo rehomed' },
  });
  const ewEnvReply = await askTool.execute('ew3', {
    companion: 'envwriter',
    message: 'ENVWRITER three',
    env: 'x',
  });
  const rehomedArgv = dockerArgvLines().find((l) =>
    new RegExp(
      `^exec -e PI_SANDBOX_EXEC_ID=[0-9a-f-]{36} -w ${re(envWorktree)} sf-dev-x bash -lc echo rehomed$`,
    ).test(l),
  );
  report(
    're-binding main → x recreates the session with the plug, whose call lands in sf-dev-x at the binding primary worktree',
    textOf(ewEnvReply).startsWith('stub sub-agent result:') &&
      ewRecs().length === 3 &&
      JSON.stringify(ewRecs()[2].customTools.map((t) => t.name)) === '["workflow","bash"]' &&
      Boolean(rehomedArgv) &&
      lastToolText(ewFile, 'bash').split('\n')[0] === `[sf-dev-x] ${envWorktree}`,
    JSON.stringify([
      textOf(ewEnvReply).slice(0, 40),
      ewRecs().length,
      ewRecs()[2]?.customTools?.map((t) => t.name),
      rehomedArgv ?? null,
      lastToolText(ewFile, 'bash').split('\n')[0],
    ]),
  );
  appendChildRule({
    match: 'ENVWRITER four',
    behavior: 'call-tool',
    tool: 'workflow',
    args: {
      spec: {
        name: 'ew-cwd-rebound',
        nodes: [{ id: 'd', prompt: 'ENVWRITER four child', model: 'stub/stub-pro', thinking: 'off' }],
      },
    },
    reply: 'envwriter four done',
  });
  await askTool.execute('ew4', { companion: 'envwriter', message: 'ENVWRITER four' });
  const ewReboundChildFile = fs
    .readdirSync(ewChildDir)
    .filter((f) => f.startsWith('work.d.') && f.endsWith('.jsonl'))
    .sort()
    .at(-1);
  const ewReboundChildCwd = ewReboundChildFile
    ? JSON.parse(fs.readFileSync(path.join(ewChildDir, ewReboundChildFile), 'utf8').split('\n', 1)[0])?.cwd
    : null;
  report(
    "the session recreated by a main → env re-bind takes the bound env's primary worktree as its cwd (its children run there)",
    ewRecs()[2]?.cwd === envWorktree && ewReboundChildCwd === envWorktree,
    JSON.stringify([ewRecs()[2]?.cwd ?? null, ewReboundChildCwd, envWorktree]),
  );
  appendChildRule({ match: 'MAINFIRST one', behavior: 'reply', reply: 'mainfirst one done' });
  await askTool.execute('mf1', {
    companion: 'mainfirst',
    message: 'MAINFIRST one',
    role: 'envwriter',
    env: 'main',
  });
  const mfFile = compFileFor('mainfirst');
  const mfRecs = () => childSessions().filter((s) => s.file === mfFile);
  appendChildRule({
    match: 'MAINFIRST two',
    behavior: 'call-tool',
    tool: 'workflow',
    args: {
      spec: {
        name: 'mf-rebound',
        nodes: [{ id: 'e', prompt: 'MAINFIRST two child', model: 'stub/stub-pro', thinking: 'off' }],
      },
    },
    reply: 'mainfirst two done',
  });
  await askTool.execute('mf2', {
    companion: 'mainfirst',
    message: 'MAINFIRST two',
    env: 'x',
  });
  report(
    "a companion created main-bound (the parent cwd) and re-bound to an env is recreated in that env's primary worktree",
    mfRecs().length === 2 && mfRecs()[0]?.cwd !== envWorktree && mfRecs()[1]?.cwd === envWorktree,
    JSON.stringify(mfRecs().map((r) => r.cwd)),
  );
  process.env.PATH = prevPath;

  console.log('child grant: a role tool list naming ask reaches a one-shot child');
  writeFixtureRole({
    name: 'scout',
    description: 'test scout',
    prompt: 'SCOUT-CONTRACT-TEXT',
    tier: 'high',
    mode: 'read',
    tools: ['ask', 'forum-write', 'workflow'],
  });
  appendChildRule({
    match: 'GRANT-CHILD',
    behavior: 'call-tool',
    tool: 'ask',
    args: { companion: 'sage', message: 'from a child' },
  });
  const grantErr = await errorOf(
    workflowTool.execute('w-grant', {
      spec: {
        name: 'grant',
        output: 'n',
        nodes: [{ id: 'n', role: 'scout', prompt: 'GRANT-CHILD please' }],
      },
      env: 'main',
    }),
  );
  report('the workflow node with an ask-granting role completes', grantErr === null, grantErr ?? 'ok');
  const grantRecords = childSessions().filter(
    (s) => path.basename(s.file).startsWith('work.n.') && (s.contract ?? '').includes('SCOUT-CONTRACT-TEXT'),
  );
  const grantCustom = (grantRecords[0]?.customTools ?? []).map((t) => t.name).sort();
  report(
    'the scout child (a main-lane read node) carries ask and no bash in tools and exactly the ask custom tool',
    grantRecords.length === 1 &&
      grantRecords[0].tools.includes('ask') &&
      !grantRecords[0].tools.includes('bash') &&
      !grantRecords[0].tools.includes('env') &&
      !grantRecords[0].tools.includes('forum-write') &&
      !grantRecords[0].tools.includes('workflow') &&
      JSON.stringify(grantCustom) === JSON.stringify(['ask']) &&
      (grantRecords[0].contract ?? '').includes('SCOUT-CONTRACT-TEXT'),
    JSON.stringify([grantRecords[0]?.tools, grantCustom]),
  );
  const sageEntriesAfterChild = entriesOf(compFileFor('sage'));
  const childUserIdx = lastUserIdxOf(sageEntriesAfterChild);
  const childAskEntry = sageEntriesAfterChild[childUserIdx - 1];
  report(
    'the child ask reached sage with the work run id as asker',
    childUserIdx >= 0 &&
      userTextOf(sageEntriesAfterChild[childUserIdx]).startsWith('[from work.n.') &&
      userTextOf(sageEntriesAfterChild[childUserIdx]).endsWith(' from a child') &&
      childAskEntry?.type === 'custom' &&
      childAskEntry?.customType === 'companion-ask' &&
      /^work\.n\./.test(String(childAskEntry?.data?.from ?? '')),
    JSON.stringify([userTextOf(sageEntriesAfterChild[childUserIdx] ?? {}), childAskEntry?.data ?? null]),
  );
  const controlErr = await errorOf(
    workflowTool.execute('w-control', {
      spec: {
        name: 'grant-control',
        output: 'p',
        nodes: [{ id: 'p', role: 'librarian', prompt: 'PLAIN-CHILD please' }],
      },
      env: 'main',
    }),
  );
  const controlRecords = childSessions().filter(
    (s) =>
      path.basename(s.file).startsWith('work.p.') && (s.contract ?? '').includes('LIBRARIAN-CONTRACT-TEXT'),
  );
  report(
    'the librarian-role control child has no ask grant',
    controlErr === null && controlRecords.length === 1 && !controlRecords[0].tools.includes('ask'),
    JSON.stringify([controlErr, controlRecords[0]?.tools]),
  );

  console.log('ask command validation');
  const sageUsersBefore = userCount(compFileFor('sage'));
  const explicitReply = await askTool.execute('cv1', {
    command: 'ask',
    companion: 'sage',
    message: 'explicit ask',
  });
  const sageEntriesAfterExplicit = entriesOf(compFileFor('sage'));
  const explicitUserText = userTextOf(
    sageEntriesAfterExplicit[lastUserIdxOf(sageEntriesAfterExplicit)] ?? {},
  );
  report(
    'an explicit command ask behaves as the default: reply, one more user entry, verbatim text',
    textOf(explicitReply).startsWith('stub sub-agent result:') &&
      userCount(compFileFor('sage')) === sageUsersBefore + 1 &&
      explicitUserText === 'explicit ask',
    JSON.stringify([textOf(explicitReply).slice(0, 30), userCount(compFileFor('sage')), explicitUserText]),
  );
  const noMessageErr = await errorOf(askTool.execute('cv2', { command: 'ask', companion: 'sage' }));
  report(
    'an ask without a message fails the message-required error',
    noMessageErr === 'ask failed for sage: message is required',
    noMessageErr ?? 'no throw',
  );
  const noCompanionErr = await errorOf(askTool.execute('cv3', { message: 'x' }));
  report(
    'an ask without a companion fails the companion-required error',
    noCompanionErr === 'ask failed: companion is required',
    noCompanionErr ?? 'no throw',
  );
  const purgeErr = await errorOf(askTool.execute('cv4', { command: 'purge' }));
  report(
    'an unknown command fails naming it',
    purgeErr === "ask failed: unknown command 'purge'",
    purgeErr ?? 'no throw',
  );

  console.log('the stub call-tool signal pass in isolation');
  const probeDir = path.join(SESSIONS_ROOT, '_subagents', 'stub-signal-probe');
  const probeFile = path.join(probeDir, 'signal-probe.jsonl');
  let recordedSignal = null;
  const probeTool = {
    name: 'signal-probe',
    description: 'records the abort signal handed to it',
    parameters: { type: 'object', properties: {} },
    execute: async (_callId, _args, signal) => {
      recordedSignal = signal;
      return { content: [{ type: 'text', text: 'probed' }] };
    },
  };
  const probeSession = (
    await stub.createAgentSession({
      sessionManager: new stub.SessionManager(TMP, probeDir, probeFile),
      customTools: [probeTool],
    })
  ).session;
  appendChildRule({ match: 'SIGNAL-PASS-PROBE', behavior: 'call-tool', tool: 'signal-probe', args: {} });
  await probeSession.prompt('SIGNAL-PASS-PROBE please');
  report(
    "the stub call-tool pass hands the tool the session's AbortSignal as its third argument",
    recordedSignal instanceof AbortSignal && recordedSignal === probeSession.abortController.signal,
    JSON.stringify([
      recordedSignal instanceof AbortSignal,
      recordedSignal === probeSession.abortController.signal,
    ]),
  );
  await probeSession.abort();
  report(
    'the passed signal is live: aborting the session flips it',
    recordedSignal?.aborted === true,
    String(recordedSignal?.aborted),
  );

  console.log('busy and the abort cascade across the set');
  appendChildRule({
    match: 'SET-SELF',
    behavior: 'call-tool',
    tool: 'ask',
    args: { companion: 'asker', message: 'loop' },
  });
  const askerUsersBeforeSelf = userCount(compFileFor('asker'));
  const selfReply = await askTool.execute('cb1', { companion: 'asker', message: 'SET-SELF please' });
  const askerToolResults = entriesOf(compFileFor('asker')).filter((e) => e?.message?.role === 'toolResult');
  const lastSelfToolResult = askerToolResults[askerToolResults.length - 1];
  report(
    'a companion asking itself fails busy inside its own turn and never reaches a prompt',
    textOf(selfReply).startsWith('stub sub-agent result:') &&
      lastSelfToolResult?.message?.isError === true &&
      userTextOf(lastSelfToolResult) === 'ask failed for asker: companion busy' &&
      userCount(compFileFor('asker')) === askerUsersBeforeSelf + 1,
    JSON.stringify([userTextOf(lastSelfToolResult ?? {}), userCount(compFileFor('asker'))]),
  );
  appendChildRule({
    match: 'CHAIN',
    behavior: 'call-tool',
    tool: 'ask',
    args: { companion: 'sink', message: 'to sink', role: 'librarian', env: 'main' },
  });
  appendChildRule({ match: 'to sink', behavior: 'hang' });
  manager.releaseCompanions(parentId);
  fs.rmSync(compFileFor('asker'), { force: true });
  const chain = askTool.execute('cb2', {
    companion: 'asker',
    message: 'CHAIN now',
    role: 'asker',
    env: 'main',
  });
  chain.catch(() => {});
  await delay(300);
  const chainRows = manager.list({});
  report(
    'the chained asks list both companions running',
    chainRows.find((r) => r.id === 'comp.asker')?.status === 'running' &&
      chainRows.find((r) => r.id === 'comp.sink')?.status === 'running',
    JSON.stringify(
      chainRows.filter((r) => r.id === 'comp.asker' || r.id === 'comp.sink').map((r) => [r.id, r.status]),
    ),
  );
  const abortedCount = manager.abortForParent(parentId);
  report('abortForParent reaches every ask in the set', abortedCount === 2, String(abortedCount));
  const chainErr = await errorOf(chain);
  report(
    'the aborted chain ask fails with parent aborted',
    chainErr === 'ask failed for asker: parent aborted',
    chainErr ?? 'no throw',
  );
  const chainToolResults = entriesOf(compFileFor('asker')).filter((e) => e?.message?.role === 'toolResult');
  const lastChainToolResult = chainToolResults[chainToolResults.length - 1];
  report(
    'the nested sink ask failed with the parent reason, not caller aborted',
    lastChainToolResult?.message?.isError === true &&
      userTextOf(lastChainToolResult) === 'ask failed for sink: parent aborted',
    userTextOf(lastChainToolResult ?? {}),
  );
  const liveAfterChain = manager.hasLiveRuns(parentId);
  report('no live runs remain under the parent', liveAfterChain === false, String(liveAfterChain));
  const settledRows = manager.list({});
  report(
    'both chained companions list idle after the cascade',
    settledRows.find((r) => r.id === 'comp.asker')?.status === 'idle' &&
      settledRows.find((r) => r.id === 'comp.sink')?.status === 'idle',
    JSON.stringify(
      settledRows.filter((r) => r.id === 'comp.asker' || r.id === 'comp.sink').map((r) => [r.id, r.status]),
    ),
  );
  appendChildRule({ match: 'hold sink2', behavior: 'hang' });
  const ac = new AbortController();
  const held = askTool.execute(
    'cb3',
    { companion: 'sink2', message: 'hold sink2', role: 'librarian', env: 'main' },
    ac.signal,
  );
  held.catch(() => {});
  await delay(300);
  const heldRow = manager.list({}).find((r) => r.id === 'comp.sink2');
  report(
    'the caller-held ask lists its companion running',
    heldRow?.status === 'running',
    JSON.stringify([heldRow?.id, heldRow?.status]),
  );
  const busyLsText = textOf(await askTool.execute('cb3b', { command: 'ls' }));
  const busySink2Row = lsRowFor(busyLsText, 'sink2');
  report(
    'ask ls while the caller-held ask runs lists the companion busy with no context turn',
    /^sink2 \| librarian \| read \| high \| - \| 1 \| main \| busy$/.test(busySink2Row ?? ''),
    busySink2Row ?? 'missing',
  );
  const busyShowLines = textOf(await askTool.execute('cb3c', { command: 'show', companion: 'sink2' })).split(
    '\n',
  );
  report(
    'ask show while the caller-held ask runs lists no context turn and a busy state',
    busyShowLines.includes('context used: - (no turn yet)') &&
      busyShowLines[busyShowLines.length - 1] === 'state: busy',
    JSON.stringify([
      busyShowLines.find((l) => l.startsWith('context used:')),
      busyShowLines[busyShowLines.length - 1],
    ]),
  );
  let heldTimer = null;
  let heldErr = null;
  const heldOutcome = Promise.race([
    held.then(
      () => 'resolved',
      (e) => String(e?.message ?? e),
    ),
    new Promise((r) => {
      heldTimer = setTimeout(() => r('suite deadline: the caller-held ask never settled'), 15000);
    }),
  ]);
  try {
    ac.abort();
    heldErr = await heldOutcome;
  } finally {
    clearTimeout(heldTimer);
  }
  report(
    'an aborted caller fails its own ask with caller aborted',
    heldErr === 'ask failed for sink2: caller aborted',
    heldErr ?? 'no throw',
  );
  const liveAfterHeld = manager.hasLiveRuns(parentId);
  const idleSink2 = manager.list({}).find((r) => r.id === 'comp.sink2');
  report(
    'the caller abort released the run and the companion lists idle',
    liveAfterHeld === false && idleSink2?.status === 'idle',
    JSON.stringify([liveAfterHeld, idleSink2?.status]),
  );
  const sink2LsText = textOf(await askTool.execute('cb4', { command: 'ls' }));
  const sink2Row = lsRowFor(sink2LsText, 'sink2');
  report(
    'the aborted turn has no context usage and one main ask in ask ls',
    /^sink2 \| librarian \| read \| high \| - \| 1 \| main \| idle$/.test(sink2Row ?? ''),
    sink2Row ?? 'missing',
  );
  const preAbortedErr = await errorOf(
    askTool.execute(
      'cb5',
      { companion: 'sink3', message: 'x', role: 'librarian', env: 'main' },
      AbortSignal.abort(),
    ),
  );
  report(
    'an already-aborted caller signal fails before anything is created',
    preAbortedErr === 'ask failed for sink3: caller aborted' && !fs.existsSync(compFileFor('sink3')),
    JSON.stringify([preAbortedErr, fs.existsSync(compFileFor('sink3'))]),
  );
  const leftover = manager.abortForParent(parentId);
  report('the set is clean at the end of the section', leftover === 0, String(leftover));

  console.log('registry lifetime: close and idle eviction release the companion cache');
  const regLiveFile = path.join(SESSIONS_ROOT, '--tmp--', 'registry-live.jsonl');
  const regLiveParent = {
    model: stub.STUB_RUNTIME_MODELS[0],
    thinkingLevel: 'low',
    modelRuntime: {
      getAvailableSnapshot: () => stub.STUB_RUNTIME_MODELS,
      getAvailable: async () => stub.STUB_RUNTIME_MODELS,
    },
    sessionManager: { getCwd: () => TMP, getSessionId: () => 'registry-live-id' },
  };
  const pendingParent = {
    model: stub.STUB_RUNTIME_MODELS[0],
    thinkingLevel: 'low',
    modelRuntime: {
      getAvailableSnapshot: () => stub.STUB_RUNTIME_MODELS,
      getAvailable: async () => stub.STUB_RUNTIME_MODELS,
    },
    sessionManager: { getCwd: () => TMP },
  };
  let pendingFile = null;
  let staleFile = null;
  const regManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) =>
      id === regLiveFile
        ? regLiveParent
        : id === pendingFile
          ? pendingParent
          : id === staleFile
            ? regLiveParent
            : null,
    resolveTierConfig: tierFixture,
  });
  const registry = new AgentRegistry({ journal: null });
  registry.setSubagents(regManager);

  pendingFile = registry.createSession(TMP).file;
  report(
    'the pending session has no file on disk and is held by the registry',
    !fs.existsSync(pendingFile) && registry.pendingInfo(pendingFile) !== null,
    pendingFile,
  );
  const pendingAsk = regManager.toolsFor(pendingFile).find((t) => t.name === 'ask');
  appendChildRule({ match: 'pal probe', behavior: 'reply', reply: 'pal done' });
  await pendingAsk.execute('rg1', { companion: 'pal', message: 'pal probe', role: 'librarian', env: 'main' });
  const palDir = path.join(SESSIONS_ROOT, '_subagents', path.basename(pendingFile, '.jsonl'));
  const palRecords = () => childSessions().filter((s) => s.file === path.join(palDir, 'comp.pal.jsonl'));
  report(
    'the pending parent companion is cached with one session object',
    palRecords().length === 1 && fs.existsSync(path.join(palDir, 'comp.pal.jsonl')),
    JSON.stringify(palRecords().length),
  );
  await registry.close(pendingFile);
  report(
    'close retired the pending session',
    !registry.has(pendingFile) && registry.pendingInfo(pendingFile) === null,
    JSON.stringify([registry.has(pendingFile), registry.pendingInfo(pendingFile)]),
  );
  appendChildRule({ match: 'pal probe two', behavior: 'reply', reply: 'pal done two' });
  const palAgain = await pendingAsk.execute('rg2', { companion: 'pal', message: 'pal probe two' });
  report(
    'close released the companion cache: the next ask built a new session object',
    palRecords().length === 2 && textOf(palAgain) === 'pal done two',
    JSON.stringify([palRecords().length, textOf(palAgain).slice(0, 40)]),
  );

  const regLiveAsk = regManager.toolsFor(regLiveFile).find((t) => t.name === 'ask');
  appendChildRule({ match: 'beacon probe', behavior: 'reply', reply: 'beacon done' });
  await regLiveAsk.execute('rg3', {
    companion: 'beacon',
    message: 'beacon probe',
    role: 'librarian',
    env: 'main',
  });
  const regBeaconFile = path.join(SESSIONS_ROOT, '_subagents', 'registry-live-id', 'comp.beacon.jsonl');
  const regBeaconRecords = () => childSessions().filter((s) => s.file === regBeaconFile);
  report(
    'the live parent companion is cached with one session object',
    regBeaconRecords().length === 1 && fs.existsSync(regBeaconFile),
    JSON.stringify(regBeaconRecords().length),
  );
  registry.attach(regLiveFile, fakeRegistrySession());
  await delay(5);
  registry.scanStaleRuns();
  report(
    'the idle session was evicted from the registry',
    !registry.has(regLiveFile),
    String(registry.has(regLiveFile)),
  );
  appendChildRule({ match: 'beacon probe two', behavior: 'reply', reply: 'beacon done two' });
  const beaconAgain = await regLiveAsk.execute('rg4', { companion: 'beacon', message: 'beacon probe two' });
  report(
    'idle eviction released the companion cache: the next ask built a new session object',
    regBeaconRecords().length === 2 && textOf(beaconAgain) === 'beacon done two',
    JSON.stringify([regBeaconRecords().length, textOf(beaconAgain).slice(0, 40)]),
  );

  staleFile = path.join(SESSIONS_ROOT, '--tmp--', 'stale-watchdog.jsonl');
  const staleSession = {
    ...fakeRegistrySession(),
    abortCalls: 0,
    resolvePrompt: null,
    prompt() {
      return new Promise((resolve) => {
        this.resolvePrompt = resolve;
      });
    },
    abort() {
      this.abortCalls += 1;
      this.resolvePrompt?.();
    },
  };
  registry.attach(staleFile, staleSession);
  const staleEvents = [];
  registry.on('event', (ev) => {
    if (ev.type === 'session_status' && ev.file === staleFile) staleEvents.push(JSON.parse(ev.json));
  });
  const stalePrompt = registry.prompt(staleFile, 'hold the line while the companion works');
  stalePrompt.catch(() => {});
  await delay(5);
  staleSession.emit({ type: 'agent_start' });
  await delay(5);
  const staleAsk = regManager.toolsFor(staleFile).find((t) => t.name === 'ask');
  appendChildRule({ match: 'watchdog probe', behavior: 'hang' });
  const staleAskRun = staleAsk.execute('rg5', {
    companion: 'watchdog',
    message: 'watchdog probe',
    role: 'librarian',
    env: 'main',
  });
  staleAskRun.catch(() => {});
  await delay(200);
  const beforeScan = Date.now();
  registry.scanStaleRuns();
  await delay(5);
  report(
    'a parent whose only activity is an in-flight companion is not force-settled by the stale-run watchdog, and the skipped scan counts as activity',
    registry.state(staleFile).status === 'running' &&
      staleSession.abortCalls === 0 &&
      registry.state(staleFile).lastEventAtMs >= beforeScan &&
      !staleEvents.some((e) => e.status === 'idle' && e.stale === true),
    JSON.stringify({
      state: registry.state(staleFile),
      abortCalls: staleSession.abortCalls,
      events: staleEvents,
    }),
  );
  const liveRuns = () => typeof regManager.hasLiveRuns === 'function' && regManager.hasLiveRuns(staleFile);
  report('the manager reports a live run under the waiting parent', liveRuns() === true, String(liveRuns()));
  fs.writeFileSync(path.join(STUB_STATE_DIR, 'release'), '');
  await staleAskRun.catch(() => {});
  fs.rmSync(path.join(STUB_STATE_DIR, 'release'), { force: true });
  await delay(120);
  registry.scanStaleRuns();
  await delay(5);
  report(
    'with no live run left, the same watchdog force-settles the hung parent',
    registry.state(staleFile).status === 'idle' &&
      staleSession.abortCalls === 1 &&
      staleEvents.some((e) => e.status === 'idle' && e.stale === true) &&
      liveRuns() === false,
    JSON.stringify({
      state: registry.state(staleFile),
      abortCalls: staleSession.abortCalls,
      events: staleEvents,
    }),
  );
  await stalePrompt.catch(() => {});
  await registry.close(staleFile).catch(() => {});

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? 'check:companions FAILED' : 'check:companions OK');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  fs.rmSync(TMP, { recursive: true, force: true });
  console.error(err);
  process.exit(1);
});
