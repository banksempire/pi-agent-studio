const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'url-read-'));

Object.assign(process.env, xdgIsolationEnv(TMP));
process.env.FORUM_GIT = '0';

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};

const textOf = (res) => String(res?.content?.[0]?.text ?? '');
const errorOf = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    return String(e?.message ?? e);
  }
};

async function main() {
  try {
    const { parseUrl, buildUrlReadTool } = await import(
      pathToFileURL(path.join(NEST, 'url-read-tool.mjs')).href
    );
    const { createSubagentManager, CHILD_TOOLS, CHILD_TOOLS_WRITE } = await import(
      pathToFileURL(path.join(NEST, 'subagents.mjs')).href
    );
    const { createForumStore } = await import(pathToFileURL(path.join(NEST, 'forum-store.mjs')).href);

    const fixDir = path.join(TMP, 'fixtures');
    const cwd = path.join(TMP, 'cwd');
    const sessionsRoot = path.join(TMP, 'sessions');
    fs.mkdirSync(fixDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(sessionsRoot, '--tmp-cwd--'), { recursive: true });

    const plainManager = createSubagentManager({ sessionsRoot });
    const tools = plainManager.toolsFor('p');
    const tool = tools.find((t) => t.name === 'url-read');
    const bareTool = buildUrlReadTool();

    console.log('tool registration and parseUrl');
    report(
      'toolsFor names workflow,forum-read,forum-write,url-read,ask (no docker)',
      tools.map((t) => t.name).join(',') === 'workflow,forum-read,forum-write,url-read,ask',
      tools.map((t) => t.name).join(','),
    );
    const p = (u) => {
      try {
        return parseUrl(u);
      } catch {
        return null;
      }
    };
    const relParsed = p('file://a/b.md');
    report(
      'parseUrl accepts every url form (ranges, fragment, forum kind/id, session id)',
      relParsed?.scheme === 'file' &&
        relParsed?.locator === 'a/b.md' &&
        relParsed?.absolute === false &&
        relParsed?.ranges === null &&
        relParsed?.fragment === null &&
        p('file:///abs/b.md')?.absolute === true &&
        JSON.stringify(p('file://a/b.md:3-4')?.ranges) === '[[3,4]]' &&
        JSON.stringify(p('file://a/b.md:3-4:1-1')?.ranges) === '[[3,4],[1,1]]' &&
        p('file://a/b.md#getting-started')?.fragment === 'getting-started' &&
        p('file:///abs/b.md#x')?.fragment === 'x' &&
        p('forum://post/12')?.kind === 'post' &&
        p('forum://post/12')?.id === '12' &&
        p('forum://topic/251')?.kind === 'topic' &&
        p('forum://topic/251')?.id === '251' &&
        p('session://01a27ccd-6428-774c-b1c8-c12fcb4f85e6')?.id === '01a27ccd-6428-774c-b1c8-c12fcb4f85e6' &&
        p('session://abc#def1')?.id === 'abc' &&
        p('session://abc#def1')?.fragment === 'def1',
    );
    const rejected = [
      'ftp://x',
      'file://',
      'file://a.md:0-3',
      'file://a.md:4-3',
      'file://a.md:3-4#x',
      'file://a.md:x-y',
      'file://a.md:3-4:q',
      'forum://post/',
      'forum://topic/my-slug',
      'forum://thread/1',
      'session://',
    ];
    report(
      'parseUrl rejects every malformed form with the malformed URL <url>: prefix',
      rejected.every((u) => {
        try {
          parseUrl(u);
          return false;
        } catch (e) {
          return String(e?.message ?? e).startsWith(`malformed URL ${u}:`);
        }
      }),
    );
    const whyOf = (u) => {
      try {
        parseUrl(u);
        return '';
      } catch (e) {
        return String(e?.message ?? e);
      }
    };
    report(
      'malformed reasons are exact per form',
      whyOf('ftp://x').includes("unknown scheme 'ftp' (expected file, forum, session)") &&
        whyOf('file://').includes('empty path') &&
        whyOf('file://a.md:0-3').includes("bad line range '0-3' (expected a-b with 1 <= a <= b)") &&
        whyOf('file://a.md:4-3').includes("bad line range '4-3' (expected a-b with 1 <= a <= b)") &&
        whyOf('file://a.md:x-y').includes("expected line ranges after ':'") &&
        whyOf('file://a.md:3-4:q').includes("expected line ranges after ':'") &&
        whyOf('file://a.md:3-4#x').includes('at most one selector, line ranges or #fragment') &&
        whyOf('forum://post/').includes('expected forum://post/<id> or forum://topic/<id>') &&
        whyOf('forum://topic/my-slug').includes('expected forum://post/<id> or forum://topic/<id>') &&
        whyOf('forum://thread/1').includes('expected forum://post/<id> or forum://topic/<id>') &&
        whyOf('session://').includes('expected session://<id>'),
    );
    const forumFragErr = await errorOf(() => parseUrl('forum://topic/5#x'));
    report(
      'forum://topic/5#x is malformed - forum URLs take no #fragment',
      (forumFragErr ?? '').startsWith('malformed URL forum://topic/5#x:') &&
        (forumFragErr ?? '').includes('forum URLs take no #fragment'),
      forumFragErr ?? 'no throw',
    );
    report(
      'FILE://a.md parses with scheme file',
      p('FILE://a.md')?.scheme === 'file' && p('FILE://a.md')?.locator === 'a.md',
    );

    console.log('file urls');
    const bigPath = path.join(fixDir, 'big.txt');
    fs.writeFileSync(bigPath, `${Array.from({ length: 2500 }, (_, i) => `line-${i + 1}`).join('\n')}\n`);
    const bigText = textOf(
      await tool.execute('u1', { url: `file://${bigPath}` }, undefined, undefined, { cwd }),
    );
    report(
      'whole file caps at 2000 lines with the exact footer',
      bigText.startsWith('line-1') &&
        bigText.endsWith('[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]'),
    );
    const tailText = textOf(
      await tool.execute('u2', { url: `file://${bigPath}`, offset: 2001 }, undefined, undefined, { cwd }),
    );
    report(
      'offset 2001 returns the last 500 lines with no footer',
      tailText.split('\n').length === 500 &&
        tailText.startsWith('line-2001') &&
        tailText.endsWith('line-2500') &&
        !tailText.includes('Use offset'),
    );
    const offsetErr = await errorOf(() =>
      tool.execute('u3', { url: `file://${bigPath}`, offset: 9999 }, undefined, undefined, { cwd }),
    );
    report(
      'offset past EOF throws beyond end of file',
      (offsetErr ?? '').includes('Offset 9999 is beyond end of file (2500 lines total)'),
      offsetErr ?? 'no throw',
    );
    const hugePath = path.join(fixDir, 'huge1.txt');
    fs.writeFileSync(hugePath, `${'x'.repeat(60000)}\n`);
    const hugeText = textOf(
      await tool.execute('u4', { url: `file://${hugePath}` }, undefined, undefined, { cwd }),
    );
    report(
      'a 60KB single line reports the 50.0KB limit',
      hugeText.includes('Line 1') && hugeText.includes('exceeds 50.0KB limit'),
      hugeText.split('\n')[0],
    );
    const tenPath = path.join(fixDir, 'ten.txt');
    fs.writeFileSync(tenPath, `${Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join('\n')}\n`);
    const limitText = textOf(
      await tool.execute('u5', { url: `file://${tenPath}`, limit: 2 }, undefined, undefined, { cwd }),
    );
    report(
      'limit 2 on a 10-line file ends with the more-lines footer',
      limitText.startsWith('line-1\nline-2') &&
        limitText.endsWith('[8 more lines in file. Use offset=3 to continue.]'),
    );
    const rangesText = textOf(
      await tool.execute('u6', { url: `file://${tenPath}:3-4:1-1` }, undefined, undefined, { cwd }),
    );
    report(
      'chained ranges render each with its lines header',
      rangesText === '[lines 3-4 of 10]\nline-3\nline-4\n\n[lines 1-1 of 10]\nline-1',
      JSON.stringify(rangesText),
    );
    const clampText = textOf(
      await tool.execute('u7', { url: `file://${tenPath}:9-99` }, undefined, undefined, { cwd }),
    );
    report(
      'a range past EOF clamps to the file end',
      clampText.startsWith('[lines 9-10 of 10]') && clampText.endsWith('line-9\nline-10'),
      JSON.stringify(clampText),
    );
    const rangeErr = await errorOf(() =>
      tool.execute('u8', { url: `file://${tenPath}:11-12` }, undefined, undefined, { cwd }),
    );
    report(
      'a range past EOF throws line beyond end of file',
      (rangeErr ?? '').includes('line 11 beyond end of file (10 lines)'),
      rangeErr ?? 'no throw',
    );

    const mdPath = path.join(fixDir, 'doc.md');
    fs.writeFileSync(
      mdPath,
      `${['# Title', '## Getting started', 'text a', '### Sub', 'text b', '## Getting started', 'text c', '## Next', 'text d'].join('\n')}\n`,
    );
    const section = async (frag) =>
      textOf(await tool.execute('u9', { url: `file://${mdPath}#${frag}` }, undefined, undefined, { cwd }));
    report(
      '#getting-started runs to the next same-level heading',
      (await section('getting-started')).startsWith('[section "Getting started" lines 2-5 of 9]'),
    );
    report(
      'the duplicate heading anchors as getting-started-1',
      (await section('getting-started-1')).startsWith('[section "Getting started" lines 6-7 of 9]'),
    );
    report(
      '#sub stays inside its parent section',
      (await section('sub')).startsWith('[section "Sub" lines 4-5 of 9]'),
    );
    report('#next runs to EOF', (await section('next')).startsWith('[section "Next" lines 8-9 of 9]'));
    report(
      '#title covers the whole document',
      (await section('title')).startsWith('[section "Title" lines 1-9 of 9]'),
    );
    const nopeErr = await errorOf(() =>
      tool.execute('u10', { url: `file://${mdPath}#nope` }, undefined, undefined, { cwd }),
    );
    report(
      'an unknown anchor lists the document slugs',
      (nopeErr ?? '').includes("no heading 'nope'") &&
        (nopeErr ?? '').includes('getting-started') &&
        (nopeErr ?? '').includes('getting-started-1'),
      nopeErr ?? 'no throw',
    );
    const txtPath = path.join(fixDir, 'doc.txt');
    fs.writeFileSync(txtPath, fs.readFileSync(mdPath, 'utf8'));
    const txtErr = await errorOf(() =>
      tool.execute('u11', { url: `file://${txtPath}#x` }, undefined, undefined, { cwd }),
    );
    report(
      'a #fragment on a non-markdown file is rejected',
      (txtErr ?? '').includes('only for markdown files'),
      txtErr ?? 'no throw',
    );

    const fencePath = path.join(fixDir, 'fence.md');
    fs.writeFileSync(
      fencePath,
      `${['## A', 'text', '```', '# not a heading', 'text', '```', '## B'].join('\n')}\n`,
    );
    const fenceText = textOf(
      await tool.execute('u17', { url: `file://${fencePath}#a` }, undefined, undefined, { cwd }),
    );
    const fenceErr = await errorOf(() =>
      tool.execute('u18', { url: `file://${fencePath}#not-a-heading` }, undefined, undefined, { cwd }),
    );
    report(
      'a # heading inside a ``` fence is not an anchor and does not end a section',
      fenceText.startsWith('[section "A" lines 1-6 of 7]') &&
        (fenceErr ?? '').includes("no heading 'not-a-heading'"),
      JSON.stringify(fenceText),
    );

    const deepFencePath = path.join(fixDir, 'deep-fence.md');
    fs.writeFileSync(
      deepFencePath,
      `${['## A', 'text', '````', '```bash', '# hidden', '```', '## B', '````', '## C'].join('\n')}\n`,
    );
    const deepText = textOf(
      await tool.execute('u24', { url: `file://${deepFencePath}#a` }, undefined, undefined, { cwd }),
    );
    const deepBErr = await errorOf(() =>
      tool.execute('u25', { url: `file://${deepFencePath}#b` }, undefined, undefined, { cwd }),
    );
    const deepCText = textOf(
      await tool.execute('u26', { url: `file://${deepFencePath}#c` }, undefined, undefined, { cwd }),
    );
    report(
      'a 4-backtick fence wraps a 3-backtick block: #a ends at the line before ## C, #b throws, #c resolves',
      deepText.startsWith('[section "A" lines 1-8 of 9]') &&
        (deepBErr ?? '').includes("no heading 'b'") &&
        deepCText.startsWith('[section "C" lines 9-9 of 9]'),
      JSON.stringify(deepText),
    );

    const crlfPath = path.join(fixDir, 'crlf.md');
    fs.writeFileSync(crlfPath, `${['## A', '```', '# hidden', '```', '## B'].join('\r\n')}\r\n`);
    const crlfAText = textOf(
      await tool.execute('u29', { url: `file://${crlfPath}#a` }, undefined, undefined, { cwd }),
    );
    const crlfHiddenErr = await errorOf(() =>
      tool.execute('u30', { url: `file://${crlfPath}#hidden` }, undefined, undefined, { cwd }),
    );
    report(
      'a CRLF markdown file fences normally: #a ends at the line before ## B, #hidden throws',
      crlfAText.startsWith('[section "A" lines 1-4 of 5]') &&
        (crlfHiddenErr ?? '').includes("no heading 'hidden'"),
      JSON.stringify(crlfAText),
    );

    const indentFencePath = path.join(fixDir, 'indent-fence.md');
    fs.writeFileSync(indentFencePath, `${['## A', '    ```', '## B', '    ```'].join('\n')}\n`);
    const indentBText = textOf(
      await tool.execute('u27', { url: `file://${indentFencePath}#b` }, undefined, undefined, { cwd }),
    );
    const indentAText = textOf(
      await tool.execute('u28', { url: `file://${indentFencePath}#a` }, undefined, undefined, { cwd }),
    );
    report(
      'a 4-space indented fence line is not a fence: #b is an anchor, #a ends at the line before ## B',
      indentBText.startsWith('[section "B" lines 3-4 of 4]') &&
        indentAText.startsWith('[section "A" lines 1-2 of 4]'),
      JSON.stringify(indentAText),
    );

    const closeTextPath = path.join(fixDir, 'close-text.md');
    fs.writeFileSync(
      closeTextPath,
      `${['## A', '```', '# hidden', '``` not closing', '```', '## B'].join('\n')}\n`,
    );
    const closeBText = textOf(
      await tool.execute('u29', { url: `file://${closeTextPath}#b` }, undefined, undefined, { cwd }),
    );
    const hiddenErr = await errorOf(() =>
      tool.execute('u30', { url: `file://${closeTextPath}#hidden` }, undefined, undefined, { cwd }),
    );
    report(
      'a closing fence with trailing text does not close: #b resolves, #hidden throws',
      closeBText.startsWith('[section "B" lines 6-6 of 6]') &&
        (hiddenErr ?? '').includes("no heading 'hidden'"),
      JSON.stringify(closeBText),
    );

    const dupPath = path.join(fixDir, 'dup.md');
    fs.writeFileSync(dupPath, '# A\n# A\n# A-1\n');
    const dupTexts = [];
    for (const [id, frag] of [
      ['u19', 'a'],
      ['u20', 'a-1'],
      ['u21', 'a-1-1'],
    ]) {
      dupTexts.push(
        textOf(await tool.execute(id, { url: `file://${dupPath}#${frag}` }, undefined, undefined, { cwd })),
      );
    }
    report(
      'the a, a-1, a-1-1 duplicate-slug case resolves three distinct headings',
      dupTexts[0].startsWith('[section "A" lines 1-1 of 3]') &&
        dupTexts[1].startsWith('[section "A" lines 2-2 of 3]') &&
        dupTexts[2].startsWith('[section "A-1" lines 3-3 of 3]'),
      JSON.stringify(dupTexts),
    );
    const r2000Path = path.join(fixDir, 'r2000.txt');
    fs.writeFileSync(r2000Path, `${Array.from({ length: 2000 }, (_, i) => `row-${i + 1}`).join('\n')}\n`);
    const full2000Text = textOf(
      await tool.execute('u22', { url: `file://${r2000Path}:1-2000` }, undefined, undefined, { cwd }),
    );
    report(
      ':1-2000 on a 2000-line file returns exactly 2000 data lines with no truncation footer',
      full2000Text.startsWith('[lines 1-2000 of 2000]') &&
        full2000Text.split('\n').length === 2001 &&
        !full2000Text.includes('truncated'),
      `${full2000Text.split('\n').length} lines`,
    );
    const hugeRangeText = textOf(
      await tool.execute('u23', { url: `file://${hugePath}:1-1` }, undefined, undefined, { cwd }),
    );
    report(
      'a 60KB single line addressed with :1-1 returns the exceeds 50.0KB limit sed hint',
      hugeRangeText.includes('exceeds 50.0KB limit') && hugeRangeText.includes(`sed -n '1p' ${hugePath}`),
      hugeRangeText,
    );

    const cutText = textOf(
      await tool.execute('u31', { url: `file://${r2000Path}:1-1500:1-1500` }, undefined, undefined, { cwd }),
    );
    report(
      'a part cut mid-span gets its header reworded to the kept span and keeps the truncation footer',
      cutText.includes('[lines 1-500 of 2000]') &&
        cutText.includes('[Selection truncated at the 2000-line / 50KB budget. Use narrower ranges.]') &&
        cutText.split('[lines 1-1500 of 2000]').length === 2,
      JSON.stringify(cutText.split('\n\n').map((block) => block.split('\n')[0])),
    );

    fs.writeFileSync(path.join(cwd, 'relative.txt'), 'alpha\nbeta\n');
    const relText = textOf(
      await tool.execute('u12', { url: 'file://relative.txt' }, undefined, undefined, { cwd }),
    );
    report(
      'a relative file URL resolves against ctx.cwd',
      relText === 'alpha\nbeta',
      JSON.stringify(relText),
    );
    const absText = textOf(
      await tool.execute('u13', { url: `file://${path.join(cwd, 'relative.txt')}` }, undefined, undefined, {
        cwd,
      }),
    );
    report('the absolute form of the same file renders identically', absText === relText);
    const missErr = await errorOf(() =>
      tool.execute('u14', { url: 'file://missing.txt' }, undefined, undefined, { cwd }),
    );
    report(
      'a missing file names the URL and the absolute path',
      (missErr ?? '').includes('url-read failed for file://missing.txt:') &&
        (missErr ?? '').includes(path.resolve(cwd, 'missing.txt')),
      missErr ?? 'no throw',
    );
    const nulPath = path.join(fixDir, 'nul.txt');
    fs.writeFileSync(nulPath, 'a\0b\n');
    const nulErr = await errorOf(() =>
      tool.execute('u15', { url: `file://${nulPath}` }, undefined, undefined, { cwd }),
    );
    report(
      'a NUL byte marks the file binary',
      (nulErr ?? '').includes('binary file') && (nulErr ?? '').includes(nulPath),
      nulErr ?? 'no throw',
    );
    const bareText = textOf(await bareTool.execute('u16', { url: `file://${bigPath}` }));
    report(
      'a bare tool without a store still reads absolute file urls',
      bareText.startsWith('line-1') &&
        bareText.endsWith('[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]'),
    );

    console.log('forum urls');
    const forumStore = createForumStore({ dir: path.join(TMP, 'forum') });
    const storeManager = createSubagentManager({ sessionsRoot, forumStore });
    const storeTool = storeManager.toolsFor('p').find((t) => t.name === 'url-read');
    const topic = await forumStore.post({
      title: 'url-read forum probe',
      body: 'root body marker',
      tags: ['misc'],
    });
    const reply = await forumStore.reply({ id: topic.id, body: 'reply body marker' });
    const postText = textOf(await storeTool.execute('f1', { url: `forum://post/${reply.id}` }));
    report(
      'forum://post renders one post alone',
      postText.includes('reply body marker') &&
        !postText.includes('root body marker') &&
        !postText.includes('→'),
      postText.split('\n')[0],
    );
    const topicText = textOf(await storeTool.execute('f2', { url: `forum://topic/${topic.id}` }));
    report(
      'forum://topic renders the whole tree',
      topicText.includes('root body marker') &&
        topicText.includes('reply body marker') &&
        topicText.includes('→'),
      topicText.split('\n')[0],
    );
    const missPostErr = await errorOf(() => storeTool.execute('f3', { url: 'forum://post/99999' }));
    report(
      'a missing forum post names the URL',
      (missPostErr ?? '').includes('url-read failed for forum://post/99999'),
      missPostErr ?? 'no throw',
    );
    const noStoreErr = await errorOf(() => tool.execute('f4', { url: `forum://post/${reply.id}` }));
    report(
      'a tool without a store reports the unconfigured store',
      (noStoreErr ?? '').includes('forum store is not configured'),
      noStoreErr ?? 'no throw',
    );
    const pagedTopic = textOf(await storeTool.execute('f5', { url: `forum://topic/${topic.id}`, offset: 1 }));
    report(
      'forum topic paging honors offset with the lines header',
      pagedTopic.startsWith('lines 2-'),
      pagedTopic.split('\n')[0],
    );
    const forumOffsetErr = await errorOf(() =>
      storeTool.execute('f6', { url: `forum://topic/${topic.id}`, offset: 999 }),
    );
    report(
      'forum topic offset 999 throws beyond end',
      (forumOffsetErr ?? '').includes('offset 999 beyond end ('),
      forumOffsetErr ?? 'no throw',
    );

    console.log('session urls');
    const sid = '01a27ccd-6428-774c-b1c8-c12fcb4f85e6';
    const entry = (id, parentId, role, content, ts) => ({
      type: 'message',
      id,
      parentId,
      timestamp: ts,
      message: { role, content },
    });
    const sessLines = [
      JSON.stringify({ type: 'session', id: sid, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp' }),
      JSON.stringify(entry('a1', null, 'user', 'hello from a1', '2026-01-01T00:00:01.000Z')),
      JSON.stringify(
        entry(
          'a2',
          'a1',
          'assistant',
          [{ type: 'text', text: 'answer from a2' }],
          '2026-01-01T00:00:02.000Z',
        ),
      ),
      JSON.stringify(entry('b1', 'a1', 'user', 'fork from b1', '2026-01-01T00:00:03.000Z')),
      JSON.stringify(
        entry('a3', 'a2', 'assistant', [{ type: 'text', text: 'final from a3' }], '2026-01-01T00:00:04.000Z'),
      ),
    ];
    fs.writeFileSync(
      path.join(sessionsRoot, '--tmp-cwd--', '2026-01-01T00-00-00Z_f1d0cafe.jsonl'),
      `${sessLines.join('\n')}\n`,
    );
    const sessText = textOf(await storeTool.execute('s1', { url: `session://${sid}` }));
    report(
      'session:// resolves by header id and renders the active branch',
      sessText.startsWith('lines 1-8 of 8') &&
        sessText.includes('#a1 user') &&
        sessText.includes('#a2 assistant') &&
        sessText.includes('#a3 assistant') &&
        !sessText.includes('b1'),
      sessText.split('\n')[0],
    );
    const byFileText = textOf(await storeTool.execute('s2', { url: 'session://f1d0cafe' }));
    report('session:// resolves by filename id to the same render', byFileText === sessText);
    const b1Text = textOf(await storeTool.execute('s3', { url: `session://${sid}#b1` }));
    report(
      'a session fragment renders that entry alone',
      b1Text.startsWith('lines 1-2 of 2') &&
        b1Text.includes('#b1 user') &&
        !b1Text.includes('#a1 user') &&
        !b1Text.includes('#a2 assistant') &&
        !b1Text.includes('#a3 assistant'),
      b1Text.split('\n').slice(0, 2).join(' | '),
    );
    const zzErr = await errorOf(() => storeTool.execute('s4', { url: `session://${sid}#zz9` }));
    report(
      'an unknown session entry is rejected',
      (zzErr ?? '').includes('no entry zz9'),
      zzErr ?? 'no throw',
    );
    const noSessErr = await errorOf(() => storeTool.execute('s5', { url: 'session://deadbeef' }));
    report(
      'an unknown session id is rejected',
      (noSessErr ?? '').includes('no session with id deadbeef'),
      noSessErr ?? 'no throw',
    );
    const limitSessText = textOf(await storeTool.execute('s6', { url: `session://${sid}`, limit: 3 }));
    report(
      'session paging honors limit with the lines header',
      limitSessText.startsWith('lines 1-3 of'),
      limitSessText.split('\n')[0],
    );
    const upperSessText = textOf(await storeTool.execute('s7', { url: `Session://${sid}` }));
    report(
      'Session:// parses like the lowercase form and resolves the fixture header id',
      upperSessText === sessText,
      upperSessText.split('\n')[0],
    );

    const sessOffsetErr = await errorOf(() =>
      storeTool.execute('s8', { url: `session://${sid}`, offset: 999 }),
    );
    report(
      'session offset 999 throws beyond end',
      (sessOffsetErr ?? '').includes('offset 999 beyond end ('),
      sessOffsetErr ?? 'no throw',
    );

    console.log('child tools');
    report(
      'url-read stays out of the child tool lists',
      !CHILD_TOOLS.includes('url-read') && !CHILD_TOOLS_WRITE.includes('url-read'),
      `${CHILD_TOOLS.join(',')} | ${CHILD_TOOLS_WRITE.join(',')}`,
    );
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(failed ? 'check:urlread FAILED' : 'check:urlread OK');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
