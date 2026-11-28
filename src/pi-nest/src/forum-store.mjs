import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const BODY_LIMIT = 256 * 1024;

const AUTHOR_ROLES = ['main', 'engine', 'child', 'human'];
const AUTHOR_INFO_KEYS = ['role', 'session', 'node', 'item', 'model'];
const GROUNDED_PREFIXES = ['tool:', 'skill:'];
const GIT_IDENTITY = { name: 'forum', email: 'forum@sf.local' };
const GITIGNORE = `${['.lock/', '*.tmp-*'].join('\n')}\n`;
const LOCK_STALE_MS = 30000;
const SCHEMA_VERSION = '2';
const TAG_RE = /^[a-z0-9][a-z0-9:\-_]*$/;
const FILTER_OPS = ['AND', 'OR', 'NOT'];
const SCHEMA_SQL = [
  'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);',
  'CREATE TABLE topics (',
  '  id INTEGER PRIMARY KEY,',
  '  slug TEXT NOT NULL UNIQUE,',
  '  title TEXT NOT NULL,',
  '  created_ts INTEGER NOT NULL,',
  '  last_ts INTEGER NOT NULL,',
  '  entry_count INTEGER NOT NULL,',
  '  reply_count INTEGER NOT NULL,',
  '  author TEXT',
  ');',
  'CREATE TABLE topic_tags (topic_id INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (topic_id, tag));',
  'CREATE INDEX idx_topic_tags_tag ON topic_tags(tag);',
  'CREATE TABLE posts (id INTEGER PRIMARY KEY, topic_id INTEGER NOT NULL, ts INTEGER NOT NULL);',
  'CREATE INDEX idx_posts_topic ON posts(topic_id);',
  'CREATE TABLE tag_groups (group_name TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (group_name, tag));',
  'CREATE INDEX idx_tag_groups_tag ON tag_groups(tag);',
].join('\n');
const INDEX_TABLES = ['meta', 'topics', 'topic_tags', 'posts', 'tag_groups'];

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

function authorInfoLine(info) {
  return AUTHOR_INFO_KEYS.filter((k) => info[k] !== undefined)
    .map((k) => `${k}: ${info[k]}`)
    .join(' · ');
}

function renderEntry(entries, e, indent = '', levels = Number.POSITIVE_INFINITY) {
  const head = `${indent}#${e.id} ${e.slug}${e.title ? ` — ${e.title}` : ''}`;
  const lines = [head];
  lines.push(`${indent}    ${fmtDate(e.ts)} · ${e.author}`);
  if (e.author_info && typeof e.author_info === 'object')
    lines.push(`${indent}    ${authorInfoLine(e.author_info)}`);
  if (Array.isArray(e.tags) && e.tags.length > 0 && (e.parent_id === null || e.parent_id === undefined))
    lines.push(`${indent}    tags: ${e.tags.join(', ')}`);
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
    `${indent}${marker} #${e.id} ${e.author}${e.title ? ` — ${e.title}` : ''}`,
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

function requireString(value, message) {
  if (typeof value !== 'string' || !value.trim()) throw new ForumError(message);
  return value.trim();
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

function applyBodyCap(body, pointer) {
  if (typeof body !== 'string' || body.length <= BODY_LIMIT) return body;
  let end = BODY_LIMIT;
  const hi = body.charCodeAt(end - 1);
  const lo = end < body.length ? body.charCodeAt(end) : 0;
  if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) end -= 1;
  const ptr = typeof pointer === 'string' && pointer.trim() ? pointer.trim() : '(no pointer supplied)';
  return `${body.slice(0, end)}\n… [truncated — full text: ${ptr}]`;
}

function normalizeTag(tag) {
  if (typeof tag !== 'string') throw new ForumError('tags must be an array of strings');
  const t = tag.trim().toLowerCase();
  if (!TAG_RE.test(t)) {
    throw new ForumError(
      `invalid tag '${tag}' (tags match [a-z0-9][a-z0-9:-_]* after lowercase normalization)`,
    );
  }
  return t;
}

function normalizeTagList(value, what) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ForumError(`${what}: tags must be an array of strings`);
  return [...new Set(value.map((t) => normalizeTag(t)))];
}

function titleSlug(title) {
  const s = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return s || 'topic';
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
  return `${'tool'.padEnd(20)}${`calls (${days}d)`.padStart(12)}${'errors'.padStart(8)}${'err%'.padStart(6)}%  forum`;
}

function filterError(pos, message) {
  return new ForumError(`filter parse error at position ${pos}: ${message}`);
}

function tokenizeFilter(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', pos: i });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', pos: i });
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      let value = '';
      let closed = false;
      while (i < src.length) {
        if (src[i] === quote) {
          closed = true;
          i += 1;
          break;
        }
        value += src[i];
        i += 1;
      }
      if (!closed) throw filterError(start, `unterminated quote (missing closing ${quote})`);
      tokens.push({ type: 'atom', value, pos: start });
      continue;
    }
    const m = /^[A-Za-z0-9:\-_]+/.exec(src.slice(i));
    if (!m) throw filterError(i, `unexpected character '${ch}'`);
    tokens.push({ type: 'word', value: m[0], pos: i });
    i += m[0].length;
  }
  return tokens;
}

function normalizeFilterAtom(token) {
  const value = token.value.trim().toLowerCase();
  if (!TAG_RE.test(value)) {
    throw filterError(token.pos, `invalid tag '${token.value}' (tags match [a-z0-9][a-z0-9:-_]*)`);
  }
  return value;
}

function parseFilter(src) {
  const tokens = tokenizeFilter(src);
  if (tokens.length === 0) return null;
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (tok, name) => tok?.type === 'word' && tok.value.toUpperCase() === name;
  const parseOr = () => {
    let node = parseAnd();
    while (isOp(peek(), 'OR')) {
      pos += 1;
      node = { or: [node, parseAnd()] };
    }
    return node;
  };
  const parseAnd = () => {
    let node = parseNot();
    while (isOp(peek(), 'AND')) {
      pos += 1;
      node = { and: [node, parseNot()] };
    }
    return node;
  };
  const parseNot = () => {
    if (isOp(peek(), 'NOT')) {
      pos += 1;
      return { not: parseNot() };
    }
    return parsePrimary();
  };
  const parsePrimary = () => {
    const tok = peek();
    if (!tok) throw filterError(src.length, 'unexpected end of expression');
    if (tok.type === 'lparen') {
      pos += 1;
      const node = parseOr();
      const close = peek();
      if (close?.type !== 'rparen') throw filterError(tok.pos, 'unbalanced parenthesis');
      pos += 1;
      return node;
    }
    if (tok.type === 'rparen') throw filterError(tok.pos, 'unexpected )');
    if (tok.type === 'word' && FILTER_OPS.includes(tok.value.toUpperCase())) {
      throw filterError(tok.pos, `operator '${tok.value}' where a tag was expected`);
    }
    pos += 1;
    return { tag: normalizeFilterAtom(tok) };
  };
  const root = parseOr();
  if (pos < tokens.length) {
    const tok = tokens[pos];
    const what = tok.type === 'rparen' ? ')' : tok.type === 'lparen' ? '(' : tok.value;
    throw filterError(tok.pos, `unexpected token '${what}'`);
  }
  return root;
}

function compileFilter(ast) {
  const params = {};
  const atomParams = new Map();
  const paramFor = (tag) => {
    if (!atomParams.has(tag)) {
      atomParams.set(tag, `t${atomParams.size}`);
      params[atomParams.get(tag)] = tag;
    }
    return atomParams.get(tag);
  };
  const walk = (node) => {
    if (node.tag !== undefined) {
      return `EXISTS (SELECT 1 FROM topic_tags tt WHERE tt.topic_id = t.id AND tt.tag = :${paramFor(node.tag)})`;
    }
    if (node.not !== undefined) return `(NOT ${walk(node.not)})`;
    if (node.and !== undefined) return `(${node.and.map(walk).join(' AND ')})`;
    if (node.or !== undefined) return `(${node.or.map(walk).join(' OR ')})`;
    throw new Error('unreachable filter node');
  };
  return { sql: walk(ast), params, atoms: [...atomParams.keys()] };
}

function filterString(filter) {
  if (filter === undefined || filter === null) return '';
  if (typeof filter !== 'string') throw new ForumError('filter must be a string expression');
  return filter.trim();
}

function buildTopicQuery(filter, includeArchived) {
  const echo = filterString(filter);
  const ast = echo ? parseFilter(echo) : null;
  const compiled = ast ? compileFilter(ast) : null;
  const atoms = compiled ? compiled.atoms : [];
  const mentionsArchived = atoms.includes('archived');
  const excludeArchived = !includeArchived && !mentionsArchived;
  let sql = compiled ? compiled.sql : null;
  if (excludeArchived) {
    const guard =
      "NOT EXISTS (SELECT 1 FROM topic_tags tta WHERE tta.topic_id = t.id AND tta.tag = 'archived')";
    sql = sql ? `(${sql}) AND ${guard}` : guard;
  }
  return { sql, params: compiled ? compiled.params : {}, atoms, excludeArchived, filterEcho: echo };
}

function editDistance(a, b) {
  const prev = new Array(b.length + 1);
  const cur = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j];
  }
  return prev[b.length];
}

function closestTags(atom, known) {
  const scored = known
    .map((t) => ({ t, d: editDistance(atom, t) }))
    .filter((x) => x.d <= 4)
    .sort((a, b) => a.d - b.d || (a.t < b.t ? -1 : 1));
  return scored.slice(0, 3).map((x) => x.t);
}

function zeroMatchWarnings(atoms, census) {
  if (atoms.length === 0) return [];
  const counts = new Map(census.map((c) => [c.tag, Number(c.n)]));
  const known = census.map((c) => c.tag);
  const out = [];
  for (const atom of atoms) {
    if ((counts.get(atom) ?? 0) > 0) continue;
    const closest = closestTags(atom, known);
    out.push(
      `warn: atom '${atom}' matches 0 topics${closest.length > 0 ? ` - closest: ${closest.join(', ')}` : ''}`,
    );
  }
  return out;
}

function headerLine(command, count, q, extra = []) {
  const bits = [];
  if (q.filterEcho) bits.push(`filter: ${q.filterEcho}`);
  bits.push(q.excludeArchived ? 'archived excluded' : 'archived included');
  bits.push(...extra);
  return `${command}: ${count}${bits.length > 0 ? ` (${bits.join('; ')})` : ''}`;
}

function renderTopicRow(row, tags, now) {
  return `#${row.id} ${row.title} (${row.reply_count} replies) ${fmtAge(row.last_ts, now)}${
    tags.length > 0 ? ` [${tags.join(', ')}]` : ''
  }`;
}

function runAll(db, sql, params = {}) {
  const stmt = db.prepare(sql);
  return Object.keys(params).length > 0 ? stmt.all(params) : stmt.all();
}

function pagingOffset(opts, command) {
  if (opts.offset === undefined) return 0;
  const n = typeof opts.offset === 'number' ? opts.offset : Number.parseInt(String(opts.offset), 10);
  if (!Number.isInteger(n) || n < 0)
    throw new ForumError(`${command}: offset must be a non-negative integer`);
  return n;
}

function pagingLimit(opts, command) {
  if (opts.limit === undefined) return Number.POSITIVE_INFINITY;
  const n = typeof opts.limit === 'number' ? opts.limit : Number.parseInt(String(opts.limit), 10);
  if (!Number.isInteger(n) || n < 1) throw new ForumError(`${command}: limit must be a positive integer`);
  return n;
}

function applyPaging(lines, opts, command) {
  const offset = pagingOffset(opts, command);
  const limit = pagingLimit(opts, command);
  const out = lines.slice(offset, offset + limit);
  const remaining = lines.length - offset - out.length;
  if (remaining > 0) out.push(`… ${remaining} more lines (${command} offset=${offset + out.length})`);
  if (out.length === 0 && lines.length > 0) out.push(`no lines at offset ${offset} (${command} offset=0)`);
  return out;
}

function isReply(e) {
  return e.parent_id !== null && e.parent_id !== undefined;
}

function indexTopicEntries(db, entries, slug) {
  const root = entries.find((e) => !isReply(e)) ?? entries[0];
  const rootId = Number.isInteger(root?.id) ? root.id : Number.parseInt(slug, 10);
  if (!Number.isInteger(rootId)) return { posts: 0, tags: 0 };
  const tags = [
    ...new Set(
      (Array.isArray(root?.tags) ? root.tags : [])
        .map((t) => String(t).trim().toLowerCase())
        .filter((t) => TAG_RE.test(t)),
    ),
  ];
  const lastTs = entries.reduce((m, e) => Math.max(m, Number(e?.ts) || 0), 0);
  const createdTs = Number(root?.ts) || lastTs;
  db.prepare(
    'INSERT OR REPLACE INTO topics (id, slug, title, created_ts, last_ts, entry_count, reply_count, author) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    rootId,
    slug,
    typeof root?.title === 'string' ? root.title : '',
    createdTs,
    lastTs,
    entries.length,
    entries.filter(isReply).length,
    typeof root?.author === 'string' ? root.author : null,
  );
  const tagStmt = db.prepare('INSERT OR REPLACE INTO topic_tags (topic_id, tag) VALUES (?, ?)');
  for (const t of tags) tagStmt.run(rootId, t);
  const postStmt = db.prepare('INSERT OR REPLACE INTO posts (id, topic_id, ts) VALUES (?, ?, ?)');
  let postCount = 0;
  for (const e of entries) {
    if (!Number.isInteger(e?.id)) continue;
    postStmt.run(e.id, rootId, Number(e?.ts) || lastTs);
    postCount += 1;
  }
  return { posts: postCount, tags: tags.length };
}

const V2_TOPIC_FILE_RE = /^\d+-.+\.jsonl$/;

function looksLikeV1TopicFile(file) {
  if (!V2_TOPIC_FILE_RE.test(path.basename(file))) return true;
  const entries = readJsonl(file);
  const first = entries[0];
  if (!first || typeof first.slug !== 'string') return true;
  return first.kind !== undefined || first.status !== undefined || first.topic !== undefined;
}

export function createForumStore({ dir, telemetryDb = null } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new ForumError('createForumStore: dir is required (resolve it with resolveForumDir first)');
  }
  const root = dir;

  const topicsDir = () => path.join(root, 'topics');
  const seqFile = () => path.join(root, 'seq');
  const dbFile = () => path.join(root, 'meta.db');

  let booted = false;

  const topicFiles = () => {
    if (!fs.existsSync(topicsDir())) return [];
    return fs
      .readdirSync(topicsDir())
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => path.join(topicsDir(), f))
      .sort();
  };

  const scanMaxId = () => {
    let max = 0;
    for (const file of topicFiles()) {
      for (const e of readJsonl(file)) max = Math.max(max, e.id || 0);
    }
    return max;
  };

  const nextGlobalId = () => {
    let n = 0;
    if (fs.existsSync(seqFile())) n = Number.parseInt(fs.readFileSync(seqFile(), 'utf8').trim(), 10) || 0;
    n = Math.max(n, scanMaxId()) + 1;
    fs.writeFileSync(seqFile(), String(n));
    return n;
  };

  const openDbWrite = () => {
    fs.mkdirSync(path.dirname(dbFile()), { recursive: true });
    const db = new DatabaseSync(dbFile());
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('PRAGMA synchronous = FULL');
    return db;
  };

  const withDbRead = (fn) => {
    if (!fs.existsSync(dbFile())) return undefined;
    const db = new DatabaseSync(dbFile(), { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  const readGroupsFromDb = () => {
    try {
      return (
        withDbRead((db) => db.prepare('SELECT group_name AS name, tag AS tag FROM tag_groups').all()) ?? []
      );
    } catch {
      return [];
    }
  };

  const readSchemaVersion = () => {
    try {
      return (
        withDbRead((db) => db.prepare('SELECT value AS value FROM meta WHERE key = ?').get('schema_version'))
          ?.value ?? null
      );
    } catch {
      return null;
    }
  };

  const rebuildIndex = ({ groups }) => {
    const db = openDbWrite();
    try {
      db.exec('BEGIN');
      for (const table of INDEX_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
      db.exec(SCHEMA_SQL);
      const metaStmt = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
      metaStmt.run('schema_version', SCHEMA_VERSION);
      metaStmt.run('rebuilt_at', new Date().toISOString());
      let topicCount = 0;
      let postCount = 0;
      let tagCount = 0;
      for (const file of topicFiles()) {
        const entries = readJsonl(file);
        if (entries.length === 0) {
          process.stderr.write(`forum-store: skipping empty topic file ${path.basename(file)}\n`);
          continue;
        }
        const counts = indexTopicEntries(db, entries, path.basename(file, '.jsonl'));
        topicCount += 1;
        postCount += counts.posts;
        tagCount += counts.tags;
      }
      const groupStmt = db.prepare('INSERT OR IGNORE INTO tag_groups (group_name, tag) VALUES (?, ?)');
      for (const g of groups) groupStmt.run(g.name, g.tag);
      db.exec('COMMIT');
      return {
        topics: topicCount,
        posts: postCount,
        tags: tagCount,
        groups: new Set(groups.map((g) => g.name)).size,
      };
    } finally {
      db.close();
    }
  };

  const detectV1Store = (dirToCheck) => {
    if (!fs.existsSync(dirToCheck) || fs.existsSync(path.join(dirToCheck, 'meta.db'))) return false;
    if (fs.existsSync(path.join(dirToCheck, 'entries.jsonl'))) return true;
    const hasJsonl = (sub) => {
      const p = path.join(dirToCheck, sub);
      return fs.existsSync(p) && fs.readdirSync(p).some((f) => f.endsWith('.jsonl'));
    };
    if (hasJsonl('runs') || hasJsonl('archive')) return true;
    const topicsPath = path.join(dirToCheck, 'topics');
    const files = fs.existsSync(topicsPath)
      ? fs.readdirSync(topicsPath).filter((f) => f.endsWith('.jsonl'))
      : [];
    for (const f of files) {
      if (looksLikeV1TopicFile(path.join(topicsPath, f))) return true;
    }
    return false;
  };

  const archiveV1Store = (dirToArchive) => {
    const parent = path.dirname(dirToArchive);
    const base = path.basename(dirToArchive);
    let target = path.join(parent, `${base}-v1-archive`);
    for (let n = 2; fs.existsSync(target); n++) target = path.join(parent, `${base}-v1-archive-${n}`);
    fs.mkdirSync(parent, { recursive: true });
    fs.renameSync(dirToArchive, target);
    process.stderr.write(
      `forum-store: v1 store found at ${dirToArchive} — moved aside to ${target} (git history included); v2 starts fresh at ${dirToArchive}\n`,
    );
    return target;
  };

  const ensure = async () => {
    try {
      ensureGitRepo(root);
    } catch (err) {
      process.stderr.write(`forum-store: git unavailable (${err.message}); continuing without history\n`);
    }
    let note = null;
    if (!fs.existsSync(dbFile())) {
      if (detectV1Store(root)) {
        const target = archiveV1Store(root);
        try {
          ensureGitRepo(root);
        } catch {
          process.stderr.write(
            'forum-store: git unavailable for the fresh v2 store; continuing without history\n',
          );
        }
        note = `v1 store moved aside to ${target}`;
      }
      const files = topicFiles();
      if (files.length > 0) {
        note =
          'meta.db was missing - index rebuilt from topic files (exclusive groups lost - re-declare them)';
        process.stderr.write(
          `forum-store: meta.db missing - rebuilt index from ${files.length} topic file(s); exclusive group declarations were lost (re-declare them with the group op)\n`,
        );
      }
      rebuildIndex({ groups: [] });
    } else {
      const version = readSchemaVersion();
      if (version !== SCHEMA_VERSION) {
        rebuildIndex({ groups: readGroupsFromDb() });
        note = 'meta.db schema version mismatch - index rebuilt (groups preserved)';
      }
    }
    fs.mkdirSync(topicsDir(), { recursive: true });
    if (note) await commitStore(root, `init forum store (${note})`);
  };

  const ready = async () => {
    if (booted) return;
    await enqueueMutation(() => withStoreLock(root, () => ensure()));
    booted = true;
  };

  const readIndex = async (fn) => {
    await ready();
    let result = withDbRead(fn);
    if (result === undefined) {
      booted = false;
      await ready();
      result = withDbRead(fn);
    }
    return result ?? null;
  };

  const refreshTopicRows = (db, loc) => {
    db.prepare('DELETE FROM topics WHERE id = ?').run(loc.topicId);
    db.prepare('DELETE FROM topic_tags WHERE topic_id = ?').run(loc.topicId);
    db.prepare('DELETE FROM posts WHERE topic_id = ?').run(loc.topicId);
    indexTopicEntries(db, readJsonl(loc.file), loc.slug);
  };

  const locatePost = (id) => {
    const row = withDbRead((db) =>
      db
        .prepare(
          'SELECT t.id AS topic_id, t.slug AS slug FROM posts p JOIN topics t ON t.id = p.topic_id WHERE p.id = ?',
        )
        .get(id),
    );
    if (row) {
      const file = path.join(topicsDir(), `${row.slug}.jsonl`);
      if (fs.existsSync(file)) return { topicId: row.topic_id, slug: row.slug, file, drift: false };
    }
    for (const file of topicFiles()) {
      const entries = readJsonl(file);
      if (!entries.some((e) => e.id === id)) continue;
      const slug = path.basename(file, '.jsonl');
      const root = entries.find((e) => !isReply(e));
      const topicId = Number.isInteger(root?.id) ? root.id : Number.parseInt(slug, 10);
      return { topicId, slug, file, drift: true };
    }
    return null;
  };

  const findTopic = (ref) => {
    const s = String(ref ?? '').trim();
    if (!s) throw new ForumError('topic reference is required (id or slug)');
    const numeric = /^\d+$/.test(s) ? Number.parseInt(s, 10) : null;
    const matches = (slug) =>
      slug === s ||
      slug.endsWith(`-${s}`) ||
      slug.startsWith(`${s}-`) ||
      (numeric !== null && Number.parseInt(slug, 10) === numeric);
    const candidates = new Map();
    for (const row of withDbRead((db) => db.prepare('SELECT id AS id, slug AS slug FROM topics').all()) ??
      []) {
      const file = path.join(topicsDir(), `${row.slug}.jsonl`);
      if (!fs.existsSync(file)) continue;
      if (matches(row.slug)) candidates.set(row.slug, { id: row.id, slug: row.slug, file, drift: false });
    }
    for (const file of topicFiles()) {
      const slug = path.basename(file, '.jsonl');
      if (!matches(slug) || candidates.has(slug)) continue;
      const entries = readJsonl(file);
      const root = entries.find((e) => !isReply(e));
      const id = Number.isInteger(root?.id) ? root.id : Number.parseInt(slug, 10);
      if (Number.isInteger(id)) candidates.set(slug, { id, slug, file, drift: true });
    }
    if (candidates.size === 0 && numeric !== null) {
      const row = withDbRead((db) =>
        db
          .prepare(
            'SELECT t.id AS id, t.slug AS slug FROM posts p JOIN topics t ON t.id = p.topic_id WHERE p.id = ?',
          )
          .get(numeric),
      );
      const file = row ? path.join(topicsDir(), `${row.slug}.jsonl`) : null;
      if (row && file && fs.existsSync(file)) return { id: row.id, slug: row.slug, file, drift: false };
    }
    const list = [...candidates.values()];
    if (list.length === 0) return null;
    if (list.length > 1) {
      const exact = list.find((c) => c.slug === s || c.id === numeric);
      if (!exact) throw new ForumError(`ambiguous topic '${s}': ${list.map((c) => c.slug).join(', ')}`);
      return exact;
    }
    return list[0];
  };

  const groupConflictsInSet = (db, tags) => {
    if (tags.length < 2) return [];
    const placeholders = tags.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT tag AS tag, group_name AS group_name FROM tag_groups WHERE tag IN (${placeholders})`)
      .all(...tags);
    const byGroup = new Map();
    for (const r of rows) {
      if (!byGroup.has(r.group_name)) byGroup.set(r.group_name, new Set());
      byGroup.get(r.group_name).add(r.tag);
    }
    const conflicts = [];
    for (const [name, members] of byGroup) {
      if (members.size >= 2) conflicts.push({ group: name, tags: [...members].sort() });
    }
    return conflicts;
  };

  const store = {
    dir: root,

    async post(opts = {}) {
      const title = requireString(opts.title, 'post: missing title');
      const body = requireString(opts.body, 'post: missing body');
      const tags = normalizeTagList(opts.tags, 'post');
      const grounding = groundingOf(opts);
      const grounded = tags.some((t) => GROUNDED_PREFIXES.some((p) => t.startsWith(p)));
      if (grounded && !grounding?.excerpt) {
        throw new ForumError(
          'grounding required when tags include tool:* or skill:* tags: pass excerpt quoting the relevant tool args/result or skill passage',
        );
      }
      const author = authorOf(opts.author);
      const authorInfo = authorInfoOf(opts.authorInfo);
      const ref = typeof opts.ref === 'string' && opts.ref.trim() ? opts.ref.trim() : null;
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const db = openDbWrite();
          try {
            const conflicts = groupConflictsInSet(db, tags);
            if (conflicts.length > 0) {
              throw new ForumError(
                `post tags conflict within exclusive group(s): ${conflicts
                  .map((c) => `${c.group} (${c.tags.join(', ')})`)
                  .join('; ')}`,
              );
            }
            const id = nextGlobalId();
            const slug = `${id}-${titleSlug(title)}`;
            const entry = {
              id,
              slug,
              title,
              body: applyBodyCap(body, opts.truncatePointer),
              author,
              ts: Date.now(),
              parent_id: null,
              tags,
            };
            if (grounding) entry.grounding = grounding;
            if (authorInfo) entry.author_info = authorInfo;
            if (ref) entry.ref = ref;
            const file = path.join(topicsDir(), `${slug}.jsonl`);
            fs.mkdirSync(topicsDir(), { recursive: true });
            fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
            if (!readJsonl(file).some((e) => e.id === id)) {
              throw new ForumError(
                `post #${id} missing from ${file} right after write - store inconsistent; retry the post`,
              );
            }
            db.exec('BEGIN');
            indexTopicEntries(db, [entry], slug);
            db.exec('COMMIT');
            await commitStore(root, `post #${id}: ${title.slice(0, 60)}`);
            return entry;
          } finally {
            db.close();
          }
        }),
      );
    },

    async reply(opts = {}) {
      const parentId = integerId(opts.id, 'reply');
      const body = requireString(opts.body, 'reply: missing body');
      if (
        opts.tags !== undefined &&
        opts.tags !== null &&
        (!Array.isArray(opts.tags) || opts.tags.length > 0)
      ) {
        throw new ForumError('reply: tags are only allowed on the topic root post');
      }
      const grounding = groundingOf(opts);
      const author = authorOf(opts.author);
      const authorInfo = authorInfoOf(opts.authorInfo);
      const ref = typeof opts.ref === 'string' && opts.ref.trim() ? opts.ref.trim() : null;
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const found = locatePost(parentId);
          if (!found) throw new ForumError(`no entry #${parentId}`);
          const entries = readJsonl(found.file);
          if (!byId(entries, parentId)) throw new ForumError(`no entry #${parentId}`);
          const id = nextGlobalId();
          const entry = {
            id,
            slug: found.slug,
            title: '',
            body: applyBodyCap(body, opts.truncatePointer),
            author,
            ts: Date.now(),
            parent_id: parentId,
          };
          if (grounding) entry.grounding = grounding;
          if (ref) entry.ref = ref;
          if (authorInfo) entry.author_info = authorInfo;
          saveJsonl(found.file, [...entries, entry]);
          if (!readJsonl(found.file).some((e) => e.id === id)) {
            throw new ForumError(
              `reply #${id} missing from ${found.file} right after write - store inconsistent; retry the reply`,
            );
          }
          const db = openDbWrite();
          try {
            db.exec('BEGIN');
            if (found.drift) {
              refreshTopicRows(db, found);
            } else {
              const updated = db
                .prepare(
                  'UPDATE topics SET entry_count = entry_count + 1, reply_count = reply_count + 1, last_ts = ? WHERE id = ?',
                )
                .run(entry.ts, found.topicId);
              if (updated.changes === 0) refreshTopicRows(db, found);
            }
            db.prepare('INSERT OR REPLACE INTO posts (id, topic_id, ts) VALUES (?, ?, ?)').run(
              id,
              found.topicId,
              entry.ts,
            );
            db.exec('COMMIT');
          } finally {
            db.close();
          }
          await commitStore(root, `reply #${id} to #${parentId} in ${found.slug}`);
          return entry;
        }),
      );
    },

    async tag(opts = {}) {
      const add = normalizeTagList(opts.tags, 'tag');
      if (add.length === 0) throw new ForumError('tag: pass a non-empty tags array');
      if (opts.topic === undefined || opts.topic === null || !String(opts.topic).trim()) {
        throw new ForumError('tag: pass a topic id or slug');
      }
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const loc = findTopic(opts.topic);
          if (!loc) throw new ForumError(`no topic '${String(opts.topic)}'`);
          const entries = readJsonl(loc.file);
          const rootEntry = entries.find((e) => !isReply(e));
          if (!rootEntry) throw new ForumError(`topic file ${loc.slug} has no root post - run reindex`);
          const current = [
            ...new Set(
              (Array.isArray(rootEntry.tags) ? rootEntry.tags : []).map((t) =>
                String(t).trim().toLowerCase(),
              ),
            ),
          ].filter((t) => TAG_RE.test(t));
          const db = openDbWrite();
          try {
            db.exec('BEGIN');
            const conflicts = groupConflictsInSet(db, add);
            if (conflicts.length > 0) {
              throw new ForumError(
                `tag: cannot add ${conflicts
                  .map((c) => `${c.tags.join(' + ')} (both in group '${c.group}')`)
                  .join('; ')}`,
              );
            }
            const groupRows = db.prepare('SELECT group_name AS name, tag AS tag FROM tag_groups').all();
            const groupsOfTag = new Map();
            const membersOf = new Map();
            for (const g of groupRows) {
              if (!groupsOfTag.has(g.tag)) groupsOfTag.set(g.tag, []);
              groupsOfTag.get(g.tag).push(g.name);
              if (!membersOf.has(g.name)) membersOf.set(g.name, new Set());
              membersOf.get(g.name).add(g.tag);
            }
            const next = new Set(current);
            const removed = [];
            for (const t of add) {
              for (const g of groupsOfTag.get(t) ?? []) {
                for (const member of membersOf.get(g) ?? []) {
                  if (member !== t && next.has(member)) {
                    next.delete(member);
                    removed.push(member);
                  }
                }
              }
              next.add(t);
            }
            const final = [...next];
            rootEntry.tags = final;
            saveJsonl(loc.file, entries);
            const persisted = readJsonl(loc.file).find((e) => e.id === rootEntry.id);
            if (!persisted || JSON.stringify(persisted.tags) !== JSON.stringify(final)) {
              throw new ForumError(`tag rewrite of #${rootEntry.id} did not land in ${loc.slug} - retry`);
            }
            db.prepare('DELETE FROM topic_tags WHERE topic_id = ?').run(loc.id);
            const tagStmt = db.prepare('INSERT INTO topic_tags (topic_id, tag) VALUES (?, ?)');
            for (const t of final) tagStmt.run(loc.id, t);
            if (db.prepare('SELECT id AS id FROM topics WHERE id = ?').get(loc.id) === undefined) {
              indexTopicEntries(db, readJsonl(loc.file), loc.slug);
            }
            db.exec('COMMIT');
            await commitStore(
              root,
              `tag #${loc.id}: +${add.join(', ')}${removed.length > 0 ? ` (-${removed.join(', ')})` : ''}`,
            );
            return { id: loc.id, slug: loc.slug, tags: final, removed };
          } finally {
            db.close();
          }
        }),
      );
    },

    async untag(opts = {}) {
      const remove = normalizeTagList(opts.tags, 'untag');
      if (remove.length === 0) throw new ForumError('untag: pass a non-empty tags array');
      if (opts.topic === undefined || opts.topic === null || !String(opts.topic).trim()) {
        throw new ForumError('untag: pass a topic id or slug');
      }
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const loc = findTopic(opts.topic);
          if (!loc) throw new ForumError(`no topic '${String(opts.topic)}'`);
          const entries = readJsonl(loc.file);
          const rootEntry = entries.find((e) => !isReply(e));
          if (!rootEntry) throw new ForumError(`topic file ${loc.slug} has no root post - run reindex`);
          const current = [
            ...new Set(
              (Array.isArray(rootEntry.tags) ? rootEntry.tags : []).map((t) =>
                String(t).trim().toLowerCase(),
              ),
            ),
          ].filter((t) => TAG_RE.test(t));
          const missing = remove.filter((t) => !current.includes(t));
          if (missing.length > 0) {
            throw new ForumError(`topic #${loc.id} does not carry tag(s): ${missing.join(', ')}`);
          }
          const final = current.filter((t) => !remove.includes(t));
          rootEntry.tags = final;
          saveJsonl(loc.file, entries);
          const persisted = readJsonl(loc.file).find((e) => e.id === rootEntry.id);
          if (!persisted || JSON.stringify(persisted.tags) !== JSON.stringify(final)) {
            throw new ForumError(`untag rewrite of #${rootEntry.id} did not land in ${loc.slug} - retry`);
          }
          const db = openDbWrite();
          try {
            db.exec('BEGIN');
            db.prepare('DELETE FROM topic_tags WHERE topic_id = ?').run(loc.id);
            const tagStmt = db.prepare('INSERT INTO topic_tags (topic_id, tag) VALUES (?, ?)');
            for (const t of final) tagStmt.run(loc.id, t);
            if (db.prepare('SELECT id AS id FROM topics WHERE id = ?').get(loc.id) === undefined) {
              indexTopicEntries(db, readJsonl(loc.file), loc.slug);
            }
            db.exec('COMMIT');
            await commitStore(root, `untag #${loc.id}: -${remove.join(', ')}`);
            return { id: loc.id, slug: loc.slug, tags: final, removed: remove };
          } finally {
            db.close();
          }
        }),
      );
    },

    async group(opts = {}) {
      const name = normalizeTag(requireString(opts.group, 'group: missing group name'));
      const dissolve = opts.dissolve === true;
      const tags = dissolve ? [] : normalizeTagList(opts.tags, 'group');
      if (!dissolve && tags.length === 0) throw new ForumError('group: pass a non-empty tags array');
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const db = openDbWrite();
          try {
            const existing = db
              .prepare('SELECT tag AS tag FROM tag_groups WHERE group_name = ? ORDER BY tag')
              .all(name);
            if (dissolve) {
              if (existing.length === 0) throw new ForumError(`no group '${name}'`);
              db.exec('BEGIN');
              db.prepare('DELETE FROM tag_groups WHERE group_name = ?').run(name);
              db.exec('COMMIT');
              await commitStore(root, `group ${name}: dissolve (${existing.length} tags)`);
              return { group: name, tags: [], dissolved: true };
            }
            const union = [...new Set([...existing.map((r) => r.tag), ...tags])];
            const fresh = tags.filter((t) => !existing.includes(t));
            if (union.length >= 2) {
              const placeholders = union.map(() => '?').join(', ');
              const violators = db
                .prepare(
                  `SELECT tt.topic_id AS id FROM topic_tags tt WHERE tt.tag IN (${placeholders}) GROUP BY tt.topic_id HAVING COUNT(DISTINCT tt.tag) >= 2`,
                )
                .all(...union);
              if (violators.length > 0) {
                const details = [];
                for (const v of violators) {
                  const row = db.prepare('SELECT slug AS slug FROM topics WHERE id = ?').get(v.id);
                  const carried = union.filter(
                    (t) =>
                      db
                        .prepare('SELECT 1 AS one FROM topic_tags WHERE topic_id = ? AND tag = ?')
                        .get(v.id, t) !== undefined,
                  );
                  details.push(`#${v.id} ${row?.slug ?? `topic-${v.id}`} (${carried.join(', ')})`);
                }
                throw new ForumError(
                  `group '${name}' conflicts with existing topics: ${details.join('; ')} — untag first`,
                );
              }
            }
            db.exec('BEGIN');
            const stmt = db.prepare('INSERT OR IGNORE INTO tag_groups (group_name, tag) VALUES (?, ?)');
            for (const t of fresh) stmt.run(name, t);
            db.exec('COMMIT');
            await commitStore(
              root,
              `group ${name}: ${existing.length > 0 ? 'extend' : 'declare'} (${fresh.join(', ')})`,
            );
            return { group: name, tags: union, dissolved: false };
          } finally {
            db.close();
          }
        }),
      );
    },

    async topics(opts = {}) {
      const q = buildTopicQuery(opts.filter, opts.includeArchived === true);
      await ready();
      const data = await readIndex((db) => {
        let sql =
          'SELECT t.id AS id, t.slug AS slug, t.title AS title, t.last_ts AS last_ts, t.reply_count AS reply_count FROM topics t';
        if (q.sql) sql += ` WHERE ${q.sql}`;
        sql += ' ORDER BY t.last_ts DESC, t.id DESC';
        return {
          rows: runAll(db, sql, q.params),
          census: db.prepare('SELECT tag AS tag, COUNT(*) AS n FROM topic_tags GROUP BY tag').all(),
          tagRows: db.prepare('SELECT topic_id AS topic_id, tag AS tag FROM topic_tags').all(),
        };
      });
      const rows = data?.rows ?? [];
      const tagsByTopic = new Map();
      for (const r of data?.tagRows ?? []) {
        if (!tagsByTopic.has(r.topic_id)) tagsByTopic.set(r.topic_id, []);
        tagsByTopic.get(r.topic_id).push(r.tag);
      }
      const now = Date.now();
      const lines = [headerLine('topics', rows.length, q)];
      lines.push(...zeroMatchWarnings(q.atoms, data?.census ?? []));
      const offset = pagingOffset(opts, 'topics');
      const limit = pagingLimit(opts, 'topics');
      const visible = rows.slice(offset, offset + limit);
      for (const r of visible) lines.push(renderTopicRow(r, tagsByTopic.get(r.id) ?? [], now));
      const remaining = rows.length - offset - visible.length;
      if (remaining > 0) lines.push(`… ${remaining} more topics (topics offset=${offset + visible.length})`);
      return `${lines.join('\n')}\n`;
    },

    async show(opts = {}) {
      if (opts.id !== undefined) {
        await ready();
        const id = integerId(opts.id, 'show');
        const found = locatePost(id);
        if (!found) throw new ForumError(`no entry #${id}`);
        const entries = readJsonl(found.file);
        const entry = byId(entries, id);
        if (!entry) throw new ForumError(`no entry #${id}`);
        const depth = depthLevels(opts.depth);
        let lines;
        if (!Number.isFinite(depth)) lines = renderEntry(entries, entry);
        else if (depth === 0) lines = renderEntry(entries, entry, '', 0);
        else lines = renderNeighborhood(entries, entry, depth);
        return `${applyPaging(lines, opts, 'show').join('\n')}\n`;
      }
      if (opts.topic === undefined || opts.topic === null || !String(opts.topic).trim()) {
        throw new ForumError('show: pass a topic id or slug (or a post id)');
      }
      await ready();
      const loc = findTopic(opts.topic);
      if (!loc) throw new ForumError(`no topic '${String(opts.topic)}'`);
      const entries = readJsonl(loc.file);
      if (entries.length === 0) return `no entries on ${loc.slug} yet\n`;
      const depth = depthLevels(opts.depth);
      const lines = [`== ${loc.slug} ==`, ''];
      for (const r of entries.filter((e) => !isReply(e))) {
        lines.push(...renderEntry(entries, r, '', depth), '');
      }
      return `${applyPaging(lines, opts, 'show').join('\n')}\n`;
    },

    async search(opts = {}) {
      const query = requireString(opts.query, 'search: pass a query');
      const q = buildTopicQuery(opts.filter, opts.includeArchived === true);
      await ready();
      const data = await readIndex((db) => {
        let sql = 'SELECT t.slug AS slug FROM topics t';
        if (q.sql) sql += ` WHERE ${q.sql}`;
        return {
          rows: runAll(db, sql, q.params),
          census: db.prepare('SELECT tag AS tag, COUNT(*) AS n FROM topic_tags GROUP BY tag').all(),
        };
      });
      const needle = query.toLowerCase();
      const hits = [];
      for (const r of data?.rows ?? []) {
        for (const e of readJsonl(path.join(topicsDir(), `${r.slug}.jsonl`))) {
          const hay = [e.title, e.body, e.slug, e.grounding?.excerpt].filter(Boolean).join(' ').toLowerCase();
          if (hay.includes(needle)) hits.push(`#${e.id} ${e.slug} — ${e.title || previewText(e.body, 60)}`);
        }
      }
      const lines = [headerLine('search', hits.length, q)];
      lines.push(...zeroMatchWarnings(q.atoms, data?.census ?? []));
      if (hits.length === 0) lines.push('no matches');
      else lines.push(...hits);
      return `${lines.join('\n')}\n`;
    },

    async digest(opts = {}) {
      const q = buildTopicQuery(opts.filter, opts.includeArchived === true);
      const sinceTs = opts.since !== undefined ? parseSince(String(opts.since)) : null;
      const days = daysWindow(opts.days);
      await ready();
      const data = await readIndex((db) => {
        let sql =
          'SELECT t.id AS id, t.slug AS slug, t.title AS title, t.last_ts AS last_ts, t.reply_count AS reply_count FROM topics t';
        const conds = [];
        const params = { ...q.params };
        if (q.sql) conds.push(`(${q.sql})`);
        if (sinceTs !== null) {
          conds.push('t.last_ts >= :sinceTs');
          params.sinceTs = sinceTs;
        }
        if (conds.length > 0) sql += ` WHERE ${conds.join(' AND ')}`;
        sql += ' ORDER BY t.last_ts DESC, t.reply_count DESC';
        return {
          rows: runAll(db, sql, params),
          census: db.prepare('SELECT tag AS tag, COUNT(*) AS n FROM topic_tags GROUP BY tag').all(),
          tagRows: db.prepare('SELECT topic_id AS topic_id, tag AS tag FROM topic_tags').all(),
        };
      });
      const rows = data?.rows ?? [];
      const tagsByTopic = new Map();
      for (const r of data?.tagRows ?? []) {
        if (!tagsByTopic.has(r.topic_id)) tagsByTopic.set(r.topic_id, []);
        tagsByTopic.get(r.topic_id).push(r.tag);
      }
      const tele = telemetryDb ? loadTelemetry(telemetryDb, days) : null;
      const extra = [];
      if (opts.since !== undefined) extra.push(`since ${opts.since}`);
      if (tele) extra.push(`days ${days}`);
      const now = Date.now();
      const lines = [headerLine('digest', rows.length, q, extra)];
      lines.push(...zeroMatchWarnings(q.atoms, data?.census ?? []));
      if (rows.length === 0) {
        lines.push(opts.since !== undefined ? `nothing new since ${opts.since}` : 'nothing on the board');
      } else {
        for (const r of rows) {
          const tags = tagsByTopic.get(r.id) ?? [];
          lines.push(renderTopicRow(r, tags, now));
          for (const t of tags) {
            if (!t.startsWith('tool:')) continue;
            const tl = telemetryLine(tele, t.slice(5));
            if (tl) lines.push(`  ${tl}`);
          }
        }
      }
      return `${lines.join('\n')}\n`;
    },

    async stats(opts = {}) {
      const days = daysWindow(opts.days);
      const rows = telemetryDb ? loadTelemetry(telemetryDb, days) : null;
      if (rows === null) {
        return `telemetry unavailable (no readable studio.db at ${telemetryDb ?? 'telemetry db not configured'})\n`;
      }
      if (rows.length === 0) return `no tool usage in the last ${days} day(s)\n`;
      const counts = await readIndex((db) =>
        db.prepare('SELECT tag AS tag, COUNT(*) AS n FROM topic_tags GROUP BY tag').all(),
      );
      const byTag = new Map((counts ?? []).map((c) => [c.tag, Number(c.n)]));
      const lines = [telemetryHeader(days)];
      for (const r of rows) {
        const pct = r.calls > 0 ? ((r.errors / r.calls) * 100).toFixed(1) : '0.0';
        const n = byTag.get(`tool:${r.tool}`);
        lines.push(
          `${r.tool.padEnd(20)}${String(r.calls).padStart(12)}${String(r.errors).padStart(8)}${pct.padStart(6)}%  ${
            n ? `${n} topics` : '-'
          }`,
        );
      }
      return `${lines.join('\n')}\n`;
    },

    async tags() {
      await ready();
      const data = await readIndex((db) => ({
        census: db
          .prepare('SELECT tag AS tag, COUNT(*) AS n FROM topic_tags GROUP BY tag ORDER BY n DESC, tag ASC')
          .all(),
        groups: db
          .prepare('SELECT group_name AS name, tag AS tag FROM tag_groups ORDER BY group_name, tag')
          .all(),
      }));
      const census = data?.census ?? [];
      const groups = data?.groups ?? [];
      const lines = [];
      lines.push(census.length > 0 ? `tags in use (${census.length}):` : 'no tags in use yet');
      for (const c of census) lines.push(`  ${c.tag} × ${Number(c.n)}`);
      const byGroup = new Map();
      for (const g of groups) {
        if (!byGroup.has(g.name)) byGroup.set(g.name, []);
        byGroup.get(g.name).push(g.tag);
      }
      lines.push('');
      lines.push(byGroup.size > 0 ? `exclusive groups (${byGroup.size}):` : 'no exclusive groups declared');
      for (const [name, tags] of byGroup) lines.push(`  ${name}: ${tags.join(' | ')}`);
      return `${lines.join('\n')}\n`;
    },

    async topicRows(opts = {}) {
      const q = buildTopicQuery(opts.filter, opts.includeArchived === true);
      const data = await readIndex((db) => {
        let sql =
          'SELECT t.id AS id, t.slug AS slug, t.title AS title, t.last_ts AS last_ts, t.entry_count AS entry_count, t.reply_count AS reply_count, t.author AS author FROM topics t';
        if (q.sql) sql += ` WHERE ${q.sql}`;
        sql += ' ORDER BY t.last_ts DESC, t.id DESC';
        return {
          rows: runAll(db, sql, q.params),
          tagRows: db
            .prepare('SELECT topic_id AS topic_id, tag AS tag FROM topic_tags ORDER BY topic_id, tag')
            .all(),
        };
      });
      const tagsByTopic = new Map();
      for (const r of data?.tagRows ?? []) {
        if (!tagsByTopic.has(r.topic_id)) tagsByTopic.set(r.topic_id, []);
        tagsByTopic.get(r.topic_id).push(r.tag);
      }
      const rows = (data?.rows ?? []).map((r) => ({
        id: r.id,
        slug: r.slug,
        title: typeof r.title === 'string' ? r.title : '',
        tags: tagsByTopic.get(r.id) ?? [],
        replyCount: Number(r.reply_count),
        entryCount: Number(r.entry_count),
        lastTs: Number(r.last_ts),
        author: typeof r.author === 'string' ? r.author : null,
      }));
      return { rows, total: rows.length };
    },

    async topicEntries(opts = {}) {
      if (opts.topic === undefined || opts.topic === null || !String(opts.topic).trim()) {
        throw new ForumError('topicEntries: pass a topic id or slug');
      }
      const offset = pagingOffset(opts, 'topicEntries');
      const limit = opts.limit === undefined ? 200 : pagingLimit(opts, 'topicEntries');
      await ready();
      const loc = findTopic(opts.topic);
      if (!loc) throw new ForumError(`no topic '${String(opts.topic)}'`);
      const entries = readJsonl(loc.file)
        .slice()
        .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
      const root = entries.find((e) => !isReply(e));
      const tags = root
        ? [
            ...new Set(
              (Array.isArray(root.tags) ? root.tags : [])
                .map((t) => String(t).trim().toLowerCase())
                .filter((t) => TAG_RE.test(t)),
            ),
          ]
        : [];
      return {
        topic: {
          id: loc.id,
          slug: loc.slug,
          title: typeof root?.title === 'string' ? root.title : '',
          tags,
        },
        total: entries.length,
        offset,
        limit,
        entries: entries.slice(offset, offset + limit),
      };
    },

    async tagCensus() {
      const data = await readIndex((db) => ({
        census: db
          .prepare('SELECT tag AS tag, COUNT(*) AS n FROM topic_tags GROUP BY tag ORDER BY n DESC, tag ASC')
          .all(),
        groups: db
          .prepare('SELECT group_name AS name, tag AS tag FROM tag_groups ORDER BY group_name, tag')
          .all(),
      }));
      const tags = (data?.census ?? []).map((c) => ({ tag: c.tag, count: Number(c.n) }));
      const byGroup = new Map();
      for (const g of data?.groups ?? []) {
        if (!byGroup.has(g.name)) byGroup.set(g.name, []);
        byGroup.get(g.name).push(g.tag);
      }
      const groups = [...byGroup.entries()].map(([name, members]) => ({ name, tags: members }));
      return { tags, groups };
    },

    async reindex() {
      return enqueueMutation(() =>
        withStoreLock(root, async () => {
          await ensure();
          const groups = readGroupsFromDb();
          const stats = rebuildIndex({ groups });
          await commitStore(root, `reindex forum index (${stats.topics} topics, ${stats.posts} posts)`);
          return stats;
        }),
      );
    },
  };
  return store;
}

export async function runSelftest({ dir } = {}) {
  const ownsBase = !dir;
  const base = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'forum-selftest-'));
  const v1Root = path.join(base, 'v1seed');
  const freshRoot = path.join(base, 'fresh');
  const prevGit = process.env.FORUM_GIT;
  const caught = (p) =>
    p.then(
      () => null,
      (e) => e,
    );
  const gitLog = (d) => runGit(d, ['log', '--oneline']);
  const allIds = () => {
    const ids = [];
    for (const file of fs.readdirSync(path.join(freshRoot, 'topics')).filter((f) => f.endsWith('.jsonl'))) {
      ids.push(...readJsonl(path.join(freshRoot, 'topics', file)).map((e) => e.id));
    }
    return ids;
  };
  try {
    fs.mkdirSync(path.join(v1Root, 'topics'), { recursive: true });
    fs.writeFileSync(path.join(v1Root, 'seq'), '5');
    fs.writeFileSync(
      path.join(v1Root, 'topics', 'foo.jsonl'),
      `${JSON.stringify({
        id: 1,
        topic: 'foo',
        kind: 'note',
        title: 'legacy',
        body: 'b',
        author: 'a',
        status: 'open',
        ts: 1,
      })}\n`,
    );
    const v1Store = createForumStore({ dir: v1Root });
    await v1Store.topics();
    assert(
      fs.existsSync(path.join(base, 'v1seed-v1-archive', 'topics', 'foo.jsonl')),
      'v1 store moved aside',
    );
    assert(!fs.existsSync(path.join(v1Root, 'topics', 'foo.jsonl')), 'live dir no longer holds the v1 topic');
    assert(fs.existsSync(path.join(v1Root, 'meta.db')), 'fresh v2 meta.db initialized');
    assert(
      (await v1Store.post({ title: 'fresh start', body: 'b' })).id === 1,
      'ids restart at 1 after v1 archive',
    );

    const fresh = createForumStore({ dir: freshRoot });
    const p1 = await fresh.post({
      title: 'Grep drops matches!',
      body: 'call failed with X',
      tags: ['Tool:Grep', 'maintainer'],
      excerpt: 'call failed: X',
      author: 'main session',
      authorInfo: { role: 'main', session: 's1' },
    });
    assert(p1.id === 1 && p1.slug === '1-grep-drops-matches', 'post gets id and derived slug');
    assert(
      fs.existsSync(path.join(freshRoot, 'topics', '1-grep-drops-matches.jsonl')),
      'one jsonl file per topic',
    );
    assert(
      p1.parent_id === null && p1.tags.join() === 'tool:grep,maintainer' && p1.author_info?.role === 'main',
      'root line carries the v2 schema',
    );
    assert(
      p1.kind === undefined && p1.status === undefined && p1.topic === undefined,
      'v1 kind/status/topic fields are gone',
    );
    assert(
      (await caught(fresh.post({ title: 'ng', body: 'b', tags: ['tool:x'] }))) instanceof ForumError,
      'tool: tag without grounding rejected',
    );
    assert(
      (await caught(fresh.post({ title: 'ng', body: 'b', tags: ['Bad Tag!'] }))) instanceof ForumError,
      'invalid tag syntax rejected',
    );
    const r1 = await fresh.reply({ id: p1.id, body: 'repro on 26.9' });
    assert(
      r1.title === '' && r1.parent_id === p1.id && r1.tags === undefined,
      'reply carries no tags and empty title',
    );
    assert(
      (await caught(fresh.reply({ id: p1.id, body: 'b', tags: ['x'] }))) instanceof ForumError,
      'tags on replies rejected',
    );
    const r2 = await fresh.reply({ id: r1.id, body: 'nested verdict', ref: 'abc1234' });
    assert(r2.parent_id === r1.id, 'reply to a reply nests');
    const shown = await fresh.show({ topic: p1.id });
    assert(
      shown.includes('nested verdict') &&
        shown.includes('tags: tool:grep, maintainer') &&
        shown.includes('cite: call failed: X') &&
        shown.includes('ref: abc1234'),
      'show renders tags, grounding, ref',
    );

    const declared = await fresh.group({
      group: 'status',
      tags: ['open', 'confirmed', 'wip', 'done', 'wontfix'],
    });
    assert(declared.tags.length === 5, 'group declared with members');
    await fresh.tag({ topic: p1.id, tags: ['open'] });
    const swapped = await fresh.tag({ topic: p1.id, tags: ['done'] });
    assert(
      swapped.tags.includes('done') && !swapped.tags.includes('open') && swapped.removed.join() === 'open',
      'group exclusivity swaps siblings in one op',
    );
    assert(
      (await caught(fresh.post({ title: 'ng', body: 'b', tags: ['open', 'done'] }))) instanceof ForumError,
      'post with two same-group tags rejected',
    );
    const mixed = await fresh.post({ title: 'mixed free tags', body: 'b', tags: ['open', 'other'] });
    assert(mixed.tags.length === 2, 'free tags coexist without a group');
    assert(
      (await caught(fresh.group({ group: 'status2', tags: ['open', 'other'] }))) instanceof ForumError,
      'declare over violated topics fails loud',
    );
    assert(!(await fresh.tags()).includes('status2:'), 'failed declare left no group behind');
    await fresh.untag({ topic: mixed.id, tags: ['other'] });
    await fresh.group({ group: 'status2', tags: ['open', 'other'] });
    const extended = await fresh.group({ group: 'status', tags: ['parked'] });
    assert(extended.tags.includes('parked') && extended.tags.length === 6, 'group extended');
    const dissolved = await fresh.group({ group: 'status2', dissolve: true });
    assert(dissolved.dissolved === true, 'group dissolved');
    const both = await fresh.tag({ topic: mixed.id, tags: ['other'] });
    assert(both.tags.includes('open') && both.tags.includes('other'), 'dissolved group no longer exclusive');
    assert(
      (await caught(fresh.untag({ topic: mixed.id, tags: ['nosuch'] }))) instanceof ForumError,
      'untag of an absent tag rejected',
    );

    await fresh.post({
      title: 'wf friction',
      body: 'a',
      tags: ['tool:workflow', 'maintainer'],
      excerpt: 'x',
    });
    await fresh.post({
      title: 'ff done',
      body: 'b',
      tags: ['tool:forum', 'maintainer', 'done'],
      excerpt: 'x',
    });
    await fresh.post({ title: 'ff open', body: 'c', tags: ['tool:forum'], excerpt: 'c' });
    const userFilter = "('tool:workflow' OR 'tool:forum') AND 'maintainer' AND NOT ('done' OR 'wip')";
    const filtered = await fresh.topics({ filter: userFilter });
    assert(
      filtered.includes('wf friction') && !filtered.includes('ff done') && !filtered.includes('ff open'),
      'user example filter matches exactly the right topics',
    );
    assert(
      filtered.includes(userFilter) && filtered.includes('archived excluded'),
      'filter echoed in the header',
    );
    const warned = await fresh.topics({ filter: "'tool:lforum' OR 'tool:workflow'" });
    assert(
      warned.includes("warn: atom 'tool:lforum' matches 0 topics - closest: tool:forum"),
      'zero-match atom warns with closest hint',
    );
    assert(
      (await caught(fresh.topics({ filter: "('foo'" }))) instanceof ForumError,
      'unbalanced filter is a hard error',
    );
    assert(
      (await caught(fresh.topics({ filter: 'foo bar' }))) instanceof ForumError,
      'juxtaposed atoms are a parse error',
    );
    const ci = await fresh.topics({ filter: "('Tool:Workflow' or 'MAINTAINER') and not ('DONE' or 'wip')" });
    assert(ci.includes('wf friction') && !ci.includes('ff done'), 'operators and atoms are case-insensitive');
    await fresh.post({ title: 'archived thing', body: 'z', tags: ['archived'] });
    assert(!(await fresh.topics()).includes('archived thing'), 'archived topics hidden by default');
    assert(
      (await fresh.topics({ includeArchived: true })).includes('archived thing'),
      'includeArchived surfaces archived',
    );
    assert(
      (await fresh.topics({ filter: 'archived' })).includes('archived thing'),
      'explicit archived mention wins',
    );

    const dbPath = path.join(freshRoot, 'meta.db');
    {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const t = db.prepare('SELECT entry_count, reply_count, last_ts FROM topics WHERE id = ?').get(p1.id);
      assert(t.entry_count === 3 && t.reply_count === 2, 'sqlite index syncs entry and reply counts');
      const tagCount = db.prepare('SELECT COUNT(*) AS c FROM topic_tags WHERE topic_id = ?').get(p1.id);
      assert(tagCount.c === 3, 'sqlite index syncs tags');
      const postCount = db.prepare('SELECT COUNT(*) AS c FROM posts WHERE topic_id = ?').get(p1.id);
      assert(postCount.c === 3, 'sqlite index syncs posts');
      db.close();
    }
    fs.rmSync(dbPath);
    const rebooted = createForumStore({ dir: freshRoot });
    const rebuilt = await rebooted.topics();
    assert(
      rebuilt.includes('wf friction') && rebuilt.includes('Grep drops matches'),
      'boot rebuilds the index from files',
    );
    assert(!(await rebooted.tags()).includes('status:'), 'lost db loses group declarations');
    await rebooted.group({ group: 'status', tags: ['open', 'done'] });
    {
      const db = new DatabaseSync(dbPath);
      db.prepare("UPDATE meta SET value = '999' WHERE key = 'schema_version'").run();
      db.close();
    }
    const migrated = createForumStore({ dir: freshRoot });
    await migrated.topics();
    assert((await migrated.tags()).includes('status:'), 'version-mismatch rebuild preserves groups');
    {
      const db = new DatabaseSync(dbPath);
      db.prepare("DELETE FROM topic_tags WHERE tag = 'maintainer'").run();
      db.close();
    }
    const reindexed = await migrated.reindex();
    assert(reindexed.topics > 0 && reindexed.groups === 1, 'reindex rebuilds rows and reports counts');
    assert(
      (await migrated.tags()).includes('maintainer') && (await migrated.tags()).includes('status:'),
      'reindex restores drifted rows and keeps groups',
    );

    const jobs = [];
    for (let i = 0; i < 4; i++) {
      jobs.push(migrated.post({ title: `conc ${i}`, body: `concurrent body ${i}`, tags: ['conc'] }));
    }
    jobs.push(migrated.reply({ id: p1.id, body: 'concurrent reply A' }));
    jobs.push(migrated.reply({ id: p1.id, body: 'concurrent reply B' }));
    jobs.push(migrated.tag({ topic: p1.id, tags: ['urgent'] }));
    jobs.push(migrated.group({ group: 'priority', tags: ['urgent', 'low'] }));
    const settled = await Promise.all(
      jobs.map((j) =>
        j.then(
          () => null,
          (e) => e,
        ),
      ),
    );
    assert(
      settled.every((e) => e === null),
      `concurrent mutations all succeed (${settled
        .filter(Boolean)
        .map((e) => e.message)
        .join('; ')})`,
    );
    const ids = allIds();
    const maxId = Math.max(...ids);
    const gaps = [];
    for (let i = 1; i <= maxId; i++) if (!ids.includes(i)) gaps.push(i);
    assert(gaps.length === 0, `no id gaps under concurrency (missing: ${gaps.join(',')})`);
    assert(new Set(ids).size === ids.length, 'ids unique across topic files');
    assert(
      Number.parseInt(fs.readFileSync(path.join(freshRoot, 'seq'), 'utf8').trim(), 10) === maxId,
      'seq tracks the global max',
    );
    assert(runGit(freshRoot, ['status', '--porcelain']).trim() === '', 'git tree clean after mutations');

    const big = 'x'.repeat(BODY_LIMIT + 4321);
    const truncated = await migrated.post({
      title: 'big body',
      body: big,
      truncatePointer: '/tmp/forum-full-body.txt',
      tags: ['conc'],
    });
    assert(
      truncated.body.length < big.length &&
        truncated.body.endsWith('… [truncated — full text: /tmp/forum-full-body.txt]'),
      'body cap truncates with pointer',
    );
    const surrogate = await migrated.post({
      title: 'surrogate',
      body: `${'x'.repeat(BODY_LIMIT - 1)}😀`,
      truncatePointer: 'p',
      tags: ['conc'],
    });
    assert(
      !/[\uD800-\uDFFF]/.test(surrogate.body.split('\n… [truncated')[0]),
      'truncation never splits a surrogate pair',
    );

    process.env.FORUM_GIT = '0';
    const gitless = await migrated.post({ title: 'gitoff', body: 'b', tags: ['conc'] });
    if (prevGit === undefined) delete process.env.FORUM_GIT;
    else process.env.FORUM_GIT = prevGit;
    assert(!gitLog(freshRoot).includes('gitoff') && gitless.id > 0, 'FORUM_GIT=0 skips commits');
    assert(gitLog(freshRoot).includes('post #1:'), 'mutations are git-committed');
  } finally {
    for (const d of [v1Root, freshRoot, path.join(base, 'v1seed-v1-archive')]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    if (ownsBase) fs.rmSync(base, { recursive: true, force: true });
    if (prevGit === undefined) delete process.env.FORUM_GIT;
    else process.env.FORUM_GIT = prevGit;
  }
  process.stdout.write('SELFTEST PASS\n');
}

function assert(cond, msg) {
  if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`);
}
