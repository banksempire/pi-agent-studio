import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { layoutPaths } from './layout.mjs';
import { loadRoles } from './roles.mjs';
import { describeRoles } from './workflow-engine.mjs';

export function productSkillsDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../skills');
}

export function productRolesDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../roles');
}

export const SESSION_ROLE = 'consultant';

export function sessionSkillPaths() {
  return [productSkillsDir()];
}

export function childLoaderOptions(appendSystemPromptOverride) {
  return {
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPromptOverride,
  };
}

let injectionGapWarned = false;

function injectionGapOf(sdk) {
  if (typeof sdk.DefaultResourceLoader !== 'function') return 'DefaultResourceLoader';
  if (typeof sdk.DefaultResourceLoader?.prototype?.reload !== 'function') {
    return 'DefaultResourceLoader.prototype.reload';
  }
  if (typeof sdk.SettingsManager?.create !== 'function') return 'SettingsManager.create';
  return null;
}

function stubSeamActive() {
  return Boolean(process.env.PI_SDK_DIR);
}

async function injectionSdk() {
  const { sdk } = await import('./sdk-bridge.mjs');
  const gap = injectionGapOf(sdk);
  if (!gap) return sdk;
  if (!injectionGapWarned && !stubSeamActive()) {
    injectionGapWarned = true;
    console.error(
      `[pi-nest] SDK resource surface missing: ${gap} — product skills + settingsManager unavailable for this session`,
    );
  }
  return null;
}

export async function buildSessionResourceOptions(cwd) {
  const sdk = await injectionSdk();
  if (!sdk) return {};
  const agentDir = layoutPaths().agentDir;
  const settingsManager = sdk.SettingsManager.create(cwd, agentDir);
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalSkillPaths: sessionSkillPaths(),
  });
  await resourceLoader.reload();
  return { settingsManager, resourceLoader };
}

function sessionRoleBody(cwd, loader) {
  const { roles, shadowed, shadowedRoles, problems } = loadRoles({ cwd, resourceLoader: loader });
  const stemProblem = problems.find(
    (p) => path.basename(String(p?.file ?? ''), path.extname(String(p?.file ?? ''))) === SESSION_ROLE,
  );
  if (stemProblem) {
    throw new Error(`role file ${stemProblem.file} is malformed: ${stemProblem.message}`);
  }
  const entry = roles.get(SESSION_ROLE);
  if (!entry) {
    throw new Error(
      `unknown role '${SESSION_ROLE}' (roles: ${describeRoles(roles, shadowed, shadowedRoles)})`,
    );
  }
  return entry.prompt;
}

export async function buildMainSessionResourceOptions(cwd) {
  const sdk = await injectionSdk();
  if (!sdk) return {};
  const agentDir = layoutPaths().agentDir;
  const settingsManager = sdk.SettingsManager.create(cwd, agentDir);
  const loader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalSkillPaths: sessionSkillPaths(),
    appendSystemPromptOverride: (base) => [...base, sessionRoleBody(cwd, loader)],
  });
  await loader.reload();
  return { settingsManager, resourceLoader: loader };
}

export async function buildSessionResourceLoader(cwd, loaderOptions = {}) {
  const sdk = await injectionSdk();
  if (!sdk) return null;
  const agentDir = layoutPaths().agentDir;
  const loader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    additionalSkillPaths: sessionSkillPaths(),
    ...loaderOptions,
  });
  await loader.reload();
  return loader;
}
