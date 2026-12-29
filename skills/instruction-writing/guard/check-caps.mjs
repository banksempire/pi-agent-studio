import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const LABEL_GUIDE = 'the workspace guide within its cap';
const LABEL_MANUAL = 'the repository manual within its cap';
const LABEL_ROLE = 'the role body within its cap';
const DEFAULT_CAPS = { guide: 8000, manual: 4000, role: 5000 };
const HEADER =
  'check:caps — char caps on the always-loaded instruction layer: the workspace guide, repository manuals, role bodies';
const USAGE =
  'usage: node check-caps.mjs [--self-test] [--max-guide <bytes>] [--max-manual <bytes>] [--max-role <characters>] --workspace <dir>';
const NAME = 'check:caps';

function bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function normalize(text) {
  return String(text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}

function roleBody(text) {
  const src = normalize(text);
  if (!src.startsWith('---\n')) return src;
  const close = src.indexOf('\n---\n', 3);
  if (close === -1) return src;
  return src.slice(close + 5);
}

function isRepo(dir) {
  try {
    fs.statSync(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

function directSubdirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

function repoDirs(workspace) {
  const roots = [workspace, path.join(workspace, 'references')];
  const repos = [];
  for (const root of roots) {
    for (const dir of directSubdirs(root)) {
      if (isRepo(dir)) repos.push(dir);
    }
  }
  return repos;
}

function mdFiles(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

function roleFiles(repo) {
  const files = [...mdFiles(path.join(repo, 'roles'))];
  for (const dir of directSubdirs(path.join(repo, 'skills'))) {
    files.push(...mdFiles(path.join(dir, 'roles')));
  }
  return files;
}

function push(out, label, file, ok, detail) {
  out.push({ label, file, ok, detail });
}

function scanWorkspace(workspace, caps) {
  const out = [];
  let guides = 0;
  let manuals = 0;
  let roles = 0;
  const guide = path.join(workspace, 'AGENTS.md');
  if (fs.existsSync(guide)) {
    guides += 1;
    const size = bytes(readText(guide));
    push(out, LABEL_GUIDE, guide, size <= caps.guide, `${size} bytes (cap ${caps.guide})`);
  }
  for (const repo of repoDirs(workspace)) {
    const manual = path.join(repo, 'AGENTS.md');
    if (fs.existsSync(manual)) {
      manuals += 1;
      const size = bytes(readText(manual));
      push(out, LABEL_MANUAL, manual, size <= caps.manual, `${size} bytes (cap ${caps.manual})`);
    }
    for (const role of roleFiles(repo)) {
      roles += 1;
      const body = roleBody(readText(role));
      push(out, LABEL_ROLE, role, body.length <= caps.role, `${body.length} characters (cap ${caps.role})`);
    }
  }
  return { entries: out, guides, manuals, roles };
}

function display(workspace, file) {
  const rel = path.relative(workspace, file);
  return rel && !rel.startsWith('..') ? rel : file;
}

function printResults(workspace, result) {
  let failures = 0;
  for (const e of result.entries) {
    if (e.ok) console.log(`  ✓ ${e.label} — ${display(workspace, e.file)} (${e.detail})`);
    else {
      failures += 1;
      console.log(`  ✗ FAIL ${e.label} — ${display(workspace, e.file)}: ${e.detail}`);
    }
  }
  const total = result.guides + result.manuals + result.roles;
  console.log(
    `  ${total} files (${result.guides} guide, ${result.manuals} manuals, ${result.roles} roles), ${failures} failures`,
  );
  return failures === 0;
}

function fixtureWorkspace(root) {
  const ws = path.join(root, 'ws');
  const repoA = path.join(ws, 'repo-a');
  const repoB = path.join(ws, 'repo-b');
  const repoC = path.join(ws, 'repo-c');
  const nested = path.join(ws, 'references', 'proposals');
  const hidden = path.join(ws, '.vault');
  fs.mkdirSync(path.join(repoA, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(repoA, 'skills', 'demo', 'roles'), { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(repoC, { recursive: true });
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(path.join(hidden), { recursive: true });
  fs.writeFileSync(path.join(repoA, '.git'), 'gitdir: elsewhere\n');
  fs.mkdirSync(path.join(repoB, '.git'));
  fs.mkdirSync(path.join(repoC, '.git'));
  fs.mkdirSync(path.join(nested, '.git'));
  fs.mkdirSync(path.join(hidden, '.git'));
  fs.writeFileSync(
    path.join(ws, 'AGENTS.md'),
    `# Guide

${'g'.repeat(8100)}\n`,
  );
  fs.writeFileSync(path.join(repoA, 'AGENTS.md'), '# Manual A\n\nfits\n');
  fs.writeFileSync(
    path.join(repoA, 'roles', 'keeper.md'),
    '---\nname: keeper\ndescription: "fits"\n---\n\nA role body well within its cap.\n',
  );
  fs.writeFileSync(
    path.join(repoA, 'roles', 'ruler.md'),
    `---\nname: ruler\ndescription: "over"\n---\n\n${'a'.repeat(5100)}\n`,
  );
  fs.writeFileSync(
    path.join(repoA, 'skills', 'demo', 'roles', 'helper.md'),
    '---\nname: helper\ndescription: "fits"\n---\n\nA skill role body within its cap.\n',
  );
  fs.writeFileSync(path.join(repoB, 'AGENTS.md'), `${'b'.repeat(4100)}\n`);
  fs.writeFileSync(path.join(hidden, 'AGENTS.md'), `${'h'.repeat(4100)}\n`);
  return ws;
}

function selfTest(caps) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-caps-'));
  let ok = true;
  try {
    const ws = fixtureWorkspace(root);
    const result = scanWorkspace(ws, caps);
    const failsOf = (label) => result.entries.filter((e) => !e.ok && e.label === label);
    const guideFails = failsOf(LABEL_GUIDE);
    const manualFails = failsOf(LABEL_MANUAL);
    const roleFails = failsOf(LABEL_ROLE);
    const cases = [
      [
        'an over-cap workspace guide fails naming its size',
        guideFails.length === 1 && guideFails[0].file === path.join(ws, 'AGENTS.md'),
        `${guideFails.length} guide failures`,
      ],
      [
        'an over-cap repository manual fails naming its size',
        manualFails.length === 1 && manualFails[0].file === path.join(repoOf(ws, 'repo-b'), 'AGENTS.md'),
        `${manualFails.length} manual failures`,
      ],
      [
        'an over-cap role body fails naming its length',
        roleFails.length === 1 && roleFails[0].file === path.join(repoOf(ws, 'repo-a'), 'roles', 'ruler.md'),
        `${roleFails.length} role failures`,
      ],
      [
        'a worktree-style .git file discovers its repository — the manual, the roles and the skill roles are checked',
        result.entries.filter((e) => display(ws, e.file).startsWith(`repo-a${path.sep}`)).length === 4,
        `${result.entries.filter((e) => display(ws, e.file).startsWith(`repo-a${path.sep}`)).length} repo-a entries`,
      ],
      [
        'a repository without AGENTS.md and a hidden directory are skipped',
        result.guides === 1 && result.manuals === 2 && result.roles === 3,
        `${result.guides} guide, ${result.manuals} manuals, ${result.roles} roles`,
      ],
      [
        'a role body without frontmatter is measured as the whole file',
        scanWorkspace(roleOnlyWorkspace(root), caps).roles === 1,
        'the bare role was not measured',
      ],
      [
        'the nested repository under references/ is discovered when it holds a manual',
        scanWorkspace(nestedManualWorkspace(root), caps).manuals === 1,
        'the nested manual was not counted',
      ],
    ];
    const tight = { guide: 10, manual: 10, role: 10 };
    const tightFails = scanWorkspace(ws, tight).entries.filter((e) => !e.ok);
    cases.push([
      'the cap overrides tighten every check',
      tightFails.length === 6,
      `${tightFails.length} failures under the tight caps`,
    ]);
    for (const [name, passed, why] of cases) {
      console.log(`${passed ? '  ✓' : '  ✗ FAIL'} ${name}${passed ? '' : ` — ${why}`}`);
      ok = ok && passed;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  return ok;
}

function repoOf(ws, name) {
  return path.join(ws, name);
}

function roleOnlyWorkspace(root) {
  const ws = path.join(root, 'bare');
  const repo = path.join(ws, 'solo');
  fs.mkdirSync(path.join(repo, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'));
  fs.writeFileSync(path.join(repo, 'roles', 'plain.md'), 'no frontmatter, a plain body\n');
  return ws;
}

function nestedManualWorkspace(root) {
  const ws = path.join(root, 'nested');
  const repo = path.join(ws, 'references', 'proposals');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'));
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Nested\n\nfits\n');
  return ws;
}

function usage() {
  console.log(USAGE);
}

function main(argv) {
  let selfTestWanted = false;
  let workspace = null;
  const caps = { ...DEFAULT_CAPS };
  const capOption = { '--max-guide': 'guide', '--max-manual': 'manual', '--max-role': 'role' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') selfTestWanted = true;
    else if (a === '--workspace') {
      workspace = argv[i + 1] ?? null;
      if (workspace === null) {
        console.error(`${NAME}: --workspace needs a directory`);
        usage();
        return 2;
      }
      i += 1;
    } else if (capOption[a]) {
      const value = Number(argv[i + 1]);
      if (!Number.isInteger(value) || value <= 0) {
        console.error(`${NAME}: ${a} needs a positive integer`);
        usage();
        return 2;
      }
      caps[capOption[a]] = value;
      i += 1;
    } else {
      console.error(`${NAME}: unknown option ${a}`);
      usage();
      return 2;
    }
  }
  console.log(HEADER);
  let failed = false;
  if (selfTestWanted) {
    const ok = selfTest(caps);
    console.log(ok ? `${NAME} self-test OK` : `${NAME} self-test FAILED`);
    failed = !ok || failed;
  }
  if (workspace !== null) {
    const resolved = path.resolve(workspace);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      console.error(`${NAME}: no such workspace directory: ${workspace}`);
      return 2;
    }
    console.log(`  workspace: ${resolved}`);
    failed = !printResults(resolved, scanWorkspace(resolved, caps)) || failed;
  } else if (!selfTestWanted) {
    usage();
    return 2;
  }
  console.log(failed ? `${NAME} FAILED` : `${NAME} OK`);
  return failed ? 1 : 0;
}

const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
