import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { layoutPaths, rootDir } from '../../src/pi-nest/src/layout.mjs';
import { CliError } from './stack.mjs';
import { okSym } from './ui.mjs';

const PROFILE_FILES = ['settings.json', 'models.json', 'models-store.json', 'trust.json', 'auth.json'];
const PROFILE_DIRS = ['bin', 'tools', 'prompts', 'themes'];

export function defaultSourceDir() {
  return path.join(os.homedir(), '.pi', 'agent');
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

function collectName(entries, absent, { source, target, name, targetRel, kind, journalPath }) {
  const srcPath = path.join(source, name);
  const dstPath = path.join(target, targetRel);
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

export function planMigration({ source, target, journalPath = null }) {
  const src = path.resolve(source);
  const dst = path.resolve(target);
  const journal = journalPath != null ? path.resolve(journalPath) : null;
  const entries = [];
  const absent = [];
  for (const name of PROFILE_FILES) {
    collectName(entries, absent, {
      source: src,
      target: dst,
      name,
      targetRel: path.join('config', 'agent', name),
      kind: 'file',
      journalPath: journal,
    });
  }
  for (const name of PROFILE_DIRS) {
    collectName(entries, absent, {
      source: src,
      target: dst,
      name,
      targetRel: path.join('config', 'agent', name),
      kind: 'dir',
      journalPath: journal,
    });
  }
  collectName(entries, absent, {
    source: src,
    target: dst,
    name: 'sessions',
    targetRel: path.join('states', 'sessions'),
    kind: 'dir',
    journalPath: journal,
  });
  collectName(entries, absent, {
    source: src,
    target: dst,
    name: 'studio.db',
    targetRel: path.join('states', 'studio.db'),
    kind: 'file',
    journalPath: journal,
  });
  collectName(entries, absent, {
    source: src,
    target: dst,
    name: 'studio-session-states.json',
    targetRel: path.join('states', 'studio-session-states.json'),
    kind: 'file',
    journalPath: journal,
  });
  collectName(entries, absent, {
    source: src,
    target: dst,
    name: 'forum',
    targetRel: path.join('states', 'forum'),
    kind: 'dir',
    journalPath: journal,
  });
  const copied = entries.filter((e) => e.action === 'copy').length;
  const warns = entries.filter((e) => e.warn);
  return { source: src, target: dst, entries, absent, copied, skipped: entries.length - copied, warns };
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
  lines.push(`  target: ${plan.target}`);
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
  const target = rootDir();
  if (pathContains(target, source) || pathContains(source, target)) {
    throw new CliError(`source and target overlap — refusing to migrate: ${source} / ${target}`, 1);
  }
  const layout = layoutPaths();
  const plan = planMigration({ source, target, journalPath: layout.dbPath });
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
