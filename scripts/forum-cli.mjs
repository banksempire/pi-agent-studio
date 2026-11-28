import { pathToFileURL } from 'node:url';
import { createForumStore, resolveForumDir, runSelftest } from '../src/pi-nest/src/forum-store.mjs';

const BOOLEAN_FLAGS = new Set(['dissolve', 'include-archived']);

const COMMAND_SPECS = {
  post: { flags: ['tags', 'body', 'excerpt', 'session', 'entry', 'author', 'ref'], positionals: 1 },
  reply: { flags: ['body', 'excerpt', 'session', 'entry', 'author', 'ref'], positionals: 1 },
  tag: { flags: [], positionals: '2+' },
  untag: { flags: [], positionals: '2+' },
  group: { flags: ['dissolve'], positionals: '1+' },
  topics: { flags: ['filter', 'include-archived'], positionals: 0 },
  show: { flags: ['offset', 'limit'], positionals: 1 },
  search: { flags: ['filter', 'include-archived'], positionals: '1+' },
  digest: { flags: ['filter', 'since', 'days'], positionals: 0 },
  tags: { flags: [], positionals: 0 },
  stats: { flags: ['days'], positionals: 0 },
  reindex: { flags: [], positionals: 0 },
  selftest: { flags: [], positionals: 0 },
};

function parseFlags(argv, allowed) {
  const opts = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (!allowed.includes(name)) {
      const allowedList = allowed.map((f) => `--${f}`).join(' ') || 'none';
      throw new Error(`unknown flag '${arg}' (allowed: ${allowedList})`);
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (eq !== -1) throw new Error(`flag --${name} takes no value`);
      opts[name] = true;
      continue;
    }
    let value;
    if (eq !== -1) {
      value = arg.slice(eq + 1);
    } else {
      i += 1;
      value = argv[i];
    }
    if (value === undefined || value === '') throw new Error(`flag --${name} requires a value`);
    opts[name] = value;
  }
  return { opts, positionals };
}

const stripHash = (token) => String(token).replace(/^#/, '');

const tagList = (raw) =>
  String(raw ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

const intOpt = (opts, name, command) => {
  if (opts[name] === undefined) return undefined;
  if (!/^\d+$/.test(opts[name]) || Number.parseInt(opts[name], 10) < 0) {
    throw new Error(`invalid --${name} '${opts[name]}' (use a non-negative integer) (${command})`);
  }
  return Number.parseInt(opts[name], 10);
};

const daysOpt = (opts, command) => {
  if (opts.days === undefined) return undefined;
  if (!/^\d+$/.test(opts.days) || Number.parseInt(opts.days, 10) < 1) {
    throw new Error(`invalid --days '${opts.days}' (use a positive integer) (${command})`);
  }
  return Number.parseInt(opts.days, 10);
};

function openStore() {
  const dir = resolveForumDir();
  if (!dir) {
    throw new Error('forum store not configured: set PI_STUDIO_FORUM_DIR (or legacy FORUM_ROOT)');
  }
  const tele = process.env.FORUM_TELEMETRY_DB;
  return createForumStore({ dir, telemetryDb: typeof tele === 'string' && tele.trim() ? tele.trim() : null });
}

async function dispatchCommand(command, argv) {
  const spec = COMMAND_SPECS[command];
  const { opts, positionals } = parseFlags(argv, spec.flags);
  const exact = typeof spec.positionals === 'number';
  const minimum = exact ? spec.positionals : Number.parseInt(spec.positionals, 10);
  const countOk = exact ? positionals.length === minimum : positionals.length >= minimum;
  if (!countOk) {
    throw new Error(
      exact
        ? `${command}: takes exactly ${minimum} positional arg(s), got ${positionals.length}`
        : `${command}: takes at least ${minimum} positional arg(s), got ${positionals.length}`,
    );
  }
  switch (command) {
    case 'selftest':
      await runSelftest();
      return undefined;
    case 'post': {
      const created = await openStore().post({
        title: positionals[0],
        body: opts.body,
        tags: tagList(opts.tags),
        excerpt: opts.excerpt,
        session: opts.session,
        entry: opts.entry,
        author: opts.author,
        ref: opts.ref,
      });
      return `posted #${created.id} as ${created.slug}${
        created.tags.length > 0 ? ` [${created.tags.join(', ')}]` : ''
      }\n`;
    }
    case 'reply': {
      const created = await openStore().reply({
        id: stripHash(positionals[0]),
        body: opts.body,
        excerpt: opts.excerpt,
        session: opts.session,
        entry: opts.entry,
        author: opts.author,
        ref: opts.ref,
      });
      return `replied #${created.id} to #${created.parent_id} in ${created.slug}\n`;
    }
    case 'tag': {
      const r = await openStore().tag({ topic: positionals[0], tags: positionals.slice(1) });
      return `tagged #${r.id} ${r.slug}: [${r.tags.join(', ')}]${
        r.removed.length > 0 ? ` (replaced: ${r.removed.join(', ')})` : ''
      }\n`;
    }
    case 'untag': {
      const r = await openStore().untag({ topic: positionals[0], tags: positionals.slice(1) });
      return `untagged #${r.id} ${r.slug}: [${r.tags.join(', ')}]\n`;
    }
    case 'group': {
      const r = await openStore().group({
        group: positionals[0],
        tags: positionals.slice(1),
        dissolve: opts.dissolve === true,
      });
      return r.dissolved ? `dissolved group ${r.group}\n` : `group ${r.group}: [${r.tags.join(' | ')}]\n`;
    }
    case 'topics':
      return openStore().topics({
        filter: opts.filter,
        includeArchived: opts['include-archived'] === true,
      });
    case 'show': {
      const m = /^#(\d+)$/.exec(positionals[0]);
      return openStore().show(
        m
          ? { id: m[1], offset: intOpt(opts, 'offset', 'show'), limit: intOpt(opts, 'limit', 'show') }
          : {
              topic: positionals[0],
              offset: intOpt(opts, 'offset', 'show'),
              limit: intOpt(opts, 'limit', 'show'),
            },
      );
    }
    case 'search':
      return openStore().search({
        query: positionals.join(' '),
        filter: opts.filter,
        includeArchived: opts['include-archived'] === true,
      });
    case 'digest':
      return openStore().digest({ filter: opts.filter, since: opts.since, days: daysOpt(opts, 'digest') });
    case 'tags':
      return openStore().tags();
    case 'stats':
      return openStore().stats({ days: daysOpt(opts, 'stats') });
    case 'reindex': {
      const r = await openStore().reindex();
      return `reindexed: ${r.topics} topics, ${r.posts} posts, ${r.tags} tag assignments, ${r.groups} exclusive group(s)\n`;
    }
    default:
      throw new Error(`unknown command '${command}'`);
  }
}

function usage() {
  const lines = [
    'usage: forum-cli.mjs <command> [args]',
    '  post <title> --body <text> [--tags a,b] [--excerpt <cite>] [--session <file>]',
    '        [--entry <id>] [--author <who>] [--ref <commit>]',
    '        tool:*/skill:* tags require --excerpt (grounding)',
    '  reply <id|#id> --body <text> [--excerpt <cite>] [--session <file>] [--entry <id>]',
    '        [--author <who>] [--ref <commit>]',
    '  tag <topic-id|slug> <tag>...',
    '  untag <topic-id|slug> <tag>...',
    '  group <name> <tag>... [--dissolve]    declare/extend/dissolve an exclusive tag group',
    '  topics [--filter <expr>] [--include-archived]',
    '  show <topic-id|slug|#postId> [--offset <n>] [--limit <n>]',
    '  search <text...> [--filter <expr>] [--include-archived]',
    '  digest [--filter <expr>] [--since <Nd|iso>] [--days <n>]',
    '  tags                                  tag census + exclusive groups',
    '  stats [--days <n>]                    tool usage telemetry joined from the studio db',
    '  reindex                               rebuild meta.db from the topic files',
    '  selftest runs against a throwaway temp dir, never the real store',
    'filter expressions combine tag atoms with AND/OR/NOT and parentheses, e.g.',
    "  ('tool:workflow' OR 'tool:forum') AND 'maintainer' AND NOT ('done' OR 'wip')",
    'store: PI_STUDIO_FORUM_DIR (falls back to FORUM_ROOT); FORUM_GIT=0 disables commits; FORUM_TELEMETRY_DB joins telemetry into digest/stats',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

async function main(argv) {
  const command = argv[0];
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    usage();
    return;
  }
  if (!COMMAND_SPECS[command]) {
    throw new Error(`unknown command '${command}' (run with --help for usage)`);
  }
  const out = await dispatchCommand(command, argv.slice(1));
  if (typeof out === 'string') process.stdout.write(out);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`forum-cli: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
