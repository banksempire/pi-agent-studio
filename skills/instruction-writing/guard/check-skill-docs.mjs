import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LABEL_FRONTMATTER = 'frontmatter parses';
const LABEL_NAME = 'name matches the directory or file stem';
const LABEL_DESCRIPTION = 'description present';
const LABEL_ROLES = 'role files parse and name-match';
const LABEL_ABSOLUTE = 'references carry no absolute paths';
const LABEL_INDEXED = 'every reference/*.md is indexed by SKILL.md';
const LABEL_NOT_FOUND = 'not found';
const FIXTURE_DIR_NAME = 'check-skill-docs-fixtures';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(SCRIPT_DIR, 'fixtures');
const HEADER =
  'check:skill-docs — skill documents: frontmatter, names, descriptions, role files, absolute paths, indexed references';
const USAGE = 'usage: node check-skill-docs.mjs [--self-test] <path>…';
const URL_REGION = /[a-zA-Z][a-zA-Z0-9+.-]*:[/][/][^\s)]*/g;
const ROOTED_TOKEN = /\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*/g;
const TOKEN_BOUNDARY = /^[\s([{<"']/;
const FENCE = /^\s*(`{3,}|~{3,})/;
const CODE_SPAN = /(`+)[\s\S]*?\1/g;

function normalize(text) {
  return String(text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}

function unquote(value) {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function parseFrontmatter(text) {
  const src = normalize(text);
  const empty = { ok: false, reason: 'no frontmatter block', name: null, description: null };
  if (!src.startsWith('---')) return empty;
  const close = src.indexOf('\n---', 3);
  if (close === -1) return empty;
  const problems = [];
  let name = null;
  let description = null;
  for (const line of src.slice(4, close).split('\n')) {
    const kv = line.match(/^(name|description):( .*|$)/);
    if (!kv) continue;
    if (kv[1] === 'name') name = kv[2].trim();
    else description = kv[2].trim();
  }
  if (name === null) problems.push('no name line in frontmatter');
  if (description === null) problems.push('no description line in frontmatter');
  if (description !== null && description !== '') {
    const quoted =
      description.length >= 2 &&
      ((description.startsWith('"') && description.endsWith('"')) ||
        (description.startsWith("'") && description.endsWith("'")));
    if (description.startsWith('"') || description.startsWith("'")) {
      if (!quoted) problems.push('unterminated quote in the description');
    } else if (description.includes(': ') && !quoted) {
      problems.push('a description containing ": " must be quoted');
    } else if (/^[#>&*!%@`|]/.test(description)) {
      problems.push('a description must be a plain or quoted scalar, not a YAML indicator');
    }
  }
  return {
    ok: problems.length === 0,
    reason: problems.join('; '),
    name: name === null ? null : unquote(name),
    description: description === null ? null : unquote(description),
  };
}

function rootedPaths(text) {
  const src = normalize(text);
  const found = [];
  let fence = null;
  src.split('\n').forEach((rawLine, i) => {
    const marker = rawLine.match(FENCE);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      return;
    }
    if (marker) {
      fence = marker[1];
      return;
    }
    const line = rawLine
      .replace(CODE_SPAN, (m) => ' '.repeat(m.length))
      .replace(URL_REGION, (m) => ' '.repeat(m.length));
    for (const m of line.matchAll(ROOTED_TOKEN)) {
      if (m.index === 0 || TOKEN_BOUNDARY.test(line[m.index - 1])) {
        found.push({ line: i + 1, token: m[0] });
      }
    }
  });
  return found;
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function mdFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
    .map((e) => e.name)
    .sort()
    .map((name) => path.join(dir, name));
}

function stemOf(file) {
  return path.basename(file).replace(/\.md$/i, '');
}

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function pushAssertion(out, label, file, ok, detail) {
  out.push({ label, file, ok, detail: ok ? '' : detail });
}

function nameDetail(name, expected, what) {
  if (name === null) return 'no name in frontmatter';
  return `name "${name}" does not match the ${what} "${expected}"`;
}

function descriptionDetail(description) {
  if (description === null) return 'no description in frontmatter';
  return 'description is empty';
}

function findDetail(findings) {
  return findings.map((f) => `line ${f.line}: ${f.token}`).join('; ');
}

function pushFrontmatterChecks(out, file, fm, expectedName, what) {
  pushAssertion(out, LABEL_FRONTMATTER, file, fm.ok, fm.reason);
  pushAssertion(
    out,
    LABEL_NAME,
    file,
    fm.name !== null && fm.name === expectedName,
    nameDetail(fm.name, expectedName, what),
  );
  pushAssertion(
    out,
    LABEL_DESCRIPTION,
    file,
    fm.description !== null && fm.description !== '',
    descriptionDetail(fm.description),
  );
}

function pushAbsoluteCheck(out, file, text) {
  const findings = rootedPaths(text);
  pushAssertion(out, LABEL_ABSOLUTE, file, findings.length === 0, findDetail(findings));
}

function checkDoc(file, out) {
  let text;
  try {
    text = readText(file);
  } catch (err) {
    pushAssertion(out, LABEL_FRONTMATTER, file, false, errorMessage(err));
    return;
  }
  pushFrontmatterChecks(out, file, parseFrontmatter(text), stemOf(file), 'file stem');
  pushAbsoluteCheck(out, file, text);
}

function checkRole(role, out) {
  let rfm;
  try {
    rfm = parseFrontmatter(readText(role));
  } catch (err) {
    pushAssertion(out, LABEL_ROLES, role, false, errorMessage(err));
    return;
  }
  if (!rfm.ok) {
    pushAssertion(out, LABEL_ROLES, role, false, rfm.reason);
    return;
  }
  const stem = stemOf(role);
  pushAssertion(
    out,
    LABEL_ROLES,
    role,
    rfm.name !== null && rfm.name === stem,
    nameDetail(rfm.name, stem, 'file stem'),
  );
}

function checkReferences(dir, skillMdText, out) {
  const referenceDir = path.join(dir, 'reference');
  if (!fs.existsSync(referenceDir) || !fs.statSync(referenceDir).isDirectory()) return;
  for (const ref of mdFiles(referenceDir)) {
    let refText;
    try {
      refText = readText(ref);
    } catch (err) {
      pushAssertion(out, LABEL_ABSOLUTE, ref, false, errorMessage(err));
      continue;
    }
    pushAbsoluteCheck(out, ref, refText);
    const indexed = skillMdText.includes(path.basename(ref));
    pushAssertion(out, LABEL_INDEXED, ref, indexed, indexed ? '' : 'not named in SKILL.md');
  }
}

function checkSkill(dir, out) {
  const skillMd = path.join(dir, 'SKILL.md');
  let text;
  try {
    text = readText(skillMd);
  } catch (err) {
    pushAssertion(out, LABEL_FRONTMATTER, skillMd, false, errorMessage(err));
    return;
  }
  pushFrontmatterChecks(out, skillMd, parseFrontmatter(text), path.basename(dir), 'directory');
  const rolesDir = path.join(dir, 'roles');
  if (fs.existsSync(rolesDir) && fs.statSync(rolesDir).isDirectory()) {
    const roleFiles = mdFiles(rolesDir);
    if (roleFiles.length === 0) {
      pushAssertion(out, LABEL_ROLES, rolesDir, false, 'roles/ carries no role file');
    } else {
      for (const role of roleFiles) checkRole(role, out);
    }
  }
  checkReferences(dir, text, out);
}

function hasSkillMd(dir) {
  const skillMd = path.join(dir, 'SKILL.md');
  return fs.existsSync(skillMd) && fs.statSync(skillMd).isFile();
}

function scanInputs(inputs) {
  const out = [];
  const seen = new Set();
  const missing = new Set();
  const visit = (p) => {
    if (seen.has(p)) return;
    seen.add(p);
    if (hasSkillMd(p)) {
      checkSkill(p, out);
      return;
    }
    const entries = fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (entry.name === FIXTURE_DIR_NAME) continue;
      const entryPath = path.join(p, entry.name);
      if (entry.isDirectory() && hasSkillMd(entryPath)) checkSkill(entryPath, out);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) checkDoc(entryPath, out);
    }
  };
  for (const input of inputs) {
    const p = path.resolve(input);
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      missing.add(input);
      continue;
    }
    if (st.isDirectory()) visit(p);
    else if (st.isFile() && p.toLowerCase().endsWith('.md')) checkDoc(p, out);
  }
  for (const m of missing) {
    out.push({
      label: LABEL_NOT_FOUND,
      file: m,
      ok: false,
      detail: 'no such file or directory',
      virtual: true,
    });
  }
  return out;
}

function display(entry) {
  if (!path.isAbsolute(entry.file)) return entry.file;
  const rel = path.relative(process.cwd(), entry.file);
  return rel && !rel.startsWith('..') ? rel : entry.file;
}

function printResults(entries) {
  let failures = 0;
  const files = new Set();
  for (const e of entries) {
    if (!e.virtual) files.add(e.file);
    if (e.ok) console.log(`  ✓ ${e.label} — ${display(e)}`);
    else {
      failures += 1;
      console.log(`  ✗ FAIL ${e.label} — ${display(e)}: ${e.detail}`);
    }
  }
  console.log(`  ${files.size} files, ${entries.length} checks, ${failures} failures`);
  return failures === 0;
}

function describeFails(fails, expected) {
  const got = fails.map((f) => `"${f.label}"${f.detail ? ` (${f.detail})` : ''}`).join(', ') || 'no failures';
  return `expected ${expected}, got ${fails.length}: ${got}`;
}

function selfTestRun() {
  const entries = scanInputs([FIXTURES]);
  const groups = new Map();
  for (const e of entries) {
    if (!path.isAbsolute(e.file)) continue;
    const key = path.relative(FIXTURES, e.file).split(path.sep)[0];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const failsOf = (key) => (groups.get(key) ?? []).filter((e) => !e.ok);
  const cases = [];
  const good = failsOf('good-skill');
  cases.push(['good-skill — zero failures', good.length === 0, describeFails(good, 'zero failures')]);
  const bad = [
    ['bad-frontmatter', LABEL_FRONTMATTER],
    ['unquoted-description', LABEL_FRONTMATTER],
    ['comment-description', LABEL_FRONTMATTER],
    ['misnamed-skill', LABEL_NAME],
    ['no-description', LABEL_DESCRIPTION],
    ['misnamed-role', LABEL_ROLES],
    ['absolute-path', LABEL_ABSOLUTE],
    ['unindexed', LABEL_INDEXED],
  ];
  for (const [key, label] of bad) {
    const fails = failsOf(key);
    const pass = fails.length === 1 && fails[0].label === label;
    cases.push([`${key} — exactly one failure: ${label}`, pass, describeFails(fails, `one "${label}"`)]);
  }
  cases.push([
    'the self-test sees every fixture directory',
    groups.size === 9,
    `saw ${groups.size} fixture directories`,
  ]);
  let ok = true;
  for (const [name, passed, why] of cases) {
    console.log(`${passed ? '  ✓' : '  ✗ FAIL'} ${name}${passed ? '' : ` — ${why}`}`);
    ok = ok && passed;
  }
  return ok;
}

function usage() {
  console.log(USAGE);
}

function main(argv) {
  let selfTest = false;
  const inputs = [];
  for (const a of argv) {
    if (a === '--self-test') selfTest = true;
    else if (a.startsWith('-')) {
      console.error(`check:skill-docs: unknown option ${a}`);
      usage();
      return 2;
    } else inputs.push(a);
  }
  console.log(HEADER);
  let failed = false;
  if (selfTest) {
    const ok = selfTestRun();
    console.log(ok ? 'check:skill-docs self-test OK' : 'check:skill-docs self-test FAILED');
    failed = !ok || failed;
  }
  if (inputs.length > 0) {
    failed = !printResults(scanInputs(inputs)) || failed;
    console.log(failed ? 'check:skill-docs FAILED' : 'check:skill-docs OK');
  } else if (!selfTest) {
    usage();
    return 2;
  }
  return failed ? 1 : 0;
}

const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
