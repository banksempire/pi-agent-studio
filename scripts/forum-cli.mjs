import { pathToFileURL } from 'node:url';
import {
  createForumStore,
  KINDS,
  resolveForumDir,
  runSelftest,
  STATUSES,
} from '../src/pi-nest/src/forum-store.mjs';

const BOOLEAN_FLAGS = new Set(['maintainer', 'json', 'open', 'all']);

const COMMAND_SPECS = {
  post: { flags: ['kind', 'title', 'body', 'excerpt', 'session', 'entry', 'author'], positionals: 1 },
  reply: { flags: ['body', 'kind', 'excerpt', 'session', 'entry', 'author', 'ref'], positionals: 1 },
  status: { flags: ['maintainer'], positionals: 2 },
  archive: { flags: ['maintainer'], positionals: 1 },
  show: { flags: [], positionals: 1 },
  list: { flags: ['status', 'kind', 'open'], positionals: 0 },
  topics: { flags: [], positionals: 0 },
  digest: { flags: ['since', 'days', 'topic', 'status'], positionals: 0 },
  search: { flags: ['all'], positionals: '1+' },
  export: { flags: ['json', 'status', 'open', 'all'], positionals: 1 },
  stats: { flags: ['days'], positionals: 0 },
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
  if (spec.positionals === '1+' ? positionals.length < 1 : positionals.length !== spec.positionals) {
    throw new Error(
      spec.positionals === '1+'
        ? `${command}: takes at least one positional arg (words are joined into one query), got ${positionals.length}`
        : `${command}: takes exactly ${spec.positionals} positional arg(s), got ${positionals.length}`,
    );
  }
  switch (command) {
    case 'selftest':
      await runSelftest();
      return undefined;
    case 'post': {
      const created = await openStore().post({
        topic: positionals[0],
        kind: opts.kind,
        title: opts.title,
        body: opts.body,
        excerpt: opts.excerpt,
        session: opts.session,
        entry: opts.entry,
        author: opts.author,
      });
      return `posted #${created.id} to ${created.topic}\n`;
    }
    case 'reply': {
      const created = await openStore().reply({
        id: stripHash(positionals[0]),
        body: opts.body,
        kind: opts.kind,
        excerpt: opts.excerpt,
        session: opts.session,
        entry: opts.entry,
        author: opts.author,
        ref: opts.ref,
      });
      return `replied #${created.id} to #${created.parent_id} in ${created.topic}\n`;
    }
    case 'status': {
      const result = await openStore().setStatus(stripHash(positionals[0]), positionals[1], {
        maintainer: opts.maintainer === true,
      });
      return `#${result.id} status -> ${result.status} (${result.topic})\n`;
    }
    case 'archive': {
      const result = await openStore().archiveTopic(positionals[0], { maintainer: opts.maintainer === true });
      return `archived ${result.topic} (${result.entries} entries)\n`;
    }
    case 'show': {
      const m = /^(?:#|run-)?(\d+)$/.exec(positionals[0]);
      return openStore().show(m ? { id: m[1] } : { topic: positionals[0] });
    }
    case 'list':
      return openStore().list({ status: opts.status, kind: opts.kind, open: opts.open === true });
    case 'topics':
      return openStore().topics();
    case 'digest': {
      if (opts.since !== undefined && opts.days !== undefined) {
        throw new Error('digest: pass --since or --days, not both');
      }
      let since;
      if (opts.since !== undefined) since = opts.since;
      if (opts.days !== undefined) {
        if (!/^\d+$/.test(opts.days) || Number.parseInt(opts.days, 10) <= 0) {
          throw new Error(`invalid --days '${opts.days}' (use a positive integer)`);
        }
        since = `${opts.days}d`;
      }
      return openStore().digest({ since, topic: opts.topic, status: opts.status });
    }
    case 'search':
      return openStore().search({ query: positionals.join(' '), all: opts.all === true });
    case 'stats':
      return openStore().stats({ days: opts.days });
    case 'export': {
      const entries = await openStore().exportTopic({
        topic: positionals[0],
        json: opts.json === true,
        status: opts.status,
        open: opts.open === true,
        all: opts.all === true,
      });
      return opts.json === true ? `${JSON.stringify(entries, null, 2)}\n` : entries;
    }
    default:
      throw new Error(`unknown command '${command}'`);
  }
}

function usage() {
  const lines = [
    'usage: forum-cli.mjs <command> [args]',
    '  post <topic> --kind <k> --title <t> --body <text>',
    '        [--excerpt <cite>] [--session <file>] [--entry <id>] [--author <who>]',
    '        tool:*/skill:* topics require --excerpt (grounding)',
    '  reply <id> --body <text> [--kind <k>] [--excerpt <cite>] [--ref <commit>]',
    '        [--session <file>] [--entry <id>] [--author <who>]',
    '  show <topic | #id | run-<root-id>>',
    '  list [--status <s>] [--kind <k>] [--open]',
    '  topics',
    '  digest [--since <Nd|iso>] [--days <n>] [--topic <t>] [--status <s>]',
    '  export <topic> [--json] [--status <s>] [--open] [--all]',
    '  stats [--days <n>]       tool usage telemetry table joined from the studio db',
    '  search <text...> [--all]',
    `  status <id> <${STATUSES.join('|')}> --maintainer`,
    '  archive <topic> --maintainer',
    '  selftest runs against a throwaway temp dir, never the real store',
    `kinds: ${KINDS.join('|')}`,
    'store: PI_STUDIO_FORUM_DIR (falls back to FORUM_ROOT); gated ops need --maintainer; FORUM_GIT=0 disables commits; FORUM_TELEMETRY_DB joins telemetry into digest/stats',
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
