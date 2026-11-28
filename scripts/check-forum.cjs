const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');

const PRODUCT_ROOT = path.join(__dirname, '..');
const STORE_SRC = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'forum-store.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-check-'));

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
const caught = (p) =>
  p.then(
    () => null,
    (e) => e,
  );
const caughtSync = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e;
  }
};
const gitLog = (dir) => spawnSync('git', ['-C', dir, 'log', '--oneline'], { encoding: 'utf8' }).stdout ?? '';
const gitStatus = (dir) =>
  (spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }).stdout ?? '').trim();
const readLines = (file) =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim());
const topicFilesIn = (dir) => {
  const topics = path.join(dir, 'topics');
  return fs.existsSync(topics)
    ? fs
        .readdirSync(topics)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => path.join(topics, f))
    : [];
};
const idsUnder = (dir) => topicFilesIn(dir).flatMap((f) => readLines(f).map((l) => JSON.parse(l).id));

let createForumStore, resolveForumDir, runSelftest, ForumError, KINDS, STATUSES, BODY_LIMIT;

async function loadModule() {
  ({ createForumStore, resolveForumDir, runSelftest, ForumError, KINDS, STATUSES, BODY_LIMIT } = await import(
    pathToFileURL(STORE_SRC).href
  ));
}

async function importTests() {
  console.log('import side effects');
  const probeDir = path.join(TMP, 'import-probe');
  const probeRoot = path.join(TMP, 'import-probe-root');
  process.env.PI_STUDIO_FORUM_DIR = probeDir;
  process.env.FORUM_ROOT = probeRoot;
  await loadModule();
  delete process.env.PI_STUDIO_FORUM_DIR;
  delete process.env.FORUM_ROOT;
  report('import creates nothing on disk', !fs.existsSync(probeDir) && !fs.existsSync(probeRoot));
  const source = fs.readFileSync(STORE_SRC, 'utf8');
  report('no process.argv coupling', !source.includes('process.argv'));
  report('no process.exit', !source.includes('process.exit'));
  report('no console.log in the store module', !source.includes('console.log'));
  report('v1 schema constants are gone', KINDS === undefined && STATUSES === undefined);
  report(
    'v2 exports intact',
    typeof createForumStore === 'function' &&
      typeof resolveForumDir === 'function' &&
      typeof runSelftest === 'function' &&
      typeof ForumError === 'function' &&
      BODY_LIMIT === 262144,
  );
  report('factory without dir throws', caughtSync(() => createForumStore({})) instanceof ForumError);
  const store = createForumStore({ dir: probeDir });
  report('factory alone creates nothing', !fs.existsSync(probeDir));
  await store.topics({});
  report(
    'first store op initializes topics/, meta.db and git',
    fs.existsSync(path.join(probeDir, 'meta.db')) &&
      fs.existsSync(path.join(probeDir, 'topics')) &&
      fs.existsSync(path.join(probeDir, '.git')),
  );
}

async function resolutionTests() {
  console.log('store dir resolution');
  report(
    'PI_STUDIO_FORUM_DIR wins over FORUM_ROOT',
    resolveForumDir({ PI_STUDIO_FORUM_DIR: '/a', FORUM_ROOT: '/b' }) === '/a',
  );
  report('falls back to FORUM_ROOT', resolveForumDir({ FORUM_ROOT: '/b' }) === '/b');
  report('unconfigured env resolves to null', resolveForumDir({}) === null);
}

async function roundtripTests() {
  console.log('roundtrip');
  const dir = path.join(TMP, 'board');
  const store = createForumStore({ dir });
  const p1 = await store.post({
    title: 'Grep drops matches!',
    body: 'call failed with X',
    tags: ['Tool:Grep', 'broken'],
    excerpt: 'call failed: X',
    author: 'main session',
    authorInfo: { role: 'main', session: 's1' },
  });
  report(
    'post gets id 1 with derived slug file',
    p1.id === 1 &&
      p1.slug === '1-grep-drops-matches' &&
      fs.existsSync(path.join(dir, 'topics', '1-grep-drops-matches.jsonl')),
  );
  report(
    'root entry carries the v2 schema',
    p1.parent_id === null &&
      p1.tags.join() === 'tool:grep,broken' &&
      p1.author === 'main session' &&
      p1.author_info?.role === 'main' &&
      p1.author_info?.session === 's1' &&
      p1.author_info?.node === undefined,
  );
  report(
    'v1 kind/status/topic fields are gone',
    p1.kind === undefined && p1.status === undefined && p1.topic === undefined,
  );
  const raw = JSON.parse(readLines(path.join(dir, 'topics', '1-grep-drops-matches.jsonl'))[0]);
  report(
    'file line is the source of truth',
    raw.slug === p1.slug &&
      raw.tags.length === 2 &&
      raw.parent_id === null &&
      raw.title === 'Grep drops matches!',
  );
  report('grounding stored on the root line', raw.grounding?.excerpt === 'call failed: X');
  report(
    'tool: tag without excerpt rejected',
    (await caught(store.post({ title: 'x', body: 'b', tags: ['tool:workflow'] }))) instanceof ForumError,
  );
  report(
    'skill: tag without excerpt rejected',
    (await caught(store.post({ title: 'x', body: 'b', tags: ['skill:pdca'] }))) instanceof ForumError,
  );
  const okSkill = await store.post({
    title: 'skill ok',
    body: 'b',
    tags: ['skill:pdca'],
    excerpt: 'step 2 says X',
  });
  report('excerpt satisfies grounding', okSkill.grounding?.excerpt === 'step 2 says X');
  const plain = await store.post({ title: 'plain topic', body: 'b' });
  report('topics need no tags', Array.isArray(plain.tags) && plain.tags.length === 0);
  report(
    'invalid tag syntax rejected',
    (await caught(store.post({ title: 'x', body: 'b', tags: ['Bad Tag!'] }))) instanceof ForumError,
  );
  report(
    'non-array tags rejected',
    (await caught(store.post({ title: 'x', body: 'b', tags: 'foo' }))) instanceof ForumError,
  );
  report(
    'bad author_info role rejected',
    (await caught(store.post({ title: 'x', body: 'b', authorInfo: { role: 'root' } }))) instanceof ForumError,
  );
  report('missing title rejected', (await caught(store.post({ body: 'b' }))) instanceof ForumError);
  const r1 = await store.reply({ id: p1.id, body: 'repro on 26.9' });
  report(
    'reply carries empty title, parent and no tags',
    r1.title === '' && r1.parent_id === p1.id && r1.tags === undefined && r1.kind === undefined,
  );
  const r2 = await store.reply({ id: r1.id, body: 'nested verdict', ref: 'abc1234' });
  report('reply to a reply nests and carries ref', r2.parent_id === r1.id && r2.ref === 'abc1234');
  report('reply lines carry the topic slug', r1.slug === p1.slug && r2.slug === p1.slug);
  report(
    'tags on replies rejected',
    (await caught(store.reply({ id: p1.id, body: 'b', tags: ['x'] }))) instanceof ForumError,
  );
  report(
    'reply to unknown id rejected',
    (await caught(store.reply({ id: 424242, body: 'x' }))) instanceof ForumError,
  );
  report(
    'show by full slug renders the tree',
    (await store.show({ topic: '1-grep-drops-matches' })).includes('nested verdict'),
  );
  report(
    'show by slug suffix resolves',
    (await store.show({ topic: 'drops-matches' })).includes('nested verdict'),
  );
  report('show by topic id resolves', (await store.show({ topic: 1 })).includes('nested verdict'));
  report(
    'show by root post id renders the subtree',
    (await store.show({ id: p1.id })).includes('nested verdict'),
  );
  const files = topicFilesIn(dir);
  report(
    'one root per file',
    files.length === 3 &&
      files.every((f) => readLines(f).filter((l) => JSON.parse(l).parent_id === null).length === 1),
    `${files.length} files`,
  );
  const weird = await store.post({ title: '??? !!!', body: 'b' });
  report('slug falls back to topic', weird.slug === `${weird.id}-topic`);
  const longTitle = await store.post({ title: 'x'.repeat(300), body: 'b' });
  report(
    'title slug capped at 60',
    fs.existsSync(path.join(dir, 'topics', `${longTitle.id}-${'x'.repeat(60)}.jsonl`)),
  );
  const dupA = await store.post({ title: 'Alpha dup', body: 'b' });
  const dupB = await store.post({ title: 'Beta dup', body: 'b' });
  report(
    'ambiguous slug suffixes rejected naming candidates',
    (await caught(store.show({ topic: 'dup' }))) instanceof ForumError &&
      (await caught(store.show({ topic: 'dup' }))).message.includes(`${dupA.id}-alpha-dup`) &&
      (await caught(store.show({ topic: 'dup' }))).message.includes(`${dupB.id}-beta-dup`),
  );
  return { store, p1, r1, r2 };
}

async function tagGroupTests(store, p1) {
  console.log('tags and exclusive groups');
  const dir = path.join(TMP, 'board');
  const dbGet = (sql, ...params) => {
    const db = new DatabaseSync(path.join(dir, 'meta.db'), { readOnly: true });
    try {
      return db.prepare(sql).get(...params);
    } finally {
      db.close();
    }
  };
  const declared = await store.group({
    group: 'status',
    tags: ['open', 'confirmed', 'wip', 'done', 'wontfix'],
  });
  report('group declared', declared.tags.length === 5 && declared.dissolved === false);
  report(
    'group renders in the tags census view',
    (await store.tags()).includes('status: confirmed | done | open | wip | wontfix'),
  );
  report('census counts live tags', (await store.tags()).includes('tool:grep × 1'));
  const tagged = await store.tag({ topic: p1.id, tags: ['Open'] });
  report('tag adds a case-normalized tag', tagged.tags.includes('open') && tagged.id === p1.id);
  report(
    'root line rewritten on disk',
    JSON.parse(readLines(path.join(dir, 'topics', '1-grep-drops-matches.jsonl'))[0]).tags.join() ===
      tagged.tags.join(),
  );
  report(
    'sqlite topic_tags sync after tag',
    dbGet('SELECT COUNT(*) AS c FROM topic_tags WHERE topic_id = ?', p1.id).c === tagged.tags.length,
  );
  const swapped = await store.tag({ topic: p1.id, tags: ['done'] });
  report(
    'group member replaces its siblings in one op',
    swapped.tags.includes('done') && !swapped.tags.includes('open') && swapped.removed.join() === 'open',
  );
  report(
    'post with two same-group tags rejected',
    (await caught(store.post({ title: 'x', body: 'b', tags: ['open', 'done'] }))) instanceof ForumError,
  );
  report(
    'tag with two same-group tags rejected',
    (await caught(store.tag({ topic: p1.id, tags: ['wip', 'done'] }))) instanceof ForumError,
  );
  const mixed = await store.post({ title: 'mixed free', body: 'b', tags: ['open', 'misc'] });
  report('free tags from ungrouped space coexist', mixed.tags.length === 2);
  const conflict = await caught(store.group({ group: 'g2', tags: ['open', 'misc'] }));
  report(
    'declare over violated topics fails loud naming them',
    conflict instanceof ForumError &&
      conflict.message.includes(`${mixed.id}-mixed-free`) &&
      conflict.message.includes('untag first'),
    conflict?.message,
  );
  report('failed declare is atomic', !(await store.tags()).includes('g2:'));
  await store.untag({ topic: mixed.id, tags: ['misc'] });
  await store.group({ group: 'g2', tags: ['open', 'misc'] });
  report('declare succeeds after untag', (await store.tags()).includes('g2:'));
  const extended = await store.group({ group: 'status', tags: ['parked'] });
  report('group extended', extended.tags.length === 6 && extended.tags.includes('parked'));
  const pair = await store.post({ title: 'pair topic', body: 'b', tags: ['beta', 'gamma'] });
  await store.group({ group: 'g3', tags: ['alpha'] });
  const badExtend = await caught(store.group({ group: 'g3', tags: ['beta', 'gamma'] }));
  report(
    'extend causing violations fails naming them',
    badExtend instanceof ForumError && badExtend.message.includes(`${pair.id}-pair-topic`),
    badExtend?.message,
  );
  report('failed extend is atomic', (await store.tags()).includes('g3: alpha'));
  const dissolved = await store.group({ group: 'g2', dissolve: true });
  report('group dissolved', dissolved.dissolved === true && !(await store.tags()).includes('g2:'));
  const coexist = await store.tag({ topic: mixed.id, tags: ['misc'] });
  report('dissolved group frees coexistence', coexist.tags.includes('open') && coexist.tags.includes('misc'));
  report(
    'dissolve of an unknown group rejected',
    (await caught(store.group({ group: 'g2', dissolve: true }))) instanceof ForumError,
  );
  report(
    'untag of an absent tag rejected',
    (await caught(store.untag({ topic: p1.id, tags: ['nosuch'] }))) instanceof ForumError,
  );
  report(
    'untag of an unknown topic rejected',
    (await caught(store.untag({ topic: 'nope-99', tags: ['x'] }))) instanceof ForumError,
  );
  report(
    'tag of an unknown topic rejected',
    (await caught(store.tag({ topic: 'nope-99', tags: ['x'] }))) instanceof ForumError,
  );
  report('group without tags rejected', (await caught(store.group({ group: 'g4' }))) instanceof ForumError);
  report(
    'invalid group name rejected',
    (await caught(store.group({ group: 'Bad!', tags: ['x'] }))) instanceof ForumError,
  );
}

async function gitTests(store) {
  console.log('git');
  const dir = path.join(TMP, 'board');
  report('post is git-committed', gitLog(dir).includes('post #1:'));
  report('tag op is git-committed', gitLog(dir).includes('tag #1:'));
  report('group op is git-committed', gitLog(dir).includes('group status: declare'));
  report('tree clean after mutations', gitStatus(dir) === '');
  process.env.FORUM_GIT = '0';
  const noGit = await store.post({ title: 'no commit', body: 'b' });
  delete process.env.FORUM_GIT;
  report('FORUM_GIT=0 at call time skips commits', !gitLog(dir).includes('no commit'));
  report(
    'FORUM_GIT=0 still persists the entry',
    fs.existsSync(path.join(dir, 'topics', `${noGit.id}-no-commit.jsonl`)),
  );
}

async function filterTests() {
  console.log('filter engine');
  const dir = path.join(TMP, 'filters');
  const store = createForumStore({ dir });
  const a = await store.post({
    title: 'wf friction',
    body: 'wfa',
    tags: ['tool:workflow', 'maintainer'],
    excerpt: 'x',
  });
  await store.post({
    title: 'ff done',
    body: 'ffb',
    tags: ['tool:forum', 'maintainer', 'done'],
    excerpt: 'x',
  });
  await store.post({ title: 'ff open', body: 'ffc', tags: ['tool:forum'], excerpt: 'x' });
  await store.post({ title: 'ff wip', body: 'ffd', tags: ['tool:forum', 'maintainer', 'wip'], excerpt: 'x' });
  await store.post({ title: 'old thing', body: 'needle-e', tags: ['archived', 'misc'] });
  await store.post({ title: 'free topic', body: 'fff' });
  const userFilter = "('tool:workflow' OR 'tool:forum') AND 'maintainer' AND NOT ('done' OR 'wip')";
  const filtered = await store.topics({ filter: userFilter });
  report(
    "the user's example works verbatim",
    filtered.includes('wf friction') &&
      !filtered.includes('ff done') &&
      !filtered.includes('ff wip') &&
      !filtered.includes('ff open') &&
      !filtered.includes('free topic'),
  );
  report(
    'applied filter echoed with archived disposition',
    filtered.includes(userFilter) && filtered.includes('archived excluded'),
  );
  const prec = await store.topics({ filter: 'tool:workflow OR tool:forum AND maintainer' });
  report(
    'AND binds tighter than OR',
    prec.includes('wf friction') &&
      prec.includes('ff done') &&
      prec.includes('ff wip') &&
      !prec.includes('ff open'),
  );
  const notPrec = await store.topics({ filter: 'NOT tool:forum AND maintainer' });
  report(
    'NOT binds tighter than AND',
    notPrec.includes('wf friction') && !notPrec.includes('ff done') && !notPrec.includes('ff open'),
  );
  const parens = await store.topics({ filter: 'NOT (tool:forum AND maintainer)' });
  report(
    'parens override precedence',
    parens.includes('wf friction') &&
      parens.includes('ff open') &&
      parens.includes('free topic') &&
      !parens.includes('ff done'),
  );
  const ci = await store.topics({ filter: "('Tool:Workflow' or 'MAINTAINER') and not ('DONE' or 'wip')" });
  report(
    'operators and atoms are case-insensitive',
    ci.includes('wf friction') && !ci.includes('ff done') && !ci.includes('ff wip'),
  );
  const quoted = await store.topics({ filter: '("tool:workflow" OR \'tool:forum\') AND "maintainer"' });
  report(
    'double-quoted and single-quoted atoms agree',
    quoted.includes('wf friction') && quoted.includes('ff done') && !quoted.includes('ff open'),
  );
  const warned = await store.topics({ filter: "('tool:lforum' OR 'tool:workflow') AND 'maintainer'" });
  report(
    'zero-match atom warns with closest-tag hint',
    warned.includes('wf friction') &&
      warned.includes("warn: atom 'tool:lforum' matches 0 topics - closest: tool:forum"),
  );
  const allZero = await store.topics({ filter: 'nosuchtag' });
  report(
    'all-zero filter renders count plus warning',
    allZero.includes('topics: 0') && allZero.includes("warn: atom 'nosuchtag' matches 0 topics"),
  );
  const plainList = await store.topics({});
  report(
    'archived implicitly excluded',
    !plainList.includes('old thing') && plainList.includes('free topic'),
  );
  report(
    'includeArchived surfaces archived',
    (await store.topics({ includeArchived: true })).includes('old thing'),
  );
  const explicit = await store.topics({ filter: 'archived' });
  report(
    'explicit archived mention wins',
    explicit.includes('old thing') && !explicit.includes('wf friction'),
  );
  const mixedArch = await store.topics({ filter: 'archived OR maintainer' });
  report(
    'archived composes with other atoms',
    mixedArch.includes('old thing') && mixedArch.includes('wf friction') && mixedArch.includes('ff done'),
  );
  const notArch = await store.topics({ filter: 'NOT archived' });
  report(
    'NOT archived keeps explicit semantics',
    !notArch.includes('old thing') && notArch.includes('free topic'),
  );
  for (const bad of ["('foo'", "'unterminated", 'foo!', 'foo bar', '(foo))', 'DONE AND', 'bad tag']) {
    const err = await caught(store.topics({ filter: bad }));
    report(
      `parse error rejected with position (${JSON.stringify(bad)})`,
      err instanceof ForumError && /position \d+/.test(err.message),
      err?.message,
    );
  }
  report('blank filter means no filter', (await store.topics({ filter: '   ' })).includes('free topic'));
  const digestFiltered = await store.digest({ filter: 'maintainer' });
  report(
    'digest honors the filter and echoes it',
    digestFiltered.includes('wf friction') &&
      !digestFiltered.includes('ff open') &&
      digestFiltered.includes('filter: maintainer'),
  );
  const searchScoped = await store.search({ query: 'ff', filter: 'maintainer' });
  report(
    'search honors the filter',
    searchScoped.includes('ff done') && searchScoped.includes('ff wip') && !searchScoped.includes('ff open'),
  );
  report(
    'search excludes archived topics by default',
    !(await store.search({ query: 'needle-e' })).includes('old thing'),
  );
  report(
    'search includeArchived finds them',
    (await store.search({ query: 'needle-e', includeArchived: true })).includes('old thing'),
  );
  report(
    'search filter archived finds them',
    (await store.search({ query: 'needle-e', filter: 'archived' })).includes('old thing'),
  );
  report(
    'filter applied to an unknown topic set stays empty',
    (await store.search({ query: 'ff', filter: 'tool:workflow' })).includes('no matches'),
  );
  report(a.id === 1, 'fixture ids start at 1');
}

async function sqliteTests() {
  console.log('sqlite index');
  const dir = path.join(TMP, 'idx');
  const store = createForumStore({ dir });
  const dbPath = path.join(dir, 'meta.db');
  const dbGet = (sql, ...params) => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare(sql).get(...params);
    } finally {
      db.close();
    }
  };
  const t1 = await store.post({
    title: 'indexed topic',
    body: 'unique-alpha',
    tags: ['alpha', 'beta'],
    author: 'idx author',
  });
  const rep = await store.reply({ id: t1.id, body: 'reply body' });
  await store.tag({ topic: t1.id, tags: ['gamma'] });
  const row = dbGet(
    'SELECT entry_count, reply_count, last_ts, author, title, slug FROM topics WHERE id = ?',
    t1.id,
  );
  report(
    'topics row syncs counts, timestamps and author',
    row.entry_count === 2 &&
      row.reply_count === 1 &&
      row.last_ts === rep.ts &&
      row.author === 'idx author' &&
      row.title === 'indexed topic' &&
      row.slug === t1.slug,
  );
  report(
    'topic_tags sync after tag',
    dbGet('SELECT COUNT(*) AS c FROM topic_tags WHERE topic_id = ?', t1.id).c === 3,
  );
  report(
    'posts sync after reply',
    dbGet('SELECT COUNT(*) AS c FROM posts WHERE topic_id = ?', t1.id).c === 2,
  );
  report(
    'DELETE journal mode leaves no side files',
    !fs.existsSync(`${dbPath}-wal`) && !fs.existsSync(`${dbPath}-journal`),
  );
  await store.post({ title: 'second topic', body: 'unique-alpha too', tags: ['other'] });
  const scoped = await store.search({ query: 'unique-alpha', filter: 'alpha' });
  report(
    'search is scoped to the filter topic set',
    scoped.includes('indexed topic') && !scoped.includes('second topic'),
  );
  const t1File = path.join(dir, 'topics', `${t1.slug}.jsonl`);
  const oob = {
    id: 900,
    slug: t1.slug,
    title: '',
    body: 'out of band note',
    author: 'oob',
    ts: Date.now(),
    parent_id: t1.id,
  };
  fs.appendFileSync(t1File, `${JSON.stringify(oob)}\n`);
  const oobReply = await store.reply({ id: 900, body: 'heals the drift' });
  report('reply to an out-of-band post self-heals', oobReply.parent_id === 900 && oobReply.slug === t1.slug);
  report(
    'drift refresh reindexes the topic',
    dbGet('SELECT COUNT(*) AS c FROM posts WHERE topic_id = ?', t1.id).c === 4,
  );
  const afterDrift = await store.post({ title: 'seq probe', body: 'b' });
  report('the global seq picks up out-of-band ids', afterDrift.id > 900, String(afterDrift.id));

  await store.group({ group: 'rg', tags: ['alpha', 'other'] });
  fs.rmSync(dbPath);
  const rebooted = createForumStore({ dir });
  const rebuilt = await rebooted.topics();
  report(
    'boot rebuilds topics from jsonl files',
    rebuilt.includes('indexed topic') && rebuilt.includes('second topic') && rebuilt.includes('seq probe'),
  );
  report('boot rebuild restores the tag census', (await rebooted.tags()).includes('alpha × 1'));
  report('lost db loses group declarations', !(await rebooted.tags()).includes('rg:'));
  await rebooted.group({ group: 'rg2', tags: ['gamma'] });
  {
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE meta SET value = '999' WHERE key = 'schema_version'").run();
    db.close();
  }
  const migrated = createForumStore({ dir });
  await migrated.topics();
  report('version mismatch triggers a rebuild', (await migrated.topics()).includes('indexed topic'));
  report('version-mismatch rebuild preserves groups', (await migrated.tags()).includes('rg2:'));
  {
    const db = new DatabaseSync(dbPath);
    db.prepare("DELETE FROM topic_tags WHERE tag = 'alpha'").run();
    db.prepare('UPDATE topics SET entry_count = 99 WHERE id = ?').run(t1.id);
    db.close();
  }
  const stats = await migrated.reindex();
  const fileCount = topicFilesIn(dir).length;
  const lineCount = topicFilesIn(dir).flatMap((f) => readLines(f)).length;
  report(
    'reindex returns the rebuilt summary',
    stats.topics === fileCount && stats.posts === lineCount && stats.groups === 1,
    JSON.stringify(stats),
  );
  report(
    'reindex restores drifted rows',
    dbGet('SELECT COUNT(*) AS c FROM topic_tags WHERE tag = ?', 'alpha').c === 1 &&
      dbGet('SELECT entry_count AS c FROM topics WHERE id = ?', t1.id).c === 4,
  );
  report('reindex preserves groups', (await migrated.tags()).includes('rg2:'));

  {
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE topics SET reply_count = 999 WHERE id = ?').run(t1.id);
    db.close();
  }
  await migrated.tag({ topic: t1.id, tags: ['drift-heal'] });
  const healedCounts = dbGet('SELECT entry_count, reply_count FROM topics WHERE id = ?', t1.id);
  report(
    'a tag mutation self-heals stale counts from the file',
    healedCounts.entry_count === 4 && healedCounts.reply_count === 3,
    JSON.stringify(healedCounts),
  );
  {
    const db = new DatabaseSync(dbPath);
    db.prepare('DELETE FROM topics WHERE id = ?').run(t1.id);
    db.close();
  }
  const healedReply = await migrated.reply({ id: t1.id, body: 'restores a deleted topics row' });
  const restoredRow = dbGet('SELECT entry_count, reply_count FROM topics WHERE id = ?', t1.id);
  report(
    'a reply mutation restores a deleted topics row',
    healedReply.parent_id === t1.id && restoredRow.entry_count === 5 && restoredRow.reply_count === 4,
    JSON.stringify(restoredRow),
  );

  fs.writeFileSync(dbPath, 'definitely not a sqlite database at all '.repeat(8));
  const recovered = createForumStore({ dir });
  const recoveredList = await recovered.topics();
  report(
    'a corrupt meta.db is moved aside and the index rebuilds from files',
    recoveredList.includes('indexed topic') && recoveredList.includes('seq probe'),
  );
  const corruptAside = fs.readdirSync(dir).filter((f) => /^meta\.db\.corrupt-\d+$/.test(f));
  report('the corrupt db file exists on disk aside', corruptAside.length === 1, corruptAside.join(','));
  const recoveredReply = await recovered.reply({ id: t1.id, body: 'write after recovery' });
  report(
    'writes succeed after corrupt-db recovery',
    recoveredReply.parent_id === t1.id && recoveredReply.id > 0,
    String(recoveredReply.id),
  );

  const holdHelper = path.join(TMP, 'hold-lock.mjs');
  fs.writeFileSync(
    holdHelper,
    `import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec('PRAGMA busy_timeout = 5000');
db.exec('BEGIN EXCLUSIVE');
fs.writeFileSync(process.argv[3], 'locked');
await new Promise((resolve) => setTimeout(resolve, 700));
db.exec('COMMIT');
db.close();
`,
  );
  const lockMarker = path.join(TMP, 'lock-held');
  const holder = spawn(process.execPath, [holdHelper, dbPath, lockMarker], { stdio: 'ignore' });
  const markerDeadline = Date.now() + 10000;
  while (!fs.existsSync(lockMarker) && Date.now() < markerDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  let busyOut = null;
  const busyErr = await caught(
    recovered.topics().then((text) => {
      busyOut = text;
    }),
  );
  report(
    'reads retry through a cross-process exclusive lock (busy_timeout)',
    busyErr === null && busyOut !== null && busyOut.includes('indexed topic'),
    busyErr?.message ?? '',
  );
  const holderCode = await new Promise((resolve) => {
    holder.on('close', resolve);
    holder.on('error', () => resolve(-1));
  });
  report('the lock holder exits 0', holderCode === 0, String(holderCode));
  const storeSource = fs.readFileSync(STORE_SRC, 'utf8');
  report(
    'busy_timeout is set on write and read connections',
    (storeSource.match(/PRAGMA busy_timeout = 5000/g) ?? []).length === 2,
  );
}

async function concurrencyTests() {
  console.log('parallel writers');
  const dir = path.join(TMP, 'parallel');
  const writers = [createForumStore({ dir }), createForumStore({ dir })];
  const seed = await writers[0].post({ title: 'seed', body: 'seed body', tags: ['conc'] });
  const jobs = [];
  for (let i = 0; i < 4; i++) {
    jobs.push(writers[i % 2].post({ title: `w${i}`, body: `parallel body ${i}` }));
  }
  jobs.push(writers[0].reply({ id: seed.id, body: 'parallel reply A' }));
  jobs.push(writers[1].reply({ id: seed.id, body: 'parallel reply B' }));
  jobs.push(writers[0].tag({ topic: seed.id, tags: ['busy'] }));
  jobs.push(writers[1].group({ group: 'lane', tags: ['busy', 'idle'] }));
  const settled = await Promise.all(
    jobs.map((j) =>
      j.then(
        () => null,
        (e) => e,
      ),
    ),
  );
  report(
    'all 8 concurrent mutations succeed (posts, replies, tag, group)',
    settled.every((e) => e === null),
    settled
      .filter(Boolean)
      .map((e) => e.message)
      .join('; '),
  );
  const ids = idsUnder(dir);
  const maxId = Math.max(...ids);
  const missing = [];
  for (let i = 1; i <= maxId; i++) if (!ids.includes(i)) missing.push(i);
  report('no id gaps under parallel writers', missing.length === 0, missing.join(','));
  report('nothing lost (seed + 4 topics + 2 replies)', ids.length === 7, String(ids.length));
  const seedFile = path.join(dir, 'topics', '1-seed.jsonl');
  report(
    'both replies attach to the seed',
    readLines(seedFile).filter((l) => JSON.parse(l).parent_id === seed.id).length === 2,
  );
  report('git tree clean after parallel writes', gitStatus(dir) === '');

  const crossDir = path.join(TMP, 'crossproc');
  const helper = path.join(TMP, 'spawn-post.mjs');
  fs.writeFileSync(
    helper,
    `import { createForumStore } from ${JSON.stringify(pathToFileURL(STORE_SRC).href)};
const [, , dir, index] = process.argv;
const store = createForumStore({ dir });
const entry = await store.post({ title: \`cross \${index}\`, body: \`cross-process body \${index}\`, tags: ['cross'] });
process.stdout.write(String(entry.id));
`,
  );
  const seedStore = createForumStore({ dir: crossDir });
  const seedPost = await seedStore.post({ title: 'seed', body: 'b', tags: ['cross'] });
  const procs = await Promise.all(
    [0, 1, 2, 3].map(
      (i) =>
        new Promise((resolve) => {
          const c = spawn(process.execPath, [helper, crossDir, String(i)], {
            env: { ...process.env, FORUM_GIT: '0' },
          });
          let out = '';
          c.stdout.on('data', (d) => (out += d));
          c.stderr.on('data', (d) => (out += d));
          c.on('close', (code) => resolve({ code, out }));
        }),
    ),
  );
  report(
    'all 4 cross-process posts exit 0',
    procs.every((r) => r.code === 0),
    JSON.stringify(procs.map((r) => [r.code, r.out.trim()])),
  );
  const crossIds = idsUnder(crossDir);
  const crossMax = Math.max(...crossIds);
  const crossMissing = [];
  for (let i = seedPost.id; i <= crossMax; i++) if (!crossIds.includes(i)) crossMissing.push(i);
  report('no id gaps across processes', crossMissing.length === 0, crossMissing.join(','));
  report('all 5 cross-process topics persisted', crossIds.length === 5, String(crossIds.length));
  const db = new DatabaseSync(path.join(crossDir, 'meta.db'), { readOnly: true });
  const rowCount = db.prepare('SELECT COUNT(*) AS c FROM topics').get().c;
  db.close();
  report('cross-process meta.db sees every topic', rowCount === 5, String(rowCount));
}

async function truncationTests(store) {
  console.log('256 KiB body cap');
  const dir = path.join(TMP, 'board');
  const big = 'y'.repeat(BODY_LIMIT + 4321);
  const pointer = path.join(TMP, 'result-node-build.txt');
  const bigPost = await store.post({ title: 'big result', body: big, truncatePointer: pointer });
  report(
    'oversized body truncated',
    bigPost.body.length < big.length && bigPost.body.startsWith(big.slice(0, 100)),
  );
  report(
    'truncation names the caller pointer',
    bigPost.body.endsWith(`… [truncated — full text: ${pointer}]`),
  );
  const smallPost = await store.post({ title: 'small', body: 'tiny' });
  report('small bodies pass through untouched', smallPost.body === 'tiny');
  const noPointer = await store.post({ title: 'noptr', body: 'z'.repeat(BODY_LIMIT + 10) });
  report(
    'truncation without pointer stays bounded',
    noPointer.body.endsWith('full text: (no pointer supplied)]'),
  );
  const surrogatePost = await store.post({
    title: 'surrogate',
    body: `${'x'.repeat(BODY_LIMIT - 1)}😀`,
    truncatePointer: pointer,
  });
  report(
    'truncation never splits a surrogate pair',
    !/[\uD800-\uDFFF]/.test(surrogatePost.body.split('\n… [truncated')[0]),
  );
  const stored = readLines(path.join(dir, 'topics', `${bigPost.id}-${'big-result'}.jsonl`))
    .map((l) => JSON.parse(l))
    .find((e) => e.id === bigPost.id);
  report(
    'stored file carries the marker and capped length',
    stored?.body === bigPost.body && stored.body.endsWith(`… [truncated — full text: ${pointer}]`),
  );
}

async function showDepthTests(store, p1, r2) {
  console.log('show depth neighborhood');
  const d0 = await store.show({ id: r2.id, depth: 0 });
  report(
    'depth 0 renders only the target post with full text',
    d0.includes('nested verdict') &&
      d0.includes('ref: abc1234') &&
      !d0.includes('repro on 26.9') &&
      !d0.includes('grep drops matches'),
  );
  const d1 = await store.show({ id: p1.id, depth: 1 });
  report(
    'depth 1 shows the target plus children only',
    d1.includes('Grep drops matches!') && d1.includes('repro on 26.9') && !d1.includes('nested verdict'),
  );
  const d2 = await store.show({ id: p1.id, depth: 2 });
  report(
    'depth 2 adds grandchildren to the neighborhood',
    d2.includes('nested verdict') && d2.includes('repro on 26.9'),
  );
  const up = await store.show({ id: r2.id, depth: 2 });
  report(
    'depth 2 walks ancestors to the thread root',
    up.includes('nested verdict') && up.includes('repro on 26.9') && up.includes('Grep drops matches!'),
  );
  report(
    'depth larger than the chain is safe',
    (await store.show({ id: p1.id, depth: 9 })).includes('nested verdict'),
  );
  report('string depth accepted', (await store.show({ id: p1.id, depth: '1' })).includes('repro on 26.9'));
  report(
    'negative depth rejected',
    (await caught(store.show({ id: p1.id, depth: -1 }))) instanceof ForumError,
  );
  report(
    'non-integer depth rejected',
    (await caught(store.show({ id: p1.id, depth: 1.5 }))) instanceof ForumError,
  );
  const longBody = `${'lorem '.repeat(150)}trailing marker`;
  const longReply = await store.reply({ id: p1.id, body: longBody });
  const dLong = await store.show({ id: p1.id, depth: 1 });
  const previewLine = dLong.split('\n').find((l) => l.includes('lorem'));
  report(
    'neighbor bodies collapse into one 600-char preview line',
    longReply.body.length > 600 &&
      previewLine !== undefined &&
      previewLine.length <= 620 &&
      !dLong.includes('trailing marker'),
  );
  const full = await store.show({ topic: p1.slug });
  const fullLines = full.replace(/\n$/, '').split('\n');
  const paged = await store.show({ topic: p1.slug, limit: 3 });
  report(
    'show offset/limit pages rendered lines with a footer',
    paged.split('\n').filter((l) => l.trim()).length === 3 &&
      paged.includes(`… ${fullLines.length - 3} more lines (show offset=3)`) &&
      paged.split('\n')[0] === fullLines[0],
  );
  const rest = await store.show({ topic: p1.slug, offset: 3 });
  report('show offset continues the listing', rest.split('\n')[0] === fullLines[3]);
  report(
    'string offset accepted',
    (await store.show({ topic: p1.slug, offset: '3' })).split('\n')[0] === fullLines[3],
  );
  report(
    'bad offset rejected',
    (await caught(store.show({ topic: p1.slug, offset: -1 }))) instanceof ForumError,
  );
  report(
    'bad limit rejected',
    (await caught(store.show({ topic: p1.slug, limit: 0 }))) instanceof ForumError,
  );
  report(
    'offset beyond the end says so',
    (await store.show({ topic: p1.slug, offset: 9999 })).includes('no lines at offset 9999'),
  );
}

async function boardViewTests(store, p1, r2) {
  console.log('board views');
  const dir = path.join(TMP, 'board');
  const empty = createForumStore({ dir: path.join(TMP, 'empty-board') });
  report('empty store lists zero topics', (await empty.topics()).includes('topics: 0'));
  report('empty digest says nothing on the board', (await empty.digest({})).includes('nothing on the board'));
  const list = await store.topics({});
  const p1Line = list.split('\n').find((l) => l.startsWith(`#${p1.id} `));
  report(
    'topics rows render id, title, tags, replies, activity',
    p1Line?.includes('(3 replies)') &&
      p1Line?.includes('[tool:grep, broken, done]') &&
      /\d+[mhd]/.test(p1Line ?? ''),
    p1Line,
  );
  const dataRows = list.split('\n').filter((l) => l.startsWith('#'));
  report('topics sorted by last activity desc', dataRows[0].startsWith(`#${p1.id} `), dataRows[0]);
  report('topic tags reflect the group swap', p1Line.includes('done') && !p1Line.includes('open'));
  const limited = await store.topics({ limit: 2 });
  report(
    'topics limit pages with a footer',
    limited.split('\n').filter((l) => l.startsWith('#')).length === 2 &&
      /… \d+ more topics \(topics offset=2\)/.test(limited),
  );
  const offsetList = await store.topics({ offset: 1 });
  report(
    'topics offset skips rows',
    offsetList.split('\n').filter((l) => l.startsWith('#')).length > 0 &&
      !offsetList.split('\n').some((l) => l.startsWith(`#${p1.id} `)),
  );
  report('topics bad limit rejected', (await caught(store.topics({ limit: 0 }))) instanceof ForumError);
  report('topics bad offset rejected', (await caught(store.topics({ offset: -1 }))) instanceof ForumError);

  report('show unknown id rejected', (await caught(store.show({ id: 999999 }))) instanceof ForumError);
  report('show without target rejected', (await caught(store.show({}))) instanceof ForumError);
  report('search without query rejected', (await caught(store.search({}))) instanceof ForumError);
  const hit = await store.search({ query: 'NESTED VERDICT' });
  report(
    'search matches case-insensitively and cites the entry',
    hit.includes(`#${r2.id}`) && hit.includes('nested verdict') && hit.includes('archived excluded'),
  );
  const citeHit = await store.search({ query: 'call failed: X' });
  report('search matches grounding excerpts', citeHit.includes(`#${p1.id}`));
  report('search with no hits says so', (await store.search({ query: 'zzznope' })).includes('no matches'));
  report(
    'search with a bad filter rejected',
    (await caught(store.search({ query: 'x', filter: '(' }))) instanceof ForumError,
  );

  const digestAll = await store.digest({});
  report(
    'digest renders topic rows with tags',
    digestAll.includes(`#${p1.id} Grep drops matches!`) && digestAll.includes('[tool:grep, broken, done]'),
  );
  report(
    'digest filters and echoes',
    (await store.digest({ filter: 'tool:grep' })).includes(`#${p1.id}`) &&
      (await store.digest({ filter: 'nosuchtag' })).includes('digest: 0'),
  );
  report(
    'digest since a future date reports nothing new',
    (await store.digest({ since: '2999-01-01' })).includes('nothing new since 2999-01-01'),
  );
  report(
    'digest invalid since rejected',
    (await caught(store.digest({ since: 'whenever' }))) instanceof ForumError,
  );

  const tagsView = await store.tags();
  report(
    'tags census renders counts and group declarations',
    tagsView.includes('tool:grep × 1') &&
      tagsView.includes('status: confirmed | done | open | parked | wip | wontfix'),
  );

  const noTele = await store.stats({});
  report(
    'stats without a telemetry db prints a clean one-liner',
    noTele === 'telemetry unavailable (no telemetry db configured - set FORUM_TELEMETRY_DB)\n',
    JSON.stringify(noTele),
  );
  const missingTelePath = path.join(TMP, 'no-such-tele.db');
  const missingTele = createForumStore({ dir, telemetryDb: missingTelePath });
  report(
    'stats with an unreadable telemetry db names the path',
    (await missingTele.stats({})).includes(`no readable telemetry db at ${missingTelePath}`),
  );

  const dbFile = path.join(TMP, 'tele.db');
  {
    const db = new DatabaseSync(dbFile);
    db.exec(
      'CREATE TABLE tool_usage (tool_name TEXT, day TEXT, calls INTEGER, errors INTEGER, PRIMARY KEY (tool_name, day))',
    );
    db.prepare("INSERT INTO tool_usage VALUES ('grep', date('now'), 10, 2)").run();
    db.prepare("INSERT INTO tool_usage VALUES ('grep', date('now', '-20 days'), 40, 8)").run();
    db.close();
  }
  const teleStore = createForumStore({ dir, telemetryDb: dbFile });
  const teleDigest = await teleStore.digest({});
  report(
    'digest telemetry join keyed by tool: tags',
    teleDigest.includes('telemetry: 10 calls, 2 errors (20%)'),
  );
  const teleDigestWide = await teleStore.digest({ days: '30' });
  report(
    'digest days widens the telemetry window',
    teleDigestWide.includes('telemetry: 50 calls, 10 errors (20%)'),
  );
  const statsOut = await teleStore.stats({});
  report(
    'stats renders the telemetry table with tag counts',
    statsOut.includes('calls (7d)') &&
      statsOut.includes('grep') &&
      statsOut.includes('20.0') &&
      statsOut.includes('1 topics'),
  );
  report('stats days narrows the window', (await teleStore.stats({ days: '3' })).includes('calls (3d)'));
}

async function structuredReadTests() {
  console.log('structured reads');
  const dir = path.join(TMP, 'reads');
  const store = createForumStore({ dir });
  const a = await store.post({
    title: 'read alpha',
    body: 'body alpha',
    tags: ['tool:grep', 'maintainer'],
    excerpt: 'x',
    author: 'reader',
  });
  const r1 = await store.reply({ id: a.id, body: 'reply one' });
  const r2 = await store.reply({ id: r1.id, body: 'reply two' });
  const b = await store.post({ title: 'read beta', body: 'body beta', tags: ['misc'] });
  await store.tag({ topic: b.id, tags: ['archived'] });
  const rows = await store.topicRows({});
  report(
    'topicRows returns the row shape (tags, counts, author) and excludes archived by default',
    rows.total === 1 &&
      Array.isArray(rows.rows) &&
      rows.rows[0].id === a.id &&
      rows.rows[0].slug === a.slug &&
      rows.rows[0].title === 'read alpha' &&
      [...rows.rows[0].tags].sort().join() === 'maintainer,tool:grep' &&
      rows.rows[0].replyCount === 2 &&
      rows.rows[0].entryCount === 3 &&
      rows.rows[0].lastTs === Math.max(r1.ts, r2.ts) &&
      rows.rows[0].author === 'reader',
    JSON.stringify(rows.rows[0] ?? null),
  );
  const all = await store.topicRows({ includeArchived: true });
  report(
    'topicRows includeArchived lifts the exclusion',
    all.total === 2 && all.rows.some((r) => r.id === b.id && r.tags.includes('archived')),
  );
  const archOnly = await store.topicRows({ filter: 'archived' });
  report(
    'topicRows explicit archived mention wins over the implicit exclusion',
    archOnly.total === 1 && archOnly.rows[0].id === b.id,
  );
  const filtered = await store.topicRows({ filter: "'tool:grep' AND 'maintainer'" });
  report('topicRows applies the filter expression', filtered.total === 1 && filtered.rows[0].id === a.id);
  report(
    'topicRows bad filter rejected',
    (await caught(store.topicRows({ filter: "('foo'" }))) instanceof ForumError,
  );
  const page = await store.topicEntries({ topic: a.id });
  report(
    'topicEntries returns topic meta, totals and entries in id order',
    page.topic.id === a.id &&
      page.topic.slug === a.slug &&
      page.topic.title === 'read alpha' &&
      page.topic.tags.join() === 'tool:grep,maintainer' &&
      page.total === 3 &&
      page.offset === 0 &&
      page.limit === 200 &&
      page.entries.map((e) => e.id).join() === [a.id, r1.id, r2.id].join(),
    JSON.stringify(page.topic),
  );
  const paged = await store.topicEntries({ topic: a.slug, offset: 1, limit: 1 });
  report(
    'topicEntries pages by offset and limit',
    paged.entries.length === 1 &&
      paged.entries[0].id === r1.id &&
      paged.total === 3 &&
      paged.offset === 1 &&
      paged.limit === 1,
  );
  const missing = await caught(store.topicEntries({ topic: 'nope-99' }));
  report(
    'topicEntries unknown topic throws the no-topic error',
    missing instanceof ForumError && /no topic 'nope-99'/.test(missing.message),
    missing?.message,
  );
  await store.group({ group: 'status', tags: ['open', 'done'] });
  const census = await store.tagCensus();
  report(
    'tagCensus returns tag counts and group declarations',
    Array.isArray(census.tags) &&
      census.tags.some((t) => t.tag === 'tool:grep' && t.count === 1) &&
      census.tags.some((t) => t.tag === 'archived' && t.count === 1) &&
      census.groups.length === 1 &&
      census.groups[0].name === 'status' &&
      census.groups[0].tags.join() === 'done,open',
    JSON.stringify(census),
  );
}

async function v1ArchiveTests() {
  console.log('v1 auto-archive');
  const seedV1Dir = (dir, { withRuns = true, withEntries = false } = {}) => {
    fs.mkdirSync(path.join(dir, 'topics'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'seq'), '5');
    fs.writeFileSync(
      path.join(dir, 'topics', 'foo.jsonl'),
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
    if (withRuns) {
      fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'runs', 'run-1.jsonl'),
        `${JSON.stringify({
          id: 2,
          topic: 'run-1',
          kind: 'plan',
          title: 'r',
          body: 'b',
          author: 'a',
          status: 'open',
          ts: 2,
          run: 1,
        })}\n`,
      );
    }
    if (withEntries) {
      fs.writeFileSync(
        path.join(dir, 'entries.jsonl'),
        `${JSON.stringify({ id: 3, topic: 'foo', kind: 'note', title: 'e', body: 'b', author: 'a', status: 'open', ts: 3 })}\n`,
      );
    }
  };
  const dir = path.join(TMP, 'v1store');
  seedV1Dir(dir);
  const store = createForumStore({ dir });
  await store.topics();
  report(
    'v1 dir archived to a sibling -v1-archive',
    fs.existsSync(path.join(TMP, 'v1store-v1-archive', 'topics', 'foo.jsonl')) &&
      fs.existsSync(path.join(TMP, 'v1store-v1-archive', 'runs', 'run-1.jsonl')),
  );
  report(
    'v1 seq travels with the archive',
    fs.readFileSync(path.join(TMP, 'v1store-v1-archive', 'seq'), 'utf8').trim() === '5',
  );
  report(
    'live dir starts a fresh v2 store',
    fs.existsSync(path.join(dir, 'meta.db')) &&
      !fs.existsSync(path.join(dir, 'topics', 'foo.jsonl')) &&
      !fs.existsSync(path.join(dir, 'runs')),
  );
  report('fresh ids restart at 1', (await store.post({ title: 'hello v2', body: 'b' })).id === 1);

  const dir2 = path.join(TMP, 'v1b');
  seedV1Dir(dir2, { withRuns: false });
  fs.mkdirSync(path.join(TMP, 'v1b-v1-archive'));
  await createForumStore({ dir: dir2 }).topics();
  report(
    'taken archive name gets a numeric suffix',
    fs.existsSync(path.join(TMP, 'v1b-v1-archive-2', 'topics', 'foo.jsonl')) &&
      !fs.existsSync(path.join(dir2, 'topics', 'foo.jsonl')),
  );

  const dir3 = path.join(TMP, 'v1c');
  fs.mkdirSync(dir3, { recursive: true });
  fs.writeFileSync(
    path.join(dir3, 'entries.jsonl'),
    `${JSON.stringify({ id: 3, topic: 'foo', kind: 'note', title: 'e', body: 'b', author: 'a', status: 'open', ts: 3 })}\n`,
  );
  await createForumStore({ dir: dir3 }).topics();
  report(
    'legacy entries.jsonl-only dir is archived too',
    fs.existsSync(path.join(TMP, 'v1c-v1-archive', 'entries.jsonl')) &&
      !fs.existsSync(path.join(dir3, 'entries.jsonl')),
  );

  const dir4 = path.join(TMP, 'v2lost');
  fs.mkdirSync(path.join(dir4, 'topics'), { recursive: true });
  fs.writeFileSync(path.join(dir4, 'seq'), '9');
  fs.writeFileSync(
    path.join(dir4, 'topics', '9-v2-shape.jsonl'),
    `${JSON.stringify({
      id: 9,
      slug: '9-v2-shape',
      title: 'v2 shape',
      body: 'b',
      author: 'a',
      ts: 1,
      parent_id: null,
      tags: ['x'],
    })}\n`,
  );
  const store4 = createForumStore({ dir: dir4 });
  const out = await store4.topics();
  report(
    'v2-named files with a lost db rebuild instead of archiving',
    out.includes('v2 shape') && !fs.existsSync(path.join(TMP, 'v2lost-v1-archive')),
  );
  report('rebuild keeps the file and the seq', fs.existsSync(path.join(dir4, 'topics', '9-v2-shape.jsonl')));
  report(
    'the global seq continues from the file scan',
    (await store4.post({ title: 'next', body: 'b' })).id === 10,
  );
}

async function cliTests() {
  console.log('cli surface');
  const dir = path.join(TMP, 'cli');
  const cli = path.join(PRODUCT_ROOT, 'scripts', 'forum-cli.mjs');
  const cliEnv = { ...process.env, PI_STUDIO_FORUM_DIR: dir, FORUM_GIT: '0' };
  delete cliEnv.FORUM_TELEMETRY_DB;
  const runCli = (args, env = cliEnv) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: PRODUCT_ROOT, encoding: 'utf8', env });
  const posted = runCli(['post', 'cli topic', '--body', 'cli body', '--tags', 'cli']);
  report(
    'cli post exits 0 and prints the id',
    posted.status === 0 && /posted #\d+ as \S+/.test(posted.stdout),
    JSON.stringify([posted.status, posted.stdout, posted.stderr]),
  );
  const match = /posted #(\d+) as (\S+)/.exec(posted.stdout) ?? [];
  const topicId = Number.parseInt(match[1], 10);
  const slug = match[2];
  report(
    'cli post created the topic file',
    topicId === 1 && slug === '1-cli-topic' && fs.existsSync(path.join(dir, 'topics', `${slug}.jsonl`)),
    `${topicId} ${slug}`,
  );
  const tagged = runCli(['tag', String(topicId), 'urgent']);
  report(
    'cli tag exits 0 and echoes the tag set',
    tagged.status === 0 &&
      tagged.stdout.includes(`tagged #${topicId} ${slug}`) &&
      tagged.stdout.includes('urgent'),
    tagged.stdout + tagged.stderr,
  );
  const reader = createForumStore({ dir });
  const onDisk = await reader.topicEntries({ topic: slug });
  report(
    'cli tag lands on disk (fresh store read)',
    onDisk.topic.tags.join() === 'cli,urgent' && onDisk.total === 1,
    JSON.stringify(onDisk.topic),
  );
  const archived = runCli(['post', 'aside topic', '--body', 'aside body', '--tags', 'misc,archived']);
  report('cli post with multiple tags exits 0', archived.status === 0, archived.stderr);
  const userExample = "('cli' OR 'misc') AND NOT 'archived'";
  const filtered = runCli(['topics', '--filter', userExample]);
  report(
    'cli topics --filter with a user-example expression lists the tagged topic',
    filtered.status === 0 &&
      filtered.stdout.includes('cli topic') &&
      !filtered.stdout.includes('aside topic') &&
      filtered.stdout.includes(`filter: ${userExample}`),
    filtered.stdout + filtered.stderr,
  );
  const shown = runCli(['show', slug]);
  report(
    'cli show renders the topic',
    shown.status === 0 && shown.stdout.includes(`== ${slug} ==`) && shown.stdout.includes('cli body'),
    shown.stdout + shown.stderr,
  );
  const census = runCli(['tags']);
  report(
    'cli tags renders the census',
    census.status === 0 && census.stdout.includes('cli × 1') && census.stdout.includes('urgent × 1'),
    census.stdout + census.stderr,
  );
  const untagged = runCli(['untag', String(topicId), 'urgent']);
  report(
    'cli untag exits 0 and echoes the remaining tags',
    untagged.status === 0 &&
      untagged.stdout.includes(`untagged #${topicId}`) &&
      untagged.stdout.includes('[cli]'),
    untagged.stdout + untagged.stderr,
  );
  const afterUntag = await reader.topicEntries({ topic: slug });
  report(
    'cli untag round-trips on disk (fresh store read)',
    afterUntag.topic.tags.join() === 'cli',
    JSON.stringify(afterUntag.topic),
  );
  const reindexed = runCli(['reindex']);
  report(
    'cli reindex exits 0 and reports the rebuilt counts',
    reindexed.status === 0 && /reindexed: 2 topics, \d+ posts/.test(reindexed.stdout),
    reindexed.stdout + reindexed.stderr,
  );
  const badDays = runCli(['digest', '--days', 'x']);
  report(
    'cli digest --days rejects a non-integer',
    badDays.status !== 0 && badDays.stderr.includes("invalid --days 'x'"),
    badDays.stderr,
  );
  const zeroDays = runCli(['stats', '--days', '0']);
  report(
    'cli stats --days rejects zero',
    zeroDays.status !== 0 && zeroDays.stderr.includes("invalid --days '0'"),
    zeroDays.stderr,
  );
  const statsProc = runCli(['stats']);
  report(
    'cli stats without telemetry prints a clean one-liner',
    statsProc.status === 0 &&
      statsProc.stdout.split('\n').filter((l) => l.trim()).length === 1 &&
      statsProc.stdout.includes('telemetry unavailable'),
    JSON.stringify(statsProc.stdout),
  );

  const crossDir = path.join(TMP, 'cli-cross');
  const spawnCliPost = (i) =>
    new Promise((resolve) => {
      const c = spawn(
        process.execPath,
        [cli, 'post', `cli cross ${i}`, '--body', `cross-process body ${i}`, '--tags', 'cross'],
        { cwd: PRODUCT_ROOT, env: { ...process.env, PI_STUDIO_FORUM_DIR: crossDir, FORUM_GIT: '0' } },
      );
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (out += d));
      c.on('close', (code) => resolve({ code, out }));
    });
  const procs = await Promise.all([0, 1, 2, 3].map(spawnCliPost));
  report(
    'all 4 concurrent cli post processes exit 0',
    procs.every((r) => r.code === 0),
    JSON.stringify(procs.map((r) => [r.code, r.out.trim()])),
  );
  const printedIds = procs.map((r) => Number.parseInt((/posted #(\d+)/.exec(r.out) ?? [])[1], 10));
  const crossIds = idsUnder(crossDir);
  report(
    'all cli cross-process post ids persisted',
    crossIds.length === 4 &&
      new Set(printedIds).size === 4 &&
      printedIds.every((id) => crossIds.includes(id)),
    `disk ${crossIds.join(',')} printed ${printedIds.join(',')}`,
  );
  const crossMax = Math.max(...crossIds);
  const crossMissing = [];
  for (let i = 1; i <= crossMax; i++) if (!crossIds.includes(i)) crossMissing.push(i);
  report('no id gaps across cli processes', crossMissing.length === 0, crossMissing.join(','));
  const crossDb = new DatabaseSync(path.join(crossDir, 'meta.db'), { readOnly: true });
  const crossTopics = crossDb.prepare('SELECT COUNT(*) AS c FROM topics').get().c;
  crossDb.close();
  report('cli cross-process meta.db sees every topic', crossTopics === 4, String(crossTopics));

  report('cli unknown command exits non-zero', runCli(['nope']).status !== 0);
  const plainEnv = { ...process.env, PI_STUDIO_FORUM_DIR: dir };
  delete plainEnv.FORUM_GIT;
  const selftestProc = runCli(['selftest'], plainEnv);
  report('cli selftest exits 0', selftestProc.status === 0, selftestProc.stderr.slice(-300));
}

async function selftestTests() {
  console.log('runSelftest');
  try {
    await runSelftest({ dir: path.join(TMP, 'selftest-base') });
    report('runSelftest passes', true);
  } catch (e) {
    report('runSelftest passes', false, e.message);
  }
}

async function main() {
  await importTests();
  await resolutionTests();
  const { store, p1, r2 } = await roundtripTests();
  await tagGroupTests(store, p1);
  await gitTests(store);
  await truncationTests(store);
  await showDepthTests(store, p1, r2);
  await filterTests();
  await sqliteTests();
  await concurrencyTests();
  await boardViewTests(store, p1, r2);
  await structuredReadTests();
  await v1ArchiveTests();
  await cliTests();
  await selftestTests();

  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {}

  if (failed) {
    console.error('\nFAILURES — forum store check');
    return 1;
  }
  console.log('\nforum store check passed');
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
