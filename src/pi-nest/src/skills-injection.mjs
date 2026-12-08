import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { layoutPaths } from './layout.mjs';

export function productSkillsDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../skills');
}

export function sessionSkillPaths() {
  return [productSkillsDir()];
}

async function injectionSdk() {
  const { sdk } = await import('./sdk-bridge.mjs');
  const supported =
    typeof sdk.DefaultResourceLoader === 'function' &&
    typeof sdk.DefaultResourceLoader?.prototype?.reload === 'function' &&
    typeof sdk.SettingsManager?.create === 'function';
  return supported ? sdk : null;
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
