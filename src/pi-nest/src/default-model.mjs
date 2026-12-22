import { layoutPaths } from './layout.mjs';
import { NEW_CHAT_CWD, settingsSdk, supportedThinkingLevels } from './sdk-bridge.mjs';

export const NO_DEFAULT_MESSAGE = 'no usable default model — select one in Models';

export const CATALOG_UNAVAILABLE_MESSAGE = 'model catalog unavailable — refresh the catalog in Models';

export class NoUsableDefaultError extends Error {
  constructor(message = NO_DEFAULT_MESSAGE) {
    super(message);
    this.name = 'NoUsableDefaultError';
  }
}

function agentSettings() {
  try {
    const Ctor = settingsSdk?.SettingsManager;
    if (!Ctor?.create) return null;
    const sm = Ctor.create(NEW_CHAT_CWD, layoutPaths().agentDir);
    return sm && typeof sm.getDefaultModel === 'function' ? sm : null;
  } catch {
    return null;
  }
}

export function modelKeyOf(m) {
  const provider = String(m?.provider ?? '').toLowerCase();
  const id = String(m?.model ?? m?.id ?? '').toLowerCase();
  return provider && id ? `${provider}/${id}` : '';
}

function hitFor(list, ref) {
  const key = modelKeyOf(ref);
  if (!key) return null;
  return list.find((m) => modelKeyOf(m) === key) ?? null;
}

export function configuredDefault() {
  const sm = agentSettings();
  if (!sm) return null;
  try {
    const provider = sm.getDefaultProvider();
    const model = sm.getDefaultModel();
    if (!provider || !model) return null;
    let level = null;
    try {
      level = sm.getDefaultThinkingLevel() ?? null;
    } catch {}
    return { provider: String(provider), model: String(model), level };
  } catch {
    return null;
  }
}

export async function writeDefault({ provider, model, level } = {}) {
  const sm = agentSettings();
  if (!sm) throw new Error('Settings unavailable');
  sm.setDefaultModelAndProvider(String(provider ?? ''), String(model ?? ''));
  if (level) {
    try {
      sm.setDefaultThinkingLevel(level);
    } catch {
      throw new Error(`Unknown thinking level "${level}"`);
    }
  }
  await sm.flush();
  const errs = sm.drainErrors();
  if (errs.length) throw new Error(errs.map((e) => e?.error?.message ?? e?.message ?? String(e)).join('; '));
}

export function pickDefault(models) {
  const first = (Array.isArray(models) ? models : [])[0];
  if (!first) return null;
  const levels =
    Array.isArray(first.thinkingLevels) && first.thinkingLevels.length > 0
      ? first.thinkingLevels
      : supportedThinkingLevels(first);
  return { provider: first.provider, model: first.id, level: levels[0] ?? 'off' };
}

export function defaultStatus({ models, journal, catalogError = null } = {}) {
  const list = Array.isArray(models) ? models : [];
  const configured = configuredDefault();
  if (!configured) {
    return {
      provider: null,
      model: null,
      level: null,
      origin: 'none',
      valid: false,
      warning: catalogError
        ? CATALOG_UNAVAILABLE_MESSAGE
        : list.length > 0
          ? NO_DEFAULT_MESSAGE
          : 'no model is available — add a provider key in Models',
    };
  }
  const key = modelKeyOf(configured);
  const hit = catalogError ? null : hitFor(list, configured);
  const meta = journal?.getMeta?.('default_origin') ?? null;
  const sep = typeof meta === 'string' ? meta.indexOf(':') : -1;
  const metaOrigin = sep > 0 ? meta.slice(0, sep) : '';
  const metaKey = sep > 0 ? meta.slice(sep + 1) : '';
  const origin = metaOrigin && metaKey === key ? metaOrigin : 'user';
  return {
    provider: configured.provider,
    model: configured.model,
    level: configured.level ?? null,
    origin,
    valid: !!hit,
    warning: catalogError
      ? CATALOG_UNAVAILABLE_MESSAGE
      : hit
        ? null
        : `the default model ${key} is not available — choose another default in Models`,
  };
}

export function usableDefault({ models, journal } = {}) {
  const status = defaultStatus({ models, journal });
  if (status.valid) return { ok: true, ...status };
  return { ok: false, error: NO_DEFAULT_MESSAGE };
}

export async function ensureDefault({ journal, models, latestChatModel = null, catalogDefault = null } = {}) {
  const list = Array.isArray(models) ? models : [];
  let action = 'none';
  let model = null;
  if (journal?.getMeta?.('defaults_migrated') === null) {
    if (!configuredDefault()) {
      const hit = hitFor(list, latestChatModel) ?? hitFor(list, catalogDefault);
      if (hit) {
        await writeDefault({ provider: hit.provider, model: hit.id });
        journal.setMeta('default_origin', `migrated:${modelKeyOf(hit)}`);
        action = 'migrated';
        model = { provider: hit.provider, model: hit.id, level: null };
      }
    }
    journal.setMeta('defaults_migrated', '1');
  }
  if (action === 'migrated') return { action, model };
  if (!configuredDefault() && list.length > 0) {
    const pick = pickDefault(list);
    await writeDefault(pick);
    journal?.setMeta('default_origin', `auto:${modelKeyOf(pick)}`);
    return { action: 'auto', model: pick };
  }
  return { action, model };
}
