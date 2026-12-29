import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LABEL_FRONTMATTER = 'frontmatter parses';
const LABEL_NAME = 'name matches the directory or file stem';
const LABEL_DESCRIPTION = 'description present';
const labelDescriptionCap = (cap) => `description within ${cap} characters`;
const LABEL_ROLES = 'role files parse and name-match';
const LABEL_ABSOLUTE = 'references carry no absolute paths';
const LABEL_INDEXED = 'every reference/*.md is indexed by SKILL.md';
const LABEL_ROLES_JSON = 'a skill ships no roles.json';
const LABEL_CROSS_ROLES = "names no other skill's roles";
const LABEL_FORBIDDEN = 'carries no forbidden term';
const LABEL_NOT_FOUND = 'not found';
const DEFAULT_DESCRIPTION_CAP = 600;
const FIXTURE_DIR_NAME = 'fixtures';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(SCRIPT_DIR, 'fixtures');
const FORBID_FILE = path.join(FIXTURES, 'forbid.json');
const HEADER =
  'check:skill-docs — skill documents: frontmatter, names, descriptions, the description cap, role files, absolute paths, indexed references, roles.json, cross-skill roles, forbidden terms';
const USAGE =
  'usage: node check-skill-docs.mjs [--self-test] [--max-description <characters>] [--forbid-file <json>] <path>…';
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

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function loadForbidData(file) {
  let raw;
  try {
    raw = readText(file);
  } catch (err) {
    throw new Error(`the forbid file is unreadable: ${errorMessage(err)}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`the forbid file is malformed JSON: ${errorMessage(err)}`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('the forbid file is malformed: the top level must be an object');
  }
  if (!Array.isArray(data.terms) || data.terms.some((term) => typeof term !== 'string')) {
    throw new Error('the forbid file is malformed: "terms" must be an array of strings');
  }
  const exceptions = data.exceptions === undefined ? {} : data.exceptions;
  if (exceptions === null || typeof exceptions !== 'object' || Array.isArray(exceptions)) {
    throw new Error('the forbid file is malformed: "exceptions" must be an object');
  }
  for (const [name, terms] of Object.entries(exceptions)) {
    if (!Array.isArray(terms) || terms.some((term) => typeof term !== 'string')) {
      throw new Error(
        `the forbid file is malformed: the exceptions for "${name}" must be an array of strings`,
      );
    }
  }
  for (const term of data.terms) {
    try {
      new RegExp(term);
    } catch (err) {
      throw new Error(
        `the forbid file is malformed: the term "${term}" is not a valid regular expression: ${errorMessage(err)}`,
      );
    }
  }
  return { terms: data.terms, exceptions };
}

function forbiddenTerms(text, name, data) {
  const exceptions = data !== null && typeof data === 'object' ? data.exceptions : undefined;
  const listed = exceptions !== null && typeof exceptions === 'object' ? exceptions[name] : undefined;
  const excepted = new Set(Array.isArray(listed) ? listed : []);
  const terms = data !== null && typeof data === 'object' && Array.isArray(data.terms) ? data.terms : [];
  const hits = [];
  for (const term of terms) {
    if (excepted.has(term)) continue;
    if (new RegExp(term).test(text)) hits.push(term);
  }
  return hits;
}

function pushForbiddenCheck(out, file, text, name, data) {
  for (const term of forbiddenTerms(text, name, data ?? null)) {
    pushAssertion(out, LABEL_FORBIDDEN, file, false, `term "${term}"`);
  }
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

function pushFrontmatterChecks(out, file, fm, expectedName, what, caps) {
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
  if (fm.description !== null && fm.description !== '') {
    const length = fm.description.length;
    pushAssertion(
      out,
      labelDescriptionCap(caps.description),
      file,
      length <= caps.description,
      `${length} characters (cap ${caps.description})`,
    );
  }
}

function pushAbsoluteCheck(out, file, text) {
  const findings = rootedPaths(text);
  pushAssertion(out, LABEL_ABSOLUTE, file, findings.length === 0, findDetail(findings));
}

function checkDoc(file, out, forbidData, caps) {
  let text;
  try {
    text = readText(file);
  } catch (err) {
    pushAssertion(out, LABEL_FRONTMATTER, file, false, errorMessage(err));
    return;
  }
  pushFrontmatterChecks(out, file, parseFrontmatter(text), stemOf(file), 'file stem', caps);
  pushAbsoluteCheck(out, file, text);
  pushForbiddenCheck(out, file, text, stemOf(file), forbidData);
}

function checkRole(role, out, skillName, forbidData) {
  let text;
  try {
    text = readText(role);
  } catch (err) {
    pushAssertion(out, LABEL_ROLES, role, false, errorMessage(err));
    return;
  }
  pushForbiddenCheck(out, role, text, skillName, forbidData);
  const rfm = parseFrontmatter(text);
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

function checkReferences(dir, skillMdText, out, skillName, forbidData) {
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
    pushForbiddenCheck(out, ref, refText, skillName, forbidData);
    const indexed = skillMdText.includes(path.basename(ref));
    pushAssertion(out, LABEL_INDEXED, ref, indexed, indexed ? '' : 'not named in SKILL.md');
  }
}

function checkSkill(dir, out, forbidData, caps) {
  const skillMd = path.join(dir, 'SKILL.md');
  let text;
  try {
    text = readText(skillMd);
  } catch (err) {
    pushAssertion(out, LABEL_FRONTMATTER, skillMd, false, errorMessage(err));
    return;
  }
  const fm = parseFrontmatter(text);
  const skillName = fm.name ?? path.basename(dir);
  pushFrontmatterChecks(out, skillMd, fm, path.basename(dir), 'directory', caps);
  pushForbiddenCheck(out, skillMd, text, skillName, forbidData);
  const rolesDir = path.join(dir, 'roles');
  if (fs.existsSync(rolesDir) && fs.statSync(rolesDir).isDirectory()) {
    const roleFiles = mdFiles(rolesDir);
    if (roleFiles.length === 0) {
      pushAssertion(out, LABEL_ROLES, rolesDir, false, 'roles/ carries no role file');
    } else {
      for (const role of roleFiles) checkRole(role, out, skillName, forbidData);
    }
  }
  checkReferences(dir, text, out, skillName, forbidData);
  checkRolesJson(dir, out);
}

function checkRolesJson(dir, out) {
  const rolesJson = path.join(dir, 'roles.json');
  if (fs.existsSync(rolesJson) && fs.statSync(rolesJson).isFile()) {
    pushAssertion(out, LABEL_ROLES_JSON, rolesJson, false, 'roles.json at the skill root');
  }
}

function hasSkillMd(dir) {
  const skillMd = path.join(dir, 'SKILL.md');
  return fs.existsSync(skillMd) && fs.statSync(skillMd).isFile();
}

function skillTextFiles(dir) {
  const files = [path.join(dir, 'SKILL.md')];
  for (const leaf of ['roles', 'reference']) {
    const subDir = path.join(dir, leaf);
    if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) files.push(...mdFiles(subDir));
  }
  return files;
}

function roleOwnersOf(skills) {
  const owners = new Map();
  for (const dir of skills) {
    const rolesDir = path.join(dir, 'roles');
    if (!fs.existsSync(rolesDir) || !fs.statSync(rolesDir).isDirectory()) continue;
    for (const role of mdFiles(rolesDir)) {
      let rfm;
      try {
        rfm = parseFrontmatter(readText(role));
      } catch {
        continue;
      }
      if (rfm.name !== null && !owners.has(rfm.name)) owners.set(rfm.name, path.basename(dir));
    }
  }
  return owners;
}

function checkCrossSkillRoles(skills, out) {
  const owners = roleOwnersOf(skills);
  for (const dir of skills) {
    const own = path.basename(dir);
    for (const [role, owner] of owners) {
      if (owner === own) continue;
      const re = new RegExp(`\\b${escapeRegExp(role)}\\b`);
      for (const file of skillTextFiles(dir)) {
        let text;
        try {
          text = readText(file);
        } catch {
          continue;
        }
        if (re.test(text)) {
          pushAssertion(out, LABEL_CROSS_ROLES, file, false, `role "${role}" owned by "${owner}"`);
        }
      }
    }
  }
}

function scanInputs(inputs, forbidData, caps) {
  const out = [];
  const seen = new Set();
  const missing = new Set();
  const visit = (p) => {
    if (seen.has(p)) return;
    seen.add(p);
    if (hasSkillMd(p)) {
      checkSkill(p, out, forbidData, caps);
      return;
    }
    const entries = fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    const skills = [];
    for (const entry of entries) {
      if (entry.name === FIXTURE_DIR_NAME) continue;
      const entryPath = path.join(p, entry.name);
      if (entry.isDirectory() && hasSkillMd(entryPath)) {
        checkSkill(entryPath, out, forbidData, caps);
        skills.push(entryPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        checkDoc(entryPath, out, forbidData, caps);
      }
    }
    checkCrossSkillRoles(skills, out);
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
    else if (st.isFile() && p.toLowerCase().endsWith('.md')) checkDoc(p, out, forbidData, caps);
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

function selfTestRun(caps) {
  let forbidData = null;
  let forbidWhy = null;
  try {
    forbidData = loadForbidData(FORBID_FILE);
  } catch (err) {
    forbidWhy = errorMessage(err);
  }
  const entries = scanInputs(
    [FIXTURES, path.join(FIXTURES, 'cross-skill'), path.join(FIXTURES, 'cross-skill-ref')],
    forbidData,
    caps,
  );
  const groups = new Map();
  for (const e of entries) {
    if (!path.isAbsolute(e.file)) continue;
    const key = path.relative(FIXTURES, e.file).split(path.sep)[0];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const failsOf = (key) => (groups.get(key) ?? []).filter((e) => !e.ok);
  const subOf = (e) => path.relative(FIXTURES, e.file).split(path.sep)[1];
  const failsIn = (key, sub) => failsOf(key).filter((e) => subOf(e) === sub);
  const cases = [];
  const good = failsOf('good-skill');
  cases.push(['good-skill — zero failures', good.length === 0, describeFails(good, 'zero failures')]);
  const bad = [
    ['bad-frontmatter', LABEL_FRONTMATTER],
    ['unquoted-description', LABEL_FRONTMATTER],
    ['comment-description', LABEL_FRONTMATTER],
    ['misnamed-skill', LABEL_NAME],
    ['no-description', LABEL_DESCRIPTION],
    ['long-description', labelDescriptionCap(caps.description)],
    ['misnamed-role', LABEL_ROLES],
    ['absolute-path', LABEL_ABSOLUTE],
    ['unindexed', LABEL_INDEXED],
  ];
  for (const [key, label] of bad) {
    const fails = failsOf(key);
    const pass = fails.length === 1 && fails[0].label === label;
    cases.push([`${key} — exactly one failure: ${label}`, pass, describeFails(fails, `one "${label}"`)]);
  }
  const rolesJson = failsOf('roles-json');
  cases.push([
    `roles-json — exactly one failure: ${LABEL_ROLES_JSON}`,
    rolesJson.length === 1 && rolesJson[0].label === LABEL_ROLES_JSON,
    describeFails(rolesJson, `one "${LABEL_ROLES_JSON}"`),
  ]);
  const crossFails = failsOf('cross-skill');
  const crossBeta = failsIn('cross-skill', 'beta');
  const crossRef = failsOf('cross-skill-ref');
  cases.push([
    `cross-skill-ref — exactly one failure on beta's reference: ${LABEL_CROSS_ROLES}`,
    crossRef.length === 1 &&
      crossRef[0].label === LABEL_CROSS_ROLES &&
      crossRef[0].file.endsWith(path.join('beta', 'reference', 'delegate.md')),
    describeFails(crossRef, `one "${LABEL_CROSS_ROLES}" on beta's reference`),
  ]);
  cases.push([
    `cross-skill — exactly one failure on beta: ${LABEL_CROSS_ROLES}`,
    crossFails.length === 1 &&
      crossBeta.length === 1 &&
      crossFails[0] === crossBeta[0] &&
      crossFails[0].label === LABEL_CROSS_ROLES,
    describeFails(crossFails, `one "${LABEL_CROSS_ROLES}" on beta`),
  ]);
  for (const sub of ['alpha', 'gamma', 'delta']) {
    const fails = failsIn('cross-skill', sub);
    cases.push([
      `cross-skill: ${sub} — zero failures`,
      fails.length === 0,
      describeFails(fails, 'zero failures'),
    ]);
  }
  const forbidden = failsOf('forbidden');
  const forbiddenRef = failsOf('forbidden-ref');
  cases.push([
    `forbidden-ref — exactly one failure in the reference: ${LABEL_FORBIDDEN}`,
    forbiddenRef.length === 1 &&
      forbiddenRef[0].label === LABEL_FORBIDDEN &&
      forbiddenRef[0].file.endsWith(path.join('reference', 'notes.md')),
    describeFails(forbiddenRef, `one "${LABEL_FORBIDDEN}" in the reference`),
  ]);
  cases.push([
    `forbidden — exactly one failure: ${LABEL_FORBIDDEN}`,
    forbidWhy === null && forbidden.length === 1 && forbidden[0].label === LABEL_FORBIDDEN,
    forbidWhy ?? describeFails(forbidden, `one "${LABEL_FORBIDDEN}"`),
  ]);
  const excepted = failsOf('excepted');
  cases.push(['excepted — zero failures', excepted.length === 0, describeFails(excepted, 'zero failures')]);
  cases.push([
    'the self-test sees every fixture directory',
    groups.size === 16,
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
  let forbidFile = null;
  const caps = { description: DEFAULT_DESCRIPTION_CAP };
  const inputs = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') selfTest = true;
    else if (a === '--max-description') {
      const value = Number(argv[i + 1]);
      if (!Number.isInteger(value) || value <= 0) {
        console.error('check:skill-docs: --max-description needs a positive integer');
        usage();
        return 2;
      }
      caps.description = value;
      i += 1;
    } else if (a === '--forbid-file') {
      const value = argv[i + 1];
      if (value === undefined) {
        console.error('check:skill-docs: --forbid-file needs a path');
        usage();
        return 2;
      }
      forbidFile = value;
      i += 1;
    } else if (a.startsWith('-')) {
      console.error(`check:skill-docs: unknown option ${a}`);
      usage();
      return 2;
    } else inputs.push(a);
  }
  let forbidData = null;
  if (forbidFile !== null) {
    try {
      forbidData = loadForbidData(forbidFile);
    } catch (err) {
      console.error(`check:skill-docs: ${errorMessage(err)}`);
      return 2;
    }
  }
  console.log(HEADER);
  let failed = false;
  if (selfTest) {
    const ok = selfTestRun(caps);
    console.log(ok ? 'check:skill-docs self-test OK' : 'check:skill-docs self-test FAILED');
    failed = !ok || failed;
  }
  if (inputs.length > 0) {
    failed = !printResults(scanInputs(inputs, forbidData, caps)) || failed;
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

export { forbiddenTerms };
