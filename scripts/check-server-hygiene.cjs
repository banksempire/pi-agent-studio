const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const ts = require('typescript');

const PRODUCT_ROOT = path.join(__dirname, '..');
const SERVER_DIR = path.join(PRODUCT_ROOT, 'src', 'pi-studio', 'server');
const SDK_BRIDGE_FILE = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'sdk-bridge.mjs');
const INDEX_FILE = path.join(SERVER_DIR, 'index.mjs');
const WRAPPER_FILE = path.join(SERVER_DIR, 'display-message.mjs');

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};

const parse = (file, text) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

const signatureOf = (node) => {
  if (!node) return '';
  if (ts.isBlock(node) && node.statements.length === 1) return signatureOf(node.statements[0]);
  if (ts.isIdentifier(node)) return `id:${node.text}`;
  if (
    node.kind === ts.SyntaxKind.StringLiteral ||
    node.kind === ts.SyntaxKind.NumericLiteral ||
    node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral
  ) {
    return `lit:${node.text}`;
  }
  const parts = [];
  ts.forEachChild(node, (child) => {
    parts.push(signatureOf(child));
  });
  return `${ts.SyntaxKind[node.kind]}(${parts.join('|')})`;
};

const functionSignature = (fn) => {
  const params = fn.parameters.map((p) => signatureOf(p)).join(',');
  if (!fn.body) return `${params}->`;
  if (ts.isBlock(fn.body)) return `${params}->${signatureOf(fn.body)}`;
  return `${params}->${signatureOf(ts.factory.createReturnStatement(fn.body))}`;
};

const startLine = (sourceFile, node) =>
  ts.getLineAndCharacterOfPosition(sourceFile, node.getStart(sourceFile)).line + 1;

const isExported = (statement) =>
  Boolean(statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));

const collectFunctions = (sourceFile) => {
  const out = [];
  const visit = (node, topLevel) => {
    if (ts.isFunctionDeclaration(node) && node.body) {
      out.push({
        name: node.name?.text ?? `<anonymous>@${startLine(sourceFile, node)}`,
        line: startLine(sourceFile, node),
        fn: node,
        exported: isExported(node),
        topLevel,
      });
    } else if (ts.isMethodDeclaration(node) && node.body) {
      const named =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) || ts.isNumericLiteral(node.name);
      out.push({
        name: named ? node.name.text : `<anonymous>@${startLine(sourceFile, node)}`,
        line: startLine(sourceFile, node),
        fn: node,
        exported: false,
        topLevel,
      });
    } else if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.body) {
      const decl = node.parent;
      const namedVar =
        ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer === node;
      out.push({
        name: namedVar ? decl.name.text : `<anonymous>@${startLine(sourceFile, node)}`,
        line: startLine(sourceFile, node),
        fn: node,
        exported: namedVar && isExported(decl.parent.parent),
        topLevel: namedVar && ts.isSourceFile(decl.parent.parent.parent),
      });
    }
    ts.forEachChild(node, (child) => visit(child, false));
  };
  ts.forEachChild(sourceFile, (statement) => visit(statement, true));
  return out;
};

const collectExportedFunctions = (sourceFile) => {
  const all = collectFunctions(sourceFile);
  const exports = all.filter((fn) => fn.exported);
  const local = new Map();
  for (const fn of all) {
    if (fn.topLevel && !local.has(fn.name)) local.set(fn.name, fn);
  }
  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement) || !statement.exportClause) continue;
    if (!ts.isNamedExports(statement.exportClause)) continue;
    for (const element of statement.exportClause.elements) {
      const exportedName = element.name.text;
      const found = local.get(element.propertyName?.text ?? element.name.text);
      if (found && !exports.some((e) => e.name === exportedName)) {
        exports.push({ name: exportedName, line: found.line, fn: found.fn, exported: true, topLevel: true });
      }
    }
  }
  return exports;
};

const detectCopies = (serverFns, sdkExports) => {
  const exportSignatures = sdkExports.map((e) => ({ name: e.name, signature: functionSignature(e.fn) }));
  const copies = [];
  for (const fn of serverFns) {
    const signature = functionSignature(fn.fn);
    for (const e of exportSignatures) {
      if (signature === e.signature) {
        copies.push({ file: fn.file, line: fn.line, name: fn.name, exportName: e.name });
      }
    }
  }
  return copies;
};

const H1_BASE = 'export function f(a) { if (a) return 1; return a + 1; }\n';
const H1_VARIANTS = [
  {
    label: 'H1: a verbatim copy under another name is flagged',
    source: 'export function g(a) { if (a) return 1; return a + 1; }\n',
    expectCopy: true,
    expectFns: 1,
    expectName: 'g',
  },
  {
    label: 'H1: a copy with the braceless if body braced is flagged',
    source: 'export function h(a) { if (a) { return 1; } return a + 1; }\n',
    expectCopy: true,
    expectFns: 1,
    expectName: 'h',
  },
  {
    label: 'H1: a whitespace-reformatted copy is flagged',
    source:
      'export function\n    k(\n      a\n    ) {\n      if (a)\n        return 1;\n      return a + 1;\n    }\n',
    expectCopy: true,
    expectFns: 1,
    expectName: 'k',
  },
  {
    label: 'H1: a copy with one identifier changed is not flagged',
    source: 'export function m(b) { if (b) return 1; return b + 1; }\n',
    expectCopy: false,
    expectFns: 1,
  },
  {
    label: 'H1: an unrelated function is not flagged',
    source: 'export function z(q) { return q * 2; }\n',
    expectCopy: false,
    expectFns: 1,
  },
  {
    label: 'H1: a verbatim copy nested inside another function is flagged',
    source: 'function outer() { function g(a) { if (a) return 1; return a + 1; } return g; }\n',
    expectCopy: true,
    expectFns: 2,
    expectName: 'g',
  },
  {
    label: 'H1: a verbatim copy as an object-literal method is flagged',
    source: 'const o = { m(a) { if (a) return 1; return a + 1; } };\n',
    expectCopy: true,
    expectFns: 1,
    expectName: 'm',
  },
];

const fmtCopy = (c) => `${path.relative(PRODUCT_ROOT, c.file)}:${c.line} ${c.name} ≡ ${c.exportName}`;

async function main() {
  const { memoizedToDisplayMessage } = await import(pathToFileURL(WRAPPER_FILE).href);
  const { toDisplayMessage } = await import(pathToFileURL(SDK_BRIDGE_FILE).href);

  console.log('the memoized display wrapper');
  const assistantMessage = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Hello world' },
      { type: 'thinking', thinking: 'step one' },
      { type: 'toolCall', id: 'tc-1', name: 'read_file', arguments: { path: '/tmp/example.txt' } },
    ],
    timestamp: 1700000000000,
    model: 'test-model',
    provider: 'test-provider',
    stopReason: 'stop',
    errorMessage: null,
  };
  const first = memoizedToDisplayMessage(assistantMessage);
  const second = memoizedToDisplayMessage(assistantMessage);
  report(
    'D1: two calls on one message return the same object with sdk-bridge shape and values',
    first === second && JSON.stringify(first) === JSON.stringify(toDisplayMessage(assistantMessage)),
    JSON.stringify(first),
  );

  let mutated = null;
  let mutateThrew = null;
  try {
    first.id = 'entry-42';
    first.thinkingLevel = 'high';
    mutated = memoizedToDisplayMessage(assistantMessage);
  } catch (e) {
    mutateThrew = e;
  }
  report(
    'D2: the deriveSession mutation contract — the next call returns the object carrying the mutation',
    !mutateThrew && mutated === first && mutated.id === 'entry-42' && mutated.thinkingLevel === 'high',
    mutateThrew
      ? String(mutateThrew)
      : JSON.stringify({ same: mutated === first, id: mutated?.id, thinkingLevel: mutated?.thinkingLevel }),
  );

  const messageA = { role: 'user', content: 'Same text', timestamp: 1700000000001 };
  const messageB = { role: 'user', content: 'Same text', timestamp: 1700000000001 };
  const fromA = memoizedToDisplayMessage(messageA);
  const fromB = memoizedToDisplayMessage(messageB);
  report(
    'D3: structurally equal but distinct messages convert to distinct objects',
    fromA !== fromB && JSON.stringify(fromA) === JSON.stringify(fromB),
    JSON.stringify({ distinct: fromA !== fromB }),
  );

  const emptySystem = { role: 'system', content: '', timestamp: 1700000000002 };
  let nullOne = null;
  let nullTwo = null;
  let threw = null;
  try {
    nullOne = memoizedToDisplayMessage(emptySystem);
    nullTwo = memoizedToDisplayMessage(emptySystem);
  } catch (e) {
    threw = e;
  }
  report(
    'D4: a textless system message maps to null on every call without throwing',
    !threw && nullOne === null && nullTwo === null,
    threw ? String(threw) : JSON.stringify({ calls: [nullOne, nullTwo] }),
  );

  const indexSource = fs.readFileSync(INDEX_FILE, 'utf8');
  const weakMapFiles = fs
    .readdirSync(SERVER_DIR)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .filter((name) =>
      /displayMessageMemo\s*=\s*new\s+WeakMap\s*\(/.test(
        fs.readFileSync(path.join(SERVER_DIR, name), 'utf8'),
      ),
    );
  report(
    'D5: the entrypoint renders through the wrapper, declares no fork, and display-message.mjs is the only displayMessageMemo WeakMap',
    /import \{ memoizedToDisplayMessage \} from '\.\/display-message\.mjs';/.test(indexSource) &&
      !indexSource.includes('function toDisplayMessage(') &&
      !indexSource.includes('displayMessageMemo') &&
      weakMapFiles.length === 1 &&
      weakMapFiles[0] === 'display-message.mjs',
    JSON.stringify({ weakMapFiles }),
  );

  console.log('no verbatim or brace-only copies of sdk-bridge exports');
  const baseExports = collectExportedFunctions(parse('h1-base.mjs', H1_BASE));
  for (const variant of H1_VARIANTS) {
    const sourceFile = parse('h1-variant.mjs', variant.source);
    const fns = collectFunctions(sourceFile).map((fn) => ({
      ...fn,
      file: 'h1-variant.mjs',
    }));
    const copies = detectCopies(fns, baseExports);
    const ok = variant.expectCopy
      ? copies.length === 1 &&
        fns.length === variant.expectFns &&
        copies[0].name === variant.expectName &&
        copies[0].exportName === 'f'
      : copies.length === 0 && fns.length === variant.expectFns;
    report(
      variant.label,
      ok,
      JSON.stringify({ fns: fns.length, copies: copies.map((c) => `${c.name} ≡ ${c.exportName}`) }),
    );
  }

  const h1ListSource = parse(
    'h1-export-list.mjs',
    'const g = (a) => { if (a) return 1; return a + 1; }\nexport { g };\n',
  );
  const h1ListExports = collectExportedFunctions(h1ListSource).map((e) => e.name);
  const h1DirectSource = parse(
    'h1-direct-export.mjs',
    'export const g = (a) => { if (a) return 1; return a + 1; }\n',
  );
  const h1DirectExports = collectExportedFunctions(h1DirectSource).map((e) => e.name);
  const h1ConstFns = collectFunctions(
    parse('h1-const-copy.mjs', 'function h(a) { if (a) return 1; return a + 1; }\n'),
  ).map((fn) => ({ ...fn, file: 'h1-const-copy.mjs' }));
  const h1ConstCopies = detectCopies(h1ConstFns, collectExportedFunctions(h1ListSource));
  report(
    'H1: a top-level function-valued const re-exported through an export list is collected and a copy of it is flagged',
    h1ListExports.length === 1 &&
      h1ListExports[0] === 'g' &&
      h1DirectExports.length === 1 &&
      h1DirectExports[0] === 'g' &&
      h1ConstCopies.length === 1 &&
      h1ConstCopies[0].name === 'h' &&
      h1ConstCopies[0].exportName === 'g',
    JSON.stringify({
      listExports: h1ListExports,
      directExports: h1DirectExports,
      copies: h1ConstCopies.map((c) => `${c.name} ≡ ${c.exportName}`),
    }),
  );

  const serverFns = [];
  const serverFiles = fs
    .readdirSync(SERVER_DIR)
    .filter((name) => name.endsWith('.mjs'))
    .sort();
  for (const name of serverFiles) {
    const file = path.join(SERVER_DIR, name);
    const sourceFile = parse(file, fs.readFileSync(file, 'utf8'));
    for (const fn of collectFunctions(sourceFile)) serverFns.push({ ...fn, file });
  }
  const sdkExports = collectExportedFunctions(
    parse(SDK_BRIDGE_FILE, fs.readFileSync(SDK_BRIDGE_FILE, 'utf8')),
  );
  const copies = detectCopies(serverFns, sdkExports);
  const counts = `server functions: ${serverFns.length}, sdk-bridge exports: ${sdkExports.length}, copies: ${copies.length}`;
  report(
    'H2: no function under src/pi-studio/server/ is a verbatim or brace-only copy of a sdk-bridge export',
    copies.length === 0,
    copies.length ? `${counts} — ${copies.map(fmtCopy).join('; ')}` : counts,
  );

  console.log(failed ? 'check:server-hygiene FAILED' : 'check:server-hygiene OK');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
