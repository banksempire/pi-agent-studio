import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { productSkillsDir } from './skills-injection.mjs';

export const MAX_SPEC_BYTES = 64 * 1024;
export const RESERVED_ROLE = 'custom';
export const MAX_NODES = 32;
export const MAX_FANOUT = 16;
export const MAX_TASKS = 16;
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const TIERS = ['high', 'mid', 'low'];
const FAILURE_MODES = ['isolate', 'abort-all'];

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const REF_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;

export function normalizeTimeoutSec(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return NaN;
}

function roleEntryProblem(entry) {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
    return 'entry must be a JSON object';
  if (!TIERS.includes(entry.tier)) return `tier must be one of ${TIERS.join('|')}`;
  if (typeof entry.contract !== 'string' || !entry.contract.trim())
    return 'contract must be a non-empty string';
  return null;
}

function readRoleFile(file, registry) {
  if (!existsSync(file)) return;
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`[workflow-roles] skipping ${file}: malformed JSON (${String(e?.message ?? e)})`);
    return;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    console.error(`[workflow-roles] skipping ${file}: must be a JSON object with a "roles" map`);
    return;
  }
  const entries = parsed.roles;
  if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) {
    console.error(`[workflow-roles] skipping ${file}: "roles" must be a JSON object`);
    return;
  }
  const skill = path.basename(path.dirname(file));
  for (const [key, entry] of Object.entries(entries)) {
    const name = `${skill}-${key}`;
    if (registry.has(name)) {
      console.error(`[workflow-roles] duplicate role '${name}' in ${file} ignored (first scan wins)`);
      continue;
    }
    const problem = roleEntryProblem(entry);
    if (problem) {
      console.error(`[workflow-roles] skipping role '${name}' in ${file}: ${problem}`);
      continue;
    }
    registry.set(name, { skill, key, tier: entry.tier, contract: entry.contract });
  }
}

export function loadRoleRegistry({ cwd, agentDir } = {}) {
  const registry = new Map();
  const walk = [];
  let dir = path.resolve(typeof cwd === 'string' && cwd ? cwd : process.cwd());
  walk.push(dir);
  while (path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
    walk.push(dir);
  }
  const skillsDirs = [];
  if (typeof agentDir === 'string' && agentDir) skillsDirs.push(path.join(agentDir, 'skills'));
  for (const base of walk) {
    skillsDirs.push(path.join(base, '.pi', 'skills'), path.join(base, '.agents', 'skills'));
  }
  skillsDirs.push(productSkillsDir());
  for (const skillsDir of skillsDirs) {
    let names = [];
    try {
      names = readdirSync(skillsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    } catch {
      continue;
    }
    for (const name of names) readRoleFile(path.join(skillsDir, name, 'roles.json'), registry);
  }
  return registry;
}

export function validateSpec(spec, roleRegistry = new Map()) {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
    return { ok: false, error: 'spec must be a JSON object' };
  }
  if (spec.nodes === undefined || !Array.isArray(spec.nodes) || spec.nodes.length === 0) {
    return { ok: false, error: 'spec.nodes must be a non-empty array' };
  }
  if (spec.nodes.length > MAX_NODES) {
    return { ok: false, error: `too many nodes (${spec.nodes.length}); max ${MAX_NODES}` };
  }
  const name = typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim().slice(0, 80) : 'workflow';
  if (spec.defaults !== undefined) {
    return {
      ok: false,
      error:
        'spec.defaults is not supported: set the model or tier per node, or spec.model+spec.thinking / spec.tier as workflow defaults',
    };
  }
  if (spec.tier !== undefined && (typeof spec.tier !== 'string' || !TIERS.includes(spec.tier))) {
    return { ok: false, error: `spec.tier must be one of ${TIERS.join('|')}` };
  }
  const specModel = typeof spec.model === 'string' && spec.model.trim() ? spec.model : null;
  if (specModel !== null && !specModel.includes('/')) {
    return {
      ok: false,
      error: `spec.model must be provider-qualified 'provider/model' (bare '${specModel}' is ambiguous across providers)`,
    };
  }
  if (specModel !== null && spec.thinking === undefined) {
    return { ok: false, error: 'spec.thinking is required when spec.model is set' };
  }
  if (spec.thinking !== undefined && specModel === null) {
    return { ok: false, error: 'spec.thinking requires spec.model' };
  }
  if (specModel !== null && spec.tier !== undefined) {
    return { ok: false, error: 'set either spec.model or spec.tier, not both' };
  }
  if (spec.thinking !== undefined && !THINKING_LEVELS.includes(spec.thinking)) {
    return { ok: false, error: `spec.thinking must be one of ${THINKING_LEVELS.join('|')}` };
  }
  if (spec.thread !== undefined) {
    return {
      ok: false,
      error:
        "spec.thread is no longer supported - the workflow tool no longer records forum run threads; children's reports land as report files (absolute paths in the result)",
    };
  }
  if (
    spec.failure !== undefined &&
    (typeof spec.failure !== 'string' || !FAILURE_MODES.includes(spec.failure))
  ) {
    return { ok: false, error: `spec.failure must be one of ${FAILURE_MODES.join('|')}` };
  }
  const byId = new Map();
  for (const raw of spec.nodes) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { ok: false, error: 'each node must be a JSON object' };
    }
    if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) {
      return { ok: false, error: `invalid node id ${JSON.stringify(raw?.id)} (must match ${ID_RE.source})` };
    }
    if (byId.has(raw.id)) return { ok: false, error: `duplicate node id '${raw.id}'` };
    if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
      return { ok: false, error: `node '${raw.id}' needs a non-empty prompt` };
    }
    if (raw.tier !== undefined && (typeof raw.tier !== 'string' || !TIERS.includes(raw.tier))) {
      return { ok: false, error: `node '${raw.id}': tier must be one of ${TIERS.join('|')}` };
    }
    if (raw.tier !== undefined && (raw.model !== undefined || raw.thinking !== undefined)) {
      return {
        ok: false,
        error: `node '${raw.id}': set either tier or model/thinking, not both (tier supplies the configured level)`,
      };
    }
    const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model : null;
    if (model !== null && !model.includes('/')) {
      return {
        ok: false,
        error: `node '${raw.id}': model override must be provider-qualified 'provider/model' (bare '${model}' is ambiguous across providers)`,
      };
    }
    if (model !== null && raw.thinking === undefined) {
      return {
        ok: false,
        error: `node '${raw.id}': thinking is required when overriding the model`,
      };
    }
    const thinking = raw.thinking === undefined ? null : raw.thinking;
    if (thinking !== null && !THINKING_LEVELS.includes(thinking)) {
      return {
        ok: false,
        error: `node '${raw.id}': thinking must be one of ${THINKING_LEVELS.join('|')}`,
      };
    }
    const roleRaw = raw.role;
    if (roleRaw !== undefined && roleRaw !== null && typeof roleRaw !== 'string') {
      return {
        ok: false,
        error: `node '${raw.id}': role must be a string (a registered '<skill>-<key>' name or '${RESERVED_ROLE}')`,
      };
    }
    const role = typeof roleRaw === 'string' && roleRaw.trim() ? roleRaw.trim() : null;
    let roleContract = null;
    let roleTier = null;
    if (role !== null && role !== RESERVED_ROLE) {
      const entry = roleRegistry.get(role);
      if (!entry) {
        const names = [...roleRegistry.keys()].sort();
        const namesLabel = names.length > 0 ? names.join(', ') : 'none';
        return {
          ok: false,
          error: `node '${raw.id}': unknown role '${role}' (registered roles: ${namesLabel}; '${RESERVED_ROLE}' runs with no contract)`,
        };
      }
      roleContract = entry.contract;
      roleTier = entry.tier;
    }
    const effectiveModel = model ?? specModel;
    const effectiveTier = raw.tier ?? spec.tier ?? roleTier;
    if (effectiveModel === null && effectiveTier === null) {
      return {
        ok: false,
        error: `node '${raw.id}': must set a model (plus thinking), a tier, or a registered role - the session model is no longer an implicit fallback (set node model/tier, or spec.model+spec.thinking / spec.tier as workflow defaults)`,
      };
    }
    const timeout = normalizeTimeoutSec(raw.timeout);
    if (Number.isNaN(timeout)) {
      return {
        ok: false,
        error: `node '${raw.id}': timeout must be a positive number of seconds`,
      };
    }
    if (raw.onFailure !== undefined && raw.onFailure !== 'fail' && raw.onFailure !== 'continue') {
      return { ok: false, error: `node '${raw.id}': onFailure must be 'fail' or 'continue'` };
    }
    if (raw.mode !== undefined && raw.mode !== 'read' && raw.mode !== 'write') {
      return { ok: false, error: `node '${raw.id}': mode must be 'read' or 'write'` };
    }
    if (raw.branch !== undefined && (typeof raw.branch !== 'string' || !raw.branch.trim())) {
      return { ok: false, error: `node '${raw.id}': branch must be a non-empty string` };
    }
    const needs = raw.needs ?? [];
    if (!Array.isArray(needs) || needs.some((n) => typeof n !== 'string')) {
      return { ok: false, error: `node '${raw.id}': needs must be an array of node ids` };
    }
    if (new Set(needs).size !== needs.length) {
      return { ok: false, error: `node '${raw.id}': duplicate entries in needs` };
    }
    if (needs.includes(raw.id)) {
      return { ok: false, error: `node '${raw.id}' cannot need itself` };
    }
    const forEach = raw.forEach ?? null;
    if (forEach !== null && (typeof forEach !== 'string' || !ID_RE.test(forEach))) {
      return { ok: false, error: `node '${raw.id}': forEach must be a node id` };
    }
    if (forEach === raw.id) {
      return { ok: false, error: `node '${raw.id}' cannot forEach itself` };
    }
    byId.set(raw.id, {
      raw,
      needs,
      forEach,
      model,
      thinking,
      tier: raw.tier ?? null,
      role,
      roleContract,
      roleTier,
      timeout,
    });
  }
  for (const [id, { needs, forEach }] of byId) {
    for (const need of needs) {
      if (!byId.has(need)) return { ok: false, error: `node '${id}' needs unknown node '${need}'` };
    }
    if (forEach && !byId.has(forEach)) {
      return { ok: false, error: `node '${id}': forEach references unknown node '${forEach}'` };
    }
  }
  for (const [id, { raw, needs, forEach }] of byId) {
    for (const ref of refsOf(raw.prompt)) {
      if (ref === 'item') {
        if (!forEach) return { ok: false, error: `node '${id}': {{item}} used without forEach` };
        continue;
      }
      if (!byId.has(ref)) {
        return { ok: false, error: `node '${id}': prompt references unknown node '{{${ref}}}'` };
      }
      if (!needs.includes(ref)) {
        return { ok: false, error: `node '${id}': references '{{${ref}}}' but does not list it in needs` };
      }
    }
    if (forEach && !needs.includes(forEach)) {
      return { ok: false, error: `node '${id}': forEach '${forEach}' must also be listed in needs` };
    }
  }
  let waves;
  try {
    waves = planWaves(byId);
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
  if (spec.output !== undefined && (typeof spec.output !== 'string' || !byId.has(spec.output))) {
    return { ok: false, error: `output must be a node id (unknown '${spec.output}')` };
  }
  const output = spec.output ?? waves[waves.length - 1][waves[waves.length - 1].length - 1];
  return {
    ok: true,
    normalized: {
      name,
      output,
      tier: spec.tier ?? null,
      model: specModel,
      thinking: spec.thinking ?? null,
      failure: spec.failure ?? 'isolate',
      nodes: [...byId.values()].map(
        ({ raw, needs, forEach, model, thinking, tier, role, roleContract, roleTier, timeout }) => ({
          id: raw.id,
          prompt: raw.prompt,
          needs,
          forEach,
          model,
          tier,
          cwd: raw.cwd ?? null,
          role,
          roleContract,
          roleTier,
          thinking,
          timeout: timeout ?? null,
          mode: raw.mode ?? 'read',
          branch: raw.branch ?? null,
          onFailure: raw.onFailure ?? 'fail',
        }),
      ),
    },
  };
}

export function resolveTier(specTier, nodeTier, tiersGet) {
  const wanted = nodeTier ?? specTier ?? null;
  if (!wanted) return { tier: null };
  if (!TIERS.includes(wanted)) return { error: `tier must be one of ${TIERS.join('|')}` };
  const configured = tiersGet?.()?.[wanted] ?? null;
  if (!configured) return { error: `tier '${wanted}' is not configured (set it in Model Configs)` };
  return { tier: wanted, model: configured.model, thinking: configured.thinking };
}

function refsOf(prompt) {
  const out = [];
  for (const m of String(prompt).matchAll(REF_RE)) out.push(m[1]);
  return out;
}

function planWaves(byId) {
  const pending = new Map([...byId.keys()].map((id) => [id, byId.get(id).needs.slice()]));
  const settled = new Set();
  const waves = [];
  while (pending.size > 0) {
    const wave = [];
    for (const [id, needs] of pending) {
      if (needs.every((n) => settled.has(n))) wave.push(id);
    }
    if (wave.length === 0) {
      const rest = [...pending.keys()].join(', ');
      throw new Error(`workflow spec has a dependency cycle involving: ${rest}`);
    }
    for (const id of wave) {
      pending.delete(id);
      settled.add(id);
    }
    waves.push(wave);
  }
  return waves;
}

export function wavesFor(normalized) {
  const byId = new Map(normalized.nodes.map((n) => [n.id, { needs: n.needs }]));
  return planWaves(byId);
}

export function splitForEachEntries(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  let entries = null;
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) entries = parsed.map((e) => String(e));
    } catch {}
  }
  if (entries === null) {
    entries = raw
      .split('\n')
      .map((l) => l.replace(/^[-*\d.)\s]+/, '').trim())
      .filter(Boolean);
  }
  const seen = new Set();
  const unique = [];
  for (const e of entries) {
    const t = e.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    unique.push(t);
    if (unique.length >= MAX_FANOUT) break;
  }
  return unique;
}

export const REF_PREVIEW_CHARS = 500;

export function previewOf(text, cap = REF_PREVIEW_CHARS) {
  const t = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length <= cap ? t : `${t.slice(0, cap)}…`;
}

export function interpolatePrompt(template, results, reportPaths = null) {
  return String(template).replace(REF_RE, (_, refRaw) => {
    const ref = refRaw.trim();
    if (ref === 'item') return '{{item}}';
    const r = results.get(ref);
    if (!r) return `[no result from ${ref}]`;
    const reportPath = reportPaths?.get(ref);
    if (Array.isArray(reportPath)) {
      const paths = reportPath.filter((p) => typeof p === 'string' && p);
      if (paths.length > 0) {
        return `[node '${ref}' ${r.status} — reports: ${paths.join(', ')} — preview: ${previewOf(r.text)}]`;
      }
    } else if (typeof reportPath === 'string' && reportPath) {
      return `[node '${ref}' ${r.status} — report: ${reportPath} — preview: ${previewOf(r.text)}]`;
    }
    return r.text ?? '';
  });
}

export function applyItem(template, item) {
  return String(template).replaceAll('{{item}}', item);
}

export function collectRefs(template, exclude = new Set()) {
  return refsOf(template).filter((r) => r !== 'item' && !exclude.has(r));
}
