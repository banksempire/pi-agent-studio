import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const TIER_KEYS = ['high', 'mid', 'low'];
const MODEL_PATTERN = /^[^/]+\/.+$/;
const TIERS_SHAPE = 'tiers must have exactly the keys high, mid, low';

function validStoredTier(t) {
  return (
    !!t &&
    typeof t === 'object' &&
    !Array.isArray(t) &&
    typeof t.model === 'string' &&
    MODEL_PATTERN.test(t.model) &&
    typeof t.thinking === 'string' &&
    t.thinking.length > 0
  );
}

function tiersFromRaw(raw) {
  const out = { high: null, mid: null, low: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of TIER_KEYS) {
    const t = raw[key];
    out[key] = validStoredTier(t) ? { model: t.model, thinking: t.thinking } : null;
  }
  return out;
}

function modelKeyOf(m) {
  return `${String(m?.provider ?? '')}/${String(m?.id ?? '')}`.toLowerCase();
}

export function createModelTiersStore({ persistPath } = {}) {
  if (!persistPath) throw new Error('createModelTiersStore requires persistPath');
  let tiers = { high: null, mid: null, low: null };
  let loaded = false;

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    let raw;
    try {
      raw = JSON.parse(readFileSync(persistPath, 'utf8'));
    } catch {
      return;
    }
    tiers = tiersFromRaw(raw);
  }

  function persist() {
    mkdirSync(path.dirname(persistPath), { recursive: true });
    const tmp = `${persistPath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(tiers, null, 2)}\n`);
    renameSync(tmp, persistPath);
  }

  function normTier(key, value, models) {
    if (value === null) {
      return { error: `tiers.${key} must be set — a tier cannot be empty (choose a model)` };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { error: `tiers.${key} must be a tier object` };
    }
    if (typeof value.model !== 'string' || !value.model.trim()) {
      return { error: `tiers.${key}.model must be a non-empty string` };
    }
    const model = value.model.trim();
    if (!MODEL_PATTERN.test(model)) {
      return { error: `tiers.${key}.model must be provider-qualified 'provider/id'` };
    }
    const hit = models.find((m) => modelKeyOf(m) === model.toLowerCase());
    if (!hit) return { error: `tiers.${key} references unknown model '${model}'` };
    const thinking = value.thinking;
    const levels = Array.isArray(hit.thinkingLevels) ? hit.thinkingLevels : [];
    if (typeof thinking !== 'string' || !thinking) {
      return { error: `tiers.${key}.thinking must be a non-empty string` };
    }
    if (!levels.includes(thinking)) {
      return {
        error: `tiers.${key}.thinking: "${thinking}" is not supported for ${hit.provider}/${hit.id} (offers: ${levels.join(', ')})`,
      };
    }
    return { tier: { model: `${hit.provider}/${hit.id}`, thinking } };
  }

  return {
    get() {
      ensureLoaded();
      return { high: tiers.high, mid: tiers.mid, low: tiers.low };
    },
    set(input, models) {
      ensureLoaded();
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { error: 'body must be a JSON object' };
      }
      const raw = input.tiers;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: TIERS_SHAPE };
      const keys = Object.keys(raw);
      if (keys.length !== TIER_KEYS.length || !TIER_KEYS.every((k) => k in raw)) {
        return { error: TIERS_SHAPE };
      }
      const next = { high: null, mid: null, low: null };
      for (const key of TIER_KEYS) {
        const r = normTier(key, raw[key], models ?? []);
        if (r.error) return { error: r.error };
        next[key] = r.tier;
      }
      const prev = tiers;
      tiers = next;
      try {
        persist();
      } catch (e) {
        tiers = prev;
        throw new Error(`failed to persist: ${e?.message ?? e}`);
      }
      return { tiers: { high: tiers.high, mid: tiers.mid, low: tiers.low } };
    },
  };
}
