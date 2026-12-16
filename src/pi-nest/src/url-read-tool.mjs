import { readFileSync, statSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { layoutPaths } from './layout.mjs';
import { showPaged } from './paging.mjs';
import { sdk, textOf, typebox } from './sdk-bridge.mjs';

const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024;
const SCHEMES = ['file', 'forum', 'session'];
const RANGE_LIST = /^(.*?):((?:\d+-\d+)(?::\d+-\d+)*)$/;
const FORUM_SHAPE = /^(post|topic)\/(\d+)$/;
const SESSION_ID = /^[A-Za-z0-9_-]+$/;
const ATX_HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const HEADING_SLUG_CAP = 30;
const TOOL_RESULT_TEXT_CAP = 400;
const TOOL_CALL_ARGS_CAP = 200;
const SESSION_HEADER_BYTES = 65536;
const WALK_MAX_DEPTH = 4;

function malformed(url, why) {
  throw new Error(`malformed URL ${url}: ${why}`);
}

export function parseUrl(url) {
  const raw = String(url ?? '');
  const colon = raw.indexOf(':');
  const given = colon === -1 ? raw : raw.slice(0, colon);
  const scheme = given.toLowerCase();
  if (!SCHEMES.includes(scheme)) malformed(raw, `unknown scheme '${given}' (expected file, forum, session)`);
  const rest = colon === -1 ? '' : raw.slice(colon + 1);
  if (!rest.startsWith('//')) malformed(raw, `expected ${scheme}://...`);
  let body = rest.slice(2);
  let fragment = null;
  const hash = body.indexOf('#');
  if (hash !== -1) {
    fragment = body.slice(hash + 1);
    body = body.slice(0, hash);
  }
  if (fragment === '') fragment = null;
  if (scheme === 'file') return parseFileUrl(raw, body, fragment);
  if (scheme === 'forum') {
    if (fragment !== null) malformed(raw, 'forum URLs take no #fragment');
    const m = FORUM_SHAPE.exec(body);
    if (!m) malformed(raw, 'expected forum://post/<id> or forum://topic/<id>');
    return { scheme: 'forum', kind: m[1], id: m[2], fragment };
  }
  if (!SESSION_ID.test(body)) malformed(raw, 'expected session://<id>');
  return { scheme: 'session', id: body, fragment };
}

function parseFileUrl(url, body, fragment) {
  if (!body) malformed(url, 'empty path');
  const m = RANGE_LIST.exec(body);
  if (!m) {
    if (/:\d/.test(body) || /:[A-Za-z0-9_]+-[A-Za-z0-9_]+$/.test(body)) {
      malformed(url, "expected line ranges after ':'");
    }
    return { scheme: 'file', locator: body, absolute: body.startsWith('/'), ranges: null, fragment };
  }
  if (fragment) malformed(url, 'at most one selector, line ranges or #fragment');
  const segments = m[2].split(':');
  const ranges = segments.map((part) => part.split('-').map(Number));
  for (let i = 0; i < ranges.length; i++) {
    const [a, b] = ranges[i];
    if (!(Number.isInteger(a) && Number.isInteger(b) && a >= 1 && a <= b)) {
      malformed(url, `bad line range '${segments[i]}' (expected a-b with 1 <= a <= b)`);
    }
  }
  return { scheme: 'file', locator: m[1], absolute: m[1].startsWith('/'), ranges, fragment: null };
}

export function githubSlug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, '')
    .replaceAll(' ', '-');
}

function headingsOf(lines) {
  const counts = new Map();
  const out = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    if (fence !== null) {
      const closer = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[i]);
      if (closer && closer[1][0] === fence.char && closer[1].length >= fence.len) fence = null;
      continue;
    }
    const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (opener) {
      if (opener[1][0] === '`' && opener[2].includes('`')) continue;
      fence = { char: opener[1][0], len: opener[1].length };
      continue;
    }
    const m = ATX_HEADING.exec(lines[i]);
    if (!m) continue;
    const base = githubSlug(m[2]);
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    let slug = base;
    if (n > 0) {
      let c = 1;
      while (true) {
        const candidate = `${base}-${c}`;
        const seen = counts.get(candidate) ?? 0;
        counts.set(candidate, seen + 1);
        if (seen === 0) {
          slug = candidate;
          break;
        }
        c += 1;
      }
    }
    out.push({ line: i, level: m[1].length, title: m[2], slug });
  }
  return out;
}

export function markdownSection(lines, slug) {
  const all = headingsOf(lines);
  const idx = all.findIndex((h) => h.slug === slug);
  if (idx === -1) return null;
  const heading = all[idx];
  const next = all.slice(idx + 1).find((h) => h.level <= heading.level);
  return { start: heading.line, end: next ? next.line : lines.length, title: heading.title };
}

export async function resolveSessionFile(sessionsRoot, id) {
  const files = [];
  const walk = async (dir, depth) => {
    if (depth > WALK_MAX_DEPTH) return;
    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) await walk(full, depth + 1);
      else if (item.isFile() && item.name.endsWith('.jsonl')) files.push(full);
    }
  };
  await walk(sessionsRoot, 0);
  for (const file of files) {
    const name = path.basename(file);
    if (name === `${id}.jsonl` || name.endsWith(`_${id}.jsonl`)) return file;
  }
  for (const file of files) {
    let text;
    try {
      const handle = await open(file, 'r');
      try {
        const buf = Buffer.alloc(SESSION_HEADER_BYTES);
        const { bytesRead } = await handle.read(buf, 0, SESSION_HEADER_BYTES, 0);
        text = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
    } catch {
      continue;
    }
    let header;
    try {
      header = JSON.parse(text.split('\n', 1)[0]);
    } catch {
      continue;
    }
    if (header && header.type === 'session' && header.id === id) return file;
  }
  return null;
}

function entryRole(entry) {
  return entry.type === 'message' ? (entry.message?.role ?? 'message') : entry.type;
}

function renderSessionEntry(entry) {
  const parts = [`#${entry.id} ${entryRole(entry)} ${entry.timestamp ?? ''}`];
  const type = entry.type;
  if (type === 'session') {
    parts.push(`[session ${entry.id} cwd=${entry.cwd ?? ''}]`);
  } else if (type === 'message') {
    const message = entry.message ?? {};
    if (message.role === 'assistant') {
      for (const block of message.content ?? []) {
        if (block.type === 'thinking') parts.push(`[thinking] ${block.thinking ?? ''}`);
        else if (block.type === 'text') parts.push(block.text ?? '');
        else if (block.type === 'toolCall') {
          parts.push(
            `[toolCall ${block.name} ${JSON.stringify(block.arguments ?? {}).slice(0, TOOL_CALL_ARGS_CAP)}]`,
          );
        }
      }
    } else if (message.role === 'toolResult') {
      const flag = message.isError ? ' ERROR' : '';
      parts.push(
        `[toolResult ${message.toolName ?? ''}${flag}] ${String(textOf(message.content)).slice(0, TOOL_RESULT_TEXT_CAP)}`,
      );
    } else {
      const text = textOf(message.content);
      if (text) parts.push(text);
    }
  } else if (type === 'compaction') {
    parts.push(`[compaction summary] ${entry.summary ?? ''}`);
  } else if (type === 'model_change') {
    parts.push(`[model ${entry.provider ?? ''}/${entry.modelId ?? ''}]`);
  } else if (type === 'session_info') {
    parts.push(`[name] ${entry.name ?? ''}`);
  } else {
    parts.push(`[${type}]`);
  }
  return parts.join('\n');
}

export function renderSession(entries, { entryId = null } = {}) {
  if (entryId) {
    const entry = entries.find((e) => e && e.id === entryId);
    if (!entry) throw new Error(`no entry ${entryId}`);
    return renderSessionEntry(entry);
  }
  const byId = new Map(entries.filter((e) => e?.id).map((e) => [e.id, e]));
  const leaf = entries[entries.length - 1];
  if (!leaf) return '';
  const chain = [];
  const seen = new Set();
  let current = leaf;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  chain.reverse();
  return chain.map(renderSessionEntry).join('\n\n');
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function joinParts(parts) {
  return parts.map((p) => [p.header, ...p.lines].join('\n')).join('\n\n');
}

function oversizedLine(n, line, abs) {
  const size = Buffer.byteLength(line, 'utf8');
  return `[Line ${n} is ${formatSize(size)}, exceeds ${formatSize(MAX_BYTES)} limit. Use bash: sed -n '${n}p' ${abs} | head -c ${MAX_BYTES}]`;
}

function rewordHeader(header, first, kept, full) {
  const fullEnd = first + full - 1;
  const keptEnd = first + kept - 1;
  const from = `lines ${first}-${fullEnd} of `;
  const idx = header.lastIndexOf(from);
  if (idx === -1) return header;
  return `${header.slice(0, idx)}lines ${first}-${keptEnd} of ${header.slice(idx + from.length)}`;
}

function capSelection(parts, abs) {
  let dataCount = 0;
  let dataBytes = 0;
  let firstData = true;
  for (const part of parts) {
    for (const line of part.lines) {
      dataCount += 1;
      dataBytes += Buffer.byteLength(line, 'utf8') + (firstData ? 0 : 1);
      firstData = false;
    }
  }
  if (dataCount <= MAX_LINES && dataBytes <= MAX_BYTES) return joinParts(parts);
  const head = parts[0];
  if (Buffer.byteLength(head.lines[0], 'utf8') > MAX_BYTES) {
    return oversizedLine(head.first, head.lines[0], abs);
  }
  const keptParts = [];
  let used = 0;
  let count = 0;
  for (const part of parts) {
    const kept = [];
    let stopped = false;
    for (const line of part.lines) {
      const size = Buffer.byteLength(line, 'utf8') + (used > 0 ? 1 : 0);
      if (count >= MAX_LINES || used + size > MAX_BYTES) {
        stopped = true;
        break;
      }
      kept.push(line);
      used += size;
      count += 1;
    }
    if (kept.length > 0) {
      const header =
        kept.length < part.lines.length
          ? rewordHeader(part.header, part.first, kept.length, part.lines.length)
          : part.header;
      keptParts.push([header, ...kept]);
    }
    if (stopped) break;
  }
  return `${keptParts.map((p) => p.join('\n')).join('\n\n')}\n\n[Selection truncated at the 2000-line / 50KB budget. Use narrower ranges.]`;
}

function truncateJoined(selected, joined, total, display) {
  if (selected.length <= MAX_LINES && Buffer.byteLength(joined, 'utf8') <= MAX_BYTES) return null;
  const kept = [];
  let used = 0;
  let byBytes = false;
  for (let i = 0; i < selected.length && i < MAX_LINES; i++) {
    const size = Buffer.byteLength(selected[i], 'utf8') + (i > 0 ? 1 : 0);
    if (used + size > MAX_BYTES) {
      byBytes = true;
      break;
    }
    kept.push(selected[i]);
    used += size;
  }
  const endDisplay = display + kept.length - 1;
  const nextOffset = endDisplay + 1;
  const body = kept.join('\n');
  return byBytes
    ? `${body}\n\n[Showing lines ${display}-${endDisplay} of ${total} (50KB limit). Use offset=${nextOffset} to continue.]`
    : `${body}\n\n[Showing lines ${display}-${endDisplay} of ${total}. Use offset=${nextOffset} to continue.]`;
}

function wholeFile(lines, offset, limit, abs) {
  const total = lines.length;
  const startLine = offset ? Math.max(0, offset - 1) : 0;
  if (startLine >= total) {
    throw new Error(`Offset ${offset} is beyond end of file (${total} lines total)`);
  }
  const display = startLine + 1;
  if (Buffer.byteLength(lines[startLine], 'utf8') > MAX_BYTES) {
    return oversizedLine(display, lines[startLine], abs);
  }
  const endLine = limit === undefined ? undefined : Math.min(startLine + limit, total);
  const selected = lines.slice(startLine, endLine ?? total);
  const joined = selected.join('\n');
  const truncated = truncateJoined(selected, joined, total, display);
  if (truncated) return truncated;
  const userLimited = limit === undefined ? undefined : Math.min(startLine + limit, total) - startLine;
  if (userLimited !== undefined && startLine + userLimited < total) {
    const nextOffset = startLine + userLimited + 1;
    return `${joined}\n\n[${total - startLine - userLimited} more lines in file. Use offset=${nextOffset} to continue.]`;
  }
  return joined;
}

function rangeSelection(lines, ranges, abs) {
  const total = lines.length;
  const parts = [];
  for (const [a, b] of ranges) {
    if (a > total) throw new Error(`line ${a} beyond end of file (${total} lines)`);
    const last = Math.min(b, total);
    parts.push({ header: `[lines ${a}-${last} of ${total}]`, first: a, lines: lines.slice(a - 1, last) });
  }
  return capSelection(parts, abs);
}

function sectionSelection(lines, fragment, abs) {
  const ext = path.extname(abs).toLowerCase();
  if (ext !== '.md' && ext !== '.markdown') {
    throw new Error(`#fragment selector is only for markdown files (${abs})`);
  }
  const section = markdownSection(lines, fragment);
  if (!section) {
    const slugs = headingsOf(lines)
      .map((h) => h.slug)
      .slice(0, HEADING_SLUG_CAP)
      .join(', ');
    throw new Error(`no heading '${fragment}' in ${abs} (headings: ${slugs})`);
  }
  const first = section.start + 1;
  const parts = [
    {
      header: `[section "${section.title}" lines ${first}-${section.end} of ${lines.length}]`,
      first,
      lines: lines.slice(section.start, section.end),
    },
  ];
  return capSelection(parts, abs);
}

function fileTarget(parsed, cwd) {
  const abs = parsed.absolute ? parsed.locator : path.resolve(cwd, parsed.locator);
  let stat = null;
  try {
    stat = statSync(abs);
  } catch {}
  if (!stat?.isFile()) throw new Error(`no such file ${abs}`);
  return abs;
}

function fileLines(abs) {
  const content = readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
  if (content.includes('\0')) throw new Error(`binary file ${abs} is not addressable`);
  const lines = content.split('\n');
  if (lines.length > 0 && content.endsWith('\n')) lines.pop();
  return lines;
}

function fileContent(parsed, offset, limit, cwd) {
  const abs = fileTarget(parsed, cwd);
  const lines = fileLines(abs);
  if (parsed.ranges) return rangeSelection(lines, parsed.ranges, abs);
  if (parsed.fragment) return sectionSelection(lines, parsed.fragment, abs);
  return wholeFile(lines, offset, limit, abs);
}

function pagedRender(rendered, offset, limit) {
  const total = String(rendered ?? '').split('\n').length;
  const start = Math.trunc(Number(offset) || 0);
  if (total > 0 && start >= total) {
    throw new Error(`offset ${start} beyond end (${total} lines)`);
  }
  return showPaged(rendered, offset, limit);
}

async function forumContent(parsed, store, offset, limit) {
  if (!store) throw new Error('forum store is not configured');
  const rendered =
    parsed.kind === 'post'
      ? await store.show({ id: Number(parsed.id), depth: 0 })
      : await store.show({ topic: parsed.id });
  return pagedRender(rendered, offset, limit);
}

async function sessionContent(parsed, root, offset, limit, fragment) {
  const base = root ?? layoutPaths().sessionsDir;
  const file = await resolveSessionFile(base, parsed.id);
  if (!file) throw new Error(`no session with id ${parsed.id} under ${base}`);
  const entries = sdk.parseSessionEntries(readFileSync(file, 'utf8'));
  if (fragment && !entries.some((e) => e && e.id === fragment)) {
    throw new Error(`no entry ${fragment} in session ${parsed.id}`);
  }
  return pagedRender(renderSession(entries, { entryId: fragment }), offset, limit);
}

export function buildUrlReadTool({ forumStore = null, sessionsRoot = null } = {}) {
  return sdk.defineTool({
    name: 'url-read',
    label: 'URL read',
    description: [
      'Read internal URLs and return their content: file:// for files, forum:// for the shared forum board, session:// for session transcripts.',
      'file://<path> reads a file — a relative path resolves against the session cwd, file:///<abs> is absolute; selectors: :a-b line ranges (chainable, e.g. file://a/b.md:3-4:1-1) or one #section anchor for markdown (ATX # to ###### headings only, setext underlines are not addressable; anchors are GitHub slugs, duplicate headings get -1, -2 suffixes) — at most one selector per URL.',
      'forum://post/<id> renders one forum post alone; forum://topic/<id> renders the whole topic tree.',
      'session://<id> renders the active branch of a transcript (the id matches the session header id or the transcript filename); session://<id>#<entryId> renders that single entry.',
      'offset/limit page the result: for files offset is a 1-based line like read and limit counts lines; for forum and session offsets are 0-based rendered lines like forum-read show.',
      'Every failure names the URL — malformed URL, no such file, binary file, bad line range, beyond end of file, no heading, no session, no entry, unconfigured forum store.',
      'Cite what you read as URLs — file://<path>:<a>-<b>, file://<doc>.md#<section>, forum://post/<id>, session://<id>#<entryId> — relative file URLs only inside the session, absolute once written anywhere else.',
    ].join(' '),
    promptSnippet: 'url-read: resolve an internal URL (file://, forum://, session://) to its content',
    promptGuidelines: [
      'Open a cited internal URL with this tool instead of reconstructing a path.',
      'Cite content you read as URLs so others can reopen the exact source.',
    ],
    parameters: typebox.Type.Object({
      url: typebox.Type.String({
        description:
          'internal URL: file://<path>[:a-b][#section], forum://post/<id>, forum://topic/<id>, or session://<id>[#<entryId>]',
      }),
      offset: typebox.Type.Optional(
        typebox.Type.Integer({
          description: 'files: 1-based start line (read semantics); forum/session: 0-based rendered line',
        }),
      ),
      limit: typebox.Type.Optional(typebox.Type.Integer({ description: 'maximum lines to return' })),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      const url = String(params?.url ?? '');
      const cwd = ctx?.cwd ?? process.cwd();
      const parsed = parseUrl(url);
      try {
        let text;
        if (parsed.scheme === 'file') {
          text = fileContent(parsed, params?.offset, params?.limit, cwd);
        } else if (parsed.scheme === 'forum') {
          text = await forumContent(parsed, forumStore, params?.offset, params?.limit);
        } else {
          text = await sessionContent(parsed, sessionsRoot, params?.offset, params?.limit, parsed.fragment);
        }
        return { content: [{ type: 'text', text }] };
      } catch (e) {
        throw new Error(`url-read failed for ${url}: ${e?.message ?? e}`);
      }
    },
  });
}
