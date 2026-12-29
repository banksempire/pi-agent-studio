import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LABEL_JSON = 'input parses as JSON';
const LABEL_SHAPE = 'tool definition parses (name and description are strings)';
const LABEL_PREFIX = 'promptSnippet carries no name prefix';
const LABEL_PARAMS = 'every parameter carries a description';
const LABEL_REPEAT = 'no promptGuidelines sentence repeats the description';
const labelDescription = (cap) => `description present and under ${cap} bytes`;
const labelSnippet = (cap) => `promptSnippet present and under ${cap} bytes`;
const labelGuideline = (cap) => `each promptGuideline under ${cap} bytes`;
const labelSchema = (cap) => `parameters schema under ${cap} bytes`;
const DEFAULT_CAPS = { description: 800, snippet: 120, guideline: 300, schema: 1200 };
const MIN_SENTENCE = 40;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(SCRIPT_DIR, 'fixtures', 'tools');
const HEADER =
  'check:tool-descriptions — tool definitions: description and snippet under their caps, the parameters schema under its budget, no name prefix, every parameter described, no sentence repeated in the guidelines, guidelines short';
const USAGE =
  'usage: node check-tool-descriptions.mjs [--self-test] [--max-description <bytes>] [--max-snippet <bytes>] [--max-guideline <bytes>] [--max-schema <bytes>] (<file.json> | -)…';
const NAME = 'check:tool-descriptions';

function bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

function sentences(text) {
  return String(text)
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= MIN_SENTENCE);
}

function push(out, label, file, tool, ok, detail) {
  out.push({ label, file, tool, ok, detail });
}

function checkTool(def, file, caps, out) {
  const name = typeof def?.name === 'string' ? def.name : '';
  const tool = name || '(unnamed tool)';
  const shapeOk = name.length > 0 && typeof def.description === 'string';
  push(out, LABEL_SHAPE, file, tool, shapeOk, shapeOk ? '' : 'name and description must be strings');
  if (!shapeOk) return;
  const descBytes = bytes(def.description.trim());
  push(
    out,
    labelDescription(caps.description),
    file,
    tool,
    descBytes > 0 && descBytes <= caps.description,
    `${descBytes} bytes (cap ${caps.description})`,
  );
  const snippet = typeof def.promptSnippet === 'string' ? def.promptSnippet.trim() : '';
  const snippetBytes = bytes(snippet);
  push(
    out,
    labelSnippet(caps.snippet),
    file,
    tool,
    snippetBytes > 0 && snippetBytes <= caps.snippet,
    snippetBytes === 0
      ? 'promptSnippet missing - the tool is not listed in the prompt'
      : `${snippetBytes} bytes (cap ${caps.snippet})`,
  );
  push(
    out,
    LABEL_PREFIX,
    file,
    tool,
    !snippet.startsWith(`${name}:`),
    snippet.startsWith(`${name}:`) ? `${NAME}: the tool list already prefixes the name` : '',
  );
  const properties = def.parameters?.properties ?? {};
  const bare = Object.entries(properties)
    .filter(([, schema]) => typeof schema?.description !== 'string' || schema.description.trim() === '')
    .map(([key]) => key);
  push(
    out,
    LABEL_PARAMS,
    file,
    tool,
    bare.length === 0,
    bare.length === 0 ? '' : `no description: ${bare.join(', ')}`,
  );
  const schemaBytes = bytes(JSON.stringify(def.parameters ?? {}));
  push(
    out,
    labelSchema(caps.schema),
    file,
    tool,
    schemaBytes <= caps.schema,
    `${schemaBytes} bytes (cap ${caps.schema})`,
  );
  const guidelines = Array.isArray(def.promptGuidelines) ? def.promptGuidelines : [];
  const repeated = sentences(def.description).find((sentence) =>
    guidelines.some((g) => typeof g === 'string' && g.includes(sentence)),
  );
  push(
    out,
    LABEL_REPEAT,
    file,
    tool,
    repeated === undefined,
    repeated === undefined ? '' : `a guideline repeats: ${repeated.slice(0, 60)}…`,
  );
  const longest = guidelines.reduce((max, g) => (typeof g === 'string' ? Math.max(max, bytes(g)) : max), 0);
  push(
    out,
    labelGuideline(caps.guideline),
    file,
    tool,
    guidelines.every((g) => typeof g === 'string' && bytes(g) <= caps.guideline),
    guidelines.length === 0
      ? 'none'
      : `${guidelines.length} guideline(s), longest ${longest} bytes (cap ${caps.guideline})`,
  );
}

function loadDefinitions(file) {
  const text = file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function scanInputs(inputs, caps) {
  const out = [];
  for (const file of inputs) {
    let defs;
    try {
      defs = loadDefinitions(file);
    } catch (err) {
      push(out, LABEL_JSON, file, '', false, err instanceof Error ? err.message : String(err));
      continue;
    }
    for (const def of defs) checkTool(def, file, caps, out);
  }
  return out;
}

function display(file) {
  if (!path.isAbsolute(file)) return file;
  const rel = path.relative(process.cwd(), file);
  return rel && !rel.startsWith('..') ? rel : file;
}

function printResults(entries) {
  let failures = 0;
  for (const e of entries) {
    if (e.ok) console.log(`  ✓ ${e.label} — ${display(e.file)} → ${e.tool}`);
    else {
      failures += 1;
      console.log(`  ✗ FAIL ${e.label} — ${display(e.file)} → ${e.tool}: ${e.detail}`);
    }
  }
  console.log(`  ${entries.length} checks, ${failures} failures`);
  return failures === 0;
}

function describeFails(fails, expected) {
  const got = fails.map((f) => `"${f.label}"${f.detail ? ` (${f.detail})` : ''}`).join(', ') || 'no failures';
  return `expected ${expected}, got ${fails.length}: ${got}`;
}

function selfTestRun(caps) {
  const files = fs.readdirSync(FIXTURES).sort();
  const entries = scanInputs(
    files.map((f) => path.join(FIXTURES, f)),
    caps,
  );
  const failsOf = (file) => entries.filter((e) => path.basename(e.file) === file && !e.ok);
  const cases = [];
  const good = failsOf('good.json');
  cases.push(['good.json — zero failures', good.length === 0, describeFails(good, 'zero failures')]);
  const bad = [
    ['long-description.json', labelDescription(caps.description)],
    ['no-snippet.json', labelSnippet(caps.snippet)],
    ['prefixed-snippet.json', LABEL_PREFIX],
    ['undescribed-param.json', LABEL_PARAMS],
    ['over-schema.json', labelSchema(caps.schema)],
    ['repeated-guideline.json', LABEL_REPEAT],
    ['long-guideline.json', labelGuideline(caps.guideline)],
    ['malformed.txt', LABEL_JSON],
  ];
  for (const [file, label] of bad) {
    const fails = failsOf(file);
    const pass = fails.length === 1 && fails[0].label === label;
    cases.push([`${file} — exactly one failure: ${label}`, pass, describeFails(fails, `one "${label}"`)]);
  }
  const array = failsOf('array.json');
  cases.push([
    'array.json — exactly one failure, on the second tool only',
    array.length === 1 && array[0].label === LABEL_PREFIX && array[0].tool === 'env',
    describeFails(array, `one "${LABEL_PREFIX}" on env`),
  ]);
  cases.push([
    'the self-test sees every fixture file',
    files.length === 10,
    `saw ${files.length} fixture files`,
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
  const caps = { ...DEFAULT_CAPS };
  const inputs = [];
  const capOption = {
    '--max-description': 'description',
    '--max-snippet': 'snippet',
    '--max-guideline': 'guideline',
    '--max-schema': 'schema',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') selfTest = true;
    else if (capOption[a]) {
      const value = Number(argv[i + 1]);
      if (!Number.isInteger(value) || value <= 0) {
        console.error(`${NAME}: ${a} needs a positive integer`);
        usage();
        return 2;
      }
      caps[capOption[a]] = value;
      i += 1;
    } else if (a.startsWith('-') && a !== '-') {
      console.error(`${NAME}: unknown option ${a}`);
      usage();
      return 2;
    } else inputs.push(a);
  }
  console.log(HEADER);
  let failed = false;
  if (selfTest) {
    const ok = selfTestRun(caps);
    console.log(ok ? `${NAME} self-test OK` : `${NAME} self-test FAILED`);
    failed = !ok || failed;
  }
  if (inputs.length > 0) {
    failed = !printResults(scanInputs(inputs, caps)) || failed;
    console.log(failed ? `${NAME} FAILED` : `${NAME} OK`);
  } else if (!selfTest) {
    usage();
    return 2;
  }
  return failed ? 1 : 0;
}

const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) process.exit(main(process.argv.slice(2)));

export { checkTool, sentences };
