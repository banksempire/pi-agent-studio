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
const readIdsFlat = (dir) => {
  const ids = [];
  if (!fs.existsSync(dir)) return ids;
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith('.jsonl')) {
      for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
        const t = line.trim();
        if (t) ids.push(JSON.parse(t).id);
      }
    }
  }
  return ids;
};

let createForumStore, resolveForumDir, runSelftest, ForumError, KINDS, STATUSES, BODY_LIMIT;

async function loadModule() {
  ({ createForumStore, resolveForumDir, runSelftest, ForumError, KINDS, STATUSES, BODY_LIMIT } = await import(
    pathToFileURL(STORE_SRC).href
  ));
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
  report(
    'exports schema constants',
    Array.isArray(KINDS) && Array.isArray(STATUSES) && BODY_LIMIT === 262144,
  );
  report('factory without dir throws', caughtSync(() => createForumStore({})) instanceof ForumError);
  const store = createForumStore({ dir: probeDir });
  report('factory alone creates nothing', !fs.existsSync(probeDir));
  await store.list({});
  report('first store op initializes the store', fs.existsSync(probeDir));
}

async function roundtripTests() {
  console.log('roundtrip');
  const dir = path.join(TMP, 'board');
  const store = createForumStore({ dir });
  const p1 = await store.post({
    topic: 'tool:grep',
    kind: 'broken',
    title: 'grep drops matches',
    body: 'call failed with X',
    excerpt: 'call failed: X',
    author: 'main session',
    authorInfo: { role: 'main', session: 's1' },
  });
  report(
    'post gets id 1 with schema fields',
    p1.id === 1 && p1.topic === 'tool:grep' && p1.status === 'open' && p1.author === 'main session',
  );
  report(
    'post stores author_info',
    p1.author_info?.role === 'main' && p1.author_info?.session === 's1' && p1.author_info?.node === undefined,
  );
  const r1 = await store.reply({ id: p1.id, body: 'repro on 26.9' });
  report(
    'reply inherits status and default kind',
    r1.status === 'open' && r1.kind === 'note' && r1.parent_id === p1.id,
  );
  const r2 = await store.reply({ id: r1.id, body: 'nested verdict', ref: 'abc1234' });
  report('reply to a reply nests and carries ref', r2.parent_id === r1.id && r2.ref === 'abc1234');
  const shown = await store.show({ id: p1.id });
  report(
    'show {id} default renders the post alone (redesign: depth 0 supersedes full subtree)',
    shown.includes('grep drops matches') &&
      shown.includes('call failed with X') &&
      !shown.includes('nested verdict') &&
      !shown.includes('repro on 26.9'),
  );
  const exported = await store.exportTopic({ topic: 'tool:grep', json: true });
  report('export json roundtrip', exported.length === 3 && exported.every((e) => typeof e.body === 'string'));
  report('grounding stored', exported.find((e) => e.id === p1.id)?.grounding?.excerpt === 'call failed: X');
  report(
    'tool: topic without excerpt rejected',
    (await caught(store.post({ topic: 'tool:workflow', kind: 'broken', title: 'x', body: 'b' }))) instanceof
      ForumError,
  );
  report(
    'skill: topic without excerpt rejected',
    (await caught(store.post({ topic: 'skill:pdca', kind: 'confusing', title: 'x', body: 'b' }))) instanceof
      ForumError,
  );
  const okSkill = await store.post({
    topic: 'skill:pdca',
    kind: 'confusing',
    title: 'skill ok',
    body: 'b',
    excerpt: 'step 2 says X',
  });
  report('excerpt satisfies grounding', okSkill.grounding?.excerpt === 'step 2 says X');
  const plain = await store.post({ topic: 'conventions', kind: 'note', title: 'plain topic', body: 'b' });
  report('plain topic needs no grounding', plain.topic === 'conventions');
  report(
    'unknown kind rejected',
    (await caught(store.post({ topic: 'kinds', kind: 'nope', title: 'x', body: 'b' }))) instanceof ForumError,
  );
  report(
    'bad author_info role rejected',
    (await caught(
      store.post({ topic: 'kinds', kind: 'note', title: 'x', body: 'b', authorInfo: { role: 'root' } }),
    )) instanceof ForumError,
  );
  report(
    'path-like topic rejected',
    (await caught(store.post({ topic: '../escape', kind: 'note', title: 'x', body: 'b' }))) instanceof
      ForumError,
  );
  const newKinds = [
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
  let kindsOk = true;
  for (const k of newKinds) {
    try {
      await store.post({ topic: 'kinds', kind: k, title: k, body: 'b' });
    } catch {
      kindsOk = false;
    }
  }
  report('engine and child note kinds accepted', kindsOk);
  await store.setStatus(p1.id, 'confirmed', { maintainer: true });
  const snapshot = await store.reply({ id: p1.id, body: 'snapshot inherits confirmed' });
  report('status change lands and replies snapshot it', snapshot.status === 'confirmed');
  return { store, p1, r1, r2, snapshot, dir };
}

async function maintainerTests(store, p1) {
  console.log('maintainer gating');
  process.env.FORUM_MAINTAINER = '1';
  report(
    'status without maintainer arg rejected',
    (await caught(store.setStatus(p1.id, 'addressed'))) instanceof ForumError,
  );
  report(
    'status with empty opts rejected',
    (await caught(store.setStatus(p1.id, 'addressed', {}))) instanceof ForumError,
  );
  report(
    'status with maintainer:false rejected',
    (await caught(store.setStatus(p1.id, 'addressed', { maintainer: false }))) instanceof ForumError,
  );
  report(
    'archive without maintainer arg rejected',
    (await caught(store.archiveTopic('conventions'))) instanceof ForumError,
  );
  delete process.env.FORUM_MAINTAINER;
  await store.setStatus(p1.id, 'confirmed', { maintainer: true });
  report(
    'status with maintainer:true committed',
    gitLog(path.join(TMP, 'board')).includes(`status #${p1.id} -> confirmed`),
  );
}

async function gitTests(store) {
  console.log('git');
  const dir = path.join(TMP, 'board');
  report('post is git-committed', gitLog(dir).includes('post #1 to tool:grep'));
  process.env.FORUM_GIT = '0';
  const noGit = await store.post({ topic: 'gitoff', kind: 'note', title: 'no commit', body: 'b' });
  delete process.env.FORUM_GIT;
  report('FORUM_GIT=0 at call time skips commits', !gitLog(dir).includes('no commit'));
  report(
    'FORUM_GIT=0 still persists the entry',
    (await store.exportTopic({ topic: 'gitoff', json: true })).some((e) => e.id === noGit.id),
  );
}

async function runTests(store, p1) {
  console.log('run namespace');
  const dir = path.join(TMP, 'board');
  const root = await store.startRun({
    title: 'job one',
    body: '{"name":"job one"}',
    authorInfo: { role: 'engine', session: 'main' },
  });
  report('run root carries run field and plan kind', root.run === root.id && root.kind === 'plan');
  const roster = await store.runPost({
    run: root.id,
    kind: 'roster',
    body: 'node build',
    authorInfo: { role: 'engine', node: 'build', model: 'm1' },
  });
  const promptPost = await store.runPost({
    run: root.id,
    kind: 'prompt',
    body: 'do the build',
    authorInfo: { role: 'child', node: 'build', session: 'child-1' },
  });
  const note = await store.runPost({
    run: root.id,
    kind: 'question',
    body: 'which port?',
    replyTo: promptPost.id,
    authorInfo: { role: 'child', node: 'build' },
  });
  await store.runPost({ run: root.id, kind: 'result', body: 'build ok' });
  report('run note replies inside the thread', note.parent_id === promptPost.id && note.run === root.id);
  report(
    'run posts carry author_info',
    roster.author_info?.node === 'build' && promptPost.author_info?.role === 'child',
  );
  const thread = await store.runThread(root.id);
  report(
    'runThread reads flat',
    thread.entries.length === 5 && thread.slug === `run-${root.id}` && thread.archived === false,
  );
  const runShowDefault = await store.show({ id: root.id });
  report(
    'run root show default is post-only (redesign: depth 0)',
    runShowDefault.includes('job one') && !runShowDefault.includes('which port?'),
  );
  report(
    'run root show depth 2 reaches grandchildren',
    (await store.show({ id: root.id, depth: 2 })).includes('which port?'),
  );
  report('runThread rejects board ids', (await caught(store.runThread(p1.id))) instanceof ForumError);
  const token = 'RUNTOKEN-quiet-xyzzy';
  await store.runPost({ run: root.id, kind: 'fyi', body: `secret ${token}` });
  report('invisible to list', !(await store.list({})).includes(token));
  report('invisible to topics', !(await store.topics()).includes(token));
  report('invisible to digest', !(await store.digest({})).includes(token));
  report('invisible to search', !(await store.search({ query: token })).includes(token));
  report('invisible to search --all', !(await store.search({ query: token, all: true })).includes(token));
  report('board entries still searchable', (await store.search({ query: 'nested verdict' })).includes('#3'));
  const runFile = path.join(dir, 'runs', `run-${root.id}.jsonl`);
  report('run file lives under runs/', fs.existsSync(runFile));
  await store.archiveRun(root.id);
  report(
    'run archive moves the file (not maintainer-gated)',
    !fs.existsSync(runFile) && fs.existsSync(path.join(dir, 'runs', 'archive', `run-${root.id}.jsonl`)),
  );
  const archivedThread = await store.runThread(root.id);
  report(
    'archived run still readable',
    archivedThread.archived === true && archivedThread.entries.length === 6,
  );
  report('double archive rejected', (await caught(store.archiveRun(root.id))) instanceof ForumError);
  report('run archive committed', gitLog(dir).includes(`archive run run-${root.id}`));
  return { root };
}

async function idTests(store) {
  console.log('global id sequence');
  const dir = path.join(TMP, 'board');
  await store.archiveTopic('conventions', { maintainer: true });
  const dirs = ['topics', 'archive', 'runs', path.join('runs', 'archive')].map((d) => path.join(dir, d));
  const ids = dirs.flatMap((d) => readIdsFlat(d));
  const uniq = new Set(ids);
  report('ids unique across topics + archive + runs + runs/archive', uniq.size === ids.length);
  const maxId = Math.max(...ids);
  const missing = [];
  for (let i = 1; i <= maxId; i++) if (!uniq.has(i)) missing.push(i);
  report('no id gaps across namespaces', missing.length === 0, missing.join(','));
  const seqValue = Number.parseInt(fs.readFileSync(path.join(dir, 'seq'), 'utf8').trim(), 10);
  report('seq tracks the global max', seqValue === maxId, `${seqValue} vs ${maxId}`);
  const nextId = (await store.post({ topic: 'postruns', kind: 'note', title: 'after runs', body: 'b' })).id;
  report('next id continues above every namespace', nextId === maxId + 1);
}

async function parallelTests() {
  console.log('parallel writers');
  const dir = path.join(TMP, 'parallel');
  const writers = [createForumStore({ dir }), createForumStore({ dir })];
  const seed = await writers[0].post({
    topic: 'conventions',
    kind: 'note',
    title: 'seed',
    body: 'seed body',
  });
  const jobs = [];
  for (let i = 0; i < 4; i++) {
    jobs.push(
      writers[i % 2].post({ topic: 'conventions', kind: 'note', title: `w${i}`, body: `parallel body ${i}` }),
    );
  }
  jobs.push(writers[0].reply({ id: seed.id, body: 'parallel reply A' }));
  jobs.push(writers[1].reply({ id: seed.id, body: 'parallel reply B' }));
  const results = await Promise.all(
    jobs.map((p) =>
      p.then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e }),
      ),
    ),
  );
  const rejected = results.filter((r) => !r.ok);
  report(
    'all 6 concurrent mutations succeed',
    rejected.length === 0,
    rejected.map((r) => r.e.message).join('; '),
  );
  report(
    'every concurrent mutation returned an entry',
    results.every((r) => r.ok && typeof r.v.id === 'number'),
  );
  const entries = await writers[0].exportTopic({ topic: 'conventions', json: true });
  const ids = entries.map((e) => e.id);
  const maxId = Math.max(...ids);
  const missing = [];
  for (let i = 1; i <= maxId; i++) if (!ids.includes(i)) missing.push(i);
  report('no id gaps under parallel writers', missing.length === 0, missing.join(','));
  report('nothing lost (seed + 6 entries)', entries.length === 7);
  report('both replies attach to the seed', entries.filter((e) => e.parent_id === seed.id).length === 2);
  report('git tree clean after parallel writes', gitStatus(dir) === '');
}

async function truncationTests(store) {
  console.log('256 KiB body cap');
  const dir = path.join(TMP, 'board');
  const big = 'y'.repeat(BODY_LIMIT + 4321);
  const pointer = path.join(TMP, 'result-node-build.txt');
  const bigPost = await store.post({
    topic: 'bigpost',
    kind: 'result',
    title: 'big result',
    body: big,
    truncatePointer: pointer,
  });
  report(
    'oversized body truncated',
    bigPost.body.length < big.length && bigPost.body.startsWith(big.slice(0, 100)),
  );
  report(
    'truncation names the caller pointer',
    bigPost.body.endsWith(`… [truncated — full text: ${pointer}]`),
  );
  const smallPost = await store.post({ topic: 'bigpost', kind: 'note', title: 'small', body: 'tiny' });
  report('small bodies pass through untouched', smallPost.body === 'tiny');
  const noPointer = await store.post({
    topic: 'bigpost',
    kind: 'note',
    title: 'noptr',
    body: 'z'.repeat(BODY_LIMIT + 10),
  });
  report(
    'truncation without pointer stays bounded',
    noPointer.body.endsWith('full text: (no pointer supplied)]'),
  );
  const surrogateBody = `${'x'.repeat(BODY_LIMIT - 1)}😀`;
  const surrogatePost = await store.post({
    topic: 'bigpost',
    kind: 'note',
    title: 'surrogate',
    body: surrogateBody,
    truncatePointer: pointer,
  });
  report(
    'truncation never splits a surrogate pair',
    !/[\uD800-\uDFFF]/.test(surrogatePost.body.slice(0, BODY_LIMIT)),
    JSON.stringify(surrogatePost.body.slice(0, 12)),
  );
  const storedLines = fs
    .readFileSync(path.join(dir, 'topics', 'bigpost.jsonl'), 'utf8')
    .trim()
    .split('\n');
  const storedBig = storedLines.map((l) => JSON.parse(l)).find((e) => e.id === bigPost.id);
  report(
    'stored file carries the marker and capped length',
    storedBig?.body === bigPost.body &&
      storedBig.body.endsWith(`… [truncated — full text: ${pointer}]`) &&
      storedBig.body.length < big.length,
    String(storedBig?.body?.length),
  );
}

async function legacyTests() {
  console.log('legacy fixture');
  const dir = path.join(TMP, 'legacy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'entries.jsonl'),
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
  const legacy = createForumStore({ dir });
  await legacy.list({});
  report(
    'legacy entries.jsonl split into topic files',
    fs.existsSync(path.join(dir, 'topics', 'tool:grep.jsonl')) &&
      fs.existsSync(path.join(dir, 'topics', 'misc.jsonl')),
  );
  report('legacy file renamed .migrated', fs.existsSync(path.join(dir, 'entries.jsonl.migrated')));
  const grep = await legacy.exportTopic({ topic: 'tool:grep', json: true });
  const misc = await legacy.exportTopic({ topic: 'misc', json: true });
  report('legacy entries load', grep.length === 1 && misc.length === 1);
  const rendered = await legacy.show({ topic: 'tool:grep' });
  report('legacy entry renders unchanged', rendered.includes('legacy1') && !rendered.includes('undefined'));
  report('seq initialized from legacy max', fs.readFileSync(path.join(dir, 'seq'), 'utf8').trim() === '3');
  const next = await legacy.post({ topic: 'misc', kind: 'note', title: 'after migration', body: 'b' });
  report('new ids continue above legacy max without reuse', next.id === 4, `got ${next.id}`);
  report('migration committed', gitLog(dir).includes('migrate legacy entries.jsonl (2 entries)'));
}

async function showDepthTests(store, p1, r2) {
  console.log('show depth neighborhood');
  const d0 = await store.show({ id: r2.id });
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
    d1.includes('grep drops matches') &&
      d1.includes('repro on 26.9') &&
      d1.includes('snapshot inherits confirmed') &&
      !d1.includes('nested verdict'),
  );
  const d2 = await store.show({ id: p1.id, depth: 2 });
  report(
    'depth 2 adds grandchildren to the neighborhood',
    d2.includes('repro on 26.9') &&
      d2.includes('nested verdict') &&
      d2.includes('snapshot inherits confirmed'),
  );
  const up = await store.show({ id: r2.id, depth: 2 });
  report(
    'depth 2 walks ancestors to the thread root',
    up.includes('nested verdict') && up.includes('repro on 26.9') && up.includes('grep drops matches'),
  );
  report(
    'depth larger than the chain length is safe',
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
}

async function topicStatusShowTests(store) {
  console.log('show topic status filter');
  const openRoot = await store.post({
    topic: 'showstatus',
    kind: 'note',
    title: 'status-show open root',
    body: 'open root body',
  });
  await store.reply({ id: openRoot.id, body: 'open child reply' });
  const addrRoot = await store.post({
    topic: 'showstatus',
    kind: 'note',
    title: 'status-show addressed root',
    body: 'addressed root body',
  });
  const addrChild = await store.reply({ id: addrRoot.id, body: 'addressed child reply' });
  const addrGrand = await store.reply({ id: addrChild.id, body: 'addressed grandchild reply' });
  await store.setStatus(addrRoot.id, 'addressed', { maintainer: true });
  const openOnly = await store.show({ topic: 'showstatus', status: 'open' });
  report(
    'show status=open renders open threads only',
    openOnly.includes('status-show open root') &&
      openOnly.includes('open child reply') &&
      !openOnly.includes('status-show addressed root') &&
      !openOnly.includes('addressed child reply'),
  );
  const addressedOnly = await store.show({ topic: 'showstatus', status: 'addressed' });
  report(
    'show status=addressed renders addressed roots with full subtree',
    addressedOnly.includes('status-show addressed root') &&
      addressedOnly.includes('addressed grandchild reply') &&
      !addressedOnly.includes('status-show open root'),
  );
  const everything = await store.show({ topic: 'showstatus' });
  const allView = await store.show({ topic: 'showstatus', status: 'all' });
  report(
    'show without status renders everything (default unchanged)',
    everything.includes('status-show open root') && everything.includes('status-show addressed root'),
  );
  report('show status=all matches the default view', allView === everything);
  report(
    'filtered-empty status omits threads without tombstones',
    (await store.show({ topic: 'showstatus', status: 'wontfix' })).includes(
      'no wontfix threads on showstatus',
    ),
  );
  report(
    'show status=confirmed matches nothing on the fixture',
    (await store.show({ topic: 'showstatus', status: 'confirmed' })).includes(
      'no confirmed threads on showstatus',
    ),
  );
  report(
    'invalid show status rejected',
    (await caught(store.show({ topic: 'showstatus', status: 'nope' }))) instanceof ForumError,
  );
  await store.setStatus(openRoot.id, 'confirmed', { maintainer: true });
  const unresolved = await store.show({ topic: 'showstatus', status: 'unresolved' });
  report(
    'show status=unresolved keeps confirmed roots with their subtree',
    unresolved.includes('status-show open root') &&
      unresolved.includes('open child reply') &&
      !unresolved.includes('status-show addressed root'),
  );
  report(
    'show status=open drops confirmed roots',
    !(await store.show({ topic: 'showstatus', status: 'open' })).includes('status-show open root'),
  );
  const neighborShow = await store.show({ id: addrGrand.id, depth: 2 });
  report(
    'depth neighbors are never status-filtered',
    neighborShow.includes('addressed child reply') && neighborShow.includes('status-show addressed root'),
  );
}

async function boardViewTests(store, p1) {
  console.log('board views');
  const list = await store.list({});
  report('list shows roots with reply counts', list.includes('tool:grep') && list.includes('replies'));
  report('list --kind filters', (await store.list({ kind: 'broken' })).includes(`#${p1.id}`));
  report('list --open shows unresolved', (await store.list({ open: true })).includes('grep drops matches'));
  const overview = await store.topics();
  report(
    'topics overview lists seeded and active topics',
    overview.includes('tool:workflow') &&
      overview.includes('skill:pi-studio-services') &&
      overview.includes('tool:grep'),
  );
  report('archived topics summarized in footer', overview.includes('archived: conventions'));
  report(
    'digest renders topic sections',
    (await store.digest({ topic: 'tool:grep' })).includes('== tool:grep =='),
  );
  report(
    'digest --since renders content',
    (await store.digest({ since: '7d', topic: 'tool:grep' })).includes('grep drops matches'),
  );
  report('show unknown id rejected', (await caught(store.show({ id: 999999 }))) instanceof ForumError);
  report('search without query rejected', (await caught(store.search({}))) instanceof ForumError);
  report(
    'search status filters hits to their thread root status (closed-thread hits excluded, unresolved covers open+confirmed)',
    (await store.search({ query: 'nested verdict', status: 'confirmed' })).includes('#3') &&
      !(await store.search({ query: 'nested verdict', status: 'open' })).includes('#3') &&
      (await store.search({ query: 'nested verdict', status: 'unresolved' })).includes('#3') &&
      !(await store.search({ query: 'nested verdict', status: 'addressed' })).includes('#3') &&
      (await store.search({ query: 'nested verdict', status: 'all' })).includes('#3') &&
      (await store.search({ query: 'nested verdict' })).includes('#3'),
  );
  report(
    'search with an invalid status rejected',
    (await caught(store.search({ query: 'x', status: 'nope' }))) instanceof ForumError,
  );
  report(
    'export unknown topic rejected',
    (await caught(store.exportTopic({ topic: 'nope' }))) instanceof ForumError,
  );
  report(
    'reply to unknown id rejected',
    (await caught(store.reply({ id: 424242, body: 'x' }))) instanceof ForumError,
  );
  report(
    'show of archived topic still renders',
    (await store.show({ topic: 'conventions' })).includes('(archived)'),
  );
}

async function statsTests() {
  console.log('stats');
  const dbFile = path.join(TMP, 'stats-telemetry.db');
  const db = new DatabaseSync(dbFile);
  db.exec(
    'CREATE TABLE tool_usage (tool_name TEXT, day TEXT, calls INTEGER, errors INTEGER, PRIMARY KEY (tool_name, day))',
  );
  db.prepare("INSERT INTO tool_usage VALUES ('grep', date('now'), 10, 2)").run();
  db.prepare("INSERT INTO tool_usage VALUES ('grep', date('now', '-20 days'), 40, 8)").run();
  db.close();
  const store = createForumStore({ dir: path.join(TMP, 'board'), telemetryDb: dbFile });
  const out = await store.stats({});
  report(
    'stats renders the telemetry table string',
    typeof out === 'string' && out.includes('calls (7d)') && out.includes('grep') && out.includes('20.0'),
    out.split('\n')[0],
  );
  const withDays = await store.stats({ days: '3' });
  report('stats --days narrows the window', withDays.includes('calls (3d)'), withDays.split('\n')[0]);
  const digestDefault = await store.digest({ topic: 'tool:grep' });
  report(
    'digest telemetry window defaults to 7 days',
    digestDefault.includes('telemetry: 10 calls, 2 errors (20%)'),
  );
  const digestDays = await store.digest({ topic: 'tool:grep', days: '30' });
  report(
    'digest --days widens the telemetry window',
    digestDays.includes('telemetry: 50 calls, 10 errors (20%)'),
  );
  report(
    'stats without a telemetry db reports unavailability',
    (await createForumStore({ dir: path.join(TMP, 'board') }).stats({})).includes('telemetry unavailable'),
  );
}

async function cliTests() {
  console.log('cli surface');
  const dir = path.join(TMP, 'cli');
  const cli = path.join(PRODUCT_ROOT, 'scripts', 'forum-cli.mjs');
  const cliEnv = { ...process.env, PI_STUDIO_FORUM_DIR: dir, FORUM_GIT: '0' };
  const plainEnv = { ...process.env, PI_STUDIO_FORUM_DIR: dir };
  delete plainEnv.FORUM_GIT;
  const runCli = (args, env = cliEnv) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: PRODUCT_ROOT, encoding: 'utf8', env });
  const spawnPost = (i) =>
    new Promise((resolve) => {
      const c = spawn(
        process.execPath,
        [
          cli,
          'post',
          'cli-probe',
          '--kind',
          'note',
          '--title',
          `cli-${i}`,
          '--body',
          `cross-process body ${i}`,
        ],
        { cwd: PRODUCT_ROOT, env: { ...process.env, PI_STUDIO_FORUM_DIR: dir, FORUM_GIT: '0' } },
      );
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (out += d));
      c.on('close', (code) => resolve({ code, out }));
    });
  const seed = createForumStore({ dir });
  const seedPost = await seed.post({ topic: 'cli-probe', kind: 'note', title: 'seed', body: 'seed body' });
  const procs = await Promise.all([0, 1, 2, 3].map(spawnPost));
  report(
    'all 4 cli post processes exit 0',
    procs.every((r) => r.code === 0),
    JSON.stringify(procs.map((r) => [r.code, r.out.trim()])),
  );
  const entries = await seed.exportTopic({ topic: 'cli-probe', json: true });
  report('all 4 cross-process posts persisted', entries.length === 5, String(entries.length));
  const ids = entries.map((e) => e.id);
  const missing = [];
  for (let i = seedPost.id; i <= Math.max(...ids); i++) if (!ids.includes(i)) missing.push(i);
  report('no id gaps across cli processes', missing.length === 0, missing.join(','));
  report('unknown command exits non-zero', runCli(['nope']).status !== 0);
  report(
    'status without --maintainer exits non-zero',
    runCli(['status', String(seedPost.id), 'confirmed']).status !== 0,
  );
  const selftestProc = runCli(['selftest'], plainEnv);
  report('selftest exits 0', selftestProc.status === 0, selftestProc.stderr.slice(-300));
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
  await maintainerTests(store, p1);
  await gitTests(store);
  await runTests(store, p1);
  await idTests(store);
  await parallelTests();
  await truncationTests(store);
  await legacyTests();
  await showDepthTests(store, p1, r2);
  await topicStatusShowTests(store);
  await boardViewTests(store, p1);
  await statsTests();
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
