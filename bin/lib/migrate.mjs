import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { layoutPaths } from '../../src/pi-nest/src/layout.mjs';
import { appendAudit } from './deployment.mjs';
import { CliError } from './stack.mjs';
import { okSym } from './ui.mjs';

const PROFILE_FILES = ['settings.json', 'models.json', 'models-store.json', 'trust.json', 'auth.json'];
const PROFILE_DIRS = ['bin', 'tools', 'prompts', 'themes'];
const LEGACY_MARKER = '.migrated-xdg';
const JOURNAL_NAME = 'studio.db';
const JOURNAL_SATELLITES = ['wal', 'shm'];
const LEGACY_CONFIG_DIRS = ['agent'];
const LEGACY_CONFIG_FILES = ['settings.json'];
const REGISTRY_SKIP_REASON = 'instance registry is dead machinery (PAEP-0009) — not migrated';

function skipDirEntries(out, dir, relBase, reason) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
  for (const name of fs.readdirSync(dir).sort()) {
    const srcPath = path.join(dir, name);
    const st = fs.lstatSync(srcPath, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    out.push({ action: 'skip', srcPath, dstPath: null, rel: `${relBase}/${name}`, reason });
  }
}
const LEGACY_FLAT_DATA = [
  'studio.db',
  'studio-session-states.json',
  'backend-spill.json',
  'model-tiers.json',
  'peak-hours.json',
  'workspaces.json',
  'sessions',
  'forum',
];
const LEGACY_STATE_NAMES = ['audit.log', 'logs', 'pids'];

export function defaultSourceDir() {
  return path.join(os.homedir(), '.pi', 'agent');
}

export function defaultLegacyDir() {
  return path.join(os.homedir(), '.pi-agent-studio');
}

function pathContains(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function fileEntry(srcPath, dstPath, rel, journalPath) {
  if (fs.existsSync(dstPath)) {
    const isJournal = journalPath != null && dstPath === journalPath;
    return {
      action: 'skip',
      srcPath,
      dstPath,
      rel,
      reason: isJournal ? 'target journal exists — never overwritten' : 'exists at target',
      warn: isJournal,
    };
  }
  return { action: 'copy', srcPath, dstPath, rel };
}

function walkEntries(srcDir, dstDir, relBase, out, journalPath) {
  const names = fs.readdirSync(srcDir).sort();
  if (names.length === 0) {
    if (fs.existsSync(dstDir)) {
      out.push({
        action: 'skip',
        srcPath: srcDir,
        dstPath: dstDir,
        rel: relBase,
        reason: 'exists at target',
      });
      return;
    }
    out.push({
      action: 'copy',
      srcPath: srcDir,
      dstPath: dstDir,
      rel: relBase,
      reason: 'create directory',
      isDir: true,
    });
    return;
  }
  for (const name of names) {
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    const rel = relBase ? `${relBase}/${name}` : name;
    const st = fs.lstatSync(srcPath);
    if (st.isDirectory()) {
      walkEntries(srcPath, dstPath, rel, out, journalPath);
    } else if (st.isFile() || st.isSymbolicLink()) {
      out.push(fileEntry(srcPath, dstPath, rel, journalPath));
    } else {
      out.push({ action: 'skip', srcPath, dstPath, rel, reason: 'unsupported source entry type — skipped' });
    }
  }
}

function collectName(entries, absent, { source, targetDir, name, targetRel, kind, journalPath }) {
  const srcPath = path.join(source, name);
  const dstPath = path.join(targetDir, targetRel);
  const label = kind === 'dir' ? `${name}/` : name;
  const st = fs.lstatSync(srcPath, { throwIfNoEntry: false });
  if (!st) {
    absent.push(label);
    return;
  }
  if (kind === 'dir' && !st.isDirectory()) {
    entries.push({
      action: 'skip',
      srcPath,
      dstPath,
      rel: targetRel,
      reason: 'not a directory at source — skipped',
    });
    return;
  }
  if (kind === 'file' && !st.isFile() && !st.isSymbolicLink()) {
    entries.push({
      action: 'skip',
      srcPath,
      dstPath,
      rel: targetRel,
      reason: 'not a regular file at source — skipped',
    });
    return;
  }
  if (kind === 'dir') {
    walkEntries(srcPath, dstPath, targetRel, entries, journalPath);
  } else {
    entries.push(fileEntry(srcPath, dstPath, targetRel, journalPath));
  }
}

export function planMigration({ source, layout }) {
  const src = path.resolve(source);
  const journal = layout.dbPath;
  const entries = [];
  const absent = [];
  for (const name of PROFILE_FILES) {
    collectName(entries, absent, {
      source: src,
      targetDir: layout.agentDir,
      name,
      targetRel: name,
      kind: 'file',
      journalPath: journal,
    });
  }
  for (const name of PROFILE_DIRS) {
    collectName(entries, absent, {
      source: src,
      targetDir: layout.agentDir,
      name,
      targetRel: name,
      kind: 'dir',
      journalPath: journal,
    });
  }
  for (const spec of [
    { name: 'sessions', kind: 'dir' },
    { name: JOURNAL_NAME, kind: 'file' },
    { name: 'studio-session-states.json', kind: 'file' },
    { name: 'forum', kind: 'dir' },
  ]) {
    collectName(entries, absent, {
      source: src,
      targetDir: layout.dataDir,
      name: spec.name,
      targetRel: spec.name,
      kind: spec.kind,
      journalPath: journal,
    });
  }
  const copied = entries.filter((e) => e.action === 'copy').length;
  const warns = entries.filter((e) => e.warn);
  return { source: src, entries, absent, copied, skipped: entries.length - copied, warns };
}

export function applyMigration(entries) {
  let copied = 0;
  for (const entry of entries) {
    if (entry.action !== 'copy') continue;
    if (entry.isDir) {
      fs.mkdirSync(entry.dstPath, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(entry.dstPath), { recursive: true });
      if (fs.lstatSync(entry.srcPath).isSymbolicLink()) {
        fs.cpSync(entry.srcPath, entry.dstPath);
      } else {
        fs.copyFileSync(entry.srcPath, entry.dstPath);
      }
    }
    copied += 1;
  }
  return copied;
}

export function renderPlan(plan) {
  const lines = [];
  lines.push('migrate-from-pi — copy-only migration into the studio layout');
  lines.push('');
  lines.push(`  source: ${plan.source}`);
  lines.push(`  profile target: ${plan.agentTarget}`);
  lines.push(`  data target:   ${plan.dataTarget}`);
  lines.push(`  mode:   ${plan.mode}`);
  lines.push('');
  for (const entry of plan.entries) {
    lines.push(
      `  ${entry.action === 'copy' ? 'COPY' : 'SKIP'}  ${entry.rel}${entry.reason ? ` — ${entry.reason}` : ''}`,
    );
  }
  if (plan.absent.length > 0) {
    lines.push('');
    lines.push(`  absent at source (nothing to migrate): ${plan.absent.join(', ')}`);
  }
  lines.push('');
  lines.push(`  counts: ${plan.copied} copied, ${plan.skipped} skipped (${plan.entries.length} entries)`);
  for (const entry of plan.warns) {
    lines.push(`  warn: ${entry.rel} — ${entry.reason}`);
  }
  return lines.join('\n');
}

const ENV_KEYS_NOTE = [
  '  note: env-injected keys are NOT migrated — migration moves files only.',
  '        PAS never reads model API keys from the environment: add each key',
  '        with the “+” button in the Models catalog (or `pi-agent-studio tui`',
  '        → /login) so it lands in auth.json.',
].join('\n');

export async function cmdMigrate(out, opts) {
  if (opts.dryRun && opts.yes) throw new CliError('--dry-run and --yes are mutually exclusive', 2);
  const source = path.resolve(opts.source ?? defaultSourceDir());
  const st = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!st) {
    throw new CliError(
      `source not found: ${source} — pass --source <dir> (default: ${defaultSourceDir()})`,
      1,
    );
  }
  if (!st.isDirectory()) throw new CliError(`source is not a directory: ${source}`, 1);
  const layout = layoutPaths();
  for (const target of [layout.agentDir, layout.dataDir]) {
    if (pathContains(target, source) || pathContains(source, target)) {
      throw new CliError(`source and target overlap — refusing to migrate: ${source} / ${target}`, 1);
    }
  }
  const plan = planMigration({ source, layout });
  plan.agentTarget = layout.agentDir;
  plan.dataTarget = layout.dataDir;
  plan.mode = opts.dryRun ? 'dry-run' : opts.yes ? 'execute' : 'plan — nothing written';
  out.line(renderPlan(plan));
  out.line('');
  out.line(ENV_KEYS_NOTE);
  if (opts.yes) {
    const copied = applyMigration(plan.entries);
    out.line('');
    out.line(`${okSym} migration complete — ${copied} copied, ${plan.skipped} skipped`);
    return 0;
  }
  if (opts.dryRun) {
    out.line('');
    out.line('  dry-run: nothing was written, the target was not touched');
    return 0;
  }
  out.line('');
  out.line('  nothing was written — re-run with --yes to execute this manifest');
  process.exitCode = 1;
  return 1;
}

function registryAt(src) {
  for (const cand of [
    path.join(src, 'config', 'instances'),
    path.join(path.dirname(src), 'config', 'instances'),
  ]) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

function resolveLegacySource(rawSource) {
  const src = path.resolve(rawSource);
  const st = fs.lstatSync(src, { throwIfNoEntry: false });
  if (!st) {
    throw new CliError(`source not found: ${src} — pass --source <dir> (default: ${defaultLegacyDir()})`, 1);
  }
  if (!st.isDirectory()) throw new CliError(`source is not a directory: ${src}`, 1);
  if (fs.existsSync(path.join(src, 'states')) || fs.existsSync(path.join(src, JOURNAL_NAME))) {
    return { source: src, root: src, registryDir: null, ambientAudit: null };
  }
  if (fs.existsSync(path.join(src, 'instances', 'main'))) {
    return {
      source: src,
      root: path.join(src, 'instances', 'main'),
      registryDir: registryAt(src),
      ambientAudit: fs.existsSync(path.join(src, 'audit.log')) ? path.join(src, 'audit.log') : null,
    };
  }
  if (fs.existsSync(path.join(src, 'state', 'instances', 'main'))) {
    return {
      source: src,
      root: path.join(src, 'state', 'instances', 'main'),
      registryDir: registryAt(src),
      ambientAudit: fs.existsSync(path.join(src, 'state', 'audit.log'))
        ? path.join(src, 'state', 'audit.log')
        : null,
    };
  }
  throw new CliError(
    `no legacy layout found at ${src} — expected the legacy bundle (config/ + states/), a dev state root (instances/main), or a .studio pair root (state/instances/main)`,
    1,
  );
}

function collectJournal(entries, srcPath, dataDir, rel) {
  const dstPath = path.join(dataDir, JOURNAL_NAME);
  if (fs.existsSync(dstPath)) {
    entries.push({
      action: 'skip',
      srcPath,
      dstPath,
      rel,
      reason: 'target journal exists — never overwritten',
      warn: true,
    });
    return;
  }
  entries.push({ action: 'copy', srcPath, dstPath, rel });
  for (const suffix of JOURNAL_SATELLITES) {
    const satSrc = `${srcPath}-${suffix}`;
    if (fs.existsSync(satSrc)) {
      entries.push({
        action: 'copy',
        srcPath: satSrc,
        dstPath: `${dstPath}-${suffix}`,
        rel: `${rel}-${suffix}`,
      });
    }
  }
}

function scanDirEntriesSafely(entries, dir, targetForName, relBase, journalPath) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
  for (const name of fs.readdirSync(dir).sort()) {
    if (name === LEGACY_MARKER) continue;
    const srcPath = path.join(dir, name);
    const st = fs.lstatSync(srcPath, { throwIfNoEntry: false });
    if (!st) continue;
    const targetDir = targetForName(name);
    if (targetDir == null) continue;
    const rel = `${relBase}/${name}`;
    if (name === JOURNAL_NAME) {
      collectJournal(entries, srcPath, targetDir, rel);
      continue;
    }
    if (JOURNAL_SATELLITES.some((suffix) => name === `${JOURNAL_NAME}-${suffix}`)) continue;
    if (st.isDirectory()) {
      walkEntries(srcPath, path.join(targetDir, name), rel, entries, journalPath);
    } else if (st.isFile() || st.isSymbolicLink()) {
      entries.push(fileEntry(srcPath, path.join(targetDir, name), rel, journalPath));
    }
  }
}

function scanNamed(entries, source, names, targetForName, journalPath) {
  for (const name of names) {
    const srcPath = path.join(source, name);
    const st = fs.lstatSync(srcPath, { throwIfNoEntry: false });
    if (!st) continue;
    const targetDir = targetForName(name);
    if (targetDir == null) continue;
    if (name === JOURNAL_NAME) {
      collectJournal(entries, srcPath, targetDir, name);
      continue;
    }
    if (st.isDirectory()) {
      walkEntries(srcPath, path.join(targetDir, name), name, entries, journalPath);
    } else if (st.isFile() || st.isSymbolicLink()) {
      entries.push(fileEntry(srcPath, path.join(targetDir, name), name, journalPath));
    }
  }
}

function planLayoutMigration({ root, registryDir, ambientAudit, layout }) {
  const entries = [];
  const journalPath = layout.dbPath;
  const stateNames = new Set(LEGACY_STATE_NAMES);
  const dataTarget = () => layout.dataDir;
  const classifiedTarget = (name) => (stateNames.has(name) ? layout.stateDir : layout.dataDir);

  for (const name of LEGACY_CONFIG_DIRS) {
    const srcPath = path.join(root, 'config', name);
    if (fs.existsSync(srcPath)) {
      walkEntries(srcPath, path.join(layout.configDir, name), `config/${name}`, entries, journalPath);
    }
  }
  skipDirEntries(entries, path.join(root, 'config', 'instances'), 'config/instances', REGISTRY_SKIP_REASON);
  for (const name of LEGACY_CONFIG_FILES) {
    const srcPath = path.join(root, 'config', name);
    if (fs.existsSync(srcPath)) {
      entries.push(fileEntry(srcPath, path.join(layout.configDir, name), `config/${name}`, journalPath));
    }
  }
  scanDirEntriesSafely(entries, path.join(root, 'states'), classifiedTarget, 'states', journalPath);
  scanNamed(entries, root, LEGACY_FLAT_DATA, dataTarget, journalPath);
  scanNamed(entries, root, LEGACY_STATE_NAMES, () => layout.stateDir, journalPath);
  if (fs.existsSync(path.join(root, 'cache'))) {
    walkEntries(path.join(root, 'cache'), layout.cacheDir, 'cache', entries, journalPath);
  }
  if (registryDir) {
    skipDirEntries(entries, registryDir, 'instances', REGISTRY_SKIP_REASON);
  }
  if (ambientAudit && fs.existsSync(ambientAudit)) {
    entries.push(fileEntry(ambientAudit, layout.auditLogPath, 'audit.log', journalPath));
  }
  const copied = entries.filter((e) => e.action === 'copy').length;
  const warns = entries.filter((e) => e.warn);
  return { root, entries, copied, skipped: entries.length - copied, warns };
}

function renderLayoutPlan(plan, layout, resolved, mode) {
  const lines = [];
  lines.push('migrate-layout — copy-only migration into the XDG layout');
  lines.push('');
  lines.push(`  source: ${resolved.source}`);
  if (resolved.root !== resolved.source) lines.push(`  legacy root: ${resolved.root}`);
  if (resolved.registryDir) lines.push(`  instance registry: ${resolved.registryDir}`);
  lines.push(`  config home: ${layout.configDir}`);
  lines.push(`  data home:   ${layout.dataDir}`);
  lines.push(`  state home:  ${layout.stateDir}`);
  lines.push(`  cache home:  ${layout.cacheDir}`);
  lines.push(`  mode:   ${mode}`);
  lines.push('');
  for (const entry of plan.entries) {
    lines.push(
      `  ${entry.action === 'copy' ? 'COPY' : 'SKIP'}  ${entry.rel}${entry.reason ? ` — ${entry.reason}` : ''}`,
    );
  }
  lines.push('');
  lines.push(`  counts: ${plan.copied} copied, ${plan.skipped} skipped (${plan.entries.length} entries)`);
  for (const entry of plan.warns) {
    lines.push(`  warn: ${entry.rel} — ${entry.reason}`);
  }
  return lines.join('\n');
}

export async function cmdMigrateLayout(out, opts) {
  if (opts.dryRun && opts.yes) throw new CliError('--dry-run and --yes are mutually exclusive', 2);
  const layout = layoutPaths();
  const resolved = resolveLegacySource(opts.source ?? defaultLegacyDir());
  for (const target of [layout.configDir, layout.dataDir, layout.stateDir, layout.cacheDir]) {
    if (pathContains(target, resolved.root) || pathContains(resolved.root, target)) {
      throw new CliError(`source and target overlap — refusing to migrate: ${resolved.root} / ${target}`, 1);
    }
  }
  const plan = planLayoutMigration({ ...resolved, layout });
  const mode = opts.dryRun ? 'dry-run' : opts.yes ? 'execute' : 'plan — nothing written';
  out.line(renderLayoutPlan(plan, layout, resolved, mode));
  out.line('');
  out.line(ENV_KEYS_NOTE);
  if (plan.entries.length === 0) {
    out.line('');
    out.line('  nothing to migrate — no mapped names at the legacy root');
    return 0;
  }
  if (opts.yes) {
    const copied = applyMigration(plan.entries);
    const marker = path.join(resolved.source, LEGACY_MARKER);
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(
        marker,
        `${JSON.stringify({ ts: new Date().toISOString(), root: resolved.root, copied, skipped: plan.skipped }, null, 2)}\n`,
      );
    }
    appendAudit({
      action: 'migrate-layout',
      source: resolved.root,
      copied,
      skipped: plan.skipped,
      caller: process.argv.slice(1).join(' '),
    });
    out.line('');
    out.line(`${okSym} migration complete — ${copied} copied, ${plan.skipped} skipped`);
    return 0;
  }
  if (opts.dryRun) {
    out.line('');
    out.line('  dry-run: nothing was written, the targets were not touched');
    return 0;
  }
  out.line('');
  out.line('  nothing was written — re-run with --yes to execute this manifest');
  process.exitCode = 1;
  return 1;
}
