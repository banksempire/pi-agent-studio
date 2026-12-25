import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.join(SCRIPT_DIR, '..');
const FIXTURES = path.join(SCRIPT_DIR, 'fixtures', 'docs');
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const INLINE_LINK = /!?\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const GIT_DISCOVERY_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR'];

function gitLine(args) {
  try {
    const env = { ...process.env };
    for (const key of GIT_DISCOVERY_ENV) delete env[key];
    return execFileSync('git', args, { encoding: 'utf8', env }).trim() || null;
  } catch {
    return null;
  }
}

function workspaceRoot(explicit) {
  if (explicit) return path.resolve(explicit);
  const common = gitLine(['-C', SKILL_DIR, 'rev-parse', '--git-common-dir']);
  if (!common) return null;
  return path.dirname(path.dirname(path.resolve(SKILL_DIR, common)));
}

function rebaseFor(cwd) {
  const top = gitLine(['-C', cwd, 'rev-parse', '--show-toplevel']);
  const common = gitLine(['-C', cwd, 'rev-parse', '--git-common-dir']);
  if (!top || !common) return null;
  const mainCheckout = path.dirname(path.resolve(cwd, common));
  return top === mainCheckout ? null : { from: top, to: mainCheckout };
}

function escapes(top, p) {
  return path.relative(top, p).startsWith('..');
}

function collectMarkdown(inputs) {
  const files = [];
  const walk = (p, isRoot) => {
    let stat;
    try {
      stat = fs.statSync(p);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      if (SKIP_DIRS.has(path.basename(p))) return;
      if (!isRoot && path.basename(p) === 'fixtures') return;
      for (const entry of fs.readdirSync(p).sort()) walk(path.join(p, entry), false);
      return;
    }
    if (stat.isFile() && path.extname(p).toLowerCase() === '.md') files.push(p);
  };
  for (const input of inputs) walk(path.resolve(input), true);
  return [...new Set(files)];
}

function stripCode(text) {
  let fence = null;
  return text
    .split('\n')
    .map((line) => {
      const marker = line.match(/^\s*(`{3,}|~{3,})/);
      if (fence) {
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
        return '';
      }
      if (marker) {
        fence = marker[1];
        return '';
      }
      return line.replace(/(`+)[\s\S]*?\1/g, (m) => m.replace(/[^\n]/g, ' '));
    })
    .join('\n');
}

function slugOf(heading) {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

function headings(text) {
  const seen = new Map();
  const slugs = new Set();
  for (const line of stripCode(text).split('\n')) {
    const m = line.match(HEADING);
    if (!m) continue;
    const base = slugOf(m[1]);
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  return slugs;
}

function decoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function checkFile(file, root, headingCache, rebase) {
  const lines = stripCode(fs.readFileSync(file, 'utf8')).split('\n');
  const dir = path.dirname(file);
  const inWorktree = Boolean(rebase) && !escapes(rebase.from, file);
  const failures = [];
  let links = 0;
  lines.forEach((line, index) => {
    for (const m of line.matchAll(INLINE_LINK)) {
      let target = m[1];
      if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
      if (SCHEME.test(target)) continue;
      links += 1;
      const hash = target.indexOf('#');
      const rel = decoded(hash === -1 ? target : target.slice(0, hash));
      const anchor = decoded(hash === -1 ? '' : target.slice(hash + 1));
      let resolved = rel === '' ? file : path.resolve(dir, rel);
      if (inWorktree && rel !== '' && escapes(rebase.from, resolved)) {
        resolved = path.resolve(rebase.to, path.relative(rebase.from, resolved));
      }
      if (!fs.existsSync(resolved)) {
        const fromRoot = root ? path.resolve(root, rel) : null;
        if (fromRoot && fs.existsSync(fromRoot)) {
          failures.push({
            line: index + 1,
            target,
            message: `exists at ${path.relative(root, fromRoot)} from the workspace root; did you mean ${path.relative(dir, fromRoot)}? A link resolves against its own file's directory, never the workspace root`,
          });
        } else {
          failures.push({ line: index + 1, target, message: "not found from this file's directory" });
        }
        continue;
      }
      if (anchor && path.extname(resolved).toLowerCase() === '.md') {
        let slugs = headingCache.get(resolved);
        if (!slugs) {
          slugs = headings(fs.readFileSync(resolved, 'utf8'));
          headingCache.set(resolved, slugs);
        }
        if (!slugs.has(anchor)) {
          failures.push({
            line: index + 1,
            target,
            message: `heading #${anchor} not found in ${path.relative(dir, resolved)}`,
          });
        }
      }
    }
  });
  return { file, links, failures };
}

function scan(inputs, root, rebase = null) {
  const headingCache = new Map();
  return collectMarkdown(inputs).map((file) => checkFile(file, root, headingCache, rebase));
}

function display(file) {
  const rel = path.relative(process.cwd(), file);
  return rel && !rel.startsWith('..') ? rel : file;
}

function printResults(results) {
  let files = 0;
  let links = 0;
  let failures = 0;
  for (const r of results) {
    files += 1;
    links += r.links;
    if (r.failures.length === 0) {
      if (r.links > 0) console.log(`  ✓ ${display(r.file)} — ${r.links} links resolve against this file`);
      continue;
    }
    for (const f of r.failures) {
      failures += 1;
      console.log(`  ✗ FAIL ${display(r.file)}:${f.line} — ${f.target}: ${f.message}`);
    }
  }
  console.log(`  ${files} files, ${links} links, ${failures} failures`);
  return failures === 0;
}

function selfTest() {
  const byName = new Map(scan([FIXTURES], FIXTURES).map((r) => [path.relative(FIXTURES, r.file), r]));
  const result = (name) => byName.get(name) || null;
  const failuresOf = (name) => (result(name) ? result(name).failures : []);
  const wrongBase = path.join('sub', 'wrong-base.md');
  const cases = [
    [
      'good.md — a relative link, a bare anchor, a heading anchor and an image pass; code spans, fences and schemes are ignored',
      result('good.md')?.links === 4 && failuresOf('good.md').length === 0,
    ],
    [
      'broken.md — a missing target fails as not found from its own directory',
      failuresOf('broken.md').length === 1 && /not found/.test(failuresOf('broken.md')[0].message),
    ],
    [
      'sub/wrong-base.md — a target that exists only at the root fails with the did-you-mean line',
      failuresOf(wrongBase).length === 1 &&
        /did you mean \.\.\/target\.md\?/.test(failuresOf(wrongBase)[0].message),
    ],
    [
      'bad-slug.md — a missing heading fails naming the anchor',
      failuresOf('bad-slug.md').length === 1 && /#no-such-heading/.test(failuresOf('bad-slug.md')[0].message),
    ],
    ['the self-test sees every fixture file', byName.size === 5 && result('target.md')?.links === 0],
  ];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-docs-'));
  let copied;
  let hooked;
  try {
    const dir = path.join(tmp, 'fixtures');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, 'broken.md'), path.join(dir, 'broken.md'));
    fs.writeFileSync(path.join(tmp, 'doc.md'), '# Doc\n\n[self](#doc)\n');
    copied = scan([tmp], null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  cases.push([
    'a scan of a tree holding a fixture directory (fixtures) skips it — one file, no failures',
    copied.length === 1 && path.basename(copied[0].file) === 'doc.md' && copied[0].failures.length === 0,
  ]);
  const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'check-docs-gitdir-'));
  try {
    execFileSync('git', ['init', '-q', foreign]);
    const root = workspaceRoot();
    const rebase = rebaseFor(process.cwd());
    const prior = process.env.GIT_DIR;
    try {
      process.env.GIT_DIR = path.join(foreign, '.git');
      hooked = { root: workspaceRoot(), rebase: rebaseFor(process.cwd()) };
    } finally {
      if (prior === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prior;
    }
    cases.push([
      'a GIT_DIR inherited from a hook environment moves neither the workspace root nor the worktree rebase',
      root !== null && hooked.root === root && JSON.stringify(hooked.rebase) === JSON.stringify(rebase),
    ]);
  } finally {
    fs.rmSync(foreign, { recursive: true, force: true });
  }
  let ok = true;
  for (const [name, passed] of cases) {
    console.log(`${passed ? '  ✓' : '  ✗ FAIL'} ${name}`);
    ok = ok && passed;
  }
  return ok;
}

function usage() {
  console.log(
    'usage: node check-docs.mjs [--self-test] [--workspace-files] [--root <dir>] <files or directories>',
  );
}

function main(argv) {
  const opts = { selfTest: false, workspaceFiles: false, root: null, inputs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--self-test') opts.selfTest = true;
    else if (a === '--workspace-files') opts.workspaceFiles = true;
    else if (a === '--root') {
      opts.root = argv[i + 1] ?? null;
      i += 1;
    } else if (a.startsWith('--root=')) opts.root = a.slice(7);
    else if (a === '--help' || a === '-h') {
      usage();
      return 0;
    } else if (a.startsWith('--')) {
      console.error(`check:docs: unknown option ${a}`);
      usage();
      return 2;
    } else opts.inputs.push(a);
  }
  console.log('check:docs — markdown links resolve against their own file');
  let failed = opts.selfTest ? !selfTest() : false;
  const root = workspaceRoot(opts.root);
  const inputs = [...opts.inputs];
  if (opts.workspaceFiles && root) {
    for (const p of [path.join(root, 'AGENTS.md'), path.join(root, 'references')]) {
      if (fs.existsSync(p)) inputs.push(p);
    }
  }
  if (inputs.length > 0) {
    console.log(`  workspace root: ${root ?? '(none — no root diagnostic, no workspace files)'}`);
    const rebase = rebaseFor(process.cwd());
    failed = !printResults(scan(inputs, root, rebase)) || failed;
  } else if (!opts.selfTest) {
    usage();
    return 2;
  }
  console.log(failed ? 'check:docs FAILED' : 'check:docs OK');
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
