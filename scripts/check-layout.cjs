const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const LAYOUT = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'layout.mjs');
const CLI = path.join(PRODUCT_ROOT, 'bin', 'pi-agent-studio.mjs');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'layout-check-'));
const XDG_KEYS = [
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'PI_STUDIO_APP_DIR',
];

function makeReporter() {
  let failed = false;
  const report = (name, ok, extra = '') => {
    console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) failed = true;
  };
  return { report, isFailed: () => failed };
}

function hashFile(file) {
  return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
}

function hashDir(dir, ignoreFiles = []) {
  if (!fs.existsSync(dir)) return 'absent';
  const lines = [];
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        lines.push(`d ${r}`);
        walk(full, r);
      } else if (!ignoreFiles.includes(name)) {
        lines.push(`f ${r} ${crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(dir, '');
  return crypto.createHash('sha1').update(lines.join('\n')).digest('hex');
}

function probeLayout(env) {
  const code = [
    `import { layoutPaths } from ${JSON.stringify(pathToFileUrl(LAYOUT))};`,
    'const p = layoutPaths();',
    'console.log(JSON.stringify(p));',
  ].join('\n');
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
  if (res.status !== 0) throw new Error(`layout probe failed: ${res.stderr}`);
  return { ...JSON.parse((res.stdout ?? '').trim().split('\n').pop()), stderr: res.stderr ?? '' };
}

function probeProfileEnv(env) {
  const code = [
    `import { setProfileEnv } from ${JSON.stringify(pathToFileUrl(LAYOUT))};`,
    'setProfileEnv();',
    'console.log(JSON.stringify({ agentDir: process.env.PI_CODING_AGENT_DIR, sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR }));',
  ].join('\n');
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
  if (res.status !== 0) throw new Error(`profile-env probe failed: ${res.stderr}`);
  return JSON.parse((res.stdout ?? '').trim().split('\n').pop());
}

function probeEnsureLayout(env) {
  const code = [
    `import { ensureLayout } from ${JSON.stringify(pathToFileUrl(LAYOUT))};`,
    'ensureLayout();',
    'console.log("ok");',
  ].join('\n');
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
  return { status: res.status, stderr: res.stderr ?? '' };
}

function pathToFileUrl(p) {
  const { pathToFileURL: toURL } = require('node:url');
  return toURL(p).href;
}

function runCli(args, homesRoot) {
  const res = spawnSync(process.execPath, [CLI, 'migrate-layout', ...args], {
    encoding: 'utf8',
    cwd: RUN_ROOT,
    env: { ...process.env, ...xdgIsolationEnv(homesRoot), NO_COLOR: '1' },
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function cliProbe(args, homesRoot) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    cwd: RUN_ROOT,
    env: { ...process.env, ...xdgIsolationEnv(homesRoot), NO_COLOR: '1' },
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function parseCounts(stdout) {
  const m = stdout.match(/counts: (\d+) copied, (\d+) skipped \((\d+) entries\)/);
  return m ? { copied: Number(m[1]), skipped: Number(m[2]), total: Number(m[3]) } : null;
}

function copyLines(stdout) {
  return stdout.split('\n').filter((l) => l.startsWith('  COPY'));
}

function sameFile(a, b) {
  return fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
}

function sortedNames(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort().join(',') : null;
}

function buildLegacyBundle(root) {
  fs.mkdirSync(path.join(root, 'config', 'agent', 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config', 'instances'), { recursive: true });
  fs.mkdirSync(path.join(root, 'states', 'sessions', '_subagents', 'run-1', 'child-1'), { recursive: true });
  fs.mkdirSync(path.join(root, 'states', 'forum', 'topics'), { recursive: true });
  fs.mkdirSync(path.join(root, 'states', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'states', 'pids'), { recursive: true });
  fs.mkdirSync(path.join(root, 'cache'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'config', 'settings.json'),
    JSON.stringify({ webPort: 17000, appDir: '/tmp/legacy-app-dir' }),
  );
  fs.writeFileSync(path.join(root, 'config', 'agent', 'settings.json'), JSON.stringify({ theme: 'dark' }));
  fs.writeFileSync(path.join(root, 'config', 'agent', 'auth.json'), '{}');
  fs.writeFileSync(path.join(root, 'config', 'agent', 'prompts', 'review.md'), 'review\n');
  fs.writeFileSync(path.join(root, 'config', 'instances', 'main.json'), JSON.stringify({ id: 'main' }));
  fs.writeFileSync(
    path.join(root, 'states', 'sessions', 'session-a.jsonl'),
    `${JSON.stringify({ role: 'user', text: 'a' })}\n`,
  );
  fs.writeFileSync(
    path.join(root, 'states', 'sessions', '_subagents', 'run-1', 'child-1', 'result.json'),
    JSON.stringify({ mode: 'read' }),
  );
  fs.writeFileSync(
    path.join(root, 'states', 'forum', 'topics', 'demo.jsonl'),
    `${JSON.stringify({ id: 1, title: 'demo' })}\n`,
  );
  fs.writeFileSync(path.join(root, 'states', 'studio-session-states.json'), JSON.stringify({ drafts: {} }));
  fs.writeFileSync(path.join(root, 'states', 'model-tiers.json'), JSON.stringify({ tiers: {} }));
  fs.writeFileSync(path.join(root, 'states', 'studio.db'), Buffer.from([0, 1, 2, 250, 251, 252, 10, 13, 0]));
  fs.writeFileSync(path.join(root, 'states', 'studio.db-wal'), Buffer.from([9, 9, 9]));
  fs.writeFileSync(
    path.join(root, 'states', 'audit.log'),
    `${JSON.stringify({ ts: 'legacy', action: 'stop' })}\n`,
  );
  fs.writeFileSync(path.join(root, 'states', 'logs', 'backend.log'), 'legacy log line\n');
  fs.writeFileSync(
    path.join(root, 'states', 'pids', 'backend.json'),
    JSON.stringify({ pid: 4242, port: 7494 }),
  );
  fs.writeFileSync(path.join(root, 'cache', 'ephemeral.bin'), 'junk');
}

function buildDevStateRoot(devRoot) {
  const stateRoot = path.join(devRoot, '.studio', 'state');
  const main = path.join(stateRoot, 'instances', 'main');
  fs.mkdirSync(main, { recursive: true });
  fs.mkdirSync(path.join(main, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(main, 'pids'), { recursive: true });
  fs.mkdirSync(path.join(devRoot, '.studio', 'config', 'instances'), { recursive: true });
  fs.writeFileSync(path.join(main, 'studio.db'), Buffer.from([7, 7, 7, 0]));
  fs.writeFileSync(path.join(main, 'model-tiers.json'), JSON.stringify({ tiers: { mid: null } }));
  fs.writeFileSync(path.join(main, 'audit.log'), `${JSON.stringify({ ts: 'dev', action: 'note' })}\n`);
  fs.writeFileSync(path.join(main, 'logs', 'backend.log'), 'dev log line\n');
  fs.writeFileSync(path.join(main, 'pids', 'backend.json'), JSON.stringify({ pid: 99 }));
  fs.writeFileSync(
    path.join(devRoot, '.studio', 'config', 'instances', 'main.json'),
    JSON.stringify({ id: 'main', pairRoot: devRoot }),
  );
  fs.writeFileSync(
    path.join(stateRoot, 'audit.log'),
    `${JSON.stringify({ ts: 'ambient', action: 'note' })}\n`,
  );
  return { stateRoot, main };
}

function auditPrefixOk(legacyAudit, targetAudit) {
  return (
    fs.existsSync(legacyAudit) &&
    fs.readFileSync(targetAudit, 'utf8').startsWith(fs.readFileSync(legacyAudit, 'utf8'))
  );
}

function resolverTests({ report }) {
  console.log('resolver defaults + overrides');
  const home = path.join(RUN_ROOT, 'home');
  fs.mkdirSync(home, { recursive: true });
  const defaults = probeLayout({ HOME: home });
  report(
    'defaults: the four homes derive from HOME when no XDG vars are set',
    defaults.configDir === path.join(home, '.config', 'pi-agent-studio') &&
      defaults.dataDir === path.join(home, '.local', 'share', 'pi-agent-studio') &&
      defaults.stateDir === path.join(home, '.local', 'state', 'pi-agent-studio') &&
      defaults.cacheDir === path.join(home, '.cache', 'pi-agent-studio'),
    `configDir=${defaults.configDir}`,
  );
  report(
    'defaults: map keys derive from their homes (agent under config, sessions/journal/session-states/forum under data, audit under state) and the instances registry is gone',
    defaults.agentDir === path.join(defaults.configDir, 'agent') &&
      defaults.instancesDir === undefined &&
      defaults.sessionsDir === path.join(defaults.dataDir, 'sessions') &&
      defaults.dbPath === path.join(defaults.dataDir, 'studio.db') &&
      defaults.spillPath === path.join(defaults.dataDir, 'backend-spill.json') &&
      defaults.sessionStatesPath === path.join(defaults.dataDir, 'studio-session-states.json') &&
      defaults.forumDir === path.join(defaults.dataDir, 'forum') &&
      defaults.auditLogPath === path.join(defaults.stateDir, 'audit.log'),
    `dbPath=${defaults.dbPath}`,
  );
  report(
    'defaults: appDir falls back to ~/.pi-agent-studio/app (the payload dot-dir)',
    defaults.appDir === path.join(home, '.pi-agent-studio', 'app'),
    `appDir=${defaults.appDir}`,
  );

  const cfgBase = path.join(RUN_ROOT, 'xdg-a', 'config');
  const dataBase = path.join(RUN_ROOT, 'xdg-a', 'data');
  const stateBase = path.join(RUN_ROOT, 'xdg-a', 'state');
  const cacheBase = path.join(RUN_ROOT, 'xdg-a', 'cache');
  const overridden = probeLayout({
    HOME: home,
    XDG_CONFIG_HOME: cfgBase,
    XDG_DATA_HOME: dataBase,
    XDG_STATE_HOME: stateBase,
    XDG_CACHE_HOME: cacheBase,
  });
  report(
    'overrides: absolute XDG vars pin all four homes',
    overridden.configDir === path.join(cfgBase, 'pi-agent-studio') &&
      overridden.dataDir === path.join(dataBase, 'pi-agent-studio') &&
      overridden.stateDir === path.join(stateBase, 'pi-agent-studio') &&
      overridden.cacheDir === path.join(cacheBase, 'pi-agent-studio'),
    `configDir=${overridden.configDir}`,
  );

  const relative = probeLayout({
    HOME: home,
    XDG_CONFIG_HOME: 'relative/config',
    XDG_DATA_HOME: './data',
    XDG_STATE_HOME: 'state-rel',
    XDG_CACHE_HOME: '',
  });
  report(
    'relative or empty XDG values are ignored (absolute only, per the spec)',
    relative.configDir === path.join(home, '.config', 'pi-agent-studio') &&
      relative.dataDir === path.join(home, '.local', 'share', 'pi-agent-studio') &&
      relative.stateDir === path.join(home, '.local', 'state', 'pi-agent-studio') &&
      relative.cacheDir === path.join(home, '.cache', 'pi-agent-studio'),
    `configDir=${relative.configDir}`,
  );

  const appEnv = probeLayout({ HOME: home, PI_STUDIO_APP_DIR: '/opt/pas-app' });
  report(
    'appDir: PI_STUDIO_APP_DIR wins over the setting and the default',
    appEnv.appDir === '/opt/pas-app',
    `appDir=${appEnv.appDir}`,
  );

  const settingsBase = path.join(RUN_ROOT, 'xdg-settings');
  fs.mkdirSync(path.join(settingsBase, 'pi-agent-studio'), { recursive: true });
  fs.writeFileSync(
    path.join(settingsBase, 'pi-agent-studio', 'settings.json'),
    JSON.stringify({ appDir: '/from/settings/app' }),
  );
  const appSettings = probeLayout({ HOME: home, XDG_CONFIG_HOME: settingsBase });
  report(
    'appDir: settings.json appDir (absolute) applies when no env var is set',
    appSettings.appDir === '/from/settings/app',
    `appDir=${appSettings.appDir}`,
  );
  fs.writeFileSync(
    path.join(settingsBase, 'pi-agent-studio', 'settings.json'),
    JSON.stringify({ appDir: 'relative/app' }),
  );
  const appSettingsRelative = probeLayout({ HOME: home, XDG_CONFIG_HOME: settingsBase });
  report(
    'appDir: a relative settings.json appDir is ignored (falls back to the payload dot-dir)',
    appSettingsRelative.appDir === path.join(home, '.pi-agent-studio', 'app'),
    `appDir=${appSettingsRelative.appDir}`,
  );

  const profile = probeProfileEnv({
    HOME: home,
    XDG_CONFIG_HOME: cfgBase,
    XDG_DATA_HOME: dataBase,
  });
  report(
    'setProfileEnv derives PI_CODING_AGENT_DIR + PI_CODING_AGENT_SESSION_DIR from the map',
    profile.agentDir === path.join(cfgBase, 'pi-agent-studio', 'agent') &&
      profile.sessionDir === path.join(dataBase, 'pi-agent-studio', 'sessions'),
    `agentDir=${profile.agentDir}`,
  );

  const layoutRoot = path.join(RUN_ROOT, 'ensure');
  const ensure = probeEnsureLayout({
    HOME: home,
    ...xdgIsolationEnv(layoutRoot),
  });
  const ensureDirs = [
    path.join(layoutRoot, 'config', 'pi-agent-studio', 'agent'),
    path.join(layoutRoot, 'data', 'pi-agent-studio', 'sessions'),
    path.join(layoutRoot, 'data', 'pi-agent-studio', 'forum'),
    path.join(layoutRoot, 'state', 'pi-agent-studio'),
    path.join(layoutRoot, 'cache', 'pi-agent-studio'),
  ];
  report(
    'ensureLayout: creates the map dirs under the XDG homes (no instances dir — the registry is dead machinery) and nothing under HOME',
    ensure.status === 0 &&
      ensureDirs.every((d) => fs.existsSync(d) && fs.statSync(d).isDirectory()) &&
      !fs.existsSync(path.join(layoutRoot, 'config', 'pi-agent-studio', 'instances')) &&
      !fs.existsSync(path.join(home, '.config')) &&
      !fs.existsSync(path.join(home, '.local')),
    `dirs=${JSON.stringify(ensureDirs.map((d) => fs.existsSync(d)))} stderr=${ensure.stderr.slice(0, 80)}`,
  );

  const malformedBase = path.join(RUN_ROOT, 'xdg-malformed');
  fs.mkdirSync(path.join(malformedBase, 'pi-agent-studio'), { recursive: true });
  fs.writeFileSync(path.join(malformedBase, 'pi-agent-studio', 'settings.json'), '{not json');
  const malformed = probeLayout({ HOME: home, XDG_CONFIG_HOME: malformedBase });
  report(
    'server path: a malformed settings.json falls back to the default appDir with one stderr warning',
    malformed.appDir === path.join(home, '.pi-agent-studio', 'app') &&
      malformed.stderr.includes('settings.json is malformed'),
    `appDir=${malformed.appDir} stderr=${(malformed.stderr || '').slice(0, 80)}`,
  );
  const malformedCliRoot = path.join(RUN_ROOT, 'cli-malformed');
  fs.mkdirSync(path.join(malformedCliRoot, 'config', 'pi-agent-studio'), { recursive: true });
  fs.writeFileSync(path.join(malformedCliRoot, 'config', 'pi-agent-studio', 'settings.json'), '{not json');
  const malformedCli = cliProbe(['status'], malformedCliRoot);
  report(
    'CLI path: a malformed settings.json refuses loudly (exit 2, stderr names the file)',
    malformedCli.status === 2 && malformedCli.stderr.includes('settings.json is malformed'),
    `status=${malformedCli.status} stderr=${malformedCli.stderr.slice(0, 120)}`,
  );
}

function deadVarTests({ report }) {
  console.log('retired env var');
  const zones = [
    { label: 'src/', dir: path.join(PRODUCT_ROOT, 'src') },
    { label: 'bin/', dir: path.join(PRODUCT_ROOT, 'bin') },
    { label: 'scripts/lib/', dir: path.join(PRODUCT_ROOT, 'scripts', 'lib') },
  ];
  const offenders = [];
  for (const zone of zones) {
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = fs.lstatSync(full);
        if (st.isDirectory()) {
          if (name === 'node_modules' || name === 'dist') continue;
          walk(full);
        } else if (/\.(mjs|cjs|ts|vue)$/.test(name)) {
          if (fs.readFileSync(full, 'utf8').includes('PI_STUDIO_DIR'))
            offenders.push(path.relative(PRODUCT_ROOT, full));
        }
      }
    };
    walk(zone.dir);
  }
  report(
    'PI_STUDIO_DIR is gone from src/, bin/ and scripts/lib/ (the XDG homes are the only seam)',
    offenders.length === 0,
    offenders.slice(0, 6).join(', '),
  );
}

function migrateTests({ report }) {
  console.log('migrate-layout');
  const legacy = path.join(RUN_ROOT, 'legacy-bundle');
  const homes = path.join(RUN_ROOT, 'mig-homes');
  buildLegacyBundle(legacy);
  const legacyHash = hashDir(legacy);

  const consent = runCli(['--source', legacy], homes);
  report(
    'without --yes: prints the manifest and exits 1 asking for consent',
    consent.status === 1 &&
      copyLines(consent.stdout).length > 0 &&
      consent.stdout.includes('re-run with --yes'),
    `status=${consent.status}`,
  );
  report('without --yes writes nothing (target root absent)', !fs.existsSync(homes), '');

  const dry = runCli(['--source', legacy, '--dry-run'], homes);
  report(
    'dry-run exits 0 with the manifest and writes nothing',
    dry.status === 0 && copyLines(dry.stdout).length > 0 && !fs.existsSync(homes),
    `status=${dry.status}`,
  );

  const conflict = runCli(['--source', legacy, '--dry-run', '--yes'], homes);
  report('--dry-run + --yes conflict exits 2', conflict.status === 2, `status=${conflict.status}`);

  const run1 = runCli(['--source', legacy, '--yes'], homes);
  const counts1 = parseCounts(run1.stdout);
  report(
    'execute run exits 0 and reports copies',
    run1.status === 0 && counts1?.copied > 0 && counts1?.total >= counts1?.copied,
    `status=${run1.status} counts=${JSON.stringify(counts1)}`,
  );

  const configHome = path.join(homes, 'config', 'pi-agent-studio');
  const dataHome = path.join(homes, 'data', 'pi-agent-studio');
  const stateHome = path.join(homes, 'state', 'pi-agent-studio');
  const cacheHome = path.join(homes, 'cache', 'pi-agent-studio');
  report(
    'config layer: profile and PAS settings land under the config home byte-identical; the instances registry is skipped as dead machinery',
    sameFile(
      path.join(legacy, 'config', 'agent', 'settings.json'),
      path.join(configHome, 'agent', 'settings.json'),
    ) &&
      sameFile(
        path.join(legacy, 'config', 'agent', 'prompts', 'review.md'),
        path.join(configHome, 'agent', 'prompts', 'review.md'),
      ) &&
      !fs.existsSync(path.join(configHome, 'instances')) &&
      run1.stdout.includes('SKIP  config/instances/main.json') &&
      run1.stdout.includes('dead machinery') &&
      sameFile(path.join(legacy, 'config', 'settings.json'), path.join(configHome, 'settings.json')),
    `agent=${sortedNames(path.join(configHome, 'agent'))}`,
  );
  report(
    'data layer: sessions (incl. _subagents), forum, session states, model tiers and the journal land under the data home',
    sameFile(
      path.join(legacy, 'states', 'sessions', 'session-a.jsonl'),
      path.join(dataHome, 'sessions', 'session-a.jsonl'),
    ) &&
      sameFile(
        path.join(legacy, 'states', 'sessions', '_subagents', 'run-1', 'child-1', 'result.json'),
        path.join(dataHome, 'sessions', '_subagents', 'run-1', 'child-1', 'result.json'),
      ) &&
      sameFile(
        path.join(legacy, 'states', 'forum', 'topics', 'demo.jsonl'),
        path.join(dataHome, 'forum', 'topics', 'demo.jsonl'),
      ) &&
      sameFile(
        path.join(legacy, 'states', 'studio-session-states.json'),
        path.join(dataHome, 'studio-session-states.json'),
      ) &&
      sameFile(path.join(legacy, 'states', 'model-tiers.json'), path.join(dataHome, 'model-tiers.json')) &&
      sameFile(path.join(legacy, 'states', 'studio.db'), path.join(dataHome, 'studio.db')) &&
      sameFile(path.join(legacy, 'states', 'studio.db-wal'), `${path.join(dataHome, 'studio.db')}-wal`),
    `data=${sortedNames(dataHome)}`,
  );
  report(
    'state layer: audit log, logs and pidfiles land under the state home (the migrated audit stays a prefix of the target — invocations append to it)',
    auditPrefixOk(path.join(legacy, 'states', 'audit.log'), path.join(stateHome, 'audit.log')) &&
      sameFile(
        path.join(legacy, 'states', 'logs', 'backend.log'),
        path.join(stateHome, 'logs', 'backend.log'),
      ) &&
      sameFile(
        path.join(legacy, 'states', 'pids', 'backend.json'),
        path.join(stateHome, 'pids', 'backend.json'),
      ),
    `state=${sortedNames(stateHome)}`,
  );
  report(
    'cache layer: ephemera land under the cache home',
    sameFile(path.join(legacy, 'cache', 'ephemeral.bin'), path.join(cacheHome, 'ephemeral.bin')),
    `cache=${sortedNames(cacheHome)}`,
  );

  const markerPath = path.join(legacy, '.migrated-xdg');
  report(
    'marker: .migrated-xdg lands in the legacy root after an execute run',
    fs.existsSync(markerPath) && JSON.parse(fs.readFileSync(markerPath, 'utf8')).copied > 0,
    `exists=${fs.existsSync(markerPath)}`,
  );

  const auditLines = fs
    .readFileSync(path.join(stateHome, 'audit.log'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  report(
    'audit: the run appends a migrate-layout entry to the state home audit log',
    auditLines.some((e) => e.action === 'migrate-layout' && e.source === legacy),
    `entries=${auditLines.map((e) => e.action).join(',')}`,
  );

  report(
    'source tree byte-identical after the execute run (the marker is the only addition)',
    hashDir(legacy, ['.migrated-xdg']) === legacyHash,
    '',
  );

  const homesHash1 = hashDir(homes, ['audit.log']);
  const markerHash1 = hashFile(markerPath);
  const run2 = runCli(['--source', legacy, '--yes'], homes);
  const counts2 = parseCounts(run2.stdout);
  report(
    'idempotence: a second run copies nothing (all SKIP) and changes no target file (the audit log only ever appends)',
    run2.status === 0 && counts2?.copied === 0 && hashDir(homes, ['audit.log']) === homesHash1,
    `status=${run2.status} counts=${JSON.stringify(counts2)}`,
  );
  report('idempotence: the marker is not rewritten', hashFile(markerPath) === markerHash1, '');

  const protectedLegacy = path.join(RUN_ROOT, 'legacy-protected');
  const protectedHomes = path.join(RUN_ROOT, 'mig-protected');
  buildLegacyBundle(protectedLegacy);
  fs.mkdirSync(path.join(protectedHomes, 'data', 'pi-agent-studio'), { recursive: true });
  fs.writeFileSync(
    path.join(protectedHomes, 'data', 'pi-agent-studio', 'studio.db'),
    Buffer.from([1, 1, 1, 1]),
  );
  const protectedRun = runCli(['--source', protectedLegacy, '--yes'], protectedHomes);
  report(
    'journal protection: a pre-existing target journal is never overwritten (skip + warn, planted bytes intact)',
    protectedRun.status === 0 &&
      fs
        .readFileSync(path.join(protectedHomes, 'data', 'pi-agent-studio', 'studio.db'))
        .equals(Buffer.from([1, 1, 1, 1])) &&
      protectedRun.stdout.includes('target journal exists — never overwritten'),
    `status=${protectedRun.status}`,
  );
  report(
    'journal protection: the wal sidecar is not applied onto a foreign journal',
    !fs.existsSync(`${path.join(protectedHomes, 'data', 'pi-agent-studio', 'studio.db')}-wal`),
    '',
  );

  const devRoot = path.join(RUN_ROOT, 'dev-pair');
  const devHomes = path.join(RUN_ROOT, 'mig-dev-homes');
  const { stateRoot } = buildDevStateRoot(devRoot);
  const devRun = runCli(['--source', stateRoot, '--yes'], devHomes);
  report(
    'dev state root: --source <pair>/.studio/state migrates instances/main (journal + stores → data, logs/pids/audit → state) and skips the sibling config/instances registry as dead machinery',
    devRun.status === 0 &&
      sameFile(
        path.join(devRoot, '.studio', 'state', 'instances', 'main', 'studio.db'),
        path.join(devHomes, 'data', 'pi-agent-studio', 'studio.db'),
      ) &&
      sameFile(
        path.join(devRoot, '.studio', 'state', 'instances', 'main', 'model-tiers.json'),
        path.join(devHomes, 'data', 'pi-agent-studio', 'model-tiers.json'),
      ) &&
      sameFile(
        path.join(devRoot, '.studio', 'state', 'instances', 'main', 'logs', 'backend.log'),
        path.join(devHomes, 'state', 'pi-agent-studio', 'logs', 'backend.log'),
      ) &&
      !fs.existsSync(path.join(devHomes, 'config', 'pi-agent-studio', 'instances')) &&
      devRun.stdout.includes('SKIP  instances/main.json') &&
      devRun.stdout.includes('dead machinery') &&
      auditPrefixOk(
        path.join(devRoot, '.studio', 'state', 'audit.log'),
        path.join(devHomes, 'state', 'pi-agent-studio', 'audit.log'),
      ),
    `status=${devRun.status}`,
  );

  const devRoot2 = path.join(RUN_ROOT, 'dev-pair-2');
  const devHomes2 = path.join(RUN_ROOT, 'mig-dev-homes-2');
  buildDevStateRoot(devRoot2);
  const pairRun = runCli(['--source', path.join(devRoot2, '.studio'), '--yes'], devHomes2);
  report(
    'dev pair root: --source <pair>/.studio descends into state/instances/main, lands the same map and skips the registry',
    pairRun.status === 0 &&
      sameFile(
        path.join(devRoot2, '.studio', 'state', 'instances', 'main', 'studio.db'),
        path.join(devHomes2, 'data', 'pi-agent-studio', 'studio.db'),
      ) &&
      !fs.existsSync(path.join(devHomes2, 'config', 'pi-agent-studio', 'instances')) &&
      pairRun.stdout.includes('SKIP  instances/main.json'),
    `status=${pairRun.status}`,
  );

  const missing = runCli(['--source', path.join(RUN_ROOT, 'missing-legacy')], homes);
  report(
    'missing source exits nonzero with a reason',
    missing.status !== 0 && (missing.stderr + missing.stdout).includes('source not found'),
    `status=${missing.status}`,
  );

  const emptyDir = path.join(RUN_ROOT, 'empty-legacy');
  fs.mkdirSync(emptyDir, { recursive: true });
  const emptyRun = runCli(['--source', emptyDir], homes);
  report(
    'a source without a legacy shape exits nonzero naming the expected shapes',
    emptyRun.status !== 0 && (emptyRun.stderr + emptyRun.stdout).includes('no legacy layout found'),
    `status=${emptyRun.status}`,
  );
}

async function main() {
  const { report, isFailed } = makeReporter();
  try {
    for (const key of Object.keys(process.env)) {
      if (XDG_KEYS.includes(key)) delete process.env[key];
    }
    console.log(
      'check:layout — XDG resolver law (defaults, absolute overrides, relative ignored, appDir precedence, malformed settings), profile env derivation, ensureLayout, PI_STUDIO_DIR retirement, migrate-layout idempotence (registry skipped as dead machinery)',
    );
    resolverTests({ report });
    deadVarTests({ report });
    migrateTests({ report });
  } catch (e) {
    console.error('check-layout crashed:', e);
    process.exitCode = 1;
  } finally {
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  }
  if (isFailed() || process.exitCode) process.exitCode = 1;
  process.exit(process.exitCode ?? 0);
}

main();
