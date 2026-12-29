const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PRODUCT_ROOT = path.resolve(__dirname, '..');
const GUARD = path.join(PRODUCT_ROOT, 'skills', 'instruction-writing', 'guard', 'check-caps.mjs');
const WORKSPACE = path.dirname(PRODUCT_ROOT);
const NAMED_MANUALS = ['pi-agent-studio', 'StudioFramework', 'quant-studio'].map((name) =>
  path.join(name, 'AGENTS.md'),
);

let failures = 0;
function report(name, ok, detail) {
  if (!ok) failures += 1;
  console.log(
    `  ${ok ? '✓' : '✗ FAIL'} ${name}${ok ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`,
  );
}

function runGuard(args) {
  const r = spawnSync(process.execPath, [GUARD, ...args], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function summaryLine(out) {
  return (out.match(/^\s*(\d+ files \([^)]*\), \d+ failures)$/m) ?? [])[1] ?? '';
}

function fixtureWorkspace(root) {
  const ws = path.join(root, 'ws');
  const repo = path.join(ws, 'demo');
  fs.mkdirSync(path.join(repo, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'));
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), `${'g'.repeat(8100)}\n`);
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), `# Demo\n\n${'m'.repeat(4000)}\n`);
  fs.writeFileSync(
    path.join(repo, 'roles', 'ruler.md'),
    `---\nname: ruler\ndescription: "over"\n---\n\n${'a'.repeat(5100)}\n`,
  );
  return ws;
}

console.log('check:caps — char caps over the shipped instruction layer');
const shipped = runGuard(['--workspace', WORKSPACE]);
const shippedSummary = summaryLine(shipped.out);
report(
  'the shipped workspace passes the caps guard',
  shipped.code === 0 && /check:caps OK/.test(shipped.out),
  shipped.out.trim().split('\n').slice(-2).join(' | '),
);
report(
  'every repository manual is in scope — the product and both siblings',
  NAMED_MANUALS.every((rel) =>
    new RegExp(
      `(✓|✗ FAIL) the repository manual within its cap — ${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
    ).test(shipped.out),
  ),
  shippedSummary,
);
report(
  'the shipped role bodies are in scope (six or more)',
  /, ([6-9]|[1-9]\d+) roles\)/.test(shippedSummary),
  shippedSummary,
);
report(
  'the workspace guide is in scope when present (the branch mirror or the live root)',
  !fs.existsSync(path.join(WORKSPACE, 'AGENTS.md')) ||
    /✓ the workspace guide within its cap|✗ FAIL the workspace guide within its cap/.test(shipped.out),
  shippedSummary,
);

console.log('red/green probe');
const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'check-caps-probe-'));
try {
  const ws = fixtureWorkspace(probeRoot);
  const red = runGuard(['--workspace', ws]);
  report(
    'an over-cap guide, manual and role each fail the guard naming its rule and size',
    red.code === 1 &&
      /✗ FAIL the workspace guide within its cap .*\d{4} bytes \(cap 8000\)/.test(red.out) &&
      /✗ FAIL the repository manual within its cap .*\d{4} bytes \(cap 4000\)/.test(red.out) &&
      /✗ FAIL the role body within its cap .*\d{4} characters \(cap 5000\)/.test(red.out),
    red.out.trim().split('\n').slice(-2).join(' | '),
  );
  const green = runGuard([
    '--workspace',
    ws,
    '--max-guide',
    '8200',
    '--max-manual',
    '4200',
    '--max-role',
    '5200',
  ]);
  report(
    'the same fixture passes when every cap is raised past it',
    green.code === 0 && /3 files \(1 guide, 1 manuals, 1 roles\), 0 failures/.test(green.out),
    green.out.trim().split('\n').slice(-2).join(' | '),
  );
} finally {
  fs.rmSync(probeRoot, { recursive: true, force: true });
}

const self = runGuard(['--self-test']);
report(
  'the guard self-test passes',
  self.code === 0 && /self-test OK/.test(self.out),
  self.out.trim().split('\n').slice(-1).join(''),
);

console.log(failures === 0 ? 'check:caps OK' : 'check:caps FAILED');
process.exit(failures === 0 ? 0 : 1);
