const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const CLI = path.join(PRODUCT_ROOT, 'bin', 'pi-agent-studio.mjs');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-check-'));
const REAL_PI_DIR = path.join(os.homedir(), '.pi');

const FIXTURE_A = path.join(RUN_ROOT, 'fixture-a');
const ROOT_A = path.join(RUN_ROOT, 'root-a');
const FIXTURE_B = path.join(RUN_ROOT, 'fixture-b');
const ROOT_B = path.join(RUN_ROOT, 'root-b');
const FIXTURE_C = path.join(RUN_ROOT, 'fixture-c');
const ROOT_C = path.join(RUN_ROOT, 'root-c');

const EXPECTED_COPY_ENTRIES = 11;

function makeReporter() {
  let failed = false;
  const report = (name, ok, extra = '') => {
    console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) failed = true;
  };
  return { report, isFailed: () => failed };
}

function hashDir(dir) {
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
      } else if (st.isSymbolicLink()) {
        lines.push(`l ${r} -> ${fs.readlinkSync(full)}`);
      } else {
        lines.push(`f ${r} ${crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(dir, '');
  return crypto.createHash('sha1').update(lines.join('\n')).digest('hex');
}

function buildFixture(dir) {
  fs.mkdirSync(path.join(dir, 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'sessions', '_subagents', 'parent-run', 'child-1'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'forum', 'topics'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ theme: 'dark', legacyJunk: { a: 1, b: [2, 3] }, port: 17000 }),
  );
  fs.writeFileSync(
    path.join(dir, 'models.json'),
    JSON.stringify({ providers: { 'stub/model': { baseUrl: 'https://example.invalid/v1' } } }),
  );
  fs.writeFileSync(path.join(dir, 'trust.json'), JSON.stringify({ allowed: ['example.invalid'] }));
  fs.writeFileSync(path.join(dir, 'auth.json'), '{}');
  fs.writeFileSync(path.join(dir, 'prompts', 'review.md'), 'review prompt body\n');
  fs.writeFileSync(
    path.join(dir, 'sessions', 'session-a.jsonl'),
    `${JSON.stringify({ role: 'user', text: 'a' })}\n`,
  );
  fs.writeFileSync(
    path.join(dir, 'sessions', 'session-b.jsonl'),
    `${JSON.stringify({ role: 'user', text: 'b' })}\n`,
  );
  fs.writeFileSync(
    path.join(dir, 'sessions', '_subagents', 'parent-run', 'child-1', 'result.json'),
    JSON.stringify({ mode: 'read', branch: 'parent-run' }),
  );
  fs.writeFileSync(path.join(dir, 'studio.db'), Buffer.from([0, 1, 2, 250, 251, 252, 10, 13, 0]));
  fs.writeFileSync(path.join(dir, 'studio-session-states.json'), JSON.stringify({ drafts: {} }));
  fs.writeFileSync(
    path.join(dir, 'forum', 'topics', 'demo.jsonl'),
    `${JSON.stringify({ id: 1, title: 'demo topic' })}\n`,
  );
}

function runCli(args, homesRoot) {
  const res = spawnSync(process.execPath, [CLI, 'migrate-from-pi', ...args], {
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

function countsCopiedLines(stdout) {
  return stdout.split('\n').filter((l) => l.startsWith('  COPY')).length;
}

function sameFile(a, b) {
  return fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
}

function sortedNames(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort().join(',') : null;
}

async function main() {
  const { report, isFailed } = makeReporter();
  const canaryBefore = hashDir(REAL_PI_DIR);
  try {
    buildFixture(FIXTURE_A);
    buildFixture(FIXTURE_B);
    buildFixture(FIXTURE_C);
    fs.mkdirSync(ROOT_B, { recursive: true });
    fs.mkdirSync(ROOT_C, { recursive: true });
    const fixtureHashA = hashDir(FIXTURE_A);
    const fixtureHashB = hashDir(FIXTURE_B);
    const fixtureHashC = hashDir(FIXTURE_C);
    const rootBEmpty = hashDir(ROOT_B);
    const rootCEmpty = hashDir(ROOT_C);

    const run1 = runCli(['--source', FIXTURE_A, '--yes'], ROOT_A);
    report('execute run (--yes) exits 0', run1.status === 0, `status=${run1.status} ${run1.stderr}`);
    report(
      'manifest prints one COPY line per fixture entry',
      countsCopiedLines(run1.stdout) === EXPECTED_COPY_ENTRIES,
      `copyLines=${countsCopiedLines(run1.stdout)}`,
    );
    const copiedCounts = parseCounts(run1.stdout);
    report(
      'counts line reports 11 copied / 0 skipped',
      copiedCounts?.copied === EXPECTED_COPY_ENTRIES && copiedCounts?.skipped === 0,
      JSON.stringify(copiedCounts),
    );

    const configHome = path.join(ROOT_A, 'config', 'pi-agent-studio');
    const dataHome = path.join(ROOT_A, 'data', 'pi-agent-studio');
    const agent = path.join(configHome, 'agent');
    const sessions = path.join(dataHome, 'sessions');
    report(
      'profile files land at config/agent byte-identical (settings/models/trust + empty auth {})',
      sameFile(path.join(FIXTURE_A, 'settings.json'), path.join(agent, 'settings.json')) &&
        sameFile(path.join(FIXTURE_A, 'models.json'), path.join(agent, 'models.json')) &&
        sameFile(path.join(FIXTURE_A, 'trust.json'), path.join(agent, 'trust.json')) &&
        fs.readFileSync(path.join(agent, 'auth.json')).toString() === '{}',
      '',
    );
    report(
      'profile dir lands under config/agent (prompts/review.md)',
      sameFile(path.join(FIXTURE_A, 'prompts', 'review.md'), path.join(agent, 'prompts', 'review.md')),
      '',
    );
    report(
      'sessions tree lands at data/sessions incl. preserved _subagents/ subtree',
      sameFile(path.join(FIXTURE_A, 'sessions', 'session-a.jsonl'), path.join(sessions, 'session-a.jsonl')) &&
        sameFile(
          path.join(FIXTURE_A, 'sessions', 'session-b.jsonl'),
          path.join(sessions, 'session-b.jsonl'),
        ) &&
        sameFile(
          path.join(FIXTURE_A, 'sessions', '_subagents', 'parent-run', 'child-1', 'result.json'),
          path.join(sessions, '_subagents', 'parent-run', 'child-1', 'result.json'),
        ),
      '',
    );
    report(
      'journal lands at data/studio.db byte-identical',
      sameFile(path.join(FIXTURE_A, 'studio.db'), path.join(dataHome, 'studio.db')),
      '',
    );
    report(
      'session states land at data/studio-session-states.json',
      sameFile(
        path.join(FIXTURE_A, 'studio-session-states.json'),
        path.join(dataHome, 'studio-session-states.json'),
      ),
      '',
    );
    report(
      'forum store lands at data/forum/',
      sameFile(
        path.join(FIXTURE_A, 'forum', 'topics', 'demo.jsonl'),
        path.join(dataHome, 'forum', 'topics', 'demo.jsonl'),
      ),
      '',
    );
    report(
      'no stray writes outside the XDG homes (migrate creates only the config and data base dirs)',
      sortedNames(ROOT_A) === 'config,data' &&
        sortedNames(configHome) === 'agent' &&
        sortedNames(agent) === 'auth.json,models.json,prompts,settings.json,trust.json' &&
        sortedNames(dataHome) === 'forum,sessions,studio-session-states.json,studio.db',
      `root=${sortedNames(ROOT_A)} agent=${sortedNames(agent)} data=${sortedNames(dataHome)}`,
    );
    report('source tree byte-identical after execute run', hashDir(FIXTURE_A) === fixtureHashA, '');

    const targetHashA1 = hashDir(ROOT_A);
    const run2 = runCli(['--source', FIXTURE_A, '--yes'], ROOT_A);
    const skipCounts = parseCounts(run2.stdout);
    const run2Copies = countsCopiedLines(run2.stdout);
    report(
      'second run exits 0 and skips everything (0 copied, all SKIP)',
      run2.status === 0 &&
        skipCounts?.copied === 0 &&
        skipCounts?.skipped === EXPECTED_COPY_ENTRIES &&
        run2Copies === 0,
      `status=${run2.status} counts=${JSON.stringify(skipCounts)} copyLines=${run2Copies}`,
    );
    report('second run changes nothing (target hash stable)', hashDir(ROOT_A) === targetHashA1, '');
    report('source tree still byte-identical after second run', hashDir(FIXTURE_A) === fixtureHashA, '');

    const dry = runCli(['--source', FIXTURE_B, '--dry-run'], ROOT_B);
    report(
      'dry-run exits 0 and prints the manifest',
      dry.status === 0 && countsCopiedLines(dry.stdout) === EXPECTED_COPY_ENTRIES,
      `status=${dry.status} copyLines=${countsCopiedLines(dry.stdout)}`,
    );
    report('dry-run touches nothing (target hash stable)', hashDir(ROOT_B) === rootBEmpty, '');
    report('dry-run fixture unchanged', hashDir(FIXTURE_B) === fixtureHashB, '');

    const consent = runCli(['--source', FIXTURE_C], ROOT_C);
    report(
      'without --yes exits 1, prints the manifest and asks for explicit consent',
      consent.status === 1 &&
        countsCopiedLines(consent.stdout) === EXPECTED_COPY_ENTRIES &&
        consent.stdout.includes('re-run with --yes'),
      `status=${consent.status}`,
    );
    report('without --yes writes nothing (target hash stable)', hashDir(ROOT_C) === rootCEmpty, '');
    report('no-consent fixture unchanged', hashDir(FIXTURE_C) === fixtureHashC, '');

    const conflict = runCli(['--source', FIXTURE_A, '--dry-run', '--yes'], ROOT_A);
    report('--dry-run + --yes conflict exits 2', conflict.status === 2, `status=${conflict.status}`);
    report('conflict attempt leaves target untouched', hashDir(ROOT_A) === targetHashA1, '');

    const missing = runCli(['--source', path.join(RUN_ROOT, 'missing-source')], ROOT_A);
    report(
      'missing source exits nonzero with a reason',
      missing.status !== 0 && (missing.stderr + missing.stdout).includes('source not found'),
      `status=${missing.status}`,
    );

    report('canary: real ~/.pi untouched (hash stable)', hashDir(REAL_PI_DIR) === canaryBefore, '');
  } catch (e) {
    console.error('check-migrate crashed:', e);
    process.exitCode = 1;
  } finally {
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  }
  if (isFailed() || process.exitCode) process.exitCode = 1;
  process.exit(process.exitCode ?? 0);
}

main();
