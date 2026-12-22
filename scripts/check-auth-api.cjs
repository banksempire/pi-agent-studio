const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {
  assertMemoryHeadroom,
  installStackCleanup,
  spawnStackProc,
  sweepStaleStackProcesses,
  xdgIsolationEnv,
} = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const SERVER = path.join(PRODUCT_ROOT, 'src', 'pi-studio', 'server', 'index.mjs');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-api-check-'));
const STACK_STAMP = 'check-authapi:stack';
const REAL_LOG = '/tmp/auth-api-check-real.log';
const STUB_LOG = '/tmp/auth-api-check-stub.log';

const ENV_PROVIDER = 'anthropic';
const ENV_VAR = 'ANTHROPIC_API_KEY';
const ENV_KEY = 'k-authapi-env-anthropic';
const TEXT_PROMPT_PROVIDER = 'cloudflare-workers-ai';
const UNKNOWN_PROVIDER = 'no-such-provider';
const FIXTURE_CANDIDATES = ['groq', 'mistral', 'xai', 'deepseek', 'together', 'fireworks', 'cerebras'];
const KEYS = {
  first: 'k-authapi-one',
  second: 'k-authapi-two',
  target: 'k-authapi-store',
  rotation: 'k-authapi-rotation',
  stub: 'k-authapi-stub',
  rejected: 'k-authapi-rejected',
};
const PADDED_KEYS = {
  first: `  ${KEYS.first}\n`,
  second: `\t${KEYS.second}  `,
};

const BACKEND_ENV_ALLOWLIST = ['PATH', 'HOME', 'TMPDIR', 'PI_STUDIO_PORT', 'PI_STUDIO_HOST'];

for (const key of Object.keys(process.env)) {
  if (
    key.startsWith('PI_STUDIO_') ||
    key.startsWith('PI_CODING_AGENT_') ||
    key.startsWith('STUB_') ||
    key === 'PI_SDK_DIR' ||
    key === 'PI_REAL_SDK_DIR' ||
    key === 'NEW_CHAT_CWD'
  ) {
    delete process.env[key];
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const capturedBodies = [];
let failures = 0;
let assertions = 0;

function report(name, ok, extra = '') {
  assertions += 1;
  console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failures += 1;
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

function requestJson(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: p,
        headers: data ? { 'content-type': 'application/json' } : {},
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          capturedBodies.push(raw);
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, json, raw });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(90000, () => req.destroy(new Error('request timeout')));
    if (data) req.write(data);
    req.end();
  });
}

async function waitHealth(port, label) {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await requestJson(port, 'GET', '/api/health');
      if (r.status === 200 && r.json?.ok === true) return r;
    } catch {}
    await delay(250);
  }
  throw new Error(`${label} did not come up`);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  return false;
}

function authJsonOf(studioDir) {
  const p = path.join(studioDir, 'config', 'pi-agent-studio', 'agent', 'auth.json');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : null;
}

function authJsonMode(studioDir) {
  return fs.statSync(path.join(studioDir, 'config', 'pi-agent-studio', 'agent', 'auth.json')).mode & 0o777;
}

function walkFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

const modelKey = (m) => `${m.provider}/${m.id}`;

function bootBackend({ port, studioDir, home, logPath, extraEnv = {} }) {
  const logFd = fs.openSync(logPath, 'w');
  const env = {};
  for (const name of BACKEND_ENV_ALLOWLIST) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  env.HOME = home;
  env.TMPDIR = env.TMPDIR ?? os.tmpdir();
  return spawnStackProc(spawn, STACK_STAMP, 'node', [SERVER, '--port', String(port)], {
    cwd: PRODUCT_ROOT,
    env: { ...env, ...xdgIsolationEnv(studioDir), ...extraEnv },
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

function assertCatalogInvariants(allModels, models, label, { allowEmptyModels = false } = {}) {
  const shaped =
    Array.isArray(models) &&
    Array.isArray(allModels) &&
    [...models, ...allModels].every(
      (m) => typeof m?.id === 'string' && typeof m?.provider === 'string' && typeof m?.hasAuth === 'boolean',
    );
  report(
    `${label}: both models and allModels are arrays and every entry carries {id, provider, hasAuth:boolean}`,
    shaped,
    `models=${models.length} allModels=${allModels.length}`,
  );
  const modelKeys = new Set(models.map(modelKey));
  const allKeys = new Set(allModels.map(modelKey));
  const missing = [...modelKeys].filter((k) => !allKeys.has(k));
  report(
    `${label}: allModels ⊇ models (every available provider/id appears in the universe)`,
    (models.length > 0 || allowEmptyModels) && missing.length === 0,

    `models=${models.length} allModels=${allModels.length} missing=${missing.length}`,
  );
  const filtered = allModels.filter((m) => m.hasAuth);
  const filteredKeys = new Set(filtered.map(modelKey));
  const equivalent =
    filtered.length === models.length &&
    filteredKeys.size === modelKeys.size &&
    [...modelKeys].every((k) => filteredKeys.has(k));
  report(
    `${label}: default-view equivalence — allModels.filter(hasAuth) ≡ models (same count, same provider/id set)`,
    equivalent,
    `filtered=${filtered.length} models=${models.length}`,
  );
}

async function realPhase(procs) {
  const studioDir = path.join(RUN_ROOT, 'studio-root-real');
  const home = path.join(RUN_ROOT, 'home-real');
  fs.mkdirSync(home, { recursive: true });
  const port = await freePort();
  const child = bootBackend({
    port,
    studioDir,
    home,
    logPath: REAL_LOG,
    extraEnv: { [ENV_VAR]: ENV_KEY },
  });
  procs.push(child);
  try {
    await waitHealth(port, 'real-dep backend');
    report(
      'real-dep boot: server up on a free port (pinned SDK, PI_SDK_DIR unset, unique temp XDG homes, explicit allowlist env — PATH/HOME/TMPDIR/PI_STUDIO_PORT/HOST plus only the planted fake env key, so ambient AWS/federation vars cannot reach the process)',
      true,
      `port=${port} pid=${child.pid} root=${studioDir} allowlist=${BACKEND_ENV_ALLOWLIST.join(',')}`,
    );

    const bootScrubLines = fs
      .readFileSync(REAL_LOG, 'utf8')
      .split('\n')
      .filter((l) => l.includes('[pi-nest] scrubbed'));
    report(
      `scrub law: the backend boot log carries exactly one scrub line naming the count and the removed vars including ${ENV_VAR} (the operator sees the law working)`,
      bootScrubLines.length === 1 &&
        /scrubbed \d+ provider env key/.test(bootScrubLines[0] ?? '') &&
        (bootScrubLines[0] ?? '').includes(ENV_VAR),
      bootScrubLines[0] ?? '(no scrub line in log)',
    );

    let r = await requestJson(port, 'GET', '/api/auth');
    const fresh = r.json?.providers ?? [];
    report(
      'GET /api/auth (fresh root): 200 with {id, hasKey} entries, zero store keys on a fresh profile',
      r.status === 200 &&
        fresh.length > 0 &&
        fresh.every((p) => typeof p.id === 'string' && typeof p.hasKey === 'boolean') &&
        fresh.every((p) => p.hasKey === false),
      `status=${r.status} providers=${fresh.length}`,
    );

    r = await requestJson(port, 'GET', '/api/models');
    const baselineModels = r.json?.models ?? [];
    const baselineAll = r.json?.allModels ?? [];
    report(
      `scrub law: with ${ENV_VAR} set in the boot env, models on a fresh root is EMPTY — zero keyed models until a key is POSTed (the env key was deleted at boot; env is not a key channel)`,
      baselineModels.length === 0,
      `models=${baselineModels.length}`,
    );
    report(
      'GET /api/models (fresh root): allModels is the full universe and every entry carries hasAuth:false (nothing is available without a store key)',
      baselineAll.length > 0 && baselineAll.every((m) => m.hasAuth === false),
      `allModels=${baselineAll.length}`,
    );
    report(
      'GET /api/models (fresh root): no default yet — default is null, origin none, and the zero-models warning names the fix',
      r.json?.default === null &&
        r.json?.defaultOrigin === 'none' &&
        r.json?.defaultWarning === 'no model is available — add a provider key in Models',
      JSON.stringify({ def: r.json?.default, origin: r.json?.defaultOrigin, warn: r.json?.defaultWarning }),
    );

    const availableProviders = new Set(baselineModels.map((m) => m.provider));
    const universeCounts = new Map();
    for (const m of baselineAll) universeCounts.set(m.provider, (universeCounts.get(m.provider) ?? 0) + 1);
    const unconfigured = [...universeCounts.entries()]
      .filter(([id]) => !availableProviders.has(id))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const pickable = unconfigured.filter(([id]) => id !== ENV_PROVIDER);
    const target = pickable[0]?.[0];
    const targetCount = pickable[0]?.[1] ?? 0;
    report(
      `GET /api/models: unconfigured providers sit in allModels with hasAuth:false (${target} has the most models among non-${ENV_PROVIDER} providers: ${targetCount})`,
      pickable.length > 0 && !!target && targetCount > 0,
      `unconfiguredProviders=${unconfigured.length} top=${target}#${targetCount}`,
    );
    const fixtureEntry =
      pickable.find(([id]) => FIXTURE_CANDIDATES.includes(id) && id !== target) ??
      pickable.find(([id]) => id !== target);
    const fixture = fixtureEntry?.[0];
    const fixtureCount = fixtureEntry?.[1] ?? 0;
    report(
      `store-mechanics fixture is a real unconfigured provider (${fixture}, ${fixtureCount} models), distinct from the most-models pick ${target} and from the env-scrubbed ${ENV_PROVIDER} (write-through fallback removed)`,
      !!fixture && fixture !== target && fixture !== ENV_PROVIDER,
      `fixture=${fixture} target=${target}`,
    );
    if (!fixture) throw new Error('no real unconfigured provider available for the store-mechanics fixture');
    const unkeyedSample = baselineAll.filter((m) => !availableProviders.has(m.provider));
    report(
      'GET /api/models: unconfigured providers\u2019 models all carry hasAuth:false',
      unkeyedSample.length > 0 && unkeyedSample.every((m) => m.hasAuth === false),
      `unconfiguredModels=${unkeyedSample.length}`,
    );
    const envModels = baselineModels.filter((m) => m.provider === ENV_PROVIDER);
    const envAll = baselineAll.filter((m) => m.provider === ENV_PROVIDER);
    report(
      `scrub law flip: env-keyed ${ENV_PROVIDER} (fake ${ENV_VAR} in the boot env) is NOT usable — no ${ENV_PROVIDER} entries in models and hasAuth:false on every allModels entry (the scrub deleted the env key before any runtime existed)`,
      envModels.length === 0 && envAll.length > 0 && envAll.every((m) => m.hasAuth === false),
      `models/${ENV_PROVIDER}=${envModels.length} allModels/${ENV_PROVIDER}=${envAll.length}`,
    );

    r = await requestJson(port, 'POST', '/api/auth', { provider: fixture, apiKey: PADDED_KEYS.first });
    report(
      `POST /api/auth {${fixture}, padded key} → 200 {ok:true, provider} (real SDK login path)`,
      r.status === 200 && r.json?.ok === true && r.json?.provider === fixture,
      `status=${r.status} body=${r.raw.slice(0, 80)}`,
    );

    let content = authJsonOf(studioDir);
    let expected = { [fixture]: { type: 'api_key', key: KEYS.first } };
    report(
      `auth.json contains exactly {"${fixture}":{"type":"api_key","key":"…"}} — the padded write stored the TRIMMED key`,
      content !== null && deepEqual(JSON.parse(content), expected),
      `exists=${content !== null}`,
    );
    report(
      'auth.json is 2-space JSON',
      content !== null && content === JSON.stringify(JSON.parse(content), null, 2),
    );
    report(
      'auth.json mode is 0600',
      content !== null && authJsonMode(studioDir) === 0o600,
      `mode=${authJsonMode(studioDir).toString(8)}`,
    );

    r = await requestJson(port, 'GET', '/api/models');
    const autoModels = r.json?.models ?? [];
    const autoDefault = r.json?.default;
    report(
      `the first store key auto-picks the default: ${fixture}'s first available model with its lowest thinking level, origin auto, no warning`,
      r.status === 200 &&
        autoModels.length > 0 &&
        autoDefault !== null &&
        `${autoDefault?.provider}/${autoDefault?.id}` === modelKey(autoModels[0]) &&
        autoDefault?.provider === fixture &&
        r.json?.defaultThinkingLevel === autoDefault?.thinkingLevels?.[0] &&
        r.json?.defaultOrigin === 'auto' &&
        r.json?.defaultWarning === null,
      JSON.stringify({
        def: autoDefault ? modelKey(autoDefault) : null,
        first: autoModels[0] ? modelKey(autoModels[0]) : null,
        lvl: r.json?.defaultThinkingLevel,
        origin: r.json?.defaultOrigin,
        warn: r.json?.defaultWarning,
      }),
    );

    r = await requestJson(port, 'GET', '/api/auth');
    const fixtureKeyed = (r.json?.providers ?? []).find((p) => p.id === fixture);
    report(
      `GET /api/auth lists ${fixture} with hasKey:true (store union joins the provider set)`,
      r.status === 200 && fixtureKeyed?.hasKey === true,
      `entry=${JSON.stringify(fixtureKeyed)}`,
    );
    report(
      'GET /api/auth contains zero key bytes anywhere in the response',
      r.status === 200 && !r.raw.includes(KEYS.first),
      `bytes=${r.raw.length}`,
    );

    r = await requestJson(port, 'POST', '/api/auth', { provider: fixture, apiKey: PADDED_KEYS.second });
    content = authJsonOf(studioDir);
    expected = { [fixture]: { type: 'api_key', key: KEYS.second } };
    report(
      're-POST with a different padded key → 200 and auth.json overwritten with the trimmed value (modify semantics, no duplicate entry)',
      r.status === 200 && content !== null && deepEqual(JSON.parse(content), expected),
      `status=${r.status}`,
    );

    r = await requestJson(port, 'DELETE', `/api/auth/${fixture}`);
    content = authJsonOf(studioDir);
    report(
      `DELETE /api/auth/${fixture} → 200 {ok:true} and the entry is removed (auth.json exactly {})`,
      r.status === 200 && r.json?.ok === true && content !== null && deepEqual(JSON.parse(content), {}),
      `status=${r.status} auth.json=${content}`,
    );
    r = await requestJson(port, 'GET', '/api/auth');
    const goneEntry = (r.json?.providers ?? []).find((p) => p.id === fixture);
    report(
      `GET /api/auth after DELETE: ${fixture} no longer keyed (absent from the known ∪ keyed set)`,
      r.status === 200 && goneEntry?.hasKey !== true,
      `entry=${JSON.stringify(goneEntry)}`,
    );

    r = await requestJson(port, 'POST', '/api/auth', {
      provider: TEXT_PROMPT_PROVIDER,
      apiKey: KEYS.rejected,
    });
    report(
      `POST /api/auth {${TEXT_PROMPT_PROVIDER}} (its api_key login asks extra text fields) → 400 with the unsupported-fields message`,
      r.status === 400 &&
        typeof r.json?.error === 'string' &&
        r.json.error.includes(
          `provider ${TEXT_PROMPT_PROVIDER} requires additional login fields the web flow does not support`,
        ) &&
        r.json.error.includes('use pi-agent-studio tui to sign in'),
      `status=${r.status} error=${r.json?.error}`,
    );
    content = authJsonOf(studioDir);
    report(
      `the rejected ${TEXT_PROMPT_PROVIDER} login stores nothing (auth.json still exactly {})`,
      content !== null && deepEqual(JSON.parse(content), {}),
      `auth.json=${content}`,
    );

    r = await requestJson(port, 'POST', '/api/auth', { provider: UNKNOWN_PROVIDER, apiKey: KEYS.rejected });
    report(
      `POST /api/auth {${UNKNOWN_PROVIDER}} → 400 'Unknown provider' (the SDK's loud path, no write-through)`,
      r.status === 400 &&
        typeof r.json?.error === 'string' &&
        r.json.error.startsWith(`Unknown provider: ${UNKNOWN_PROVIDER}`),
      `status=${r.status} error=${r.json?.error}`,
    );
    content = authJsonOf(studioDir);
    report(
      'the unknown-provider POST stores nothing (auth.json still exactly {})',
      content !== null && deepEqual(JSON.parse(content), {}),
      `auth.json=${content}`,
    );

    r = await requestJson(port, 'POST', '/api/auth', { provider: target, apiKey: KEYS.target });
    report(
      `POST /api/auth {${target}} (real catalog provider, real login path) → 200 {ok:true, provider}`,
      r.status === 200 && r.json?.ok === true && r.json?.provider === target,
      `status=${r.status} body=${r.raw.slice(0, 80)}`,
    );
    content = authJsonOf(studioDir);
    expected = { [target]: { type: 'api_key', key: KEYS.target } };
    report(
      `auth.json contains exactly {"${target}":{"type":"api_key","key":"…"}} (2-space JSON preserved on the real login path)`,
      content !== null &&
        deepEqual(JSON.parse(content), expected) &&
        content === JSON.stringify(JSON.parse(content), null, 2) &&
        authJsonMode(studioDir) === 0o600,
      `exists=${content !== null}`,
    );

    r = await requestJson(port, 'GET', '/api/auth');
    const authProvidersAfterKey = r.json?.providers ?? [];
    const targetEntry = authProvidersAfterKey.find((p) => p.id === target);
    const envAfterKey = authProvidersAfterKey.find((p) => p.id === ENV_PROVIDER);
    report(
      `GET /api/auth: store-keyed ${target} hasKey:true while ${ENV_PROVIDER} — whose env key was scrubbed at boot — stays hasKey:false (hasKey is store-only)`,
      r.status === 200 && targetEntry?.hasKey === true && envAfterKey?.hasKey === false,
      `target=${JSON.stringify(targetEntry)} env=${JSON.stringify(envAfterKey)}`,
    );

    r = await requestJson(port, 'GET', '/api/models');
    const keyedModels = r.json?.models ?? [];
    const keyedAll = r.json?.allModels ?? [];
    assertCatalogInvariants(
      keyedAll,
      keyedModels,
      'GET /api/models (store-keyed only — the env key was scrubbed)',
    );
    const keyedTargetInModels = keyedModels.filter((m) => m.provider === target);
    const keyedTargetInAll = keyedAll.filter((m) => m.provider === target);
    report(
      `store-keying ${target} surfaces its models: they appear in models with hasAuth:true and flip hasAuth in allModels`,
      keyedTargetInModels.length > 0 &&
        keyedTargetInAll.length === targetCount &&
        keyedTargetInAll.every((m) => m.hasAuth === true),
      `models/${target}=${keyedTargetInModels.length} allModels/${target}=${keyedTargetInAll.length}`,
    );
    report(
      'keying one provider leaves the universe size unchanged (allModels is the full model set, not the available set)',
      keyedAll.length === baselineAll.length && keyedModels.length > baselineModels.length,
      `allModels=${keyedAll.length} (pre ${baselineAll.length}) models=${keyedModels.length} (pre ${baselineModels.length})`,
    );
    report(
      `in models, store-keyed ${target} entries carry hasAuth:true while ${ENV_PROVIDER} has no entries at all — the scrubbed env key never contributes models (store-keyed-only semantics)`,
      keyedModels.filter((m) => m.provider === target).every((m) => m.hasAuth === true) &&
        keyedModels.every((m) => m.provider !== ENV_PROVIDER),
      `target=${keyedModels.filter((m) => m.provider === target).length} env=${keyedModels.filter((m) => m.provider === ENV_PROVIDER).length}`,
    );
    const storeKeyedIds = new Set(authProvidersAfterKey.filter((p) => p.hasKey === true).map((p) => p.id));
    const hasAuthMismatches = keyedAll.filter((m) => m.hasAuth !== storeKeyedIds.has(m.provider));
    report(
      `Has Key pin: allModels hasAuth equals the store-keyed set exactly — one store key (${target}), ambient none → exactly that provider true, every other entry false`,
      keyedAll.length > 0 &&
        storeKeyedIds.size === 1 &&
        storeKeyedIds.has(target) &&
        hasAuthMismatches.length === 0,
      `storeKeyed=${JSON.stringify([...storeKeyedIds])} mismatches=${hasAuthMismatches.length}`,
    );

    r = await requestJson(port, 'DELETE', `/api/auth/${target}`);
    report(
      `DELETE /api/auth/${target} → 200 {ok:true}`,
      r.status === 200 && r.json?.ok === true,
      `status=${r.status}`,
    );
    r = await requestJson(port, 'GET', '/api/models');
    const hiddenModels = r.json?.models ?? [];
    const hiddenAll = r.json?.allModels ?? [];
    assertCatalogInvariants(
      hiddenAll,
      hiddenModels,
      'GET /api/models (after DELETE-driven reload — models empty by law)',
      {
        allowEmptyModels: true,
      },
    );
    report(
      `the DELETE-driven catalog reload auto-hides ${target}: its models are gone from models (${keyedModels.length} keyed → 0, the fresh-root empty set — nothing keyed remains)`,
      hiddenModels.length === 0 && !hiddenModels.some((m) => m.provider === target),
      `models=${hiddenModels.length} (keyed pre-delete ${keyedModels.length}) targetModels=${hiddenModels.filter((m) => m.provider === target).length}`,
    );
    const hiddenTargetInAll = hiddenAll.filter((m) => m.provider === target);
    report(
      `auto-hidden ${target} stays in the allModels universe with hasAuth:false (the toggle data survives)`,
      hiddenTargetInAll.length === targetCount && hiddenTargetInAll.every((m) => m.hasAuth === false),
      `allModels/${target}=${hiddenTargetInAll.length}`,
    );
    report(
      'with no store keys again, every models entry carries hasAuth:false (models hasAuth semantics unchanged by the reload)',
      hiddenModels.every((m) => m.hasAuth === false),
      `models=${hiddenModels.length}`,
    );
    content = authJsonOf(studioDir);
    report(
      'auth.json back to exactly {} after the store-keyed DELETE',
      content !== null && deepEqual(JSON.parse(content), {}),
      `auth.json=${content}`,
    );

    r = await requestJson(port, 'POST', '/api/auth', { provider: ENV_PROVIDER, apiKey: KEYS.rotation });
    report(
      `POST /api/auth {${ENV_PROVIDER}} (store key into the scrubbed env — rotation with no ambient fallback) → 200`,
      r.status === 200 && r.json?.ok === true,
      `status=${r.status}`,
    );
    r = await requestJson(port, 'GET', '/api/models');
    const rotatedModels = r.json?.models ?? [];
    report(
      `rotation makes ${ENV_PROVIDER} available from the store alone: models goes from the empty fresh-root baseline to ${ENV_PROVIDER}\u2019s full set, every entry hasAuth:true`,
      rotatedModels.length === envAll.length &&
        rotatedModels.length > 0 &&
        rotatedModels.every((m) => m.provider === ENV_PROVIDER && m.hasAuth === true),
      `models=${rotatedModels.length} (fresh-root baseline ${baselineModels.length})`,
    );
    r = await requestJson(port, 'GET', '/api/auth');
    const rotatedEntry = (r.json?.providers ?? []).find((p) => p.id === ENV_PROVIDER);
    report(
      `GET /api/auth: rotated ${ENV_PROVIDER} now hasKey:true (store-keyed)`,
      r.status === 200 && rotatedEntry?.hasKey === true,
      `entry=${JSON.stringify(rotatedEntry)}`,
    );
    r = await requestJson(port, 'DELETE', `/api/auth/${ENV_PROVIDER}`);
    r = await requestJson(port, 'GET', '/api/models');
    const deRotated = r.json?.models ?? [];
    report(
      `scrub law flip: after logout ${ENV_PROVIDER} is unavailable again — no ambient fallback (the env key was scrubbed at boot; the store was the only key channel)`,
      r.status === 200 &&
        deRotated.length === baselineModels.length &&
        !deRotated.some((m) => m.provider === ENV_PROVIDER),
      `models=${deRotated.length} (fresh-root baseline ${baselineModels.length})`,
    );
    r = await requestJson(port, 'GET', '/api/auth');
    const deRotatedEntry = (r.json?.providers ?? []).find((p) => p.id === ENV_PROVIDER);
    report(
      `GET /api/auth: ${ENV_PROVIDER} back to hasKey:false after logout (store entry removed; no ambient env credential exists to fall back to)`,
      r.status === 200 && deRotatedEntry?.hasKey === false,
      `entry=${JSON.stringify(deRotatedEntry)}`,
    );
    content = authJsonOf(studioDir);
    report(
      'auth.json exactly {} after every logout (no key material left on disk)',
      content !== null && deepEqual(JSON.parse(content), {}),
      `auth.json=${content}`,
    );

    const badBodies = [
      { label: 'empty provider', body: { provider: '', apiKey: KEYS.first } },
      { label: 'missing apiKey', body: { provider: 'x' } },
      { label: 'blank apiKey', body: { provider: 'x', apiKey: '   ' } },
      { label: 'empty body', body: {} },
    ];
    let validationsOk = true;
    const statuses = [];
    for (const bad of badBodies) {
      const res = await requestJson(port, 'POST', '/api/auth', bad.body);
      statuses.push(res.status);
      if (res.status !== 400) validationsOk = false;
    }
    const delRes = await requestJson(port, 'DELETE', '/api/auth/');
    report(
      'validation: POST with empty provider / missing apiKey / blank apiKey / empty body → 400, DELETE with empty provider → 400',
      validationsOk && delRes.status === 400,
      `posts=${statuses.join(',')} delete=${delRes.status}`,
    );
    content = authJsonOf(studioDir);
    report(
      'rejected writes never touch auth.json (still exactly {})',
      content !== null && deepEqual(JSON.parse(content), {}),
      `auth.json=${content}`,
    );

    r = await requestJson(port, 'POST', '/api/models/refresh');
    const refreshedModels = r.json?.models ?? [];
    const refreshedAll = r.json?.allModels ?? [];
    report(
      'POST /api/models/refresh → 200 and carries allModels ⊇ models (additive field on every catalog shape)',
      r.status === 200 &&
        Array.isArray(refreshedAll) &&
        refreshedModels.every((m) => refreshedAll.some((a) => modelKey(a) === modelKey(m))),
      `status=${r.status} models=${refreshedModels.length} allModels=${refreshedAll.length}`,
    );
    r = await requestJson(port, 'GET', '/api/models?file=');
    report(
      'GET /api/models?file= (empty file query) carries allModels as well',
      r.status === 200 &&
        Array.isArray(r.json?.allModels) &&
        (r.json?.allModels ?? []).length === refreshedAll.length,
      `allModels=${(r.json?.allModels ?? []).length}`,
    );

    const leaked = capturedBodies.filter((b) => ALL_KEY_STRINGS.some((k) => b.includes(k)));
    report(
      'zero key bytes in any HTTP response body across the whole real-dep phase (every captured response scanned)',
      leaked.length === 0,
      `responses=${capturedBodies.length} leaks=${leaked.length}`,
    );
  } catch (e) {
    report('real-dep phase completed without crashing', false, e?.message ?? String(e));
  } finally {
    await stopStack(child);
  }
}

const ALL_KEY_STRINGS = [ENV_KEY, ...Object.values(KEYS)];

async function stubPhase(procs) {
  const studioDir = path.join(RUN_ROOT, 'studio-root-stub');
  const home = path.join(RUN_ROOT, 'home-stub');
  const stubState = path.join(RUN_ROOT, 'stub-state');
  fs.mkdirSync(home, { recursive: true });
  const port = await freePort();
  const child = bootBackend({
    port,
    studioDir,
    home,
    logPath: STUB_LOG,
    extraEnv: { PI_SDK_DIR: STUB_SDK, STUB_STATE_DIR: stubState },
  });
  procs.push(child);
  try {
    await waitHealth(port, 'stub-SDK backend');
    report(
      'stub-SDK boot: server up with PI_SDK_DIR=scripts/lib/stub-sdk and a unique temp XDG homes',
      true,
      `port=${port} pid=${child.pid} root=${studioDir}`,
    );

    let r = await requestJson(port, 'GET', '/api/auth');
    report(
      'stub GET /api/auth → 503 with the named reason (modelRuntime.listCredentials missing)',
      r.status === 503 &&
        typeof r.json?.error === 'string' &&
        r.json.error.startsWith('SDK auth surface unavailable:') &&
        r.json.error.includes('listCredentials'),
      `status=${r.status} error=${r.json?.error}`,
    );

    r = await requestJson(port, 'POST', '/api/auth', { provider: 'stub-provider', apiKey: KEYS.stub });
    report(
      'stub POST /api/auth → 503 with the named reason (modelRuntime.login missing)',
      r.status === 503 &&
        typeof r.json?.error === 'string' &&
        r.json.error.startsWith('SDK auth surface unavailable:') &&
        r.json.error.includes('login'),
      `status=${r.status} error=${r.json?.error}`,
    );

    r = await requestJson(port, 'DELETE', '/api/auth/stub-provider');
    report(
      'stub DELETE /api/auth/:provider → 503 with the named reason (modelRuntime.logout missing)',
      r.status === 503 &&
        typeof r.json?.error === 'string' &&
        r.json.error.startsWith('SDK auth surface unavailable:') &&
        r.json.error.includes('logout'),
      `status=${r.status} error=${r.json?.error}`,
    );

    r = await requestJson(port, 'POST', '/api/auth', { provider: '' });
    report(
      'stub mode still validates first: POST with missing fields → 400 (not the 503)',
      r.status === 400 && typeof r.json?.error === 'string',
      `status=${r.status}`,
    );

    const stubAuthFiles = walkFiles(studioDir).filter((f) => path.basename(f) === 'auth.json');
    const onDisk = walkFiles(RUN_ROOT).filter((f) => {
      try {
        return fs.readFileSync(f, 'utf-8').includes(KEYS.stub);
      } catch {
        return false;
      }
    });
    const inResponses = capturedBodies.filter((b) => b.includes(KEYS.stub)).length;
    report(
      'stub mode wrote nothing: no auth.json anywhere under the stub studio root, zero stub-key bytes on disk or in responses',
      stubAuthFiles.length === 0 && onDisk.length === 0 && inResponses === 0,
      `authJsonFiles=${stubAuthFiles.length} diskLeaks=${onDisk.length} responseLeaks=${inResponses}`,
    );
  } catch (e) {
    report('stub phase completed without crashing', false, e?.message ?? String(e));
  } finally {
    await stopStack(child);
  }
}

async function main() {
  assertMemoryHeadroom({ label: 'check-authapi' });
  sweepStaleStackProcesses(STACK_STAMP, { label: 'check-authapi' });
  const procs = [];
  const browserRef = { current: null };
  installStackCleanup({ procs, stamp: STACK_STAMP, browserRef, label: 'check-authapi' });
  console.log(
    `check:authapi — temp root ${RUN_ROOT} (env-key law: provider env keys are scrubbed at boot — env-keyed providers are NOT usable, hasKey/hasAuth are store-only)`,
  );
  await realPhase(procs);
  await stubPhase(procs);
  try {
    fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  } catch {}
  const verdict = failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`;
  console.log(`check:authapi: ${verdict} (${assertions} assertions)`);
  return failures === 0 ? 0 : 1;
}

(async () => {
  try {
    process.exit(await main());
  } catch (e) {
    console.error('check-auth-api crashed:', e);
    process.exit(1);
  }
})();
