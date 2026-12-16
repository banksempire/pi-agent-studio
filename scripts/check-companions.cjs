const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'companions-'));
const SESSIONS_ROOT = path.join(TMP, 'sessions');
const STUB_STATE_DIR = path.join(TMP, 'stub-state');

process.env.PI_SDK_DIR = STUB_SDK;
process.env.STUB_STATE_DIR = STUB_STATE_DIR;
Object.assign(process.env, xdgIsolationEnv(TMP));

const TEAM = {
  roles: [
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
  ],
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

async function main() {
  const configDir = path.join(TMP, 'config', 'pi-agent-studio');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'team.json'), `${JSON.stringify(TEAM, null, 2)}\n`);
  fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
  fs.mkdirSync(STUB_STATE_DIR, { recursive: true });

  const { createSubagentManager, CHILD_TOOLS, CHILD_TOOLS_WRITE, REPAIR_PROMPT } = await import(
    pathToFileURL(path.join(NEST, 'subagents.mjs')).href
  );
  const { SlotGovernor } = await import(pathToFileURL(path.join(NEST, 'governor.mjs')).href);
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
      .filter((f) => f.startsWith('work.') && f.endsWith('.result.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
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
  const manager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    resolveTierConfig: tierFixture,
  });

  const tools = manager.toolsFor(parentId);
  const askTool = tools.find((t) => t.name === 'ask');

  console.log('tool registration');
  report(
    'toolsFor names workflow,forum-read,forum-write,url-read,ask (no docker)',
    tools.map((t) => t.name).join(',') === 'workflow,forum-read,forum-write,url-read,ask',
    tools.map((t) => t.name).join(','),
  );
  report('toolsFor ends with ask', tools[tools.length - 1]?.name === 'ask');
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

  console.log('first ask, role resolution, transcript');
  const noRoleErr = await errorOf(askTool.execute('a1', { companion: 'librarian', message: 'hello there' }));
  report(
    'first ask without role fails with the first-ask message',
    noRoleErr === 'ask failed for librarian: a new companion needs a role (first ask)',
    noRoleErr ?? 'no throw',
  );
  const unknownErr = await errorOf(
    askTool.execute('a2', { companion: 'scout', message: 'probe', role: 'nope' }),
  );
  report(
    'unknown role fails listing the team roles',
    unknownErr === "unknown role 'nope' (team roles: archivist, dreamer, greedy, librarian, runner, writer)",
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
  const envErr = await errorOf(
    askTool.execute('a4', { companion: 'greedy', message: 'probe', role: 'greedy' }),
  );
  report(
    'a role granting env fails with the main-agent-tool message',
    envErr === 'ask failed: env is a main-agent tool',
    envErr ?? 'no throw',
  );
  report('no transcript for the env-granting role', !fs.existsSync(compFileFor('greedy')));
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

  const reopenManager = createSubagentManager({
    sessionsRoot: SESSIONS_ROOT,
    getSession: (id) => (id === parentId ? parentSession : null),
    limits: { globalMax: 4, providerMax: 4, modelMax: 4 },
    resolveTierConfig: tierFixture,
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
  report('the governor holds one slot for the ask', sharedGov.size === 1, String(sharedGov.size));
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
  report('the governor slot is released', sharedGov.size === 0, String(sharedGov.size));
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

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? 'check:companions FAILED' : 'check:companions OK');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  fs.rmSync(TMP, { recursive: true, force: true });
  console.error(err);
  process.exit(1);
});
