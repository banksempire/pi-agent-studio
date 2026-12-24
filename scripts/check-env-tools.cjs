const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PRODUCT_ROOT = path.resolve(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');

let pass = 0;
let fail = 0;
function report(label, ok, detail = '') {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  const m = await import(pathToFileURL(path.join(NEST, 'env-manager.mjs')));
  const PRODUCT_DIR = path.resolve(__dirname, '..');
  const productSettings = JSON.parse(
    fs.readFileSync(path.join(PRODUCT_DIR, '.pas', 'env-tool.json'), 'utf8'),
  );
  const DEFAULT_IMAGE = productSettings.sandbox.image;
  const sandbox = await import(pathToFileURL(path.join(NEST, 'sandbox-tool.mjs')));

  console.log('env-manager: repository discovery');
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'envtools-ws-'));
  const fixtureRepo = (dir, gitFile = false) => {
    fs.mkdirSync(path.join(fixtureRoot, dir), { recursive: true });
    if (gitFile) fs.writeFileSync(path.join(fixtureRoot, dir, '.git'), '');
    else fs.mkdirSync(path.join(fixtureRoot, dir, '.git'), { recursive: true });
  };
  const fixtureSettings = (dir, content) => {
    fs.mkdirSync(path.join(fixtureRoot, dir, '.pas'), { recursive: true });
    fs.writeFileSync(path.join(fixtureRoot, dir, '.pas', 'env-tool.json'), content);
  };
  fs.mkdirSync(path.join(fixtureRoot, '.branch'), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, 'c'));
  fixtureRepo('pi-agent-studio');
  fixtureSettings(
    'pi-agent-studio',
    JSON.stringify({
      sandbox: { image: 'sf-pas-dev:latest', memory: '8g' },
      nodeModules: true,
      ports: { pas: [17002, 17009] },
    }),
  );
  fixtureRepo('StudioFramework', true);
  fixtureRepo('quant-studio');
  fixtureSettings(
    'quant-studio',
    JSON.stringify({ sandbox: { image: 'sf-pas-dev:latest', memory: '8g' }, ports: { qs: [17012, 17019] } }),
  );
  fixtureRepo('a');
  fixtureSettings(
    'a',
    JSON.stringify({
      sandbox: { image: 'img-a:1', memory: '3g' },
      nodeModules: true,
      ports: { alpha: [18000, 18009] },
    }),
  );
  fixtureRepo('b', true);
  fixtureRepo('d');
  fixtureSettings('d', JSON.stringify({ ports: { alpha: [19000, 19009] } }));
  fixtureRepo('e');
  fs.mkdirSync(path.join(fixtureRoot, 'e', '.pas'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'e', '.pas', 'env-tool.json'), '{"sandbox": {');
  fixtureRepo('.archive');
  fixtureRepo('references/enhancement-proposals');
  fixtureSettings('references/enhancement-proposals', JSON.stringify({ ports: { wep: [20000, 20009] } }));
  fs.mkdirSync(path.join(fixtureRoot, 'references', 'notes'), { recursive: true });
  fixtureRepo('references/.archive');
  m.setEnvWorkspaceRoot(fixtureRoot);
  const discovered = m.discoverRepositories(fixtureRoot);
  report(
    'discovery finds the direct, non-hidden subdirectories holding .git (dir or file) plus the nested ones under references/, sorted by name',
    JSON.stringify(discovered) ===
      JSON.stringify([
        'StudioFramework',
        'a',
        'b',
        'd',
        'e',
        'enhancement-proposals',
        'pi-agent-studio',
        'quant-studio',
      ]),
    JSON.stringify(discovered),
  );
  report(
    'a git-less directory and a hidden one under references/ are not repositories',
    !discovered.includes('notes') && !discovered.includes('.archive'),
    JSON.stringify(discovered),
  );
  let nestedUnknownError = '';
  try {
    m.planEnvAdd({ name: 'unit-x', repo: 'zzz' });
  } catch (e) {
    nestedUnknownError = String(e);
  }
  report(
    'the unknown-repo error lists the nested repository among the discovered ones',
    nestedUnknownError.includes("unknown repo 'zzz'") && nestedUnknownError.includes('enhancement-proposals'),
    nestedUnknownError.split('\n')[0],
  );
  let unknownError = '';
  try {
    m.planEnvAdd({ name: 'unit-x', repo: 'c' });
  } catch (e) {
    unknownError = String(e);
  }
  report(
    "repo 'c' without .git is unknown — the error lists the discovered repositories",
    unknownError.includes("unknown repo 'c'") && unknownError.includes('a, b'),
    unknownError.split('\n')[0],
  );

  console.log('env-manager: plan shapes');
  const wepPlan = m.planEnvAdd({ name: 'unit-x', repo: ['pair', 'wep'] });
  report(
    "repo ['pair', 'wep'] plans the pair workspaces and the nested WEP repository under references/",
    JSON.stringify(wepPlan.repos.map((w) => w.repo)) ===
      JSON.stringify(['pi-agent-studio', 'StudioFramework', 'enhancement-proposals']) &&
      wepPlan.repos.find((w) => w.repo === 'enhancement-proposals')?.sourceRepo ===
        path.join(fixtureRoot, 'references', 'enhancement-proposals') &&
      wepPlan.repos.find((w) => w.repo === 'enhancement-proposals')?.worktree ===
        path.join(m.envsRoot(), 'unit-x', 'enhancement-proposals'),
    JSON.stringify(wepPlan.repos),
  );
  report(
    'the nested repository .pas/env-tool.json port range reaches the plan',
    JSON.stringify(wepPlan.container.ports.find((p) => p.app === 'wep')) ===
      JSON.stringify({ app: 'wep', range: [20000, 20009] }),
    JSON.stringify(wepPlan.container.ports),
  );
  fs.renameSync(path.join(fixtureRoot, 'references', 'enhancement-proposals'), path.join(fixtureRoot, 'wep'));
  let preMovePlan = null;
  try {
    preMovePlan = m.planEnvAdd({ name: 'unit-x', repo: 'wep' });
  } finally {
    fs.renameSync(
      path.join(fixtureRoot, 'wep'),
      path.join(fixtureRoot, 'references', 'enhancement-proposals'),
    );
  }
  report(
    'before the host move a top-level wep directory is a discovered name and wins over the alias',
    Boolean(preMovePlan) &&
      preMovePlan.repos.length === 1 &&
      preMovePlan.repos[0].sourceRepo === path.join(fixtureRoot, 'wep') &&
      preMovePlan.repos[0].worktree === path.join(m.envsRoot(), 'unit-x', 'wep'),
    JSON.stringify(preMovePlan?.repos),
  );
  const plan = m.planEnvAdd({ name: 'unit-x', repo: 'pair', memory: '4g', image: 'img:tag' });
  report(
    'pair plan: two worktrees under .branch/unit-x with matching branches',
    plan.repos.length === 2 &&
      plan.repos.every(
        (w) => w.branch === 'unit-x' && w.worktree.startsWith(path.join(m.envsRoot(), 'unit-x')),
      ),
    JSON.stringify(plan.repos.map((w) => w.repo)),
  );
  report(
    'pas worktree flagged for the node_modules copy; sf not',
    plan.repos.find((w) => w.repo === 'pi-agent-studio').copyNodeModules === true &&
      plan.repos.find((w) => w.repo === 'StudioFramework').copyNodeModules !== true,
  );
  report(
    'container: sf-dev-unit-x, image + memory + workspace mount + STUDIO_BOX=devbox',
    plan.container.name === 'sf-dev-unit-x' &&
      plan.container.image === 'img:tag' &&
      plan.container.memory === '4g' &&
      plan.container.mount.endsWith(':/workspace') &&
      plan.container.env.STUDIO_BOX === 'devbox',
    JSON.stringify(plan.container),
  );
  let threw = false;
  try {
    m.planEnvAdd({ name: 'bad name!', repo: 'pair' });
  } catch {
    threw = true;
  }
  report('invalid env name rejected', threw);
  threw = false;
  try {
    m.planEnvAdd({ name: 'ok', repo: 'nope' });
  } catch (e) {
    threw = String(e).includes('unknown repo');
  }
  report('unknown repo rejected with the option list', threw);

  console.log('env-manager: repo argument schema');
  const { validateToolArguments } = await import('@earendil-works/pi-ai/utils/validation');
  const envTool = m.buildEnvTool();
  report(
    'the repo parameter is an array of names, never a string-or-array union — the union makes the model serialize a list as JSON text',
    envTool.parameters.properties.repo.type === 'array' &&
      envTool.parameters.properties.repo.items.type === 'string' &&
      envTool.parameters.properties.repo.anyOf === undefined,
    JSON.stringify(envTool.parameters.properties.repo),
  );
  const listCall = validateToolArguments(envTool, {
    type: 'toolCall',
    id: 'c',
    name: 'env',
    arguments: { command: 'add', name: 'unit-x', repo: ['pi-agent-studio', 'a'] },
  });
  report(
    'a repo list passes the real validator as a real array and plans exactly those repositories',
    JSON.stringify(listCall.repo) === JSON.stringify(['pi-agent-studio', 'a']) &&
      JSON.stringify(m.planEnvAdd({ name: 'unit-x', repo: listCall.repo }).repos.map((w) => w.repo)) ===
        JSON.stringify(['pi-agent-studio', 'a']),
    JSON.stringify(listCall.repo),
  );
  const singleCall = validateToolArguments(envTool, {
    type: 'toolCall',
    id: 'c',
    name: 'env',
    arguments: { command: 'add', name: 'unit-x', repo: 'pair' },
  });
  report(
    'a single repo name arrives validated as a one-item array (the harness coercion) and expands through the alias',
    JSON.stringify(singleCall.repo) === JSON.stringify(['pair']) &&
      JSON.stringify(m.planEnvAdd({ name: 'unit-x', repo: singleCall.repo }).repos.map((w) => w.repo)) ===
        JSON.stringify(['pi-agent-studio', 'StudioFramework']),
    JSON.stringify(singleCall.repo),
  );
  for (const form of ['["pair", "wep"]', ['["pair", "wep"]']]) {
    let jsonTextError = '';
    try {
      m.planEnvAdd({ name: 'unit-x', repo: form });
    } catch (e) {
      jsonTextError = e.message;
    }
    report(
      "a repo list arriving as its JSON text fails loud naming the encoding, never 'unknown repo'",
      jsonTextError.includes('JSON text') &&
        jsonTextError.includes('["pair", "wep"]') &&
        !jsonTextError.startsWith('unknown repo'),
      jsonTextError.split('\n')[0],
    );
  }
  threw = false;
  try {
    m.planEnvAdd({ name: 'unit-x', repo: ['pair', 'nope'] });
  } catch (e) {
    threw = e.message.includes("unknown repo 'nope'");
  }
  report('plain unknown names among valid ones are still rejected as unknown repo', threw);

  console.log('env-manager: port plan shapes');
  report(
    'pair plan publishes the pas range 17002-17009',
    JSON.stringify(plan.container.ports) === JSON.stringify([{ app: 'pas', range: [17002, 17009] }]),
    JSON.stringify(plan.container.ports),
  );
  report(
    'pas-only plan publishes the same pas range',
    JSON.stringify(m.planEnvAdd({ name: 'unit-x', repo: 'pas' }).container.ports) ===
      JSON.stringify([{ app: 'pas', range: [17002, 17009] }]),
  );
  report(
    'qs plan publishes the qs range 17012-17019',
    JSON.stringify(m.planEnvAdd({ name: 'unit-x', repo: 'qs' }).container.ports) ===
      JSON.stringify([{ app: 'qs', range: [17012, 17019] }]),
  );
  report(
    'sf-only plan without settings carries no container',
    m.planEnvAdd({ name: 'unit-x', repo: 'sf' }).container === null,
  );
  report(
    'publish:false publishes nothing but keeps the container',
    JSON.stringify(m.planEnvAdd({ name: 'unit-x', repo: 'pair', publish: false }).container.ports) === '[]' &&
      m.planEnvAdd({ name: 'unit-x', repo: 'pair', publish: false }).container !== null,
  );

  console.log('env-manager: per-repo env-tool settings');
  const aPlan = m.planEnvAdd({ name: 'unit-x', repo: 'a' });
  report(
    "repo 'a' plan: one workspace with the configured image, memory, ports and node_modules copy",
    aPlan.repos.length === 1 &&
      aPlan.repos[0].sourceRepo === path.join(fixtureRoot, 'a') &&
      aPlan.repos[0].copyNodeModules === true &&
      aPlan.container.image === 'img-a:1' &&
      aPlan.container.memory === '3g' &&
      JSON.stringify(aPlan.container.ports) === JSON.stringify([{ app: 'alpha', range: [18000, 18009] }]),
    JSON.stringify(aPlan.container),
  );
  const bPlan = m.planEnvAdd({ name: 'unit-x', repo: 'b' });
  report(
    "repo 'b' without settings: no image declared → no container, no node_modules copy",
    bPlan.container === null && bPlan.repos[0].copyNodeModules === false,
  );
  const pasSettingsPlan = m.planEnvAdd({ name: 'unit-x', repo: 'pas' });
  report(
    'the pas plan takes image and memory from .pas/env-tool.json',
    pasSettingsPlan.container.image === 'sf-pas-dev:latest' && pasSettingsPlan.container.memory === '8g',
    JSON.stringify(pasSettingsPlan.container),
  );
  const overridden = m.planEnvAdd({ name: 'unit-x', repo: 'a', image: 'override:1', memory: '9g' });
  report(
    'the image and memory arguments override the env-tool settings',
    overridden.container.image === 'override:1' && overridden.container.memory === '9g',
  );
  const pairFirst = m.planEnvAdd({ name: 'unit-x', repo: ['pi-agent-studio', 'a'] });
  const aFirst = m.planEnvAdd({ name: 'unit-x', repo: ['a', 'pi-agent-studio'] });
  report(
    'multi-repo plan: first declared image/memory wins in selection order, ports are the union',
    pairFirst.container.image === 'sf-pas-dev:latest' &&
      pairFirst.container.memory === '8g' &&
      JSON.stringify(pairFirst.container.ports) ===
        JSON.stringify([
          { app: 'pas', range: [17002, 17009] },
          { app: 'alpha', range: [18000, 18009] },
        ]) &&
      aFirst.container.image === 'img-a:1' &&
      aFirst.container.memory === '3g' &&
      JSON.stringify(aFirst.container.ports) ===
        JSON.stringify([
          { app: 'alpha', range: [18000, 18009] },
          { app: 'pas', range: [17002, 17009] },
        ]),
    JSON.stringify([pairFirst.container.ports, aFirst.container.ports]),
  );
  threw = false;
  try {
    m.planEnvAdd({ name: 'unit-x', repo: ['a', 'd'] });
  } catch (e) {
    threw = String(e).includes("duplicate app 'alpha'");
  }
  report('duplicate app names across the selected repositories are an error', threw);
  const noSandbox = m.planEnvAdd({ name: 'unit-x', repo: 'a', sandbox: false });
  report(
    'sandbox:false carries no container even when the settings declare an image',
    noSandbox.container === null,
  );
  threw = false;
  try {
    m.planEnvAdd({ name: 'unit-x', repo: 'b', sandbox: true });
  } catch (e) {
    threw = String(e).includes('sandbox.image');
  }
  report('sandbox:true without any declared image fails loud naming the settings seam', threw);
  threw = false;
  let malformedError = '';
  try {
    m.planEnvAdd({ name: 'unit-x', repo: 'e' });
  } catch (e) {
    malformedError = String(e);
    threw = malformedError.includes(path.join(fixtureRoot, 'e', '.pas', 'env-tool.json'));
  }
  report('malformed .pas/env-tool.json fails loud naming the file', threw, malformedError.split('\n')[0]);
  threw = false;
  try {
    m.discoverRepositories(path.join(fixtureRoot, 'nowhere'));
  } catch (e) {
    threw = String(e).includes('cannot read the workspace root');
  }
  report('an unreadable or missing workspace root fails loud', threw);
  threw = false;
  try {
    m.planEnvAdd({ name: 'unit-x', repo: 'constructor' });
  } catch (e) {
    threw = String(e).includes("unknown repo 'constructor'");
  }
  report('a repo name that collides with an Object prototype key is an unknown repo, not a TypeError', threw);
  const defaultMemory = m.planEnvAdd({ name: 'unit-x', repo: 'b', image: 'img-b:1' });
  report(
    'a container whose settings declare no memory gets the tool default cap',
    defaultMemory.container?.memory === '8g',
    JSON.stringify(defaultMemory.container?.memory),
  );
  let listed = null;
  threw = false;
  try {
    listed = m.envList();
  } catch {
    threw = true;
  }
  report('env ls survives a malformed .pas/env-tool.json in the workspace', !threw && Array.isArray(listed));
  fs.mkdirSync(path.join(m.envsRoot(), 'unit-x', 'enhancement-proposals'), { recursive: true });
  const nestedListed = m.envList().find((e) => e.name === 'unit-x');
  report(
    'env ls lists the nested repository with its worktree path once the worktree exists',
    JSON.stringify(nestedListed?.repos) ===
      JSON.stringify([
        {
          repo: 'enhancement-proposals',
          worktree: path.join(m.envsRoot(), 'unit-x', 'enhancement-proposals'),
          exists: true,
        },
      ]),
    JSON.stringify(nestedListed?.repos),
  );
  const { workspaceRootDir } = await import(
    pathToFileURL(path.join(PRODUCT_DIR, 'bin', 'lib', 'deployment.mjs'))
  );
  for (const dir of ['pi-agent-studio', 'StudioFramework', 'quant-studio']) {
    const candidates = [
      path.join(PRODUCT_DIR, '..', dir, '.pas', 'env-tool.json'),
      path.join(workspaceRootDir(), dir, '.pas', 'env-tool.json'),
    ];
    const file = candidates.find((f) => fs.existsSync(f));
    if (!file && dir !== 'pi-agent-studio') {
      report(`${dir}/.pas/env-tool.json is not checked out here — skipped`, true);
      continue;
    }
    let parsed = null;
    let why = '';
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      why = String(e);
    }
    const ports = Object.values(parsed?.ports ?? {});
    report(
      `${dir}/.pas/env-tool.json parses with a sandbox image, a memory and well-formed port ranges`,
      typeof parsed?.sandbox?.image === 'string' &&
        typeof parsed?.sandbox?.memory === 'string' &&
        ports.every((r) => Array.isArray(r) && r.length === 2 && r[0] <= r[1]),
      why,
    );
  }

  console.log('env-manager: published-port parsing');
  const configuredRanges = [
    { app: 'pas', range: [17002, 17009] },
    { app: 'qs', range: [17012, 17019] },
  ];
  const portsFixture =
    '{"17002/tcp":[{"HostIp":"0.0.0.0","HostPort":"17002"},{"HostIp":"::","HostPort":"17002"}],"22/tcp":null,"17010/tcp":[{"HostIp":"127.0.0.1","HostPort":"17010"}]}';
  report(
    'publishedPortsOf reads a compose-style inspect map: pas for 17002, other ports ignored',
    JSON.stringify(m.publishedPortsOf(portsFixture, configuredRanges)) ===
      JSON.stringify([{ app: 'pas', port: 17002 }]),
    JSON.stringify(m.publishedPortsOf(portsFixture, configuredRanges)),
  );
  report(
    'publishedPortsOf names the qs app for a 17012 binding',
    JSON.stringify(
      m.publishedPortsOf('{"17012/tcp":[{"HostIp":"0.0.0.0","HostPort":"17012"}]}', configuredRanges),
    ) === JSON.stringify([{ app: 'qs', port: 17012 }]),
  );
  report(
    'publishedPortsOf returns none for unparseable, unpublished or missing maps',
    m.publishedPortsOf('not-json', configuredRanges).length === 0 &&
      m.publishedPortsOf(
        '{"22/tcp":null,"5901/tcp":[{"HostIp":"0.0.0.0","HostPort":"5901"}]}',
        configuredRanges,
      ).length === 0 &&
      m.publishedPortsOf(null, configuredRanges).length === 0,
  );

  console.log('env-manager: sandbox-less add and the orphan worktree (failing docker stub on PATH)');
  const orphanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'envtools-orphan-'));
  const orphanStub = fs.mkdtempSync(path.join(os.tmpdir(), 'envtools-orphan-stub-'));
  const orphanLog = path.join(orphanStub, 'fail', 'argv.log');
  const savedOrphanPath = process.env.PATH;
  const fixtureGit = (args, cwd) =>
    require('node:child_process').spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd,
      encoding: 'utf8',
    });
  try {
    for (const dir of ['pi-agent-studio', 'StudioFramework']) {
      fs.mkdirSync(path.join(orphanRoot, dir), { recursive: true });
    }
    fs.mkdirSync(path.join(orphanRoot, '.branch'), { recursive: true });
    fixtureGit(['init', '-q'], path.join(orphanRoot, 'pi-agent-studio'));
    fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], path.join(orphanRoot, 'pi-agent-studio'));
    fixtureGit(['init', '-q'], path.join(orphanRoot, 'StudioFramework'));
    writeDockerStub(orphanStub, 'fail', undefined, orphanLog);
    m.setEnvWorkspaceRoot(orphanRoot);
    process.env.PATH = `${path.join(orphanStub, 'fail')}:${savedOrphanPath}`;
    const normalName = `sandboxless-${Date.now()}`;
    const normalResult = m.executeEnvAdd(m.planEnvAdd({ name: normalName, repo: 'pas', sandbox: false }));
    report(
      'sandbox:false add succeeds with a docker stub that fails on any call and creates branch + worktree',
      normalResult.container === null &&
        JSON.stringify(normalResult.ports) === '[]' &&
        fs.existsSync(normalResult.repos[0].worktree) &&
        !fs.existsSync(orphanLog),
      JSON.stringify(normalResult),
    );
    report(
      'sandbox:false add created the branch in the source repository',
      fixtureGit(
        ['rev-parse', '-q', '--verify', `refs/heads/${normalName}`],
        path.join(orphanRoot, 'pi-agent-studio'),
      ).status === 0,
    );
    const orphanName = `orphan-${Date.now()}`;
    const orphanResult = m.executeEnvAdd(m.planEnvAdd({ name: orphanName, repo: 'sf', sandbox: false }));
    report(
      'a repository without commits gets an orphan worktree on the new branch',
      fs.existsSync(orphanResult.repos[0].worktree) &&
        fixtureGit(['branch', '--show-current'], orphanResult.repos[0].worktree).stdout.trim() ===
          orphanName &&
        fixtureGit(['rev-parse', '-q', '--verify', 'HEAD'], orphanResult.repos[0].worktree).status !== 0 &&
        fixtureGit(
          ['branch', '--list', orphanName],
          path.join(orphanRoot, 'StudioFramework'),
        ).stdout.trim() === '',
      JSON.stringify(orphanResult),
    );
    const orphanRm = m.executeEnvRm(m.planEnvRm(orphanName));
    report(
      'env rm removes the orphan worktree and treats the missing branch ref as a note',
      !fs.existsSync(path.join(orphanRoot, '.branch', orphanName)) &&
        orphanRm.removed.includes(orphanResult.repos[0].worktree) &&
        orphanRm.notes.some((n) => n.includes('has no ref')) &&
        fixtureGit(
          ['branch', '--list', orphanName],
          path.join(orphanRoot, 'StudioFramework'),
        ).stdout.trim() === '',
      JSON.stringify({ removed: orphanRm.removed, notes: orphanRm.notes }),
    );
  } finally {
    process.env.PATH = savedOrphanPath;
    m.setEnvWorkspaceRoot(PRODUCT_ROOT);
    fs.rmSync(orphanRoot, { recursive: true, force: true });
    fs.rmSync(orphanStub, { recursive: true, force: true });
  }

  console.log('env-manager: rm and ls over a generic repository worktree (docker stub)');
  const manualRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'envtools-manual-'));
  const manualStub = fs.mkdtempSync(path.join(os.tmpdir(), 'envtools-manual-stub-'));
  const manualLog = path.join(manualStub, 'rec', 'argv.log');
  const savedManualPath = process.env.PATH;
  try {
    for (const dir of ['pi-agent-studio', 'StudioFramework']) {
      fs.mkdirSync(path.join(manualRoot, dir), { recursive: true });
    }
    fs.mkdirSync(path.join(manualRoot, '.branch', 'empty'), { recursive: true });
    const gRepo = path.join(manualRoot, 'g');
    fs.mkdirSync(gRepo, { recursive: true });
    fixtureGit(['init', '-q'], gRepo);
    fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], gRepo);
    fs.mkdirSync(path.join(manualStub, 'rec'), { recursive: true });
    const manualStubBody = [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(manualLog)}`,
      'case "$1" in',
      '  inspect) exit 1 ;;',
      '  *) exit 0 ;;',
      'esac',
    ].join('\n');
    fs.writeFileSync(path.join(manualStub, 'rec', 'docker'), `${manualStubBody}\n`, { mode: 0o755 });
    fixtureGit(['branch', 'manual'], gRepo);
    fixtureGit(['worktree', 'add', path.join(manualRoot, '.branch', 'manual', 'g'), 'manual'], gRepo);
    m.setEnvWorkspaceRoot(manualRoot);
    process.env.PATH = `${path.join(manualStub, 'rec')}:${savedManualPath}`;
    const listedEnvs = m.envList();
    const listed = listedEnvs.find((e) => e.name === 'manual');
    report(
      'env ls lists a generic repository worktree with exists:true',
      Boolean(listed) &&
        listed.containerState === 'absent' &&
        JSON.stringify(listed.ports) === '[]' &&
        JSON.stringify(listed.repos) ===
          JSON.stringify([
            { repo: 'g', worktree: path.join(manualRoot, '.branch', 'manual', 'g'), exists: true },
          ]),
      JSON.stringify(listed),
    );
    const emptyListed = listedEnvs.find((e) => e.name === 'empty');
    report(
      'a .branch dir with no repository worktree is listed with repos: []',
      Boolean(emptyListed) &&
        JSON.stringify(emptyListed.repos) === '[]' &&
        emptyListed.containerState === 'absent',
      JSON.stringify(emptyListed),
    );
    const manualRm = m.executeEnvRm(m.planEnvRm('manual'));
    report(
      'env rm removes the generic worktree, its merged branch and the env dir',
      !fs.existsSync(path.join(manualRoot, '.branch', 'manual')) &&
        manualRm.removed.includes(path.join(manualRoot, '.branch', 'manual', 'g')) &&
        manualRm.removed.includes('g:manual') &&
        fixtureGit(['rev-parse', '-q', '--verify', 'refs/heads/manual'], gRepo).status !== 0,
      JSON.stringify({ removed: manualRm.removed, notes: manualRm.notes }),
    );
  } finally {
    process.env.PATH = savedManualPath;
    m.setEnvWorkspaceRoot(PRODUCT_ROOT);
    fs.rmSync(manualRoot, { recursive: true, force: true });
    fs.rmSync(manualStub, { recursive: true, force: true });
  }

  console.log('sandbox: resolution rule');
  report(
    'cwd under .branch/<b>/… resolves to sf-dev-<b>',
    sandbox.resolveSandboxContainer(path.join(m.envsRoot(), 'mybranch', 'pi-agent-studio')) ===
      'sf-dev-mybranch',
  );
  report(
    'task-nested cwd still resolves the top env name',
    sandbox.resolveSandboxContainer(path.join(m.envsRoot(), 'top', 'tasks', 't1', 'pi-agent-studio')) ===
      'sf-dev-top',
  );
  report(
    'main checkout cwd (workspace root) does not resolve',
    sandbox.resolveSandboxContainer(path.join(m.workspaceRoot(), 'pi-agent-studio')) === null,
  );
  report('outside the workspace does not resolve', sandbox.resolveSandboxContainer('/tmp') === null);

  console.log('sandbox: argv builder');
  const built = sandbox.buildSandboxCommand({
    cwd: '/workspace/sf/.branch/b/pi-agent-studio',
    container: 'sf-dev-b',
    command: 'npm run check:states',
  });
  report(
    'docker exec -w <cwd> <container> bash -lc <command>',
    built.command === 'docker' &&
      JSON.stringify(built.args) ===
        JSON.stringify([
          'exec',
          '-w',
          '/workspace/sf/.branch/b/pi-agent-studio',
          'sf-dev-b',
          'bash',
          '-lc',
          'npm run check:states',
        ]),
    JSON.stringify(built.args),
  );
  const builtWithId = sandbox.buildSandboxCommand({
    cwd: '/workspace/sf/.branch/b/pi-agent-studio',
    container: 'sf-dev-b',
    command: 'npm run check:states',
    execId: 'abc-123',
  });
  report(
    'execId tags the exec with -e PI_SANDBOX_EXEC_ID=<id>',
    builtWithId.command === 'docker' &&
      JSON.stringify(builtWithId.args) ===
        JSON.stringify([
          'exec',
          '-e',
          'PI_SANDBOX_EXEC_ID=abc-123',
          '-w',
          '/workspace/sf/.branch/b/pi-agent-studio',
          'sf-dev-b',
          'bash',
          '-lc',
          'npm run check:states',
        ]),
    JSON.stringify(builtWithId.args),
  );

  console.log('sandbox: async exec contract');
  report(
    'sandbox-tool exports the documented constants',
    sandbox.DEFAULT_SANDBOX_TIMEOUT_SEC === 600 &&
      sandbox.MAX_OUTPUT_LINES === 2000 &&
      sandbox.MAX_OUTPUT_BYTES === 50 * 1024,
    `${sandbox.DEFAULT_SANDBOX_TIMEOUT_SEC}/${sandbox.MAX_OUTPUT_LINES}/${sandbox.MAX_OUTPUT_BYTES}`,
  );
  const sandboxSrc = fs.readFileSync(path.join(NEST, 'sandbox-tool.mjs'), 'utf8');
  report(
    'sandbox-tool spawns nothing synchronously',
    !/spawnSync|execSync|execFileSync/.test(sandboxSrc),
    (sandboxSrc.match(/spawnSync|execSync|execFileSync/g) ?? []).join(','),
  );
  const killScriptSrc = (sandboxSrc.match(/const REMOTE_KILL_SCRIPT = \[([\s\S]*?)\]\.join/) ?? [])[1] ?? '';
  report(
    'remote kill script scans with one fork-free grep pass (no per-pid ps/basename/tr/sort forks)',
    /\bgrep -FzxZl\b/.test(killScriptSrc) &&
      /\bdeclare -A\b/.test(killScriptSrc) &&
      !/\$\(ps /.test(killScriptSrc) &&
      !/basename /.test(killScriptSrc) &&
      !/\| tr /.test(killScriptSrc) &&
      !/sort -u/.test(killScriptSrc),
    JSON.stringify(killScriptSrc.split('\n').slice(0, 2)),
  );

  console.log('registration wiring');
  const sub = fs.readFileSync(path.join(NEST, 'subagents.mjs'), 'utf8');
  report("CHILD_TOOLS includes 'sandbox'", /export const CHILD_TOOLS = \[[^\]]*'sandbox'/.test(sub));
  report(
    'children get the sandbox tool docker-gated',
    /dockerCliAvailable\(\) \? \[buildSandboxTool\(cwd\)\]/.test(sub),
  );
  report(
    'mains get sandbox + env docker-gated',
    /\[buildSandboxTool\(cwd \?\? process\.cwd\(\)\), buildEnvTool\(\)\]/.test(sub),
  );
  report(
    'env is never in a child allowlist',
    !/CHILD_TOOLS[^\n]*'env'/.test(sub) && !/CHILD_TOOLS_WRITE[^\n]*'env'/.test(sub),
  );
  report('docker gate is a boolean cache', typeof m.dockerCliAvailable() === 'boolean');

  console.log('live phase (docker-gated)');
  if (!process.env.WORKSPACE_HOST_DIR && fs.existsSync('/workspace/ai_bench/.env')) {
    const hit = fs.readFileSync('/workspace/ai_bench/.env', 'utf8').match(/^WORKSPACE_HOST_DIR=(.*)$/m);
    if (hit) process.env.WORKSPACE_HOST_DIR = hit[1].trim().replace(/^"|"$/g, '');
  }
  const imageOk = await (async () => {
    const { spawnSync } = require('node:child_process');
    const r = spawnSync('docker', ['image', 'inspect', DEFAULT_IMAGE], { encoding: 'utf8' });
    return r.status === 0;
  })();
  if (!m.dockerCliAvailable() || !imageOk) {
    report(
      'live E2E skipped (docker or dev image absent)',
      true,
      `docker=${m.dockerCliAvailable()} image=${imageOk}`,
    );
  } else {
    const liveRoot = path.join(m.envsRoot(), `envtools-live-${Date.now()}`);
    try {
      fs.mkdirSync(path.join(liveRoot, '.branch'), { recursive: true });
      for (const dir of ['pi-agent-studio', 'StudioFramework']) {
        fs.mkdirSync(path.join(liveRoot, dir), { recursive: true });
        fixtureGit(['init', '-q'], path.join(liveRoot, dir));
        fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], path.join(liveRoot, dir));
      }
      fs.mkdirSync(path.join(liveRoot, 'pi-agent-studio', '.pas'), { recursive: true });
      fs.writeFileSync(
        path.join(liveRoot, 'pi-agent-studio', '.pas', 'env-tool.json'),
        JSON.stringify({
          sandbox: { image: 'sf-pas-dev:latest', memory: '8g' },
          nodeModules: true,
          ports: { pas: [17002, 17009] },
        }),
      );
      m.setEnvWorkspaceRoot(liveRoot);
      const name = `envtools-e2e-${Date.now()}`;
      let ok = false;
      try {
        const add = m.executeEnvAdd(m.planEnvAdd({ name, repo: 'sf', memory: '512m', image: DEFAULT_IMAGE }));
        ok = add.container === `sf-dev-${name}` && fs.existsSync(add.repos[0].worktree);
        report('live: env add creates worktree + container', ok, JSON.stringify(add.repos[0].worktree));
        const r = require('node:child_process').spawnSync(
          'docker',
          ['exec', '-w', add.repos[0].worktree, `sf-dev-${name}`, 'bash', '-lc', 'git branch --show-current'],
          { encoding: 'utf8' },
        );
        report(
          'live: sandbox exec lands on the branch',
          r.status === 0 && r.stdout.trim() === name,
          r.stdout.trim(),
        );
        const env = require('node:child_process').spawnSync(
          'docker',
          ['exec', `sf-dev-${name}`, 'printenv', 'STUDIO_BOX'],
          { encoding: 'utf8' },
        );
        report('live: sandbox carries STUDIO_BOX=devbox', env.stdout.trim() === 'devbox');

        const liveTool = sandbox.buildSandboxTool(add.repos[0].worktree);
        const liveUpdates = [];
        let liveTimeoutError = '';
        try {
          await liveTool.execute(
            'live-timeout',
            { command: 'echo READY; sleep 20 & wait', timeout: 1 },
            undefined,
            (u) => liveUpdates.push(u),
          );
          liveTimeoutError = 'unexpectedly succeeded';
        } catch (e) {
          liveTimeoutError = String(e?.message || e);
        }
        report(
          'live: sandbox timeout(1s) rejects naming the duration',
          /Command timed out after 1 seconds/.test(liveTimeoutError),
          liveTimeoutError.split('\n')[0],
        );
        report(
          'live: timeout kills the remote process group (zero live sleep 20)',
          await zeroSurvivors(`sf-dev-${name}`, 'sleep 20'),
          '',
        );

        const trapSignal = new AbortController();
        const trapUpdates = [];
        const trapRun = liveTool.execute(
          'live-abort',
          { command: "trap '' TERM; echo READY; sleep 20 & wait" },
          trapSignal.signal,
          (u) => trapUpdates.push(u),
        );
        let sawReady = false;
        for (let i = 0; i < 120 && !sawReady; i++) {
          await new Promise((r) => setTimeout(r, 100));
          sawReady = trapUpdates.some((u) => String(u?.content?.[0]?.text ?? '').includes('READY'));
        }
        if (sawReady) trapSignal.abort();
        let trapError = '';
        try {
          await trapRun;
          trapError = 'unexpectedly succeeded';
        } catch (e) {
          trapError = String(e?.message || e);
        }
        report(
          'live: abort after streamed READY rejects with Command aborted',
          sawReady && /Command aborted/.test(trapError),
          `${sawReady} ${trapError.split('\n')[0]}`,
        );
        report(
          'live: SIGKILL escalation kills the TERM-immune group (zero live sleep 20)',
          await zeroSurvivors(`sf-dev-${name}`, 'sleep 20'),
          '',
        );

        const manySignal = new AbortController();
        const manyUpdates = [];
        const manyStartedAt = Date.now();
        const manyRun = liveTool.execute(
          'live-abort-many',
          { command: "trap '' TERM; for i in $(seq 1 100); do sleep 20 & done; echo READY; wait" },
          manySignal.signal,
          (u) => manyUpdates.push(u),
        );
        let manyReady = false;
        for (let i = 0; i < 120 && !manyReady; i++) {
          await new Promise((r) => setTimeout(r, 100));
          manyReady = manyUpdates.some((u) => String(u?.content?.[0]?.text ?? '').includes('READY'));
        }
        if (manyReady) manySignal.abort();
        let manyError = '';
        try {
          await manyRun;
          manyError = 'unexpectedly succeeded';
        } catch (e) {
          manyError = String(e?.message || e);
        }
        const manyDuration = Date.now() - manyStartedAt;
        report(
          'live: abort with 100 TERM-immune children rejects with Command aborted',
          manyReady && /Command aborted/.test(manyError),
          `${manyReady} ${manyError.split('\n')[0]}`,
        );
        report(
          'live: 100-process abort settles via the SIGKILL beat, not the dead-daemon fallback',
          manyDuration < 2000,
          `${manyDuration}ms`,
        );
        report(
          'live: SIGKILL escalation leaves zero of the 100 TERM-immune children alive',
          await zeroSurvivors(`sf-dev-${name}`, 'sleep 20'),
          '',
        );

        const liveNoNlUpdates = [];
        let liveNoNlText = '';
        try {
          const r = await liveTool.execute(
            'live-nonewline',
            { command: "printf working; sleep 1; printf '\\rdone\\n'" },
            undefined,
            (u) => liveNoNlUpdates.push(u),
          );
          liveNoNlText = String(r?.content?.[0]?.text ?? '');
        } catch (e) {
          liveNoNlText = `unexpected throw: ${String(e?.message || e)}`;
        }
        report(
          'live: onUpdate carries the no-newline partial before completion',
          liveNoNlUpdates.some((u) => String(u?.content?.[0]?.text ?? '').includes('working')),
          `updates=${liveNoNlUpdates.length}`,
        );
        report(
          'live: no-newline output lands as one clean line in the result',
          liveNoNlText.endsWith('done'),
          JSON.stringify(liveNoNlText),
        );
      } finally {
        const rm = m.executeEnvRm(m.planEnvRm(name));
        report(
          'live: env rm removes container + worktree + ref + env dir',
          !fs.existsSync(path.join(m.envsRoot(), name)),
          JSON.stringify(rm.removed),
        );
      }

      const pasName = `envtools-e2e-pas-${Date.now()}`;
      let pasPlan = null;
      try {
        pasPlan = m.planEnvAdd({ name: pasName, repo: 'pas', memory: '512m' });
        report(
          'live: pas plan carries the pas port range',
          JSON.stringify(pasPlan.container.ports) === JSON.stringify([{ app: 'pas', range: [17002, 17009] }]),
          JSON.stringify(pasPlan.container.ports),
        );
        const add = m.executeEnvAdd(pasPlan);
        const published = add.ports ?? [];
        report(
          'live: pas box publishes one port in 17002-17009 and the add result lists it',
          published.length === 1 &&
            published[0].app === 'pas' &&
            published[0].port >= 17002 &&
            published[0].port <= 17009,
          JSON.stringify(published),
        );
        const listed = m.envList().find((e) => e.name === pasName);
        report(
          'live: env ls lists the published port',
          JSON.stringify(listed?.ports) === JSON.stringify(published),
          JSON.stringify(listed?.ports),
        );
      } finally {
        if (pasPlan) {
          const rm = m.executeEnvRm(m.planEnvRm(pasName));
          report(
            'live: env rm removes the pas box (container + worktree + ref)',
            !fs.existsSync(path.join(m.envsRoot(), pasName)),
            JSON.stringify(rm.notes),
          );
        }
      }

      const exName = `envtools-e2e-exhaust-${Date.now()}`;
      const holders = [];
      try {
        for (let p = 17002; p <= 17009; p++) {
          const holder = `envtools-e2e-holder-${p}`;
          require('node:child_process').spawnSync(
            'docker',
            ['run', '-d', '--name', holder, '-p', `${p}:${p}`, DEFAULT_IMAGE, 'sleep', 'infinity'],
            { encoding: 'utf8' },
          );
          holders.push(holder);
        }
        let exhaustError = '';
        try {
          m.executeEnvAdd(m.planEnvAdd({ name: exName, repo: 'pas', memory: '512m' }));
        } catch (e) {
          exhaustError = String(e);
        }
        report(
          'live: exhausted pas range fails loud naming the range and rolls back clean',
          exhaustError.includes('no free port in 17002-17009') &&
            exhaustError.includes('rolled back') &&
            !fs.existsSync(path.join(m.envsRoot(), exName)) &&
            require('node:child_process').spawnSync('docker', ['inspect', `sf-dev-${exName}`], {
              encoding: 'utf8',
            }).status !== 0 &&
            require('node:child_process')
              .spawnSync(
                'git',
                ['-C', path.join(m.workspaceRoot(), 'pi-agent-studio'), 'branch', '--list', exName],
                {
                  encoding: 'utf8',
                },
              )
              .stdout.trim() === '',
          exhaustError.split('\n')[0],
        );
      } finally {
        for (const h of holders) {
          require('node:child_process').spawnSync('docker', ['rm', '-f', h], { encoding: 'utf8' });
        }
        try {
          m.executeEnvRm(m.planEnvRm(exName));
        } catch {}
      }

      const ghostName = `envtools-e2e-ghost-${Date.now()}`;
      const ghostContainer = `sf-dev-${ghostName}`;
      const holder = require('node:child_process').spawnSync(
        'docker',
        ['run', '-d', '--name', ghostContainer, DEFAULT_IMAGE, 'sleep', 'infinity'],
        { encoding: 'utf8' },
      );
      let ghostError = '';
      let holderRunning = false;
      let nothingCreated = false;
      try {
        if (holder.status !== 0) {
          ghostError = `holder container failed to start: ${(holder.stderr || holder.stdout || '').trim()}`;
        } else {
          try {
            m.executeEnvAdd(
              m.planEnvAdd({ name: ghostName, repo: 'sf', memory: '512m', image: DEFAULT_IMAGE }),
            );
            ghostError = 'executeEnvAdd unexpectedly succeeded';
          } catch (e) {
            ghostError = String(e);
          }
          const state = require('node:child_process').spawnSync(
            'docker',
            ['inspect', '-f', '{{.State.Running}}', ghostContainer],
            { encoding: 'utf8' },
          );
          holderRunning = state.status === 0 && state.stdout.trim() === 'true';
          const branchListed = require('node:child_process')
            .spawnSync(
              'git',
              ['-C', path.join(m.workspaceRoot(), 'StudioFramework'), 'branch', '--list', ghostName],
              { encoding: 'utf8' },
            )
            .stdout.trim();
          nothingCreated =
            !fs.existsSync(path.join(m.envsRoot(), ghostName)) &&
            branchListed === '' &&
            !fs.existsSync(m.envWorktreePath(ghostName, 'StudioFramework'));
        }
      } finally {
        try {
          m.executeEnvRm(m.planEnvRm(ghostName));
        } catch {}
      }
      report(
        'live: pre-existing container blocks env add — pre-flight fails loud, holder untouched, nothing created',
        holder.status === 0 &&
          ghostError.includes(`a container named ${ghostContainer} already exists`) &&
          ghostError.includes(`env rm ${ghostName} first`) &&
          holderRunning &&
          nothingCreated,
        ghostError.split('\n')[0],
      );
    } finally {
      m.setEnvWorkspaceRoot(PRODUCT_ROOT);
      fs.rmSync(liveRoot, { recursive: true, force: true });
    }
  }

  console.log('mount-source resolver (fake docker on PATH)');
  const stubRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-stub-'));
  const savedPath = process.env.PATH;
  const savedWsDir = process.env.WORKSPACE_HOST_DIR;
  try {
    const pasVolumeMount = {
      Type: 'volume',
      Name: 'pas-config',
      Source: '/var/lib/docker/volumes/pas-config/_data',
      Destination: '/home/user/.config/pi-agent-studio',
      Driver: 'local',
      Mode: 'rw',
      RW: true,
      Propagation: '',
    };
    const mountReply = JSON.stringify([
      {
        Type: 'bind',
        Source: '/host/workspaces/sf',
        Destination: '/workspace',
        Mode: 'rw',
        RW: true,
        Propagation: 'rprivate',
      },
      pasVolumeMount,
    ]);
    const noMountReply = JSON.stringify([pasVolumeMount]);
    writeDockerStub(stubRoot, 'mount', mountReply);
    writeDockerStub(stubRoot, 'nomount', noMountReply);
    writeDockerStub(stubRoot, 'fail');
    const recLog = path.join(stubRoot, 'rec', 'argv.log');
    writeDockerStub(stubRoot, 'rec', mountReply, recLog);
    delete process.env.WORKSPACE_HOST_DIR;
    process.env.PATH = `${path.join(stubRoot, 'mount')}:${savedPath}`;
    report(
      'resolver: pas /workspace mount source wins when the env is unset',
      m.resolveMountSource() === '/host/workspaces/sf',
      m.resolveMountSource(),
    );
    process.env.PATH = `${path.join(stubRoot, 'rec')}:${savedPath}`;
    process.env.WORKSPACE_HOST_DIR = '/host/workspaces/from-env';
    fs.rmSync(recLog, { force: true });
    const envValue = m.resolveMountSource();
    report(
      'resolver: WORKSPACE_HOST_DIR wins without consulting docker',
      envValue === '/host/workspaces/from-env' && !fs.existsSync(recLog),
      fs.existsSync(recLog) ? `docker invoked: ${fs.readFileSync(recLog, 'utf8').trim()}` : envValue,
    );
    delete process.env.WORKSPACE_HOST_DIR;
    fs.rmSync(recLog, { force: true });
    const dockerValue = m.resolveMountSource();
    const recArgv = fs.existsSync(recLog) ? fs.readFileSync(recLog, 'utf8').trim().split('\n') : [];
    report(
      'resolver: env unset consults docker exactly once with inspect -f <mounts> pas',
      dockerValue === '/host/workspaces/sf' &&
        recArgv.length === 1 &&
        recArgv[0] === 'inspect -f {{json .Mounts}} pas',
      `${dockerValue} argv=${JSON.stringify(recArgv)}`,
    );
    process.env.PATH = `${path.join(stubRoot, 'fail')}:${savedPath}`;
    let resolverError = '';
    try {
      m.resolveMountSource();
    } catch (e) {
      resolverError = String(e);
    }
    report(
      'resolver: neither source → loud failure naming both',
      resolverError.includes('WORKSPACE_HOST_DIR') && resolverError.includes('pas'),
      resolverError,
    );
    process.env.PATH = `${path.join(stubRoot, 'nomount')}:${savedPath}`;
    resolverError = '';
    try {
      m.resolveMountSource();
    } catch (e) {
      resolverError = String(e);
    }
    report(
      'resolver: a pas container without a /workspace mount is not a source',
      resolverError.includes('WORKSPACE_HOST_DIR') && resolverError.includes('pas'),
    );
  } finally {
    process.env.PATH = savedPath;
    if (savedWsDir === undefined) delete process.env.WORKSPACE_HOST_DIR;
    else process.env.WORKSPACE_HOST_DIR = savedWsDir;
    fs.rmSync(stubRoot, { recursive: true, force: true });
  }

  console.log('workspace root resolution');
  const fakeWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
  for (const d of ['pi-agent-studio', 'StudioFramework', '.branch']) {
    fs.mkdirSync(path.join(fakeWs, d), { recursive: true });
  }
  fs.mkdirSync(path.join(fakeWs, 'pi-agent-studio', '.git'), { recursive: true });
  fs.mkdirSync(path.join(fakeWs, 'StudioFramework', '.git'), { recursive: true });
  m.setEnvWorkspaceRoot(fakeWs);
  report(
    'setEnvWorkspaceRoot accepts a valid workspace and pins the root',
    m.workspaceRoot() === fakeWs &&
      m.envsRoot() === path.join(fakeWs, '.branch') &&
      m.planEnvAdd({ name: 'ovr-x', repo: 'sf' }).repos[0].sourceRepo ===
        path.join(fakeWs, 'StudioFramework'),
  );
  m.setEnvWorkspaceRoot(os.tmpdir());
  report('setEnvWorkspaceRoot rejects a non-workspace dir', m.workspaceRoot() === fakeWs);
  m.setEnvWorkspaceRoot(path.join(fakeWs, 'pi-agent-studio'));
  report('setEnvWorkspaceRoot walks up from a checkout inside the workspace', m.workspaceRoot() === fakeWs);
  report(
    'findWorkspaceRoot returns undefined outside any workspace',
    m.findWorkspaceRoot(os.tmpdir()) === undefined,
  );

  console.log('image-mode root resolution (code outside any workspace)');
  const alienRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alien-'));
  const alienSrc = path.join(alienRoot, 'src', 'pi-nest', 'src');
  fs.mkdirSync(alienSrc, { recursive: true });
  fs.symlinkSync(
    path.join(PRODUCT_ROOT, 'node_modules'),
    path.join(alienRoot, 'src', 'node_modules'),
    'junction',
  );
  for (const mod of [
    'repositories.mjs',
    'env-manager.mjs',
    'sdk-bridge.mjs',
    'layout.mjs',
    'provider-env-keys.mjs',
  ]) {
    fs.copyFileSync(path.join(NEST, mod), path.join(alienSrc, mod));
  }
  const am = await import(pathToFileURL(path.join(alienSrc, 'env-manager.mjs')));
  report(
    'code outside any workspace resolves no root (no silent wrong fallback)',
    am.workspaceRoot() === undefined && am.envsRoot() === null,
  );
  threw = false;
  try {
    am.planEnvAdd({ name: 'img-x', repo: 'sf' });
  } catch (e) {
    threw = String(e).includes('no workspace root resolved');
  }
  report('image-mode env add fails loudly instead of doubling paths', threw);
  am.setEnvWorkspaceRoot(fakeWs);
  report(
    'server --cwd override fixes the image-mode resolution',
    am.workspaceRoot() === fakeWs &&
      am.planEnvAdd({ name: 'img-x', repo: 'sf' }).repos[0].sourceRepo ===
        path.join(fakeWs, 'StudioFramework'),
  );

  console.log('ghost rollback (docker stub, never touches the real docker socket)');
  const ghostStubRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-stub-'));
  const ghostWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-ws-'));
  const savedGhostPath = process.env.PATH;
  const savedGhostWsDir = process.env.WORKSPACE_HOST_DIR;
  const ghostName = `ghost-stub-${Date.now()}`;
  let ghostError = '';
  let ghostArgv = [];
  let rollbackRemoved = false;
  try {
    for (const repo of ['pi-agent-studio', 'StudioFramework']) {
      fs.mkdirSync(path.join(ghostWs, repo));
      require('node:child_process').spawnSync('git', ['init', '-q'], { cwd: path.join(ghostWs, repo) });
      require('node:child_process').spawnSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'init'],
        { cwd: path.join(ghostWs, repo) },
      );
    }
    fs.mkdirSync(path.join(ghostWs, '.branch'));
    const recLog = path.join(ghostStubRoot, 'rec', 'argv.log');
    fs.mkdirSync(path.join(ghostStubRoot, 'rec'), { recursive: true });
    const stubBody = [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(recLog)}`,
      'case "$1" in',
      '  inspect) exit 1 ;;',
      '  run) echo "docker: Error response from daemon: OCI runtime create failed: executable file not found" >&2; exit 125 ;;',
      '  *) exit 0 ;;',
      'esac',
    ].join('\n');
    fs.writeFileSync(path.join(ghostStubRoot, 'rec', 'docker'), `${stubBody}\n`, { mode: 0o755 });
    m.setEnvWorkspaceRoot(ghostWs);
    process.env.WORKSPACE_HOST_DIR = '/host/ghost-ws';
    process.env.PATH = `${path.join(ghostStubRoot, 'rec')}:${savedGhostPath}`;
    try {
      m.executeEnvAdd(m.planEnvAdd({ name: ghostName, repo: 'sf', memory: '512m', image: DEFAULT_IMAGE }));
      ghostError = 'executeEnvAdd unexpectedly succeeded';
    } catch (e) {
      ghostError = String(e);
    }
    ghostArgv = fs.existsSync(recLog) ? fs.readFileSync(recLog, 'utf8').trim().split('\n') : [];
    const branchListed = require('node:child_process')
      .spawnSync('git', ['-C', path.join(ghostWs, 'StudioFramework'), 'branch', '--list', ghostName], {
        encoding: 'utf8',
      })
      .stdout.trim();
    rollbackRemoved =
      !fs.existsSync(m.envWorktreePath(ghostName, 'StudioFramework')) &&
      branchListed === '' &&
      !fs.existsSync(path.join(ghostWs, '.branch', ghostName));
  } finally {
    process.env.PATH = savedGhostPath;
    if (savedGhostWsDir === undefined) delete process.env.WORKSPACE_HOST_DIR;
    else process.env.WORKSPACE_HOST_DIR = savedGhostWsDir;
    m.setEnvWorkspaceRoot(PRODUCT_ROOT);
    fs.rmSync(ghostStubRoot, { recursive: true, force: true });
    fs.rmSync(ghostWs, { recursive: true, force: true });
  }
  report(
    'stub ghost: docker run attempted and the add failed with the rollback message',
    ghostArgv.some((l) => l.startsWith(`run -d --name sf-dev-${ghostName} `)) &&
      ghostError.includes(`env add '${ghostName}' failed and was rolled back`) &&
      ghostError.includes('docker run failed'),
    ghostError.split('\n')[0],
  );
  report(
    'stub ghost: rollback issued rm -f sf-dev-<name>',
    ghostArgv.includes(`rm -f sf-dev-${ghostName}`),
    JSON.stringify(ghostArgv),
  );
  report('stub ghost: rollback removed the worktree, branch and env dir', rollbackRemoved);
  if (m.dockerCliAvailable()) {
    report(
      'stub ghost: pre-flight consulted the stub for the container name',
      ghostArgv.includes(`inspect --type=container sf-dev-${ghostName}`),
      JSON.stringify(ghostArgv),
    );
  }

  console.log('sandbox: async exec on the event loop (fake docker on PATH)');
  const sbStubRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-stub-'));
  const sbSavedPath = process.env.PATH;
  const fakeContainer = 'sf-dev-fake';
  const spillFiles = [];
  const sbLog = (name) => path.join(sbStubRoot, name, 'argv.log');
  const logLineCount = (p) =>
    fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).length : 0;
  const streamArm = [
    '      echo line-1',
    '      sleep 0.6',
    '      echo line-2',
    '      sleep 0.6',
    '      echo line-3',
    '      sleep 0.6',
    '      echo line-4',
    '      sleep 0.6',
    '      exit 0',
    '      ;;',
  ];
  const failArm = ['      echo out-line', '      echo err-line >&2', '      exit 7', '      ;;'];
  const glueArm = [
    "      printf 'STDOUT_PART'",
    "      printf 'STDERR_PART' >&2",
    '      exit 0',
    '      ;;',
  ];
  const progressArm = [
    "      printf 'working'",
    '      sleep 0.6',
    "      printf '\\r50%%'",
    '      sleep 0.6',
    "      printf '\\rdone\\nALL DONE\\n'",
    '      exit 0',
    '      ;;',
  ];
  const killPreArm = ['      *" KILL"*)', '        sleep 30', '        exit 0', '        ;;'];
  const bigLinesArm = ['      seq -f "L%04g" 0 2499', '      exit 0', '      ;;'];
  const bigBytesArm = [
    '      i=1',
    '      while [ "$i" -le 60 ]; do',
    '        printf "%0900d" 0',
    '        printf " END-%02d\\n" "$i"',
    '        i=$((i+1))',
    '      done',
    '      exit 0',
    '      ;;',
  ];
  const hugeLineArm = [
    '      i=0',
    '      while [ "$i" -lt 17500 ]; do',
    '        printf "€"',
    '        i=$((i+1))',
    '      done',
    '      j=0',
    '      while [ "$j" -lt 3 ]; do',
    '        printf "α"',
    '        j=$((j+1))',
    '      done',
    '      exit 0',
    '      ;;',
  ];
  const floodHangArm = ['      seq -f "F%05g" 0 2499', '      sleep 30', '      exit 0', '      ;;'];
  writeSandboxStub(sbStubRoot, 'stream', streamArm, sbLog('stream'));
  writeSandboxStub(sbStubRoot, 'fail', failArm, sbLog('fail'));
  writeSandboxStub(sbStubRoot, 'glue', glueArm, sbLog('glue'));
  writeSandboxStub(sbStubRoot, 'progress', progressArm, sbLog('progress'));
  writeSandboxStub(sbStubRoot, 'killhang', streamArm, sbLog('killhang'), killPreArm);
  writeSandboxStub(sbStubRoot, 'biglines', bigLinesArm, sbLog('biglines'));
  writeSandboxStub(sbStubRoot, 'bigbytes', bigBytesArm, sbLog('bigbytes'));
  writeSandboxStub(sbStubRoot, 'hugeline', hugeLineArm, sbLog('hugeline'));
  writeSandboxStub(sbStubRoot, 'floodhang', floodHangArm, sbLog('floodhang'));
  const tool = sandbox.buildSandboxTool(PRODUCT_ROOT);
  const { spawn: spawnProc } = require('node:child_process');
  const http = require('node:http');
  try {
    process.env.PATH = `${path.join(sbStubRoot, 'stream')}:${sbSavedPath}`;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const healthUrl = `http://127.0.0.1:${server.address().port}/api/health`;
    const pollerSrc = `const http = require('node:http');
const url = process.argv[1];
const deadline = Date.now() + Number(process.argv[2]);
let ok = 0;
let timeouts = 0;
let errors = 0;
function probe() {
  if (Date.now() >= deadline) {
    console.log(JSON.stringify({ ok, timeouts, errors }));
    return;
  }
  const req = http.get(url, { timeout: 500 }, (res) => {
    res.resume();
    ok += 1;
    setTimeout(probe, 60);
  });
  req.on('timeout', () => req.destroy(new Error('probe timeout')));
  req.on('error', (e) => {
    if (/timeout/i.test(String(e?.message || e))) timeouts += 1;
    else errors += 1;
    setTimeout(probe, 60);
  });
}
probe();
`;
    const poller = spawnProc(process.execPath, ['-e', pollerSrc, healthUrl, '2600']);
    let pollerOut = '';
    poller.stdout.on('data', (d) => {
      pollerOut += d;
    });
    const pollerDone = new Promise((resolve) => poller.on('close', resolve));

    const runStartedAt = Date.now();
    const ticks = [];
    const heartbeat = setInterval(() => ticks.push(Date.now()), 50);
    const updates = [];
    let execError = '';
    let execText = '';
    try {
      const r = await tool.execute('hb-1', { command: 'echo hi', container: fakeContainer }, undefined, (u) =>
        updates.push(u),
      );
      execText = String(r?.content?.[0]?.text ?? '');
    } catch (e) {
      execError = String(e?.message || e);
    }
    clearInterval(heartbeat);
    let maxTickLag = 0;
    let lastTick = runStartedAt;
    for (const t of ticks) {
      maxTickLag = Math.max(maxTickLag, t - lastTick);
      lastTick = t;
    }
    await pollerDone;
    server.close();
    server.closeAllConnections?.();
    let pollerStats = { ok: -1, timeouts: -1, errors: -1 };
    try {
      pollerStats = JSON.parse(pollerOut.trim().split('\n').pop() ?? '{}');
    } catch {}
    report(
      'async exec keeps the event loop ticking through inspect and exec',
      execError === '' && ticks.length >= 15 && maxTickLag < 400,
      `ticks=${ticks.length} maxLag=${maxTickLag}ms err=${execError.split('\n')[0]}`,
    );
    report(
      'async exec keeps /api/health responsive (zero probe timeouts)',
      pollerStats.timeouts === 0 && pollerStats.errors === 0 && pollerStats.ok >= 5,
      JSON.stringify(pollerStats),
    );
    report(
      'async exec streams onUpdate before resolve',
      updates.length >= 1 && String(updates[0]?.content?.[0]?.text ?? '').startsWith(`[${fakeContainer}]`),
      `updates=${updates.length}`,
    );
    report(
      'async exec result still carries the box marker',
      execText.startsWith(`[${fakeContainer}]`),
      JSON.stringify(execText.slice(0, 30)),
    );

    const logBefore = logLineCount(sbLog('stream'));
    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortError = '';
    try {
      await tool.execute(
        'ab-1',
        { command: 'echo x', container: fakeContainer },
        preAborted.signal,
        undefined,
      );
      preAbortError = 'unexpectedly succeeded';
    } catch (e) {
      preAbortError = String(e?.message || e);
    }
    report(
      'pre-aborted signal rejects immediately naming aborted',
      /aborted/i.test(preAbortError) && preAbortError !== 'unexpectedly succeeded',
      preAbortError.split('\n')[0],
    );
    report(
      'pre-aborted signal never reaches docker',
      logLineCount(sbLog('stream')) === logBefore,
      `${logLineCount(sbLog('stream')) - logBefore} docker calls`,
    );

    const midRun = new AbortController();
    const abortStartedAt = Date.now();
    const abortUpdates = [];
    const runPromise = tool.execute(
      'ab-2',
      { command: 'slow', container: fakeContainer },
      midRun.signal,
      (u) => abortUpdates.push(u),
    );
    let sawLine1 = false;
    for (let i = 0; i < 160 && !sawLine1; i++) {
      await new Promise((r) => setTimeout(r, 25));
      sawLine1 = abortUpdates.some((u) => String(u?.content?.[0]?.text ?? '').includes('line-1'));
    }
    if (sawLine1) midRun.abort();
    let midAbortError = '';
    try {
      await runPromise;
      midAbortError = 'unexpectedly succeeded';
    } catch (e) {
      midAbortError = String(e?.message || e);
    }
    const abortDuration = Date.now() - abortStartedAt;
    report(
      'mid-run abort waits for streamed output then rejects with Command aborted',
      sawLine1 && /Command aborted/.test(midAbortError),
      `line-1=${sawLine1} ${midAbortError.split('\n')[0]}`,
    );
    report(
      'mid-run abort error carries the box marker and the streamed line',
      midAbortError.includes(`[${fakeContainer}]`) && midAbortError.includes('line-1'),
      midAbortError.split('\n').slice(0, 2).join(' | '),
    );
    report(
      'mid-run abort settles promptly (well before the full exec)',
      abortDuration < 2000,
      `${abortDuration}ms`,
    );

    report(
      'timeout is part of the tool schema',
      Boolean(tool.parameters?.properties?.timeout),
      JSON.stringify(Object.keys(tool.parameters?.properties ?? {})),
    );
    const invalidBefore = logLineCount(sbLog('stream'));
    for (const bad of [0, -5, NaN, Infinity, 2147484]) {
      let invalidError = '';
      try {
        await tool.execute(
          'to-1',
          { command: 'echo x', container: fakeContainer, timeout: bad },
          undefined,
          undefined,
        );
        invalidError = 'unexpectedly succeeded';
      } catch (e) {
        invalidError = String(e?.message || e);
      }
      report(
        `invalid timeout ${String(bad)} rejected loudly before touching docker`,
        invalidError !== '' && invalidError !== 'unexpectedly succeeded',
        invalidError.split('\n')[0],
      );
    }
    report(
      'invalid timeouts never touch docker',
      logLineCount(sbLog('stream')) === invalidBefore,
      `${logLineCount(sbLog('stream')) - invalidBefore} docker calls`,
    );

    const timeoutStartedAt = Date.now();
    let timeoutError = '';
    try {
      await tool.execute(
        'to-2',
        { command: 'slow', container: fakeContainer, timeout: 0.6 },
        undefined,
        undefined,
      );
      timeoutError = 'unexpectedly succeeded';
    } catch (e) {
      timeoutError = String(e?.message || e);
    }
    const timeoutDuration = Date.now() - timeoutStartedAt;
    report(
      'timeout 0.6 rejects naming the duration',
      /Command timed out after 0\.6 seconds/.test(timeoutError),
      timeoutError.split('\n')[0],
    );
    report(
      'timeout 0.6 rejects promptly with load-jitter headroom (under 2s against a >=2.4s exec)',
      timeoutDuration < 2000,
      `${timeoutDuration}ms`,
    );
    report(
      'timeout preserves the partial output collected before firing',
      /line-1/.test(timeoutError),
      timeoutError.split('\n')[0],
    );

    process.env.PATH = `${path.join(sbStubRoot, 'glue')}:${sbSavedPath}`;
    let glueText = '';
    try {
      const r = await tool.execute(
        'gl-1',
        { command: 'glue', container: fakeContainer },
        undefined,
        undefined,
      );
      glueText = String(r?.content?.[0]?.text ?? '');
    } catch (e) {
      glueText = `unexpected throw: ${String(e?.message || e)}`;
    }
    report(
      'stdout and stderr without trailing newlines land on separate lines',
      glueText.includes('STDOUT_PART\nSTDERR_PART') && !glueText.includes('STDOUT_PARTSTDERR_PART'),
      JSON.stringify(glueText),
    );

    process.env.PATH = `${path.join(sbStubRoot, 'progress')}:${sbSavedPath}`;
    const progressUpdates = [];
    let progressText = '';
    try {
      const r = await tool.execute(
        'pg-1',
        { command: 'progress', container: fakeContainer },
        undefined,
        (u) => progressUpdates.push(u),
      );
      progressText = String(r?.content?.[0]?.text ?? '');
    } catch (e) {
      progressText = `unexpected throw: ${String(e?.message || e)}`;
    }
    report(
      'no-newline progress streams non-empty onUpdate text before completion',
      progressUpdates.some((u) => String(u?.content?.[0]?.text ?? '').includes('working')),
      `updates=${progressUpdates.length}`,
    );
    report(
      'carriage-return progress lands as one line in the final result',
      progressText.includes('ALL DONE') && progressText.includes('working'),
      JSON.stringify(progressText),
    );

    process.env.PATH = `${path.join(sbStubRoot, 'killhang')}:${sbSavedPath}`;
    const killHangSignal = new AbortController();
    const killHangUpdates = [];
    const killHangStartedAt = Date.now();
    const killHangRun = tool.execute(
      'kh-1',
      { command: 'slow', container: fakeContainer },
      killHangSignal.signal,
      (u) => killHangUpdates.push(u),
    );
    let killHangReady = false;
    for (let i = 0; i < 160 && !killHangReady; i++) {
      await new Promise((r) => setTimeout(r, 25));
      killHangReady = killHangUpdates.some((u) => String(u?.content?.[0]?.text ?? '').includes('line-1'));
    }
    if (killHangReady) killHangSignal.abort();
    let killHangError = '';
    try {
      await killHangRun;
      killHangError = 'unexpectedly succeeded';
    } catch (e) {
      killHangError = String(e?.message || e);
    }
    const killHangDuration = Date.now() - killHangStartedAt;
    report(
      'hung remote KILL never arms the close beat and the child is reclaimed by the 2s fallback',
      killHangReady && /Command aborted/.test(killHangError) && killHangDuration >= 2300,
      `${killHangDuration}ms ${killHangError.split('\n').pop()}`,
    );
    report(
      'hung remote KILL fallback still settles (under a 5s cap)',
      killHangDuration < 5000,
      `${killHangDuration}ms`,
    );

    process.env.PATH = `${path.join(sbStubRoot, 'fail')}:${sbSavedPath}`;
    let exitShape = '';
    try {
      const r = await tool.execute(
        'ex-1',
        { command: 'boom', container: fakeContainer },
        undefined,
        undefined,
      );
      exitShape = String(r?.content?.[0]?.text ?? '');
    } catch (e) {
      exitShape = `unexpected throw: ${String(e?.message || e)}`;
    }
    report(
      'output carries the box marker first',
      exitShape.startsWith(`[${fakeContainer}]`),
      JSON.stringify(exitShape.slice(0, 30)),
    );
    report(
      'output carries stdout and stderr',
      exitShape.includes('out-line') && exitShape.includes('err-line'),
      JSON.stringify(exitShape),
    );
    report(
      'non-zero exit is appended last',
      exitShape.endsWith('exit 7'),
      JSON.stringify(exitShape.slice(-40)),
    );

    process.env.PATH = `${path.join(sbStubRoot, 'biglines')}:${sbSavedPath}`;
    let bigLinesText = '';
    let bigLinesSpill = '';
    try {
      const r = await tool.execute(
        'tr-1',
        { command: 'flood', container: fakeContainer },
        undefined,
        undefined,
      );
      bigLinesText = String(r?.content?.[0]?.text ?? '');
      bigLinesSpill = (bigLinesText.match(/Full output: (\S+?)\]/) ?? [])[1] ?? '';
    } catch (e) {
      bigLinesText = `unexpected throw: ${String(e?.message || e)}`;
    }
    if (bigLinesSpill) spillFiles.push(bigLinesSpill);
    const bigLinesArr = bigLinesText.split('\n');
    report(
      'flood output truncates to the tail (first line dropped, last kept)',
      bigLinesArr.some((l) => l === 'L2499') && !bigLinesArr.some((l) => l === 'L0000'),
      `lines=${bigLinesArr.length}`,
    );
    let bigLinesFullOk = false;
    try {
      const fullLines = fs
        .readFileSync(bigLinesSpill, 'utf8')
        .split('\n')
        .filter((l) => l !== '');
      bigLinesFullOk =
        fullLines.length === 2500 && fullLines[0] === 'L0000' && fullLines[fullLines.length - 1] === 'L2499';
    } catch {}
    report(
      'flood spill file exists and holds the full output',
      Boolean(bigLinesSpill) && fs.existsSync(bigLinesSpill) && bigLinesFullOk,
      bigLinesSpill || 'no spill path in footer',
    );
    report(
      'flood footer names the tail window and the full total',
      /Showing last \d+ lines \(\d+ bytes\) of 2500 lines \(\d+ bytes\)/.test(bigLinesText),
      (bigLinesText.match(/\[Showing[^\]]*\]/) ?? [''])[0],
    );

    process.env.PATH = `${path.join(sbStubRoot, 'bigbytes')}:${sbSavedPath}`;
    let bigBytesText = '';
    let bigBytesSpill = '';
    try {
      const r = await tool.execute(
        'tr-2',
        { command: 'flood', container: fakeContainer },
        undefined,
        undefined,
      );
      bigBytesText = String(r?.content?.[0]?.text ?? '');
      bigBytesSpill = (bigBytesText.match(/Full output: (\S+?)\]/) ?? [])[1] ?? '';
    } catch (e) {
      bigBytesText = `unexpected throw: ${String(e?.message || e)}`;
    }
    if (bigBytesSpill) spillFiles.push(bigBytesSpill);
    const bigBytesArr = bigBytesText.split('\n');
    report(
      'byte-flood output truncates to the tail (first line dropped, last kept)',
      bigBytesArr.some((l) => l.endsWith('END-60')) && !bigBytesArr.some((l) => l.endsWith('END-01')),
      `lines=${bigBytesArr.length}`,
    );
    let bigBytesFullOk = false;
    try {
      const fullLines = fs
        .readFileSync(bigBytesSpill, 'utf8')
        .split('\n')
        .filter((l) => l !== '');
      bigBytesFullOk =
        fullLines.length === 60 &&
        fullLines[0].endsWith('END-01') &&
        fullLines[fullLines.length - 1].endsWith('END-60');
    } catch {}
    report(
      'byte-flood spill file exists and holds the full output',
      Boolean(bigBytesSpill) && fs.existsSync(bigBytesSpill) && bigBytesFullOk,
      bigBytesSpill || 'no spill path in footer',
    );
    report(
      'byte-flood footer names the tail window and the full total',
      /Showing last \d+ lines \(\d+ bytes\) of 60 lines \(\d+ bytes\)/.test(bigBytesText),
      (bigBytesText.match(/\[Showing[^\]]*\]/) ?? [''])[0],
    );

    process.env.PATH = `${path.join(sbStubRoot, 'hugeline')}:${sbSavedPath}`;
    let hugeLineText = '';
    let hugeLineSpill = '';
    try {
      const r = await tool.execute(
        'tr-3',
        { command: 'flood', container: fakeContainer },
        undefined,
        undefined,
      );
      hugeLineText = String(r?.content?.[0]?.text ?? '');
      hugeLineSpill = (hugeLineText.match(/Full output: (\S+?)\]/) ?? [])[1] ?? '';
    } catch (e) {
      hugeLineText = `unexpected throw: ${String(e?.message || e)}`;
    }
    if (hugeLineSpill) spillFiles.push(hugeLineSpill);
    const hugeBody = hugeLineText.split('\n').slice(1, -1).join('\n');
    report(
      'single oversized line keeps a non-empty tail within the byte cap',
      hugeBody.length > 0 && Buffer.byteLength(hugeBody, 'utf8') <= sandbox.MAX_OUTPUT_BYTES,
      `tailBytes=${Buffer.byteLength(hugeBody, 'utf8')}`,
    );
    report(
      'single oversized line tail is decoded on a UTF-8 boundary (no replacement chars)',
      hugeBody.startsWith('€') && hugeBody.endsWith('α') && !hugeBody.includes('\u{FFFD}'),
      `${hugeBody.length} chars`,
    );
    report(
      'single oversized line spill holds the full 52506-byte line',
      Boolean(hugeLineSpill) &&
        fs.existsSync(hugeLineSpill) &&
        fs.readFileSync(hugeLineSpill).length === 52506 &&
        fs.readFileSync(hugeLineSpill, 'utf8').startsWith('€'),
      hugeLineSpill || 'no spill path in footer',
    );
    report(
      'single oversized line footer names the tail window and the full total',
      /\[Showing last 1 lines \(51198 bytes\) of 1 lines \(52506 bytes\)\./.test(hugeLineText),
      (hugeLineText.match(/\[Showing[^\]]*\]/) ?? [''])[0],
    );

    process.env.PATH = `${path.join(sbStubRoot, 'floodhang')}:${sbSavedPath}`;
    let floodTimeoutError = '';
    let floodSpill = '';
    try {
      await tool.execute(
        'to-3',
        { command: 'flood', container: fakeContainer, timeout: 1 },
        undefined,
        undefined,
      );
      floodTimeoutError = 'unexpectedly succeeded';
    } catch (e) {
      floodTimeoutError = String(e?.message || e);
      floodSpill = (floodTimeoutError.match(/Full output: (\S+?)\]/) ?? [])[1] ?? '';
    }
    if (floodSpill) spillFiles.push(floodSpill);
    report(
      'timeout during a line flood keeps the truncation footer and spill pointer in the error',
      /Command timed out after 1 seconds/.test(floodTimeoutError) &&
        /Showing last \d+ lines \(\d+ bytes\) of 2500 lines/.test(floodTimeoutError) &&
        Boolean(floodSpill) &&
        fs.existsSync(floodSpill),
      floodTimeoutError.split('\n').pop(),
    );
  } finally {
    process.env.PATH = sbSavedPath;
    for (const f of spillFiles) fs.rmSync(f, { force: true });
    fs.rmSync(sbStubRoot, { recursive: true, force: true });
  }

  fs.rmSync(fixtureRoot, { recursive: true, force: true });
  console.log(fail === 0 ? `check:envtools PASSED (${pass} ✓)` : `check:envtools FAILED (${fail} ✗)`);
  process.exitCode = fail === 0 ? 0 : 1;
}

function writeSandboxStub(root, name, execArm, logPath, preArm = []) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const body = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}`,
    'case "$1" in',
    '  inspect)',
    '    sleep 0.3',
    '    echo running',
    '    exit 0',
    '    ;;',
    '  exec)',
    '    case "$*" in',
    ...preArm,
    '      *"bash -lc "*)',
    ...execArm,
    '      *)',
    '        exit 0',
    '        ;;',
    '    esac',
    '    ;;',
    '  *)',
    '    exit 0',
    '    ;;',
    'esac',
  ];
  fs.writeFileSync(path.join(dir, 'docker'), `${body.join('\n')}\n`, { mode: 0o755 });
}

async function zeroSurvivors(container, needle) {
  const { spawn } = require('node:child_process');
  for (let i = 0; i < 20; i++) {
    const out = await new Promise((resolve) => {
      const c = spawn('docker', ['exec', container, 'ps', '-eo', 'stat,args']);
      let s = '';
      c.stdout?.on('data', (d) => {
        s += d;
      });
      c.stderr?.resume();
      c.on('error', () => resolve(''));
      c.on('close', () => resolve(s));
    });
    const live = out.split('\n').filter((l) => l.includes(needle) && !/^\s*Z/.test(l));
    if (out !== '' && live.length === 0) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function writeDockerStub(root, name, reply, logPath) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  let body = '';
  let status = 1;
  if (logPath) body += `printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\n`;
  if (reply !== undefined) {
    fs.writeFileSync(path.join(dir, 'reply.json'), reply);
    body += `cat ${path.join(dir, 'reply.json')}\n`;
    status = 0;
  }
  fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\n${body}exit ${status}\n`, { mode: 0o755 });
}

function pathToFileURL(p) {
  const { pathToFileURL: toURL } = require('node:url');
  return toURL(p).href;
}

main().catch((e) => {
  console.error('check:envtools ERROR', e);
  process.exit(1);
});
