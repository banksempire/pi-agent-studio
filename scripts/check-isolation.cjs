const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  assertMemoryHeadroom,
  installStackCleanup,
  spawnStackProc,
  sweepStaleStackProcesses,
  xdgIsolationEnv,
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const SERVER = path.join(PRODUCT_ROOT, 'src', 'pi-studio', 'server', 'index.mjs');
const SDK_BRIDGE = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'sdk-bridge.mjs');
const LAYOUT = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'layout.mjs');
const SKILLS_INJECTION = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'skills-injection.mjs');
const TUI_SPAWN = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'tui-spawn.mjs');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const DEP_SDK = path.join(PRODUCT_ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent');
const PROVIDER_ENV_KEYS_MODULE = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'provider-env-keys.mjs');
const PI_AI_DIST = [
  path.join(DEP_SDK, 'node_modules', '@earendil-works', 'pi-ai', 'dist'),
  path.join(PRODUCT_ROOT, 'node_modules', '@earendil-works', 'pi-ai', 'dist'),
].find((d) => fs.existsSync(d));
const ENV_KEY_LITERAL = /['"]([A-Z][A-Z0-9_]*_(?:API_KEY|TOKEN))['"]/g;
const SCRUB_LINE = '[pi-nest] scrubbed';
const REAL_HOME = os.homedir();
const REAL_PI_DIR = path.join(REAL_HOME, '.pi');
const REAL_STUDIO_DIR = path.join(REAL_HOME, '.pi-agent-studio');
const REAL_XDG_DIRS = [
  path.join(REAL_HOME, '.config', 'pi-agent-studio'),
  path.join(REAL_HOME, '.local', 'share', 'pi-agent-studio'),
  path.join(REAL_HOME, '.local', 'state', 'pi-agent-studio'),
  path.join(REAL_HOME, '.cache', 'pi-agent-studio'),
];
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-check-'));
const ROOT_A = path.join(RUN_ROOT, 'root-a');
const ROOT_B = path.join(RUN_ROOT, 'root-b');
const FIXTURE_HOME = path.join(RUN_ROOT, 'fixture-home');
const PROJECT_CWD = path.join(RUN_ROOT, 'proj');
const CHILD_CWD = path.join(RUN_ROOT, 'child-cwd');
const FAKE_SDK = path.join(RUN_ROOT, 'fake-sdk');
const FRESH_ROOT = path.join(RUN_ROOT, 'fresh-boot-order');
const STACK_STAMP = 'check-isolation:stack';
const LOG_A = '/tmp/isolation-check-stack-a.log';
const LOG_B = '/tmp/isolation-check-stack-b.log';
const FIXTURE_MARKER_PROVIDER = 'stub';
const FIXTURE_MARKER_MODEL = 'stub-pro';
const FIXTURE_MARKER_LEVEL = 'fixture-marker-level';
const PROBE_PROVIDER = 'isolation-fixture';
const PROBE_MODEL = 'probe-model';

const CANARY_EXCLUDED_FILES = new Set([
  path.join(REAL_STUDIO_DIR, 'config', 'agent', 'auth.json'),
  path.join(REAL_STUDIO_DIR, 'config', 'agent', 'models-store.json'),
  path.join(REAL_STUDIO_DIR, 'states', 'studio-session-states.json'),
  path.join(REAL_PI_DIR, 'agent', 'models-store.json'),
  path.join(REAL_HOME, '.config', 'pi-agent-studio', 'agent', 'auth.json'),
  path.join(REAL_HOME, '.config', 'pi-agent-studio', 'agent', 'models-store.json'),
  path.join(REAL_HOME, '.local', 'share', 'pi-agent-studio', 'studio-session-states.json'),
]);
const CANARY_SESSION_TREES = new Set([
  path.join(REAL_PI_DIR, 'agent', 'sessions'),
  path.join(REAL_STUDIO_DIR, 'states', 'sessions'),
  path.join(REAL_HOME, '.local', 'share', 'pi-agent-studio', 'sessions'),
]);

for (const key of Object.keys(process.env)) {
  if (
    key.startsWith('PI_STUDIO_') ||
    key.startsWith('PI_CODING_AGENT_') ||
    key.startsWith('STUB_') ||
    key === 'PI_SDK_DIR' ||
    key === 'PI_REAL_SDK_DIR' ||
    key === 'NEW_CHAT_CWD' ||
    key === 'XDG_CONFIG_HOME' ||
    key === 'XDG_DATA_HOME' ||
    key === 'XDG_STATE_HOME' ||
    key === 'XDG_CACHE_HOME'
  ) {
    delete process.env[key];
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function makeReporter() {
  let failed = false;
  const report = (name, ok, extra = '') => {
    console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) failed = true;
  };
  return { report, isFailed: () => failed };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function canarySnapshot() {
  const files = new Map();
  const walk = (dir, root) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        if (CANARY_SESSION_TREES.has(full)) continue;
        walk(full, root);
      } else if (st.isFile()) {
        if (CANARY_EXCLUDED_FILES.has(full)) continue;
        files.set(rel, md5(fs.readFileSync(full)));
      }
    }
  };
  for (const root of [REAL_PI_DIR, REAL_STUDIO_DIR, ...REAL_XDG_DIRS]) {
    if (fs.existsSync(root)) walk(root, root);
  }
  return files;
}

function canaryDiff(before, after) {
  const diffs = [];
  for (const [rel, hash] of before) {
    if (!after.has(rel)) diffs.push(`removed ${rel}`);
    else if (after.get(rel) !== hash) diffs.push(`changed ${rel}`);
  }
  for (const rel of after.keys()) {
    if (!before.has(rel)) diffs.push(`added ${rel}`);
  }
  return diffs;
}

function fixtureSnapshot(dir) {
  const files = new Map();
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const rel = path.relative(dir, full);
      if (fs.statSync(full).isDirectory()) walk(full);
      else files.set(rel, md5(fs.readFileSync(full)));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return files;
}

function requestJson(port, method, p, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: p, method, headers: { 'content-type': 'application/json' } },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(out) });
          } catch {
            resolve({ status: res.statusCode, json: null, raw: out });
          }
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('timeout')));
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function waitHealth(port, label) {
  for (let i = 0; i < 60; i++) {
    await delay(500);
    try {
      const { status, json } = await requestJson(port, 'GET', '/api/health');
      if (status === 200 && json?.ok === true) return json;
    } catch {}
  }
  throw new Error(`${label} did not come up`);
}

function bootStack(port, studioDir, home, stubState, logPath) {
  const logFd = fs.openSync(logPath, 'w');
  return spawnStackProc(spawn, STACK_STAMP, 'node', [SERVER, '--port', String(port)], {
    cwd: PRODUCT_ROOT,
    env: {
      ...process.env,
      ...xdgIsolationEnv(studioDir),
      PI_SDK_DIR: STUB_SDK,
      STUB_STATE_DIR: stubState,
      HOME: home,
    },
    stdio: ['ignore', logFd, logFd],
  });
}

async function stopStack(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  for (let i = 0; i < 30; i++) {
    await delay(200);
    if (child.exitCode !== null) return;
  }
  try {
    child.kill(9);
  } catch {}
  await delay(300);
}

function writeProbes() {
  fs.writeFileSync(
    path.join(RUN_ROOT, 'bridge-probe.mjs'),
    [
      "import fs from 'node:fs';",
      'const configHome = process.env.XDG_CONFIG_HOME;',
      'const before = fs.existsSync(configHome) ? fs.readdirSync(configHome) : null;',
      `const mod = await import(${JSON.stringify(SDK_BRIDGE)});`,
      'const after = fs.existsSync(configHome) ? fs.readdirSync(configHome) : null;',
      'console.log(JSON.stringify({',
      '  sdkDir: mod.sdkDir,',
      "  agentDir: typeof mod.sdk?.getAgentDir === 'function' ? mod.sdk.getAgentDir() : null,",
      '  sessionEnv: process.env.PI_CODING_AGENT_SESSION_DIR,',
      '  rootBefore: before,',
      '  rootAfter: after,',
      '}));',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(RUN_ROOT, 'scrub-probe.mjs'),
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const envBefore = process.env.ANTHROPIC_API_KEY ?? null;',
      'const awsAccessBefore = process.env.AWS_ACCESS_KEY_ID ?? null;',
      'const awsProfileBefore = process.env.AWS_PROFILE ?? null;',
      `const mod = await import(${JSON.stringify(SDK_BRIDGE)});`,
      'const envAfter = process.env.ANTHROPIC_API_KEY ?? null;',
      'const awsAccessAfter = process.env.AWS_ACCESS_KEY_ID ?? null;',
      'const awsProfileAfter = process.env.AWS_PROFILE ?? null;',
      "const authPath = path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json');",
      'fs.mkdirSync(path.dirname(authPath), { recursive: true });',
      'const scrubbedRt = await mod.sdk.ModelRuntime.create({ authPath });',
      "const scrubbedModels = (await scrubbedRt.getAvailable('anthropic')).length;",
      'const scrubbedCreds = (await scrubbedRt.listCredentials()).map((c) => c.providerId);',
      "fs.writeFileSync(authPath, JSON.stringify({ anthropic: { type: 'api_key', key: 'k-scrubbed-store' } }, null, 2) + '\\n', { mode: 0o600 });",
      'const storeRt = await mod.sdk.ModelRuntime.create({ authPath });',
      "const storeModels = (await storeRt.getAvailable('anthropic')).length;",
      'const storeCreds = (await storeRt.listCredentials()).map((c) => c.providerId);',
      'fs.writeFileSync(process.env.SCRUB_PROBE_OUT, JSON.stringify({ envBefore, envAfter, awsAccessBefore, awsAccessAfter, awsProfileBefore, awsProfileAfter, scrubbedModels, scrubbedCreds, storeModels, storeCreds }));',
      'console.log(JSON.stringify({ envBefore, envAfter, awsAccessBefore, awsAccessAfter, awsProfileBefore, awsProfileAfter, scrubbedModels, storeModels }));',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(RUN_ROOT, 'layout-probe.mjs'),
    [
      `import { layoutPaths } from ${JSON.stringify(LAYOUT)};`,
      'console.log(JSON.stringify({ ...layoutPaths() }));',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(RUN_ROOT, 'skills-probe.mjs'),
    [
      `const { buildSessionResourceLoader } = await import(${JSON.stringify(SKILLS_INJECTION)});`,
      'const loader = await buildSessionResourceLoader(process.env.PROJ_CWD);',
      'const { skills, diagnostics } = loader.getSkills();',
      `const wanted = ['development-pipeline', 'instruction-writing', 'pi-studio-services', 'forum', 'env-management'];`,
      'console.log(JSON.stringify({',
      '  names: skills.map((s) => s.name),',
      '  hits: Object.fromEntries(wanted.map((w) => {',
      '    const s = skills.find((x) => x.name === w);',
      '    return s ? [w, { filePath: s.filePath, scope: s.sourceInfo.scope }] : [w, null];',
      '  })),',
      '  errorDiagnostics: diagnostics',
      "    .filter((d) => String(d.severity ?? '') === 'error')",
      '    .map((d) => d.message ?? String(d)),',
      '}));',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(RUN_ROOT, 'child-loader-probe.mjs'),
    [
      `const { buildSessionResourceLoader, childLoaderOptions } = await import(${JSON.stringify(SKILLS_INJECTION)});`,
      "const contract = (base) => [...base, 'CHILD-CONTRACT-MARKER'];",
      "const optionKeys = Object.keys(childLoaderOptions(null)).sort().join(',');",
      'const loader = await buildSessionResourceLoader(process.env.CHILD_CWD, childLoaderOptions(contract));',
      'const { skills } = loader.getSkills();',
      'console.log(JSON.stringify({',
      '  optionKeys,',
      '  agentsFiles: loader.getAgentsFiles().agentsFiles.map((f) => f.path ?? f),',
      '  noExtensions: loader.noExtensions,',
      '  noPromptTemplates: loader.noPromptTemplates,',
      '  noThemes: loader.noThemes,',
      '  noContextFiles: loader.noContextFiles,',
      '  appendSystemPrompt: loader.getAppendSystemPrompt(),',
      '  overrideIsContract: loader.appendSystemPromptOverride === contract,',
      "  productSkills: ['development-pipeline', 'instruction-writing', 'pi-studio-services', 'forum', 'env-management'].filter(",
      '    (n) => skills.some((s) => s.name === n),',
      '  ),',
      '}));',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(RUN_ROOT, 'gap-probe.mjs'),
    [
      `const { buildSessionResourceLoader } = await import(${JSON.stringify(SKILLS_INJECTION)});`,
      'const loader = await buildSessionResourceLoader(process.env.GAP_CWD);',
      'console.log(JSON.stringify({ loaderNull: loader === null }));',
      '',
    ].join('\n'),
  );
}

function runProbe(file, env) {
  const res = spawnSync(process.execPath, [path.join(RUN_ROOT, file)], {
    encoding: 'utf8',
    timeout: 120000,
    env: { HOME: REAL_HOME, ...env },
  });
  if (res.error) throw new Error(`${file} failed to run: ${res.error}`);
  const line = (res.stdout ?? '').trim().split('\n').filter(Boolean).pop() ?? '';
  let json = null;
  try {
    json = JSON.parse(line);
  } catch {}
  return { json, stdout: res.stdout ?? '', stderr: res.stderr ?? '', status: res.status };
}

function extractDistEnvKeyNames() {
  const names = new Set();
  if (!PI_AI_DIST) return [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith('.js')) {
        for (const m of fs.readFileSync(full, 'utf8').matchAll(ENV_KEY_LITERAL)) names.add(m[1]);
      }
    }
  };
  walk(PI_AI_DIST);
  const engineDist = path.join(DEP_SDK, 'dist');
  for (const ent of fs.readdirSync(engineDist, { withFileTypes: true })) {
    if (ent.name === 'bundle') continue;
    const full = path.join(engineDist, ent.name);
    if (ent.isDirectory()) walk(full);
    else if (ent.isFile() && ent.name.endsWith('.js')) {
      for (const m of fs.readFileSync(full, 'utf8').matchAll(ENV_KEY_LITERAL)) names.add(m[1]);
    }
  }
  return [...names].sort();
}

function buildFixtures() {
  fs.mkdirSync(path.join(FIXTURE_HOME, '.pi', 'agent'), { recursive: true });
  fs.writeFileSync(
    path.join(FIXTURE_HOME, '.pi', 'agent', 'settings.json'),
    JSON.stringify({
      defaultProvider: FIXTURE_MARKER_PROVIDER,
      defaultModel: FIXTURE_MARKER_MODEL,
      defaultThinkingLevel: FIXTURE_MARKER_LEVEL,
    }),
  );
  fs.mkdirSync(path.join(PROJECT_CWD, '.pi', 'skills', 'development-pipeline'), { recursive: true });
  fs.writeFileSync(
    path.join(PROJECT_CWD, '.pi', 'skills', 'development-pipeline', 'SKILL.md'),
    [
      '---',
      'name: development-pipeline',
      'description: project override beats the product copy',
      '---',
      '',
      'Project wins.',
      '',
    ].join('\n'),
  );
  fs.mkdirSync(path.join(FAKE_SDK, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(FAKE_SDK, 'dist', 'index.js'), 'export const FAKE_SDK = true;\n');
  fs.mkdirSync(CHILD_CWD, { recursive: true });
  fs.writeFileSync(
    path.join(CHILD_CWD, 'AGENTS.md'),
    ['Child-loader contract fixture cwd.', 'AGENTS.md must surface through the child loader.', ''].join('\n'),
  );
  fs.mkdirSync(path.join(RUN_ROOT, 'node_modules'), { recursive: true });
  fs.symlinkSync(
    path.join(PRODUCT_ROOT, 'node_modules', 'typebox'),
    path.join(RUN_ROOT, 'node_modules', 'typebox'),
  );
}

async function main() {
  const { report, isFailed } = makeReporter();
  assertMemoryHeadroom({ label: 'check-isolation' });
  sweepStaleStackProcesses(STACK_STAMP);
  const procs = [];
  const browserRef = { current: null };
  installStackCleanup({ procs, stamp: STACK_STAMP, browserRef, label: 'check-isolation' });
  writeProbes();
  buildFixtures();
  const canaryBefore = canarySnapshot();
  console.log(
    'check:isolation — XDG home isolation, layout law, boot ordering, provider env-key scrub law + dist drift, resolution order, TUI contract, no internal-path dependency, product skills, child-loader contract, gap-warning stub gate, inverse-direction fixture',
  );
  console.log(
    'canary scope: every file under real ~/.pi, ~/.pi-agent-studio and the four real XDG pi-agent-studio homes must stay byte-identical,',
    'EXCLUDING exactly the three live transcript trees (~/.pi/agent/sessions, ~/.pi-agent-studio/states/sessions and',
    '~/.local/share/pi-agent-studio/sessions — live agent sessions append parent + _subagents transcripts concurrently; any other',
    "sessions-named path stays in scope and a leak there fails) and the live main instance's churn files (config/agent/auth.json +",
    'models-store.json token/store refreshes in the legacy and XDG config homes, studio-session-states.json web UI writes in the',
    'legacy and XDG data homes, legacy agent/models-store.json refreshes) — those files are written by unrelated concurrent processes',
    'on this machine',
  );

  const { PROVIDER_ENV_KEYS } = await import(pathToFileURL(PROVIDER_ENV_KEYS_MODULE).href);
  const distNames = extractDistEnvKeyNames();
  const unknownEnvKeys = distNames.filter((n) => !PROVIDER_ENV_KEYS.includes(n));
  const staleEnvKeys = PROVIDER_ENV_KEYS.filter((n) => !distNames.includes(n));
  report(
    `env-key law drift: every env-key-shaped string literal in the installed pi-ai dist + the pi-coding-agent engine dist excluding dist/bundle (${distNames.length} names) is listed in PROVIDER_ENV_KEYS (${PROVIDER_ENV_KEYS.length} entries)`,
    unknownEnvKeys.length === 0 && distNames.length > 0,
    !PI_AI_DIST
      ? 'pi-ai dist not found under the pinned dep or product node_modules'
      : unknownEnvKeys.length
        ? `unknown: ${unknownEnvKeys.join(', ')}`
        : `${PI_AI_DIST} + ${DEP_SDK} dist fully covered (bundle excluded — its minified literals false-positive)${staleEnvKeys.length ? ` (informational, list-only names absent from dist: ${staleEnvKeys.join(', ')})` : ''}`,
  );

  const scrub = runProbe('scrub-probe.mjs', {
    ...xdgIsolationEnv(path.join(RUN_ROOT, 'root-scrub')),
    ANTHROPIC_API_KEY: 'k-scrubbed-test',
    AWS_ACCESS_KEY_ID: 'AKIA-scrubbed-test',
    AWS_PROFILE: 'scrubbed-profile',
    SCRUB_PROBE_OUT: path.join(RUN_ROOT, 'scrub-probe-out.json'),
  });
  const scrubOut = fs.existsSync(path.join(RUN_ROOT, 'scrub-probe-out.json'))
    ? JSON.parse(fs.readFileSync(path.join(RUN_ROOT, 'scrub-probe-out.json'), 'utf8'))
    : null;
  const scrubLines = (scrub.stderr ?? '').split('\n').filter((l) => l.includes(SCRUB_LINE));
  report(
    'scrub law: a child booted with ANTHROPIC_API_KEY=k-scrubbed-test imports the sdk-bridge boot chain and the var is gone from process.env after the import',
    scrub.json?.envBefore === 'k-scrubbed-test' && scrub.json?.envAfter === null,
    `out=${JSON.stringify(scrubOut)}`,
  );
  report(
    'scrub law (AWS credential set): AWS_ACCESS_KEY_ID + AWS_PROFILE planted alongside the API key are gone from process.env after the boot import — non-suffix ambient channels are scrubbed as a unit',
    scrub.json?.awsAccessBefore === 'AKIA-scrubbed-test' &&
      scrub.json?.awsAccessAfter === null &&
      scrub.json?.awsProfileBefore === 'scrubbed-profile' &&
      scrub.json?.awsProfileAfter === null,
    `access=${JSON.stringify(scrub.json?.awsAccessAfter ?? null)} profile=${JSON.stringify(scrub.json?.awsProfileAfter ?? null)}`,
  );
  report(
    'scrub law: the boot prints exactly one console.error scrub line naming the count and the removed vars (silent when nothing to scrub)',
    scrubLines.length === 1 &&
      /scrubbed 3 provider env key/.test(scrubLines[0] ?? '') &&
      ['ANTHROPIC_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_PROFILE'].every((n) =>
        (scrubLines[0] ?? '').includes(n),
      ),
    scrubLines[0] ?? '(no scrub line)',
  );

  const cleanBoot = runProbe('bridge-probe.mjs', {
    ...xdgIsolationEnv(path.join(RUN_ROOT, 'r-clean-scrub')),
  });
  const cleanScrubLines = (cleanBoot.stderr ?? '').split('\n').filter((l) => l.includes(SCRUB_LINE));
  report(
    'scrub law silence: a clean-env boot (the probe child env carries only HOME + the XDG isolation vars — zero provider keys) prints NO scrub line',
    cleanBoot.status === 0 && cleanScrubLines.length === 0,
    `lines=${cleanScrubLines.length} stderrBytes=${(cleanBoot.stderr ?? '').length}`,
  );

  report(
    'scrub law: ModelRuntime.create in that scrubbed process reports anthropic NOT available with zero credentials (no auth.json key, env channel deleted at boot)',
    scrubOut?.scrubbedModels === 0 &&
      Array.isArray(scrubOut?.scrubbedCreds) &&
      scrubOut.scrubbedCreds.length === 0,
    `models=${scrubOut?.scrubbedModels} creds=${JSON.stringify(scrubOut?.scrubbedCreds ?? null)}`,
  );
  report(
    'scrub law inverse sanity: a store key written to the temp root auth.json in the same scrubbed env makes anthropic available — the store channel is the only key channel and it works',
    scrubOut?.storeModels > 0 && scrubOut?.storeCreds?.includes('anthropic') === true,
    `models=${scrubOut?.storeModels} creds=${JSON.stringify(scrubOut?.storeCreds ?? null)}`,
  );

  const stubHit = runProbe('bridge-probe.mjs', {
    ...xdgIsolationEnv(path.join(RUN_ROOT, 'r-stub')),
    PI_SDK_DIR: STUB_SDK,
  });
  report(
    'resolution: PI_SDK_DIR=scripts/lib/stub-sdk → sdkDir is the stub',
    stubHit.json?.sdkDir === STUB_SDK,
    `sdkDir=${stubHit.json?.sdkDir}`,
  );

  const depHit = runProbe('bridge-probe.mjs', { ...xdgIsolationEnv(path.join(RUN_ROOT, 'r-dep')) });
  report(
    'resolution: no env → sdkDir is this checkout\u2019s pinned dep node_modules/@earendil-works/pi-coding-agent',
    depHit.json?.sdkDir === DEP_SDK,
    `sdkDir=${depHit.json?.sdkDir}`,
  );

  const fakeHit = runProbe('bridge-probe.mjs', {
    ...xdgIsolationEnv(path.join(RUN_ROOT, 'r-fake')),
    PI_REAL_SDK_DIR: FAKE_SDK,
  });
  report(
    'resolution: PI_REAL_SDK_DIR wins over the dep when both are candidates',
    fakeHit.json?.sdkDir === FAKE_SDK,
    `sdkDir=${fakeHit.json?.sdkDir}`,
  );

  const order = runProbe('bridge-probe.mjs', { ...xdgIsolationEnv(FRESH_ROOT) });
  report(
    'boot ordering: after importing sdk-bridge, sdk.getAgentDir() === <config-home>/pi-agent-studio/agent',
    order.json?.agentDir === path.join(FRESH_ROOT, 'config', 'pi-agent-studio', 'agent'),
    `agentDir=${order.json?.agentDir}`,
  );
  report(
    'boot ordering: profile env set before any SDK consumer runs (PI_CODING_AGENT_SESSION_DIR === <data-home>/pi-agent-studio/sessions)',
    order.json?.sessionEnv === path.join(FRESH_ROOT, 'data', 'pi-agent-studio', 'sessions'),
    `sessionEnv=${order.json?.sessionEnv}`,
  );
  report(
    'boot ordering: the sdk-bridge import alone creates no directories (side-effect-free until ensureLayout)',
    order.json?.rootBefore === null && order.json?.rootAfter === null,
    `before=${JSON.stringify(order.json?.rootBefore)} after=${JSON.stringify(order.json?.rootAfter)}`,
  );

  const poisoned = runProbe('bridge-probe.mjs', {
    ...xdgIsolationEnv(path.join(RUN_ROOT, 'r-poison')),
    PI_CODING_AGENT_DIR: path.join(RUN_ROOT, 'poisoned-sentinel'),
  });
  report(
    'boot ordering: a poisoned ambient PI_CODING_AGENT_DIR is overwritten by setProfileEnv from the XDG map',
    poisoned.json?.agentDir === path.join(RUN_ROOT, 'r-poison', 'config', 'pi-agent-studio', 'agent'),
    `agentDir=${poisoned.json?.agentDir}`,
  );

  const loud = runProbe('bridge-probe.mjs', {
    ...xdgIsolationEnv(path.join(RUN_ROOT, 'r-loud')),
    PI_SDK_DIR: STUB_SDK,
    PI_REAL_SDK_DIR: FAKE_SDK,
  });
  const loudLines = (loud.stderr ?? '').split('\n').filter((l) => l.includes('SDK internal module missing'));
  report(
    'deep import: a fake SDK dir with only dist/index.js → stderr carries no SDK internal module missing line (no internal-path dependency remains)',
    loudLines.length === 0,
    `lines=${loudLines.length}`,
  );

  const quiet = runProbe('bridge-probe.mjs', { ...xdgIsolationEnv(path.join(RUN_ROOT, 'r-quiet')) });
  report(
    'deep import: real dep intact → no SDK internal module missing line',
    !(quiet.stderr ?? '').includes('SDK internal module missing'),
    `stderrBytes=${(quiet.stderr ?? '').length}`,
  );

  const internalPathOffenders = [];
  const scanForInternalPaths = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        scanForInternalPaths(p);
      } else if (ent.name.endsWith('.mjs')) {
        const text = fs.readFileSync(p, 'utf8');
        if (
          /dist\/core/.test(text) ||
          /['"]dist['"]\s*,\s*['"]core['"]/.test(text) ||
          /settings-manager\.js/.test(text) ||
          /FileSettingsStorage/.test(text) ||
          /realSdkDir\s*,\s*['"]dist['"]\s*,\s*['"](?!index\.js['"])/.test(text)
        )
          internalPathOffenders.push(path.relative(PRODUCT_ROOT, p));
      }
    }
  };
  scanForInternalPaths(path.join(PRODUCT_ROOT, 'src'));
  report(
    'no source file imports an SDK internal path',
    internalPathOffenders.length === 0,
    internalPathOffenders.join(', '),
  );

  const skills = runProbe('skills-probe.mjs', {
    ...xdgIsolationEnv(path.join(RUN_ROOT, 'root-skills')),
    PROJ_CWD: PROJECT_CWD,
  });
  const productHits = ['pi-studio-services', 'forum', 'instruction-writing'].every(
    (name) => skills.json?.hits?.[name]?.filePath === path.join(PRODUCT_ROOT, 'skills', name, 'SKILL.md'),
  );
  report(
    'product skills: getSkills() includes the five product skills (development-pipeline, instruction-writing, pi-studio-services, forum, env-management), and pi-studio-services/forum/instruction-writing resolve to the package skills dir',
    Array.isArray(skills.json?.names) &&
      ['development-pipeline', 'instruction-writing', 'pi-studio-services', 'forum', 'env-management'].every(
        (n) => skills.json.names.includes(n),
      ) &&
      productHits,
    `hits=${JSON.stringify(skills.json?.hits ?? null)}`,
  );
  report(
    'product skills: a same-named project .pi/skills skill wins over the product copy (project > product)',
    skills.json?.hits?.['development-pipeline']?.filePath ===
      path.join(PROJECT_CWD, '.pi', 'skills', 'development-pipeline', 'SKILL.md') &&
      skills.json?.hits?.['development-pipeline']?.scope === 'project',
    `development-pipeline=${JSON.stringify(skills.json?.hits?.['development-pipeline'] ?? null)}`,
  );
  report(
    'product skills: no skill-load error diagnostics',
    Array.isArray(skills.json?.errorDiagnostics) && skills.json.errorDiagnostics.length === 0,
    JSON.stringify(skills.json?.errorDiagnostics ?? null),
  );

  const childLoader = runProbe('child-loader-probe.mjs', {
    ...xdgIsolationEnv(path.join(RUN_ROOT, 'root-child-loader')),
    CHILD_CWD,
  });
  const cl = childLoader.json ?? {};
  const childAgentsPath = path.join(CHILD_CWD, 'AGENTS.md');
  const clAgentsFiles = Array.isArray(cl.agentsFiles) ? cl.agentsFiles : [];
  report(
    'child loader: built exactly as childSession does (buildSessionResourceLoader over the shared childLoaderOptions) — getAgentsFiles() includes the cwd AGENTS.md and noContextFiles is false on the real loader',
    clAgentsFiles.includes(childAgentsPath) && cl.noContextFiles === false,
    `agentsFiles=${JSON.stringify(clAgentsFiles)} noContextFiles=${String(cl.noContextFiles)}`,
  );
  report(
    'child loader: the shared builder pins the child option key set exactly (noExtensions/noPromptTemplates/noThemes/appendSystemPromptOverride — any option drift, e.g. a reintroduced noContextFiles, fails here)',
    cl.optionKeys === 'appendSystemPromptOverride,noExtensions,noPromptTemplates,noThemes',
    `optionKeys=${JSON.stringify(cl.optionKeys ?? null)}`,
  );
  report(
    'child loader: the no* flags are set on the real loader (noExtensions/noPromptTemplates/noThemes)',
    cl.noExtensions === true && cl.noPromptTemplates === true && cl.noThemes === true,
    `noExtensions=${String(cl.noExtensions)} noPromptTemplates=${String(cl.noPromptTemplates)} noThemes=${String(cl.noThemes)}`,
  );
  report(
    'child loader: appendSystemPromptOverride survives — getAppendSystemPrompt() carries the contract marker and the stored override is the contract function',
    Array.isArray(cl.appendSystemPrompt) &&
      cl.appendSystemPrompt.includes('CHILD-CONTRACT-MARKER') &&
      cl.overrideIsContract === true,
    `appendSystemPrompt=${JSON.stringify(cl.appendSystemPrompt ?? null)} overrideIsContract=${String(cl.overrideIsContract)}`,
  );
  report(
    'child loader: the product skills are present in the child loader',
    Array.isArray(cl.productSkills) &&
      ['development-pipeline', 'instruction-writing', 'pi-studio-services', 'forum', 'env-management'].every(
        (n) => cl.productSkills.includes(n),
      ),
    `productSkills=${JSON.stringify(cl.productSkills ?? null)}`,
  );

  const gapStub = runProbe('gap-probe.mjs', {
    ...xdgIsolationEnv(path.join(RUN_ROOT, 'root-gap-stub')),
    PI_SDK_DIR: STUB_SDK,
    GAP_CWD: PROJECT_CWD,
  });
  const gapStubLines = (gapStub.stderr ?? '')
    .split('\n')
    .filter((l) => l.includes('SDK resource surface missing'));
  report(
    'gap warning: stub seam active (PI_SDK_DIR set) → buildSessionResourceLoader still returns null but the missing-surface error is silent — surface absence is by design in stub mode (zero gap lines)',
    gapStubLines.length === 0 && gapStub.json?.loaderNull === true,
    `gapLines=${gapStubLines.length} loaderNull=${String(gapStub.json?.loaderNull)}`,
  );

  const gapReal = runProbe('gap-probe.mjs', {
    ...xdgIsolationEnv(path.join(RUN_ROOT, 'root-gap-real')),
    PI_REAL_SDK_DIR: FAKE_SDK,
    GAP_CWD: PROJECT_CWD,
  });
  const gapRealLines = (gapReal.stderr ?? '')
    .split('\n')
    .filter((l) => l.includes('SDK resource surface missing'));
  report(
    'gap warning: fake real SDK lacking the surface with no PI_SDK_DIR → exactly one loud gap line naming the missing surface (the real-dep drift path stays visible)',
    gapRealLines.length === 1 &&
      gapRealLines[0].includes('DefaultResourceLoader') &&
      gapReal.json?.loaderNull === true,
    `gapLines=${gapRealLines.length} first=${gapRealLines[0] ?? ''}`,
  );

  const layoutProbe = runProbe('layout-probe.mjs', { ...xdgIsolationEnv(ROOT_A) });
  report(
    'layout: bare layout.mjs probe derives the four-home map — journal at <data-home>/pi-agent-studio/studio.db, profile at <config-home>/pi-agent-studio/agent, sessions under the data home, audit under the state home (the booted stack below uses this default derivation — the suite passes no per-suite db path)',
    layoutProbe.json?.configDir === path.join(ROOT_A, 'config', 'pi-agent-studio') &&
      layoutProbe.json?.dbPath === path.join(ROOT_A, 'data', 'pi-agent-studio', 'studio.db') &&
      layoutProbe.json?.agentDir === path.join(ROOT_A, 'config', 'pi-agent-studio', 'agent') &&
      layoutProbe.json?.sessionsDir === path.join(ROOT_A, 'data', 'pi-agent-studio', 'sessions') &&
      layoutProbe.json?.stateDir === path.join(ROOT_A, 'state', 'pi-agent-studio') &&
      layoutProbe.json?.auditLogPath === path.join(ROOT_A, 'state', 'pi-agent-studio', 'audit.log') &&
      layoutProbe.json?.cacheDir === path.join(ROOT_A, 'cache', 'pi-agent-studio'),
    `dbPath=${layoutProbe.json?.dbPath}`,
  );

  const tui = await import(TUI_SPAWN);
  const tuiBuilt = tui.buildTuiCommand({
    sdkDir: '/sdk',
    agentDir: path.join('/root', 'agent'),
    sessionsDir: path.join('/root', 'sessions'),
  });
  report(
    'tui command spawns node on the SDK bundle with --agent-dir at the given profile dir',
    tuiBuilt.command === process.execPath &&
      JSON.stringify(tuiBuilt.args) ===
        JSON.stringify([
          path.join('/sdk', 'dist', 'bundle', 'cli.js'),
          '--agent-dir',
          path.join('/root', 'agent'),
        ]),
    JSON.stringify({ command: tuiBuilt.command, args: tuiBuilt.args }),
  );
  report(
    'tui command env carries the profile dirs verbatim',
    tuiBuilt.env.PI_CODING_AGENT_DIR === path.join('/root', 'agent') &&
      tuiBuilt.env.PI_CODING_AGENT_SESSION_DIR === path.join('/root', 'sessions'),
    JSON.stringify({
      agentDir: tuiBuilt.env.PI_CODING_AGENT_DIR,
      sessionDir: tuiBuilt.env.PI_CODING_AGENT_SESSION_DIR,
    }),
  );

  const portA = await freePort();
  const stackA = bootStack(portA, ROOT_A, REAL_HOME, path.join(RUN_ROOT, 'stub-state-a'), LOG_A);
  procs.push(stackA);
  let booted = false;
  try {
    const health = await waitHealth(portA, 'stack A');
    booted = true;
    report(
      'stack A: stub stack boots with the four XDG homes at the temp root (/api/health ok)',
      health?.ok === true,
      '',
    );

    const dirs = {
      agent: path.join(ROOT_A, 'config', 'pi-agent-studio', 'agent'),
      sessions: path.join(ROOT_A, 'data', 'pi-agent-studio', 'sessions'),
      forum: path.join(ROOT_A, 'data', 'pi-agent-studio', 'forum'),
      state: path.join(ROOT_A, 'state', 'pi-agent-studio'),
      cache: path.join(ROOT_A, 'cache', 'pi-agent-studio'),
    };
    report(
      'layout: ensureLayout creates config/agent, data/sessions, data/forum, state home, cache home under the temp roots — and no instances dir (the registry is dead machinery)',
      Object.values(dirs).every((d) => fs.existsSync(d) && fs.statSync(d).isDirectory()) &&
        !fs.existsSync(path.join(ROOT_A, 'config', 'pi-agent-studio', 'instances')),
      JSON.stringify(Object.fromEntries(Object.entries(dirs).map(([k, d]) => [k, fs.existsSync(d)]))),
    );

    const dbPath = path.join(ROOT_A, 'data', 'pi-agent-studio', 'studio.db');
    const dbHeader = fs.existsSync(dbPath) ? fs.readFileSync(dbPath).subarray(0, 16).toString('latin1') : '';
    report(
      'layout: the journal is at data/pi-agent-studio/studio.db by default derivation (no per-suite db path passed) and is a SQLite file',
      dbHeader.startsWith('SQLite format 3'),
      `dbPath=${dbPath} header=${JSON.stringify(dbHeader)}`,
    );

    const list1 = await requestJson(portA, 'GET', '/api/sessions');
    report(
      'stack A: GET /api/sessions lists zero sessions on the fresh root (nothing leaks in from the real home)',
      list1.status === 200 && Array.isArray(list1.json?.sessions) && list1.json.total === 0,
      `status=${list1.status} total=${list1.json?.total}`,
    );

    const chat = await requestJson(portA, 'POST', '/api/new-chat', { cwd: PROJECT_CWD });
    report(
      'stack A: POST /api/new-chat derives the session path under <data-home>/pi-agent-studio/sessions',
      chat.status === 200 &&
        typeof chat.json?.file === 'string' &&
        chat.json.file.startsWith(path.join(ROOT_A, 'data', 'pi-agent-studio', 'sessions')),
      `status=${chat.status} file=${chat.json?.file}`,
    );

    const list2 = await requestJson(portA, 'GET', '/api/sessions');
    report(
      'stack A: one more session list after the new-chat still answers 200',
      list2.status === 200 && Array.isArray(list2.json?.sessions),
      `status=${list2.status}`,
    );

    await stopStack(stackA);

    const canaryAfterBoot = canarySnapshot();
    const bootDiffs = canaryDiff(canaryBefore, canaryAfterBoot);
    report(
      `canary: real ~/.pi + ~/.pi-agent-studio + the XDG homes byte-identical across the stub-stack boot (${canaryBefore.size} files hashed, excluding the live transcript trees and the live main instance's churn files listed in the header)`,
      bootDiffs.length === 0,
      bootDiffs.slice(0, 5).join('; ') || `${canaryBefore.size} files stable`,
    );
  } finally {
    await stopStack(stackA);
  }
  if (!booted) throw new Error(`stack A did not boot (see ${LOG_A})`);

  const loudPort = await freePort();
  const loudRoot = path.join(RUN_ROOT, 'loud-gate-root');
  const loudLog = path.join(RUN_ROOT, 'loud-gate.log');
  const loudFd = fs.openSync(loudLog, 'w');
  const loudBoot = spawnStackProc(spawn, STACK_STAMP, 'node', [SERVER, '--port', String(loudPort)], {
    cwd: PRODUCT_ROOT,
    env: {
      ...process.env,
      ...xdgIsolationEnv(loudRoot),
      PI_REAL_SDK_DIR: FAKE_SDK,
      HOME: REAL_HOME,
    },
    stdio: ['ignore', loudFd, loudFd],
  });
  procs.push(loudBoot);
  let loudExit = null;
  for (let i = 0; i < 150; i++) {
    await delay(100);
    if (loudBoot.exitCode !== null) {
      loudExit = loudBoot.exitCode;
      break;
    }
  }
  const gateLines = fs.existsSync(loudLog)
    ? fs
        .readFileSync(loudLog, 'utf8')
        .split('\n')
        .filter((l) => l.includes('exports no ModelRuntime'))
    : [];
  report(
    'loud gate: a non-stub SDK without ModelRuntime refuses to boot — exit 1 with exactly one gate line (no silent ungated production boot)',
    loudExit === 1 && gateLines.length === 1,
    `exit=${String(loudExit)} lines=${JSON.stringify(gateLines)} log=${loudLog}`,
  );
  await stopStack(loudBoot);

  const fixtureBefore = fixtureSnapshot(FIXTURE_HOME);
  const portB = await freePort();
  const stackB = bootStack(portB, ROOT_B, FIXTURE_HOME, path.join(RUN_ROOT, 'stub-state-b'), LOG_B);
  procs.push(stackB);
  try {
    await waitHealth(portB, 'stack B');

    const models = await requestJson(portB, 'GET', '/api/models');
    const modelsRaw = JSON.stringify(models.json ?? {});
    report(
      'inverse direction: boot under the stub SDK migrates the old-rule default (stub/stub-pro, no level, origin migrated) and never reads the fixture profile settings (no fixture marker level in the models view)',
      models.status === 200 &&
        models.json?.default?.provider === FIXTURE_MARKER_PROVIDER &&
        models.json?.default?.id === 'stub-pro' &&
        models.json?.defaultOrigin === 'migrated' &&
        models.json?.defaultThinkingLevel === null &&
        models.json?.defaultThinkingLevel !== FIXTURE_MARKER_LEVEL &&
        !modelsRaw.includes(FIXTURE_MARKER_LEVEL),
      `status=${models.status} def=${models.json?.default?.id} origin=${models.json?.defaultOrigin} level=${models.json?.defaultThinkingLevel}`,
    );

    const setDefault = await requestJson(portB, 'POST', '/api/models/default', {
      model: `${PROBE_PROVIDER}/${PROBE_MODEL}`,
    });
    report(
      'inverse direction: POST of a model not in the catalog is refused naming it',
      setDefault.status === 400 &&
        typeof setDefault.json?.error === 'string' &&
        setDefault.json.error.includes(`${PROBE_PROVIDER}/${PROBE_MODEL}`),
      `status=${setDefault.status} error=${setDefault.json?.error ?? ''}`,
    );

    const catalogSet = await requestJson(portB, 'POST', '/api/models/default', {
      model: 'stub/stub-mini',
    });
    const writtenSettings = path.join(ROOT_B, 'config', 'pi-agent-studio', 'agent', 'settings.json');
    const written = fs.existsSync(writtenSettings) ? fs.readFileSync(writtenSettings, 'utf8') : null;
    report(
      'inverse direction: a catalog model lands under the XDG config home agent/settings.json (origin user, never the fixture marker level)',
      catalogSet.status === 200 &&
        catalogSet.json?.default?.id === 'stub-mini' &&
        catalogSet.json?.defaultOrigin === 'user' &&
        written?.includes('stub-mini') === true &&
        !written?.includes(FIXTURE_MARKER_LEVEL),
      `status=${catalogSet.status} def=${catalogSet.json?.default?.id} origin=${catalogSet.json?.defaultOrigin} exists=${written !== null} markerLevel=${written?.includes(FIXTURE_MARKER_LEVEL)}`,
    );

    const fixtureAfter = fixtureSnapshot(FIXTURE_HOME);
    const fixtureDiffs = canaryDiff(fixtureBefore, fixtureAfter);
    report(
      'inverse direction: the fixture HOME tree is byte-identical across the stack boot (nothing read into writes, nothing written)',
      fixtureDiffs.length === 0,
      fixtureDiffs.slice(0, 5).join('; ') || `${fixtureBefore.size} files stable`,
    );
  } finally {
    await stopStack(stackB);
  }

  const canaryEnd = canarySnapshot();
  const endDiffs = canaryDiff(canaryBefore, canaryEnd);
  report(
    `canary: real ~/.pi + ~/.pi-agent-studio + the XDG homes byte-identical across the whole suite run (probes, both stack boots, fixture boot included)`,
    endDiffs.length === 0,
    endDiffs.slice(0, 5).join('; ') || `${canaryBefore.size} files stable`,
  );

  try {
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  } catch {}
  return isFailed() ? 1 : 0;
}

(async () => {
  try {
    process.exit(await main());
  } catch (e) {
    console.error('check-isolation crashed:', e);
    process.exit(1);
  }
})();
