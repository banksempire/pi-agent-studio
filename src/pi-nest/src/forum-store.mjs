import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const KINDS = [
  'works',
  'broken',
  'confusing',
  'missing',
  'workaround',
  'proposal',
  'note',
  'maintainer-note',
  'plan',
  'roster',
  'prompt',
  'result',
  'summary',
  'question',
  'blocker',
  'friction',
  'decision',
  'fyi',
];
export const STATUSES = ['open', 'confirmed', 'addressed', 'wontfix'];
export const AUTHOR_ROLES = ['main', 'engine', 'child', 'human'];
export const BODY_LIMIT = 256 * 1024;
const SEEDED_TOOL_TOPICS = ['tool:workflow', 'tool:forum'];
const SEEDED_SKILL_TOPICS = ['skill:forum', 'skill:pdca', 'skill:pi-studio-services'];
const GROUNDED_PREFIXES = ['tool:', 'skill:'];
const KIND_WEIGHT = {
  broken: 0,
  confusing: 1,
  missing: 1,
  workaround: 2,
  proposal: 2,
  works: 3,
  note: 3,
  'maintainer-note': 3,
};
const AUTHOR_INFO_KEYS = ['role', 'session', 'node', 'item', 'model'];
const GIT_IDENTITY = { name: 'forum', email: 'forum@sf.local' };
const GITIGNORE = `${['.lock/', '*.tmp-*', '*.migrated'].join('\n')}\n`;
const LOCK_STALE_MS = 30000;

export class ForumError extends Error {}

export function resolveForumDir(env = process.env) {
  const dir = env.PI_STUDIO_FORUM_DIR ?? env.FORUM_ROOT;
  return typeof dir === 'string' && dir.trim() ? dir : null;
}

let mutationTail = Promise.resolve();

const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));

function enqueueMutation(fn) {
  const step = async () => {
    await yieldEventLoop();
    return fn();
  };
  const result = mutationTail.then(step, step);
  mutationTail = result.then(
    () => {},
    () => {},
  );
  return result;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runGit(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.error) throw new Error(r.error.message);
  if (r.status !== 0) throw new Error((r.stderr || `git ${args.join(' ')} failed`).trim());
  return r.stdout ?? '';
}

async function commitAll(dir, message) {
  for (let attempt = 1; ; attempt++) {
    try {
      runGit(dir, ['add', '-A']);
      try {
        runGit(dir, ['diff', '--cached', '--quiet']);
        return;
      } catch {
        runGit(dir, ['commit', '--no-verify', '--no-gpg-sign', '-q', '-m', message]);
        return;
      }
    } catch (err) {
      if (attempt >= 3) throw err;
      await sleepMs(40 * attempt);
    }
  }
}

function ensureGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const firstRun = !fs.existsSync(path.join(dir, '.git'));
  if (firstRun) {
    runGit(dir, ['init', '-q', '-b', 'main']);
    const ignoreFile = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, GITIGNORE);
    runGit(dir, ['config', 'user.name', GIT_IDENTITY.name]);
    runGit(dir, ['config', 'user.email', GIT_IDENTITY.email]);
  }
  return firstRun;
}

async function commitStore(dir, message) {
  if (process.env.FORUM_GIT === '0') return;
  try {
    if (ensureGitRepo(dir)) await commitAll(dir, 'init forum store');
    await commitAll(dir, message);
  } catch (err) {
    process.stderr.write(
      `forum-store: git commit failed (${err.message}); board change saved but not committed\n`,
    );
  }
}

function lockDir(dir) {
  return path.join(dir, '.lock');
}

async function acquireStoreLock(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (;;) {
    try {
      fs.mkdirSync(lockDir(dir));
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let age = 0;
      try {
        age = Date.now() - fs.statSync(lockDir(dir)).mtimeMs;
      } catch {
        await sleepMs(25);
        continue;
      }
      if (age > LOCK_STALE_MS) {
        try {
          fs.rmdirSync(lockDir(dir));
        } catch {}
      }
      await sleepMs(25);
    }
  }
}

function releaseStoreLock(dir) {
  try {
    fs.rmdirSync(lockDir(dir));
  } catch {}
}

async function withStoreLock(dir, fn) {
  await acquireStoreLock(dir);
  try {
    return await fn();
  } finally {
    releaseStoreLock(dir);
  }
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const entries = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      entries.push(JSON.parse(t));
    } catch {
      process.stderr.write(`forum-store: skipping corrupt line in ${path.basename(file)}\n`);
    }
  }
  return entries;
}

function saveJsonl(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(
    tmp,
    `${entries
      .slice()
      .sort((a, b) => a.id - b.id)
      .map((e) => JSON.stringify(e))
      .join('\n')}\n`,
  );
  fs.renameSync(tmp, file);
}

function fmtDate(ts) {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 16);
}

function fmtAge(ts, now = Date.now()) {
  const ms = now - ts;
  const d = Math.floor(ms / 86400000);
  if (d >= 1) return `${d}d`;
  const h = Math.floor(ms / 3600000);
  if (h >= 1) return `${h}h`;
  return `${Math.max(1, Math.floor(ms / 60000))}m`;
}

function byId(entries, id) {
  return entries.find((e) => e.id === id);
}

function repliesOf(entries, id) {
  return entries.filter((e) => e.parent_id === id);
}

function subtreeIds(entries, id) {
  const out = [];
  const queue = [id];
  while (queue.length > 0) {
    const cur = queue.shift();
    out.push(cur);
    for (const r of repliesOf(entries, cur)) queue.push(r.id);
  }
  return out;
}

function unresolvedThreadEntries(entries) {
  const keep = new Set();
  for (const root of entries.filter((e) => !e.parent_id)) {
    if (root.status !== 'open' && root.status !== 'confirmed') continue;
    for (const i of subtreeIds(entries, root.id)) keep.add(i);
  }
  return entries.filter((e) => keep.has(e.id));
}

function threadHasRef(entries, root) {
  return subtreeIds(entries, root.id).some((i) => byId(entries, i)?.ref);
}

function openQuestions(entries) {
  const out = [];
  for (const root of entries.filter((e) => !e.parent_id)) {
    const thread = subtreeIds(entries, root.id).map((i) => byId(entries, i));
    const last = thread.reduce((a, b) => (b.ts > a.ts ? b : a), root);
    if (last.kind === 'maintainer-note' && last.body.includes('?')) out.push(root);
  }
  return out;
}

function authorInfoLine(info) {
  return AUTHOR_INFO_KEYS.filter((k) => info[k] !== undefined)
    .map((k) => `${k}: ${info[k]}`)
    .join(' · ');
}

function renderEntry(entries, e, indent = '', levels = Number.POSITIVE_INFINITY) {
  const head = `${indent}#${e.id} [${e.kind}] [${e.status}] ${e.topic}${e.title ? ` — ${e.title}` : ''}`;
  const lines = [head];
  lines.push(`${indent}    ${fmtDate(e.ts)} · ${e.author}`);
  if (e.author_info && typeof e.author_info === 'object')
    lines.push(`${indent}    ${authorInfoLine(e.author_info)}`);
  if (e.grounding?.excerpt) {
    lines.push(`${indent}    cite: ${e.grounding.excerpt}`);
    if (e.grounding.session_file) {
      lines.push(
        `${indent}    session: ${e.grounding.session_file}${e.grounding.entry_id ? ` entry ${e.grounding.entry_id}` : ''}`,
      );
    }
  }
  if (e.ref) lines.push(`${indent}    ref: ${e.ref}`);
  lines.push(`${indent}    ${e.body}`);
  if (levels > 0) {
    for (const r of repliesOf(entries, e.id)) {
      lines.push(...renderEntry(entries, r, `${indent}  → `, levels - 1));
    }
  }
  return lines;
}

function previewText(body, limit = 600) {
  const flat = String(body).replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

function renderNeighbor(e, indent, marker) {
  return [
    `${indent}${marker} #${e.id} [${e.kind}] [${e.status}] ${e.author}${e.title ? ` — ${e.title}` : ''}`,
    `${indent}${marker}     ${previewText(e.body)}`,
  ];
}

function renderDescendantLevels(entries, id, depth, indent) {
  const lines = [];
  if (depth <= 0) return lines;
  for (const r of repliesOf(entries, id)) {
    lines.push(...renderNeighbor(r, indent, '↓'));
    lines.push(...renderDescendantLevels(entries, r.id, depth - 1, `  ${indent}`));
  }
  return lines;
}

function renderNeighborhood(entries, e, depth) {
  const lines = renderEntry(entries, e, '', 0);
  let up = e.parent_id;
  let indent = '  ';
  let levels = depth;
  while (up !== undefined && levels > 0) {
    const p = byId(entries, up);
    if (!p) break;
    lines.push(...renderNeighbor(p, indent, '↑'));
    up = p.parent_id;
    indent = `  ${indent}`;
    levels -= 1;
  }
  lines.push(...renderDescendantLevels(entries, e.id, depth, '  '));
  return lines;
}

function depthLevels(value) {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isInteger(n) || n < 0) throw new ForumError('show: depth must be a non-negative integer');
  return n;
}

function rootStatusPredicate(status) {
  if (status === undefined || status === null || status === 'all') return null;
  if (status === 'unresolved') return (s) => s === 'open' || s === 'confirmed';
  const want = checkStatus(status);
  return (s) => s === want;
}

function statusFilteredRoots(roots, status) {
  const pred = rootStatusPredicate(status);
  return pred ? roots.filter((e) => pred(e.status)) : roots;
}

function requireString(value, message) {
  if (typeof value !== 'string' || !value.trim()) throw new ForumError(message);
  return value.trim();
}

function checkKind(kind) {
  if (!KINDS.includes(kind)) throw new ForumError(`invalid kind '${kind}' (one of: ${KINDS.join(', ')})`);
  return kind;
}

function checkStatus(status) {
  if (!STATUSES.includes(status))
    throw new ForumError(`invalid status '${status}' (one of: ${STATUSES.join(', ')})`);
  return status;
}

function normalizeTopic(topic) {
  const t = topic.trim().toLowerCase().replace(/\s+/g, '-');
  if (!t || t === '.' || t === '..' || t.startsWith('.') || /[\\/]/.test(t)) {
    throw new ForumError(`invalid topic '${topic}'`);
  }
  return t;
}

function integerId(value, what) {
  const id = Number.parseInt(value, 10);
  if (!Number.isInteger(id)) throw new ForumError(`${what}: entry id must be an integer`);
  return id;
}

function authorOf(author) {
  if (typeof author === 'string' && author.trim()) return author.trim();
  return `${process.env.USER ?? 'unknown'} via forum CLI`;
}

function groundingOf(opts) {
  const excerpt = typeof opts.excerpt === 'string' ? opts.excerpt.trim() : '';
  const sessionFile = typeof opts.session === 'string' ? opts.session.trim() : '';
  const entryId = typeof opts.entry === 'string' ? opts.entry.trim() : '';
  if (!excerpt && !sessionFile && !entryId) return null;
  const g = {};
  if (excerpt) g.excerpt = excerpt;
  if (sessionFile) g.session_file = sessionFile;
  if (entryId) g.entry_id = entryId;
  return g;
}

function authorInfoOf(info) {
  if (info === undefined || info === null) return undefined;
  if (typeof info !== 'object' || Array.isArray(info)) throw new ForumError('author_info must be an object');
  const out = {};
  for (const key of AUTHOR_INFO_KEYS) {
    const v = info[key];
    if (typeof v === 'string' && v.trim()) out[key] = v.trim();
  }
  if (out.role && !AUTHOR_ROLES.includes(out.role)) {
    throw new ForumError(`invalid author_info role '${out.role}' (one of: ${AUTHOR_ROLES.join(', ')})`);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function maintainerGuard(maintainer, what) {
  if (maintainer !== true) {
    throw new ForumError(
      `${what} is maintainer-only: pass maintainer: true (agents do this only under an explicit human-sanctioned maintenance task)`,
    );
  }
}

function applyBodyCap(body, pointer) {
  if (typeof body !== 'string' || body.length <= BODY_LIMIT) return body;
  let end = BODY_LIMIT;
  const hi = body.charCodeAt(end - 1);
  const lo = end < body.length ? body.charCodeAt(end) : 0;
  if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) end -= 1;
  const ptr = typeof pointer === 'string' && pointer.trim() ? pointer.trim() : '(no pointer supplied)';
  return `${body.slice(0, end)}\n… [truncated — full text: ${ptr}]`;
}

function parseSince(v, now = Date.now()) {
  const rel = /^(\d+)d$/.exec(v ?? '');
  if (rel) return now - Number.parseInt(rel[1], 10) * 86400000;
  const abs = Date.parse(v ?? '');
  if (!Number.isNaN(abs)) return abs;
  throw new ForumError(`invalid --since '${v}' (use Nd like 7d, or an ISO date)`);
}

function daysWindow(value) {
  const n = typeof value === 'number' ? value : Number.parseInt(value ?? '', 10);
  return Number.isInteger(n) && n > 0 ? n : 7;
}

function loadTelemetry(dbFile, days) {
  if (!fs.existsSync(dbFile)) return null;
  try {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT tool_name AS tool, SUM(calls) AS calls, SUM(errors) AS errors FROM tool_usage WHERE day >= date('now', '-' || ? || ' days') GROUP BY tool_name ORDER BY SUM(calls) DESC",
        )
        .all(Number(days));
      return rows.map((r) => ({ tool: r.tool, calls: Number(r.calls), errors: Number(r.errors) }));
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function telemetryLine(rows, tool) {
  const r = rows?.find((x) => x.tool === tool);
  if (!r) return null;
  const pct = r.calls > 0 ? Math.round((r.errors / r.calls) * 100) : 0;
  return `telemetry: ${r.calls} calls, ${r.errors} errors (${pct}%)`;
}

function telemetryHeader(days) {
  return `${'tool'.padEnd(20)}${`calls (${days}d)`.padStart(12)}${'errors'.padStart(8)}${'err%'.padStart(6)}  forum`;
}

function statsRow(r, pct, topic, slugs) {
  return `${r.tool.padEnd(20)}${String(r.calls).padStart(12)}${String(r.errors).padStart(8)}${pct.padStart(6)}%  ${slugs.has(topic) ? topic : '-'}`;
}

function assert(cond, msg) {
  if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`);
}

export function createForumStore({ dir, telemetryDb = null } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new ForumError('createForumStore: dir is required (resolve it with resolveForumDir first)');
  }
  const root = dir;

  const topicsDir = () => path.join(root, 'topics');
  const archiveDir = () => path.join(root, 'archive');
  const runsDir = () => path.join(root, 'runs');
  const runsArchiveDir = () => path.join(root, 'runs', 'archive');
  const seqFile = () => path.join(root, 'seq');
  const legacyFile = () => path.join(root, 'entries.jsonl');
  const topicFile = (slug, archived = false) =>
    path.join(archived ? archiveDir() : topicsDir(), `${slug}.jsonl`);
  const runFile = (slug, archived = false) =>
    path.join(archived ? runsArchiveDir() : runsDir(), `${slug}.jsonl`);

  const slugsIn = (d) =>
    fs.existsSync(d)
      ? fs
          .readdirSync(d)
          .filter((f) => f.endsWith('.jsonl'))
          .map((f) => f.slice(0, -6))
          .sort()
      : [];
  const activeSlugs = () => slugsIn(topicsDir());
  const archivedSlugs = () => slugsIn(archiveDir());
  const runSlugs = () => slugsIn(runsDir());
  const archivedRunSlugs = () => slugsIn(runsArchiveDir());

  const needsInit = () => !fs.existsSync(root) || !fs.existsSync(seqFile());

  const migrateLegacy = async () => {
    if (!fs.existsSync(legacyFile())) return;
    const entries = readJsonl(legacyFile());
    const byTopic = new Map();
    let max = 0;
    for (const e of entries) {
      if (!byTopic.has(e.topic)) byTopic.set(e.topic, []);
      byTopic.get(e.topic).push(e);
      max = Math.max(max, e.id || 0);
    }
    for (const [slug, list] of byTopic) saveJsonl(topicFile(slug), list);
    if (!fs.existsSync(seqFile())) fs.writeFileSync(seqFile(), String(max + 1));
    if (fs.existsSync(legacyFile())) fs.renameSync(legacyFile(), `${legacyFile()}.migrated`);
    await commitStore(root, `migrate legacy entries.jsonl (${entries.length} entries)`);
  };

  const ensure = async () => {
    try {
      ensureGitRepo(root);
    } catch (err) {
      process.stderr.write(`forum-store: git unavailable (${err.message}); continuing without history\n`);
    }
    await migrateLegacy();
  };

  const loadTopic = (slug) => {
    if (fs.existsSync(topicFile(slug))) return { entries: readJsonl(topicFile(slug)), archived: false };
    if (fs.existsSync(topicFile(slug, true)))
      return { entries: readJsonl(topicFile(slug, true)), archived: true };
    return { entries: [], archived: false };
  };

  const loadAll = (includeArchive = false) => {
    const slugs = includeArchive ? [...activeSlugs(), ...archivedSlugs()] : activeSlugs();
    const out = [];
    for (const s of slugs) out.push(...readJsonl(topicFile(s, !fs.existsSync(topicFile(s)))));
    return out;
  };

  const loadRuns = (includeArchive = false) => {
    const slugs = includeArchive ? [...runSlugs(), ...archivedRunSlugs()] : runSlugs();
    const out = [];
    for (const s of slugs) out.push(...readJsonl(runFile(s, !fs.existsSync(runFile(s)))));
    return out;
  };

  const scanMaxId = () => {
    let max = 0;
    for (const e of loadAll(true)) max = Math.max(max, e.id || 0);
    for (const e of loadRuns(true)) max = Math.max(max, e.id || 0);
    return max;
  };

  const nextGlobalId = () => {
    let n = 0;
    if (fs.existsSync(seqFile())) n = Number.parseInt(fs.readFileSync(seqFile(), 'utf8').trim(), 10) || 0;
    n = Math.max(n, scanMaxId()) + 1;
    fs.writeFileSync(seqFile(), String(n));
    return n;
  };

  const findEverywhere = (id) => {
    for (const slug of activeSlugs()) {
      const e = byId(readJsonl(topicFile(slug)), id);
      if (e) return { entry: e, slug, archived: false, run: false };
    }
    for (const slug of archivedSlugs()) {
      const e = byId(readJsonl(topicFile(slug, true)), id);
      if (e) return { entry: e, slug, archived: true, run: false };
    }
    for (const slug of runSlugs()) {
      const e = byId(readJsonl(runFile(slug)), id);
      if (e) return { entry: e, slug, archived: false, run: true };
    }
    for (const slug of archivedRunSlugs()) {
      const e = byId(readJsonl(runFile(slug, true)), id);
      if (e) return { entry: e, slug, archived: true, run: true };
    }
    return null;
  };

  const fileFor = (found) =>
    found.run ? runFile(found.slug, found.archived) : topicFile(found.slug, found.archived);

  const topicsOverview = () => {
    const rows = new Map();
    for (const t of [...SEEDED_TOOL_TOPICS, ...SEEDED_SKILL_TOPICS])
      rows.set(t, { open: 0, total: 0, last: null });
    for (const slug of activeSlugs()) {
      if (!rows.has(slug)) rows.set(slug, { open: 0, total: 0, last: null });
    }
    for (const slug of activeSlugs()) {
      const r = rows.get(slug);
      for (const e of readJsonl(topicFile(slug))) {
        r.total += 1;
        if (!e.parent_id && (e.status === 'open' || e.status === 'confirmed')) r.open += 1;
        if (!r.last || e.ts > r.last) r.last = e.ts;
      }
    }
    const lines = [`${'topic'.padEnd(28)}open total  last activity`];
    for (const [t, r] of rows) {
      lines.push(
        `${t.padEnd(28)}${String(r.open).padStart(4)}${String(r.total).padStart(6)}  ${r.last ? fmtDate(r.last) : '-'}`,
      );
    }
    const archived = archivedSlugs();
    if (archived.length > 0) lines.push(`archived: ${archived.join(', ')}`);
    return lines.join('\n');
  };

  const store = {
    dir: root,

    async post(opts = {}) {
      const topic = normalizeTopic(requireString(opts.topic, 'post: missing topic'));
      const kind = checkKind(requireString(opts.kind, 'post: missing kind'));
      const title = requireString(opts.title, 'post: missing title');
      const body = requireString(opts.body, 'post: missing body');
      const grounding = groundingOf(opts);
      const groundedPrefix = GROUNDED_PREFIXES.find((p) => topic.startsWith(p));
      if (groundedPrefix && !grounding?.excerpt) {
        const what =
          groundedPrefix === 'skill:'
            ? 'the relevant SKILL.md passage or instruction text that misled you'
            : 'the relevant tool args and/or result text';
        throw new ForumError(`grounding required on ${topic}: pass excerpt quoting ${what}`);
      }
      const author = authorOf(opts.author);
      const authorInfo = authorInfoOf(opts.authorInfo);
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const created = {
            id: nextGlobalId(),
            topic,
            kind,
            title,
            body: applyBodyCap(body, opts.truncatePointer),
            author,
            status: 'open',
            ts: Date.now(),
          };
          if (grounding) created.grounding = grounding;
          if (authorInfo) created.author_info = authorInfo;
          const file = topicFile(topic);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.appendFileSync(file, `${JSON.stringify(created)}\n`);
          if (!readJsonl(file).some((e) => e.id === created.id)) {
            throw new ForumError(
              `post #${created.id} missing from ${file} right after write - store inconsistent; retry the post`,
            );
          }
          await commitStore(root, `post #${created.id} to ${topic}: ${title.slice(0, 60)}`);
          return created;
        }),
      );
    },

    async reply(opts = {}) {
      const id = integerId(opts.id, 'reply');
      const body = requireString(opts.body, 'reply: missing body');
      const kind = opts.kind !== undefined ? checkKind(opts.kind) : 'note';
      const grounding = groundingOf(opts);
      const author = authorOf(opts.author);
      const authorInfo = authorInfoOf(opts.authorInfo);
      const ref = typeof opts.ref === 'string' && opts.ref.trim() ? opts.ref.trim() : null;
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const found = findEverywhere(id);
          if (!found) throw new ForumError(`no entry #${id}`);
          const file = fileFor(found);
          const entries = readJsonl(file);
          const created = {
            id: nextGlobalId(),
            topic: found.slug,
            parent_id: id,
            kind,
            title: '',
            body: applyBodyCap(body, opts.truncatePointer),
            author,
            status: found.entry.status,
            ts: Date.now(),
          };
          if (grounding) created.grounding = grounding;
          if (ref) created.ref = ref;
          if (authorInfo) created.author_info = authorInfo;
          saveJsonl(file, [...entries, created]);
          if (!readJsonl(file).some((e) => e.id === created.id)) {
            throw new ForumError(
              `reply #${created.id} missing from ${file} right after write - store inconsistent; retry the reply`,
            );
          }
          await commitStore(root, `reply #${created.id} to #${id} in ${found.slug}`);
          return created;
        }),
      );
    },

    async startRun(opts = {}) {
      const title = requireString(opts.title, 'startRun: missing title');
      const body = typeof opts.body === 'string' && opts.body ? opts.body : '';
      const kind = opts.kind !== undefined ? checkKind(opts.kind) : 'plan';
      const author = authorOf(opts.author);
      const authorInfo = authorInfoOf(opts.authorInfo);
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const id = nextGlobalId();
          const slug = `run-${id}`;
          const created = {
            id,
            topic: slug,
            kind,
            title,
            body: applyBodyCap(body, opts.truncatePointer),
            author,
            status: 'open',
            ts: Date.now(),
            run: id,
          };
          if (authorInfo) created.author_info = authorInfo;
          const file = runFile(slug);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.appendFileSync(file, `${JSON.stringify(created)}\n`);
          if (!readJsonl(file).some((e) => e.id === created.id)) {
            throw new ForumError(
              `run root #${id} missing from ${file} right after write - store inconsistent; retry startRun`,
            );
          }
          await commitStore(root, `run start #${id} in ${slug}: ${title.slice(0, 60)}`);
          return created;
        }),
      );
    },

    async runPost(opts = {}) {
      const runRoot = integerId(opts.run, 'runPost');
      const body = requireString(opts.body, 'runPost: missing body');
      const kind = opts.kind !== undefined ? checkKind(opts.kind) : 'note';
      const title = typeof opts.title === 'string' ? opts.title.trim() : '';
      const grounding = groundingOf(opts);
      const author = authorOf(opts.author);
      const authorInfo = authorInfoOf(opts.authorInfo);
      const ref = typeof opts.ref === 'string' && opts.ref.trim() ? opts.ref.trim() : null;
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const found = findEverywhere(runRoot);
          if (!found?.run) throw new ForumError(`no run thread #${runRoot}`);
          const file = fileFor(found);
          const entries = readJsonl(file);
          const parentId = opts.replyTo !== undefined ? integerId(opts.replyTo, 'runPost') : runRoot;
          const parent = byId(entries, parentId);
          if (!parent) throw new ForumError(`no entry #${parentId} in run ${found.slug}`);
          const created = {
            id: nextGlobalId(),
            topic: found.slug,
            parent_id: parentId,
            kind,
            title,
            body: applyBodyCap(body, opts.truncatePointer),
            author,
            status: parent.status,
            ts: Date.now(),
            run: runRoot,
          };
          if (grounding) created.grounding = grounding;
          if (ref) created.ref = ref;
          if (authorInfo) created.author_info = authorInfo;
          saveJsonl(file, [...entries, created]);
          if (!readJsonl(file).some((e) => e.id === created.id)) {
            throw new ForumError(
              `run post #${created.id} missing from ${file} right after write - store inconsistent; retry runPost`,
            );
          }
          await commitStore(root, `run post #${created.id} to #${parentId} in ${found.slug}`);
          return created;
        }),
      );
    },

    async runThread(rootId) {
      if (needsInit()) await enqueueMutation(() => withStoreLock(root, () => ensure()));
      const id = integerId(rootId, 'runThread');
      const found = findEverywhere(id);
      if (!found?.run) throw new ForumError(`no run thread #${id}`);
      const entries = readJsonl(fileFor(found));
      const rootEntry = byId(entries, id);
      if (!rootEntry || rootEntry.parent_id) throw new ForumError(`entry #${id} is not a run root`);
      return { root: rootEntry, entries, slug: found.slug, archived: found.archived };
    },

    async getEntry(id) {
      if (needsInit()) await enqueueMutation(() => withStoreLock(root, () => ensure()));
      const found = findEverywhere(integerId(id, 'getEntry'));
      if (!found) throw new ForumError(`no entry #${id}`);
      return { entry: found.entry, slug: found.slug, archived: found.archived, run: found.run };
    },

    async archiveRun(rootId) {
      const id = integerId(rootId, 'archiveRun');
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const found = findEverywhere(id);
          if (!found?.run) throw new ForumError(`no run thread #${id}`);
          if (found.archived) throw new ForumError(`run ${found.slug} is already archived`);
          const count = readJsonl(runFile(found.slug)).length;
          fs.mkdirSync(runsArchiveDir(), { recursive: true });
          fs.renameSync(runFile(found.slug), runFile(found.slug, true));
          await commitStore(root, `archive run ${found.slug} (${count} entries)`);
          return { slug: found.slug, entries: count };
        }),
      );
    },

    async setStatus(id, status, opts = {}) {
      maintainerGuard(opts.maintainer, 'status');
      const target = integerId(id, 'status');
      const next = checkStatus(status);
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const found = findEverywhere(target);
          if (!found) throw new ForumError(`no entry #${target}`);
          const file = fileFor(found);
          const entries = readJsonl(file);
          byId(entries, target).status = next;
          saveJsonl(file, entries);
          await commitStore(root, `status #${target} -> ${next}`);
          return { id: target, status: next, topic: found.slug };
        }),
      );
    },

    async archiveTopic(slug, opts = {}) {
      maintainerGuard(opts.maintainer, 'archive');
      const topic = normalizeTopic(requireString(slug, 'archive: pass a topic slug'));
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          if (!fs.existsSync(topicFile(topic))) throw new ForumError(`no active topic '${topic}'`);
          const count = readJsonl(topicFile(topic)).length;
          fs.mkdirSync(archiveDir(), { recursive: true });
          fs.renameSync(topicFile(topic), topicFile(topic, true));
          await commitStore(root, `archive ${topic} (${count} entries)`);
          return { topic, entries: count };
        }),
      );
    },

    async show(opts = {}) {
      if (needsInit()) await enqueueMutation(() => withStoreLock(root, () => ensure()));
      if (opts.id !== undefined) {
        const id = integerId(opts.id, 'show');
        const found = findEverywhere(id);
        if (!found) throw new ForumError(`no entry #${id}`);
        const entries = readJsonl(fileFor(found));
        const depth = depthLevels(opts.depth);
        if (!Number.isFinite(depth)) return `${renderEntry(entries, found.entry).join('\n')}\n`;
        if (depth === 0) return `${renderEntry(entries, found.entry, '', 0).join('\n')}\n`;
        return `${renderNeighborhood(entries, found.entry, depth).join('\n')}\n`;
      }
      const topic = normalizeTopic(requireString(opts.topic, 'show: pass a topic slug or post id'));
      const { entries, archived } = loadTopic(topic);
      if (entries.length === 0) return `no entries on ${topic} yet\n`;
      const roots = statusFilteredRoots(
        entries.filter((x) => !x.parent_id),
        opts.status,
      );
      if (roots.length === 0 && opts.status !== undefined && opts.status !== 'all') {
        return `no ${opts.status} threads on ${topic}\n`;
      }
      const lines = [`== ${topic}${archived ? ' (archived)' : ''} ==`, ''];
      for (const e of roots) lines.push(...renderEntry(entries, e), '');
      return `${lines.join('\n')}\n`;
    },

    async list(opts = {}) {
      if (needsInit()) await enqueueMutation(() => withStoreLock(root, () => ensure()));
      const entries = loadAll(false);
      const status = opts.status !== undefined ? checkStatus(opts.status) : null;
      const kind = opts.kind !== undefined ? checkKind(opts.kind) : null;
      const openOnly = opts.open === true;
      const filtered = entries.filter((e) => {
        if (status && e.status !== status) return false;
        if (openOnly && e.status !== 'open' && e.status !== 'confirmed') return false;
        if (kind && e.kind !== kind) return false;
        if (!kind && e.parent_id) return false;
        return true;
      });
      if (filtered.length === 0) return 'no matching entries\n';
      const lines = filtered
        .slice()
        .sort((a, b) => b.ts - a.ts)
        .map(
          (e) =>
            `#${e.id} [${e.kind}] [${e.status}] ${e.topic} — ${e.title} (${repliesOf(entries, e.id).length} replies)`,
        );
      return `${lines.join('\n')}\n`;
    },

    async topics() {
      if (needsInit()) await enqueueMutation(() => withStoreLock(root, () => ensure()));
      return `${topicsOverview()}\n`;
    },

    async digest(opts = {}) {
      if (needsInit()) await enqueueMutation(() => withStoreLock(root, () => ensure()));
      const since = opts.since !== undefined ? parseSince(String(opts.since)) : 0;
      const statusFilter = opts.status !== undefined ? checkStatus(opts.status) : null;
      const onlyTopic = opts.topic !== undefined ? normalizeTopic(String(opts.topic)) : null;
      const days = daysWindow(opts.days);
      const groups = new Map();
      for (const slug of activeSlugs()) {
        if (onlyTopic && slug !== onlyTopic) continue;
        const entries = readJsonl(topicFile(slug));
        const roots = entries.filter((e) => !e.parent_id);
        const picked = roots.filter((e) => e.ts >= since && (!statusFilter || e.status === statusFilter));
        if (picked.length === 0) continue;
        picked.sort((a, b) => {
          const sa = a.status === 'confirmed' ? 0 : 1;
          const sb = b.status === 'confirmed' ? 0 : 1;
          if (sa !== sb) return sa - sb;
          const ka = KIND_WEIGHT[a.kind] ?? 9;
          const kb = KIND_WEIGHT[b.kind] ?? 9;
          if (ka !== kb) return ka - kb;
          const ra = repliesOf(entries, a.id).length;
          const rb = repliesOf(entries, b.id).length;
          if (ra !== rb) return rb - ra;
          return b.ts - a.ts;
        });
        groups.set(slug, { entries, picked });
      }
      if (groups.size === 0) {
        return opts.since !== undefined ? `nothing new since ${opts.since}\n` : 'nothing on the board\n';
      }
      const now = Date.now();
      const lines = [];
      const telemetry = telemetryDb ? loadTelemetry(telemetryDb, days) : null;
      for (const [slug, { entries, picked }] of groups) {
        lines.push(`== ${slug} ==`);
        if (slug.startsWith('tool:')) {
          const tl = telemetryLine(telemetry, slug.slice(5));
          if (tl) lines.push(`  ${tl}`);
        }
        for (const e of picked) {
          const refs = threadHasRef(entries, e) ? ' →fix-logged' : '';
          lines.push(
            `  #${e.id} [${e.kind}] [${e.status}] ${repliesOf(entries, e.id).length} replies ${fmtAge(e.ts, now)}${refs} ${e.title}`,
          );
        }
        const unresolved = picked.filter((e) => e.status === 'confirmed' && !threadHasRef(entries, e)).length;
        if (unresolved > 0) lines.push(`  worklist: ${unresolved} confirmed without fix ref`);
        lines.push('');
      }
      const questions = [];
      for (const { entries } of groups.values()) questions.push(...openQuestions(entries));
      if (questions.length > 0) {
        lines.push('== open maintainer questions ==');
        for (const e of questions) lines.push(`  #${e.id} ${e.title}`);
      }
      return `${lines.join('\n')}\n`;
    },

    async search(opts = {}) {
      const q = requireString(opts.query, 'search: pass a query').toLowerCase();
      if (needsInit()) await enqueueMutation(() => withStoreLock(root, () => ensure()));
      const entries = loadAll(opts.all === true);
      const statusPred = rootStatusPredicate(opts.status);
      const byId = new Map(entries.map((e) => [e.id, e]));
      const threadRootStatusOf = (e) => {
        let cur = e;
        const seen = new Set();
        while (cur.parent_id && !seen.has(cur.id)) {
          seen.add(cur.id);
          const parent = byId.get(cur.parent_id);
          if (!parent) break;
          cur = parent;
        }
        return cur.status;
      };
      const hits = entries.filter((e) => {
        if (statusPred && !statusPred(threadRootStatusOf(e))) return false;
        return [e.title, e.body, e.topic, e.grounding?.excerpt]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(q);
      });
      if (hits.length === 0) return 'no matches\n';
      const lines = hits.map(
        (e) => `#${e.id} [${e.kind}] [${e.status}] ${e.topic} — ${e.title || e.body.slice(0, 60)}`,
      );
      return `${lines.join('\n')}\n`;
    },

    async exportTopic(opts = {}) {
      const slug = normalizeTopic(requireString(opts.topic, 'export: pass a topic slug'));
      if (needsInit()) await enqueueMutation(() => withStoreLock(root, () => ensure()));
      const includeArchived = opts.all === true;
      const hasActive = fs.existsSync(topicFile(slug));
      const hasArchived = fs.existsSync(topicFile(slug, true));
      if (!hasActive && !hasArchived) throw new ForumError(`no topic '${slug}'`);
      const file = hasActive ? topicFile(slug) : topicFile(slug, true);
      let entries = readJsonl(file);
      if (includeArchived && hasArchived && hasActive)
        entries = entries.concat(readJsonl(topicFile(slug, true)));
      const statusFilter = opts.status !== undefined ? checkStatus(opts.status) : null;
      if (statusFilter) entries = entries.filter((e) => e.status === statusFilter);
      if (opts.open === true) entries = unresolvedThreadEntries(entries);
      if (opts.json === true) return entries;
      const lines = [
        `# forum export: ${slug}${!hasActive ? ' (archived)' : ''}`,
        `entries: ${entries.length}`,
        '',
      ];
      for (const e of entries.filter((x) => !x.parent_id)) lines.push(...renderEntry(entries, e), '');
      return `${lines.join('\n')}\n`;
    },

    async stats(opts = {}) {
      const days = daysWindow(opts.days);
      const rows = telemetryDb ? loadTelemetry(telemetryDb, days) : null;
      if (rows === null) {
        return `telemetry unavailable (no readable studio.db at ${telemetryDb ?? 'telemetry db not configured'})\n`;
      }
      if (rows.length === 0) return `no tool usage in the last ${days} day(s)\n`;
      if (needsInit()) await enqueueMutation(() => withStoreLock(root, () => ensure()));
      const slugs = new Set(activeSlugs());
      const lines = [telemetryHeader(days)];
      for (const r of rows) {
        const pct = r.calls > 0 ? ((r.errors / r.calls) * 100).toFixed(1) : '0.0';
        const topic = `tool:${r.tool}`;
        lines.push(statsRow(r, pct, topic, slugs));
      }
      return `${lines.join('\n')}\n`;
    },
  };
  return store;
}

export async function runSelftest({ dir } = {}) {
  const ownsBase = !dir;
  const base = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'forum-selftest-'));
  const legacyRoot = path.join(base, 'legacy');
  const freshRoot = path.join(base, 'fresh');
  const teleDb = path.join(base, 'telemetry.db');
  const prevGit = process.env.FORUM_GIT;
  const prevMaint = process.env.FORUM_MAINTAINER;
  const caught = (p) =>
    p.then(
      () => null,
      (e) => e,
    );
  const gitLog = (d) => runGit(d, ['log', '--oneline']);
  const idsUnder = (...dirs) => {
    const ids = [];
    for (const d of dirs) {
      if (!fs.existsSync(d)) continue;
      for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.jsonl'))) {
        ids.push(...readJsonl(path.join(d, f)).map((e) => e.id));
      }
    }
    return ids;
  };
  try {
    fs.mkdirSync(legacyRoot, { recursive: true });
    fs.writeFileSync(
      path.join(legacyRoot, 'entries.jsonl'),
      `${[
        JSON.stringify({
          id: 1,
          topic: 'tool:grep',
          kind: 'broken',
          title: 'legacy1',
          body: 'b',
          author: 'a',
          status: 'open',
          ts: 1,
        }),
        JSON.stringify({
          id: 2,
          topic: 'misc',
          kind: 'note',
          title: 'legacy2',
          body: 'b',
          author: 'a',
          status: 'open',
          ts: 2,
        }),
      ].join('\n')}\n`,
    );
    const legacy = createForumStore({ dir: legacyRoot });
    await legacy.list({});
    assert(fs.existsSync(path.join(legacyRoot, 'topics', 'tool:grep.jsonl')), 'legacy split into topic file');
    assert(fs.existsSync(path.join(legacyRoot, 'entries.jsonl.migrated')), 'legacy file renamed');
    const legacyGrep = await legacy.exportTopic({ topic: 'tool:grep', json: true });
    const legacyMisc = await legacy.exportTopic({ topic: 'misc', json: true });
    assert(legacyGrep.length === 1 && legacyMisc.length === 1, 'legacy entries loaded after migration');
    assert(
      fs.readFileSync(path.join(legacyRoot, 'seq'), 'utf8').trim() === '3',
      'seq initialized from legacy max',
    );
    assert(gitLog(legacyRoot).includes('migrate legacy entries.jsonl (2 entries)'), 'migration committed');
    const legacyShow = await legacy.show({ topic: 'tool:grep' });
    assert(legacyShow.includes('legacy1'), 'legacy entry renders');
    fs.rmSync(legacyRoot, { recursive: true, force: true });

    const fresh = createForumStore({ dir: freshRoot });
    const first = await fresh.post({
      topic: 'tool:grep',
      kind: 'broken',
      title: 't1',
      body: 'b1',
      excerpt: 'call failed: X',
    });
    assert(fs.existsSync(path.join(freshRoot, '.git')), 'store is a git repo');
    assert(gitLog(freshRoot).includes('post #1 to tool:grep'), 'post committed');
    assert(runGit(freshRoot, ['status', '--porcelain']).trim() === '', 'tree clean after post commit');
    assert(
      (await caught(
        fresh.post({ topic: 'tool:workflow', kind: 'broken', title: 'ng', body: 'b' }),
      )) instanceof ForumError,
      'tool topic without excerpt must fail',
    );
    assert(
      (await caught(
        fresh.post({ topic: 'skill:pdca', kind: 'confusing', title: 'sk', body: 'b' }),
      )) instanceof ForumError,
      'skill topic without excerpt must fail',
    );
    const skillPost = await fresh.post({
      topic: 'skill:pdca',
      kind: 'confusing',
      title: 'sk1',
      body: 'b',
      excerpt: 'SKILL.md step 2 says X',
    });
    await fresh.post({ topic: 'conventions', kind: 'note', title: 't2', body: 'b2' });

    const conventionsBefore = await fresh.exportTopic({ topic: 'conventions', json: true });
    const conventionsId = conventionsBefore[0].id;
    const jobs = [];
    for (let i = 0; i < 4; i++) {
      jobs.push(
        fresh.post({ topic: 'conventions', kind: 'note', title: `conc-${i}`, body: `concurrent body ${i}` }),
      );
    }
    jobs.push(fresh.reply({ id: conventionsId, body: 'concurrent reply A' }));
    jobs.push(fresh.reply({ id: conventionsId, body: 'concurrent reply B' }));
    const results = await Promise.all(jobs);
    const failedRuns = results.filter((r) => r instanceof ForumError);
    assert(
      failedRuns.length === 0,
      `all concurrent mutations succeed (${failedRuns.map((r) => r.message).join('; ')})`,
    );
    const concEntries = await fresh.exportTopic({ topic: 'conventions', json: true });
    const concIds = concEntries.map((e) => e.id);
    const maxId = Math.max(...concIds);
    const missing = [];
    for (let i = conventionsId + 1; i <= maxId; i++) if (!concIds.includes(i)) missing.push(i);
    assert(missing.length === 0, `no id gaps after concurrent mutations (missing: ${missing.join(',')})`);
    assert(
      concEntries.filter((e) => String(e.body).startsWith('concurrent ')).length === 6,
      'all 6 concurrent entries persisted',
    );
    assert(
      runGit(freshRoot, ['status', '--porcelain']).trim() === '',
      'tree clean after concurrent mutations',
    );
    const repliesToRoot = concEntries.filter((e) => e.parent_id === conventionsId);
    assert(repliesToRoot.length === 2, `both concurrent replies on the root (${repliesToRoot.length})`);
    const nestedReply = await fresh.reply({
      id: repliesToRoot[0].id,
      body: 'nested reply verdict: persists',
    });
    assert(
      (await fresh.exportTopic({ topic: 'conventions', json: true })).some(
        (e) => e.id === nestedReply.id && e.parent_id === repliesToRoot[0].id,
      ),
      'reply to a reply persists',
    );
    assert(
      gitLog(freshRoot).includes(`reply #${nestedReply.id} to #${repliesToRoot[0].id}`),
      'nested reply committed',
    );

    await fresh.reply({ id: first.id, body: 'same happens for me', kind: 'works' });
    const withRef = await fresh.reply({
      id: first.id,
      body: 'fixed on branch forum',
      kind: 'proposal',
      ref: 'abc1234',
    });
    assert(withRef.ref === 'abc1234', 'reply ref stored');
    const grepEntries = await fresh.exportTopic({ topic: 'tool:grep', json: true });
    assert(grepEntries.length === 3, `grep topic entry count ${grepEntries.length}`);
    const allIds = idsUnder(path.join(freshRoot, 'topics'));
    assert(new Set(allIds).size === allIds.length, 'ids globally unique across topic files');
    const pdcaEntries = await fresh.exportTopic({ topic: 'skill:pdca', json: true });
    assert(
      pdcaEntries.find((e) => e.id === skillPost.id)?.grounding?.excerpt === 'SKILL.md step 2 says X',
      'skill grounding stored',
    );
    const pdcaDigest = await fresh.digest({ topic: 'skill:pdca' });
    assert(pdcaDigest.includes('sk1'), 'digest renders');
    const grepDigest = await fresh.digest({ topic: 'tool:grep' });
    assert(grepDigest.includes('fix-logged'), 'thread ref detected in digest');
    assert(
      (await caught(fresh.setStatus(first.id, 'confirmed'))) instanceof ForumError,
      'status without maintainer must fail',
    );
    assert(
      (await caught(fresh.setStatus(first.id, 'confirmed', {}))) instanceof ForumError,
      'status with empty opts must fail',
    );
    process.env.FORUM_MAINTAINER = '1';
    assert(
      (await caught(fresh.setStatus(first.id, 'confirmed'))) instanceof ForumError,
      'status must stay gated even with maintainer env set',
    );
    delete process.env.FORUM_MAINTAINER;
    await fresh.setStatus(first.id, 'confirmed', { maintainer: true });
    assert(gitLog(freshRoot).includes(`status #${first.id} -> confirmed`), 'status committed');
    assert(
      (await caught(fresh.archiveTopic('conventions'))) instanceof ForumError,
      'archive without maintainer must fail',
    );
    await fresh.setStatus(skillPost.id, 'addressed', { maintainer: true });
    const openPdca = await fresh.exportTopic({ topic: 'skill:pdca', json: true, open: true });
    assert(
      Array.isArray(openPdca) && openPdca.length === 0,
      'export --open drops addressed root with its replies',
    );
    const openGrep = await fresh.exportTopic({ topic: 'tool:grep', json: true, open: true });
    assert(
      Array.isArray(openGrep) && openGrep.length === 3,
      'export --open keeps confirmed root with full subtree',
    );
    assert(
      openGrep.some((e) => e.id === first.id) &&
        openGrep.every((e) => e.parent_id === undefined || e.parent_id === first.id),
      'export --open threads are self-contained',
    );
    const openList = await fresh.list({ open: true });
    assert(openList.includes('t1') && !openList.includes('sk1'), 'list --open shows unresolved roots only');
    const overview1 = await fresh.topics();
    const grepRow = overview1.match(/^tool:grep\s+(\d+)\s+(\d+)/m);
    assert(
      grepRow && grepRow[1] === '1' && grepRow[2] === '3',
      'topics overview counts unresolved roots only',
    );
    assert(overview1.includes('tool:forum'), 'seeded tool topic listed');
    assert(overview1.includes('skill:pdca'), 'seeded skill topic listed');
    await fresh.digest({});
    await fresh.digest({ since: '7d' });

    {
      const db = new DatabaseSync(teleDb);
      db.exec(
        'CREATE TABLE tool_usage (tool_name TEXT, day TEXT, calls INTEGER, errors INTEGER, PRIMARY KEY (tool_name, day))',
      );
      db.prepare("INSERT INTO tool_usage VALUES ('grep', date('now'), 10, 2)").run();
      db.prepare("INSERT INTO tool_usage VALUES ('grep', date('now', '-21 days'), 5, 1)").run();
      db.close();
    }
    const tele = createForumStore({ dir: freshRoot, telemetryDb: teleDb });
    const digestOut = await tele.digest({ topic: 'tool:grep' });
    assert(
      digestOut.includes('telemetry: 10 calls, 2 errors (20%)'),
      'digest joins telemetry over the default 7d window',
    );
    const digestDaysOut = await tele.digest({ topic: 'tool:grep', days: '30' });
    assert(
      digestDaysOut.includes('telemetry: 15 calls, 3 errors (20%)'),
      'digest days param widens the telemetry window',
    );

    process.env.FORUM_GIT = '0';
    await fresh.post({ topic: 'gitoff', kind: 'note', title: 'g1', body: 'b' });
    if (prevGit === undefined) delete process.env.FORUM_GIT;
    else process.env.FORUM_GIT = prevGit;
    assert(!gitLog(freshRoot).includes('gitoff'), 'FORUM_GIT=0 skips commits');

    await fresh.archiveTopic('conventions', { maintainer: true });
    assert(
      !fs.existsSync(path.join(freshRoot, 'topics', 'conventions.jsonl')) &&
        fs.existsSync(path.join(freshRoot, 'archive', 'conventions.jsonl')),
      'archive moved file',
    );
    assert(gitLog(freshRoot).includes('archive conventions'), 'archive committed');
    assert(runGit(freshRoot, ['status', '--porcelain']).trim() === '', 'tree clean at end');
    const overview = await fresh.topics();
    assert(!/^conventions\s/m.test(overview), 'archived topic out of overview rows');
    assert(overview.includes('archived: conventions'), 'archived topics summarized in footer');
    const archivedShow = await fresh.show({ topic: 'conventions' });
    assert(
      archivedShow.includes('(archived)') && archivedShow.includes('t2'),
      'archived topic still renders',
    );
    assert((await fresh.search({ query: 't2' })).includes('no matches'), 'search active excludes archived');
    const allExport = await fresh.exportTopic({ topic: 'conventions', json: true, all: true });
    assert(allExport.length === 8, 'archived topic reachable via export');

    const runRoot = await fresh.startRun({
      title: 'upgrade job',
      body: JSON.stringify({ name: 'upgrade' }),
      authorInfo: { role: 'engine', session: 'main-session' },
    });
    assert(runRoot.run === runRoot.id && runRoot.kind === 'plan', 'run root carries run field and plan kind');
    assert(runRoot.topic === `run-${runRoot.id}`, 'run root topic is its slug');
    const roster = await fresh.runPost({
      run: runRoot.id,
      kind: 'roster',
      body: 'node build',
      authorInfo: { role: 'engine', node: 'build', item: 'a', model: 'm1' },
    });
    const promptEntry = await fresh.runPost({
      run: runRoot.id,
      kind: 'prompt',
      body: 'do the thing',
      authorInfo: { role: 'child', node: 'build', session: 'child-1' },
    });
    const note = await fresh.runPost({
      run: runRoot.id,
      kind: 'question',
      body: 'which port?',
      replyTo: promptEntry.id,
      authorInfo: { role: 'child', node: 'build' },
    });
    const resultEntry = await fresh.runPost({ run: runRoot.id, kind: 'result', body: 'all green' });
    const summaryEntry = await fresh.runPost({ run: runRoot.id, kind: 'summary', body: 'done' });
    assert(
      note.parent_id === promptEntry.id && note.run === runRoot.id,
      'run note replies within its thread',
    );
    assert(
      resultEntry.kind === 'result' && summaryEntry.kind === 'summary',
      'engine kinds stored on run posts',
    );
    assert(
      roster.author_info.role === 'engine' && promptEntry.author_info.role === 'child',
      'author_info stored on run posts',
    );
    const thread = await fresh.runThread(runRoot.id);
    assert(thread.entries.length === 6 && thread.archived === false, 'run thread flat read');
    const runShow0 = await fresh.show({ id: runRoot.id });
    assert(
      runShow0.includes('upgrade job') &&
        runShow0.includes('role: engine') &&
        runShow0.includes('which port?'),
      'show {id} without depth renders the full subtree (additive store default)',
    );
    const runShow1 = await fresh.show({ id: runRoot.id, depth: 1 });
    assert(
      runShow1.includes('node build') && !runShow1.includes('which port?'),
      'show {id, depth:1} renders run children but not grandchildren',
    );
    const runShow = await fresh.show({ id: runRoot.id, depth: 2 });
    assert(
      runShow.includes('node build') && runShow.includes('which port?') && runShow.includes('all green'),
      'show {id, depth} renders the run neighborhood across levels',
    );

    const runToken = 'RUNTOKEN-xyzzy';
    await fresh.runPost({ run: runRoot.id, kind: 'fyi', body: `secret ${runToken} body` });
    assert(!(await fresh.list({})).includes(runToken), 'run entries invisible to list');
    assert(!(await fresh.topics()).includes(runToken), 'run entries invisible to topics');
    assert(!(await fresh.digest({})).includes(runToken), 'run entries invisible to digest');
    assert(!(await fresh.search({ query: runToken })).includes(runToken), 'run entries invisible to search');
    assert(
      !(await fresh.search({ query: runToken, all: true })).includes(runToken),
      'run entries invisible to search --all',
    );

    const otherRun = await fresh.startRun({ title: 'second run', body: 'b' });
    await fresh.archiveRun(runRoot.id);
    assert(
      !fs.existsSync(path.join(freshRoot, 'runs', `run-${runRoot.id}.jsonl`)) &&
        fs.existsSync(path.join(freshRoot, 'runs', 'archive', `run-${runRoot.id}.jsonl`)),
      'run archive moved the file',
    );
    const archivedThread = await fresh.runThread(runRoot.id);
    assert(
      archivedThread.archived === true && archivedThread.entries.length === 7,
      'archived run still readable',
    );
    assert(gitLog(freshRoot).includes(`archive run run-${runRoot.id}`), 'run archive committed');
    assert(otherRun.id > runRoot.id, 'run ids come from the global sequence');

    const afterArchive = await fresh.post({ topic: 'postruns', kind: 'note', title: 'after', body: 'b' });
    const allDirs = [
      path.join(freshRoot, 'topics'),
      path.join(freshRoot, 'archive'),
      path.join(freshRoot, 'runs'),
      path.join(freshRoot, 'runs', 'archive'),
    ];
    const universe = idsUnder(...allDirs);
    assert(
      new Set(universe).size === universe.length,
      'ids unique across topics + archive + runs + runs/archive',
    );
    const maxAll = Math.max(...universe);
    const gapIds = [];
    for (let i = 1; i <= maxAll; i++) if (!universe.includes(i)) gapIds.push(i);
    assert(gapIds.length === 0, `no id gaps across namespaces (missing: ${gapIds.join(',')})`);
    assert(afterArchive.id === maxAll, 'global sequence counts runs');
    const seqValue = Number.parseInt(fs.readFileSync(path.join(freshRoot, 'seq'), 'utf8').trim(), 10);
    assert(seqValue === maxAll, 'seq file tracks the global max');

    const big = 'x'.repeat(BODY_LIMIT + 4321);
    const truncated = await fresh.post({
      topic: 'bigpost',
      kind: 'note',
      title: 'big',
      body: big,
      truncatePointer: '/tmp/forum-full-body.txt',
    });
    assert(truncated.body.length < big.length, 'oversized body truncated');
    assert(
      truncated.body.endsWith('… [truncated — full text: /tmp/forum-full-body.txt]'),
      'truncation names the pointer',
    );
    const small = await fresh.post({ topic: 'bigpost', kind: 'note', title: 'small', body: 'tiny' });
    assert(small.body === 'tiny', 'small bodies untouched');

    assert(
      (await caught(fresh.post({ topic: 'bad', kind: 'nope', title: 'x', body: 'b' }))) instanceof ForumError,
      'invalid kind rejected',
    );
    assert(
      (await caught(fresh.setStatus(1, 'nope', { maintainer: true }))) instanceof ForumError,
      'invalid status rejected',
    );
    assert(
      (await caught(
        fresh.post({ topic: 'ok', kind: 'note', title: 'x', body: 'b', authorInfo: { role: 'root' } }),
      )) instanceof ForumError,
      'invalid author_info role rejected',
    );
    const infoPost = await fresh.post({
      topic: 'ok',
      kind: 'note',
      title: 'with info',
      body: 'b',
      author: 'main session',
      authorInfo: { role: 'main', session: 's1' },
    });
    assert(
      infoPost.author_info.role === 'main' &&
        infoPost.author_info.session === 's1' &&
        infoPost.author_info.node === undefined,
      'author_info keeps only supplied keys',
    );

    fs.rmSync(freshRoot, { recursive: true, force: true });
  } finally {
    for (const d of [legacyRoot, freshRoot]) fs.rmSync(d, { recursive: true, force: true });
    if (ownsBase) fs.rmSync(base, { recursive: true, force: true });
    if (prevGit === undefined) delete process.env.FORUM_GIT;
    else process.env.FORUM_GIT = prevGit;
    if (prevMaint === undefined) delete process.env.FORUM_MAINTAINER;
    else process.env.FORUM_MAINTAINER = prevMaint;
  }
  process.stdout.write('SELFTEST PASS\n');
}
