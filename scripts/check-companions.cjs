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

  const { createSubagentManager, CHILD_TOOLS, CHILD_TOOLS_WRITE, REPAIR_PROMPT, mainAgentToolNames } =
    await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const { AgentRegistry } = await import(pathToFileURL(path.join(NEST, 'registry.mjs')).href);
  const { SlotGovernor } = await import(pathToFileURL(path.join(NEST, 'governor.mjs')).href);
  const { dockerCliAvailable } = await import(pathToFileURL(path.join(NEST, 'env-manager.mjs')).href);
  const stub = await import(pathToFileURL(path.join(STUB_SDK, 'dist', 'index.js')).href);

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
    mid: null,
    low: { model: 'stub/stub-flash', thinking: 'low' },
  });
  const movedTierFixture = () => ({
    high: { model: 'stub/stub-flash', thinking: 'low' },
    mid: null,
    low: { model: 'stub/stub-flash', thinking: 'low' },
  });
  const manager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    resolveTierConfig: tierFixture,
  });

  const tools = manager.toolsFor(parentId);
  const askTool = tools.find((t) => t.name === 'ask');
  const workflowTool = tools.find((t) => t.name === 'workflow');

  console.log('tool registration');
  report(
    'toolsFor names workflow,forum-read,forum-write,url-read,ask (no docker)',
    tools.map((t) => t.name).join(',') === 'workflow,forum-read,forum-write,url-read,ask',
    tools.map((t) => t.name).join(','),
  );
  report('toolsFor ends with ask', tools[tools.length - 1]?.name === 'ask');
  report(
    'the main session carries exactly mainAgentToolNames() (sandbox and env ride the docker gate)',
    JSON.stringify(tools.map((t) => t.name).sort()) ===
      JSON.stringify(
        mainAgentToolNames()
          .filter((n) => dockerCliAvailable() || (n !== 'sandbox' && n !== 'env'))
          .sort(),
      ),
    `${tools.map((t) => t.name).join(',')} | ${mainAgentToolNames().join(',')}`,
  );
  report(
    'ask stays out of the child tool lists',
    !CHILD_TOOLS.includes('ask') && !CHILD_TOOLS_WRITE.includes('ask'),
    `${CHILD_TOOLS.join(',')} | ${CHILD_TOOLS_WRITE.join(',')}`,
  );
  const askProps = askTool?.parameters?.properties ?? {};
  report(
    'the ask schema pins companion, message and an optional role',
    askProps.companion?.type === 'string' &&
      askProps.message?.type === 'string' &&
      askProps.role !== undefined &&
      Array.isArray(askTool.parameters.required) &&
      !askTool.parameters.required.includes('role'),
    JSON.stringify(askTool?.parameters?.required ?? null),
  );
  report(
    'the ask description documents the busy rule with no storage paths',
    askTool.description.includes('companion busy') &&
      !askTool.description.includes('_subagents') &&
      askTool.promptSnippet.includes('the first ask names its role'),
    askTool.promptSnippet,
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
    askTool.execute('a2', { companion: 'scout', message: 'probe', role: 'nope' }),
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
  const tierErr = await errorOf(
    askTool.execute('a3', { companion: 'archivist', message: 'probe', role: 'archivist' }),
  );
  report(
    'an unconfigured role tier fails the ask',
    tierErr === "ask failed for archivist: tier 'mid' is not configured (set it in Model Configs)",
    tierErr ?? 'no throw',
  );
  report('no transcript for the unconfigured tier', !fs.existsSync(compFileFor('archivist')));
  const greedyFile = compFileFor('greedy');
  const greedyErr = await errorOf(
    askTool.execute('a4', { companion: 'greedy', message: 'probe', role: 'greedy' }),
  );
  report(
    'a role granting env succeeds: the ask returns the stub reply',
    greedyErr === null,
    greedyErr ?? 'ok',
  );
  const greedyRecords = () => childSessions().filter((s) => s.file === greedyFile);
  const greedyCustom = (greedyRecords()[0]?.customTools ?? []).map((t) => t.name);
  report(
    'the env-granting companion is created with env in its tools, and the env tool itself when docker is available',
    greedyErr === null &&
      greedyRecords().length === 1 &&
      JSON.stringify(greedyRecords()[0].tools) === '["read","grep","find","ls","env"]' &&
      JSON.stringify(greedyCustom) === JSON.stringify(dockerCliAvailable() ? ['env'] : []),
    JSON.stringify([greedyRecords()[0]?.tools ?? null, greedyCustom]),
  );
  const greedyEntry = customEntry(greedyFile);
  report(
    'the companion-role entry of its transcript records the env grant',
    greedyErr === null && JSON.stringify(greedyEntry?.data?.tools) === '["env"]',
    JSON.stringify(greedyEntry?.data ?? null),
  );
  if (fs.existsSync(greedyFile)) fs.rmSync(greedyFile);
  const subagentsSource = fs.readFileSync(path.join(NEST, 'subagents.mjs'), 'utf8');
  report(
    'the ask grant block pushes the env tool for a companion role when docker is available',
    /else if \(t === 'env' && dockerCliAvailable\(\)\) customTools\.push\(buildEnvTool\(\)\);/.test(
      subagentsSource,
    ),
  );
  const toolErr = await errorOf(
    askTool.execute('a5', { companion: 'dreamer', message: 'probe', role: 'dreamer' }),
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
    askTool.execute('a8', { companion: 'librarian', message: 'again with role', role: 'librarian' }),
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
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    resolveTierConfig: tierFixture,
  });
  const lateAsk = lateManager.toolsFor(parentId).find((t) => t.name === 'ask');
  appendChildRule({ match: 'late bloomer probe', behavior: 'reply', reply: 'late bloomer done' });
  const lateReply = await lateAsk.execute('ab1', {
    companion: 'lateone',
    message: 'late bloomer probe',
    role: 'late-bloomer',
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
  const skillRoleNames = Object.keys(SHIPPED_ROLES).filter(
    (n) => n !== 'librarian' && n !== 'consultant' && n !== 'coordinator',
  );
  const skillRolesRe = new RegExp(`\\b(${skillRoleNames.join('|')})\\b`);
  report(
    'the ask surface names librarian as its example role and no skill role',
    askTool.parameters.properties.role.description.includes('librarian') &&
      askTool.promptSnippet.includes('librarian') &&
      !skillRolesRe.test(JSON.stringify([askTool.description, askTool.promptSnippet, askTool.parameters])),
    askTool.parameters.properties.role.description,
  );
  report(
    'the ask description names the role source as a discovered role file and never the team',
    askTool.description.includes('a discovered role file') && !/team/.test(askTool.description),
    askTool.description,
  );

  const reopenManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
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
  await askTool.execute('a11', { companion: 'writer', message: 'writer probe one', role: 'writer' });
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
    askTool.execute('a12', { companion: 'oracle', message: 'provider error probe', role: 'librarian' }),
  );
  report(
    'an empty reply with a provider error fails naming the error',
    providerErr === 'ask failed for oracle: provider error: 401 authentication_error api_key_expired',
    providerErr ?? 'no throw',
  );
  appendChildRule({ match: 'empty probe please', behavior: 'tool-then-empty' });
  appendChildRule({ match: 'You used tools', behavior: 'tool-then-empty' });
  const emptyErr = await errorOf(
    askTool.execute('a13', { companion: 'empty-one', message: 'empty probe please', role: 'librarian' }),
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

  console.log('busy, abort, governor release');
  const sharedGov = new SlotGovernor({ globalMax: 1, providerMax: 1, modelMax: 1 });
  const slotManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    governor: sharedGov,
    resolveTierConfig: tierFixture,
  });
  const slotAsk = slotManager.toolsFor(parentId).find((t) => t.name === 'ask');
  appendChildRule({ match: 'hang forever probe', behavior: 'hang' });
  const hangPromise = slotAsk.execute('a14', {
    companion: 'watcher',
    message: 'hang forever probe',
    role: 'librarian',
  });
  hangPromise.catch(() => {});
  await delay(300);
  const watcherRow = slotManager.list({}).find((r) => r.id === 'comp.watcher');
  report(
    'the in-flight companion lists as kind companion status running',
    watcherRow?.kind === 'companion' && watcherRow?.status === 'running' && watcherRow?.label === 'watcher',
    JSON.stringify(watcherRow),
  );
  report('an in-flight ask holds no governor slot', sharedGov.size === 0, String(sharedGov.size));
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
  });
  report(
    'a following ask on another name proceeds without waiting',
    textOf(afterAbort) === 'scribe done',
    textOf(afterAbort),
  );
  report('the governor is idle again', sharedGov.size === 0, String(sharedGov.size));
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
  await askTool.execute('a17', { companion: 'keeper', message: 'keeper probe', role: 'librarian' });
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
  await askTool.execute('a19', { companion: 'cached', message: 'cache probe one', role: 'librarian' });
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
  await askTool.execute('a21', { companion: 'cached', message: 'cache probe two', role: 'librarian' });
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
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    resolveTierConfig: tierFixture,
  });
  const liveAsk = liveManager.toolsFor(liveParentFile).find((t) => t.name === 'ask');
  appendChildRule({ match: 'rover probe', behavior: 'reply', reply: 'rover done' });
  await liveAsk.execute('a22', { companion: 'rover', message: 'rover probe', role: 'librarian' });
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
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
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
  await pendingAsk.execute('rg1', { companion: 'pal', message: 'pal probe', role: 'librarian' });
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
  await regLiveAsk.execute('rg3', { companion: 'beacon', message: 'beacon probe', role: 'librarian' });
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
