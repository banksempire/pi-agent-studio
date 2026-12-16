const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'team-'));
process.env.XDG_CONFIG_HOME = path.join(TMP, 'config');
process.env.XDG_DATA_HOME = path.join(TMP, 'data');
process.env.XDG_STATE_HOME = path.join(TMP, 'state');
process.env.XDG_CACHE_HOME = path.join(TMP, 'cache');
process.env.PI_STUDIO_APP_DIR = path.join(TMP, 'app');

const PRODUCT_ROOT = path.join(__dirname, '..');
const DEFAULT_PATH = path.join(PRODUCT_ROOT, 'team.default.json');

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};

function leakHits(text) {
  const hits = [];
  if (text.includes('/workspace/')) hits.push('/workspace/ path');
  if (text.includes('/home/')) hits.push('/home/ path');
  if (/\bmbp\b/.test(text)) hits.push('machine hostname mbp');
  if (/quant-studio|qs-server|\bQS_/.test(text)) hits.push('quant-studio reference');
  if (/1700\d|1701\d|7494|8494|8495/.test(text)) hits.push('hardcoded port');
  if (/StudioFramework/.test(text)) hits.push('StudioFramework reference');
  return hits;
}

(async () => {
  const { loadTeam, defaultTeamPath } = await import(
    pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'team.mjs')).href
  );
  const { validateSpec } = await import(
    pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'workflow-engine.mjs')).href
  );

  console.log('check:team — team file contract (seed, read-as-is, malformed, default file, leaks)');

  report(
    'defaultTeamPath points at team.default.json',
    defaultTeamPath() === DEFAULT_PATH,
    defaultTeamPath(),
  );
  report('package default exists', fs.existsSync(DEFAULT_PATH), DEFAULT_PATH);
  const defaultRaw = fs.readFileSync(DEFAULT_PATH);
  let defaultParsed = null;
  try {
    defaultParsed = JSON.parse(defaultRaw.toString('utf8'));
  } catch {}
  report(
    'team.default.json is a JSON object with a roles array',
    defaultParsed && typeof defaultParsed === 'object' && Array.isArray(defaultParsed.roles),
  );
  report(
    'team.default.json is free of machine/workspace leaks',
    leakHits(defaultRaw.toString('utf8')).length === 0,
    leakHits(defaultRaw.toString('utf8')).join(', '),
  );

  const team = loadTeam();
  report(
    'loadTeam seeds team.json byte-identical to team.default.json',
    fs.readFileSync(team.path).equals(defaultRaw),
    team.path,
  );
  report(
    'team.path sits under the isolated config home',
    team.path === `${process.env.XDG_CONFIG_HOME}/pi-agent-studio/team.json`,
  );
  report('team.defaultPath matches defaultTeamPath()', team.defaultPath === DEFAULT_PATH);

  const expected = {
    'pdca-checker': 'high',
    'pdca-coder': 'mid',
    'pdca-ep-reviewer': 'high',
    'pdca-explorer': 'mid',
    'debug-explorer': 'mid',
    'debug-runner': 'mid',
    'debug-fixer': 'mid',
    'debug-verifier': 'high',
    'pdca-coordinator': 'high',
  };
  report(
    'seeded team returns the nine product roles with their tiers',
    JSON.stringify([...team.roles.keys()].sort()) === JSON.stringify(Object.keys(expected).sort()) &&
      Object.entries(expected).every(([k, t]) => team.roles.get(k)?.tier === t),
    JSON.stringify([...team.roles.keys()].sort()),
  );
  report(
    'every role carries a non-empty description and prompt',
    [...team.roles.values()].every(
      (r) =>
        r.name.length > 0 &&
        typeof r.description === 'string' &&
        r.description.trim().length > 0 &&
        typeof r.prompt === 'string' &&
        r.prompt.trim().length > 0,
    ),
  );
  const coordinator = team.roles.get('pdca-coordinator');
  report(
    'the pdca-coordinator role exists: tier high, mode write, tools containing workflow',
    !!coordinator &&
      coordinator.tier === 'high' &&
      coordinator.mode === 'write' &&
      Array.isArray(coordinator.tools) &&
      coordinator.tools.includes('workflow'),
    JSON.stringify(coordinator?.tools ?? null),
  );

  report(
    'roles without explicit config default to read mode and empty tools',
    [...team.roles.values()]
      .filter((r) => r.name !== 'pdca-coordinator')
      .every((r) => r.mode === 'read' && Array.isArray(r.tools) && r.tools.length === 0),
  );

  const vRole = validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 'pdca-checker' }] }, team.roles);
  report(
    'validateSpec resolves a seeded role (prompt as roleContract, tier; no roleMode/roleTools fields)',
    vRole.ok &&
      vRole.normalized.nodes[0].roleContract === team.roles.get('pdca-checker').prompt &&
      vRole.normalized.nodes[0].roleTier === 'high' &&
      !('roleMode' in vRole.normalized.nodes[0]) &&
      !('roleTools' in vRole.normalized.nodes[0]),
    vRole.error ?? '',
  );

  const seededBytes = fs.readFileSync(team.path);
  const edited = JSON.parse(seededBytes.toString('utf8'));
  edited.roles = edited.roles.filter((r) => r.name !== 'debug-verifier');
  edited.roles.push({
    name: 'probe-extra',
    description: 'probe',
    prompt: 'PROBE-EXTRA-PROMPT',
    tier: 'low',
    mode: 'write',
    tools: ['read'],
  });
  fs.writeFileSync(team.path, `${JSON.stringify(edited, null, 2)}\n`);
  const editedBytes = fs.readFileSync(team.path);
  const editedTeam = loadTeam();
  report(
    'edited team file is read as-is (not re-seeded)',
    editedTeam.roles.size === 9 &&
      !editedTeam.roles.has('debug-verifier') &&
      editedTeam.roles.has('probe-extra') &&
      editedBytes.equals(fs.readFileSync(team.path)),
    JSON.stringify([...editedTeam.roles.keys()].sort()),
  );
  const vMissing = validateSpec(
    { nodes: [{ id: 'a', prompt: 'x', role: 'debug-verifier' }] },
    editedTeam.roles,
  );
  report(
    'a role removed from the team file fails validateSpec with unknown role',
    !vMissing.ok && vMissing.error.includes("unknown role 'debug-verifier'"),
    vMissing.error ?? 'accepted',
  );
  const vExtra = validateSpec({ nodes: [{ id: 'a', prompt: 'x', role: 'probe-extra' }] }, editedTeam.roles);
  report(
    'an added team role resolves with its contract and tier',
    vExtra.ok &&
      vExtra.normalized.nodes[0].role === 'probe-extra' &&
      vExtra.normalized.nodes[0].roleContract === 'PROBE-EXTRA-PROMPT' &&
      vExtra.normalized.nodes[0].roleTier === 'low',
    vExtra.error ?? '',
  );

  fs.writeFileSync(team.path, seededBytes);
  const writeTeam = (content) => fs.writeFileSync(team.path, content);
  const tryLoad = () => {
    try {
      loadTeam();
      return null;
    } catch (e) {
      return e;
    }
  };
  writeTeam('{not json');
  const badJson = tryLoad();
  writeTeam(JSON.stringify({ roles: null }));
  const badShape = tryLoad();
  writeTeam(
    JSON.stringify({
      roles: [
        { name: 'dup', description: 'd', prompt: 'p', tier: 'high' },
        { name: 'dup', description: 'd', prompt: 'p', tier: 'low' },
      ],
    }),
  );
  const dup = tryLoad();
  writeTeam(JSON.stringify({ roles: [{ name: 'bad-tier', description: 'd', prompt: 'p', tier: 'huge' }] }));
  const badTier = tryLoad();
  writeTeam(JSON.stringify({ roles: [{ name: 'Nope', description: 'd', prompt: 'p', tier: 'low' }] }));
  const badName = tryLoad();
  writeTeam(JSON.stringify({ roles: [{ name: 'no-prompt', description: 'd', tier: 'low' }] }));
  const noPrompt = tryLoad();
  writeTeam(JSON.stringify({ roles: [{ name: 'no-desc', prompt: 'p', tier: 'low' }] }));
  const noDesc = tryLoad();
  writeTeam(
    JSON.stringify({ roles: [{ name: 'bad-mode', description: 'd', prompt: 'p', tier: 'low', mode: 'rw' }] }),
  );
  const badMode = tryLoad();
  writeTeam(
    JSON.stringify({
      roles: [{ name: 'bad-tools', description: 'd', prompt: 'p', tier: 'low', tools: 'read' }],
    }),
  );
  const badTools = tryLoad();
  report(
    'malformed files throw: bad JSON, bad shape, duplicate name, bad tier/name/prompt/description/mode/tools',
    badJson instanceof Error &&
      /team file .* is malformed:/.test(badJson.message) &&
      badShape instanceof Error &&
      badShape.message.includes('must be a JSON object with a "roles" array') &&
      [dup, badTier, badName, noPrompt, noDesc, badMode, badTools].every(
        (e) => e instanceof Error && /team file .* is malformed:/.test(e.message),
      ) &&
      dup.message.includes("duplicate role name 'dup'") &&
      badTier.message.includes('tier must be one of') &&
      badName.message.includes('must match') &&
      noPrompt.message.includes('prompt must be a non-empty string') &&
      noDesc.message.includes('description must be a non-empty string') &&
      badMode.message.includes('mode must be one of') &&
      badTools.message.includes('tools must be an array of tool names'),
    JSON.stringify([badJson?.message, dup?.message, badTier?.message, badName?.message, badMode?.message]),
  );
  report('malformed errors name the team file path', badJson.message.includes(team.path), badJson.message);

  fs.writeFileSync(team.path, seededBytes);
  const restored = loadTeam();
  report(
    'restored team loads again with the nine roles',
    restored.roles.size === 9 && fs.readFileSync(team.path).equals(seededBytes),
    String(restored.roles.size),
  );

  process.exit(failed ? 1 : 0);
})();
