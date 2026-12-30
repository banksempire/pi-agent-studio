const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const PRODUCT_ROOT = path.resolve(__dirname, '..');
const GUARD = path.join(
  PRODUCT_ROOT,
  'skills',
  'instruction-writing',
  'guard',
  'check-tool-descriptions.mjs',
);
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');

let failures = 0;
function report(name, ok, detail) {
  if (!ok) failures += 1;
  console.log(
    `  ${ok ? '✓' : '✗ FAIL'} ${name}${ok ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`,
  );
}

function runGuard(file) {
  const r = spawnSync(process.execPath, [GUARD, file], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

async function main() {
  const { createSubagentManager } = await import(pathToFileURL(path.join(NEST, 'subagents.mjs')).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-descriptions-'));
  try {
    const manager = createSubagentManager({
      sessionsRoot: tmp,
      getSession: () => null,
      resolveTierConfig: () => ({ high: { model: 'stub/stub-pro', thinking: 'high' } }),
    });
    const byName = new Map();
    for (const tool of manager.toolsFor('parent-1')) {
      const { execute, ...def } = tool;
      byName.set(def.name, def);
    }
    const defs = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    const names = defs.map((d) => d.name);
    console.log('main tool definitions');
    report(
      'the five main tools reach the guard by name',
      JSON.stringify(names) === JSON.stringify(['ask', 'forum-read', 'forum-write', 'url-read', 'workflow']),
      names,
    );

    const good = path.join(tmp, 'tools.json');
    fs.writeFileSync(good, JSON.stringify(defs, null, 2));
    console.log('guard over the shipped definitions');
    const ok = runGuard(good);
    const summary = (ok.out.match(/^\s*(\d+ checks, \d+ failures)$/m) ?? [])[1] ?? '';
    report(
      'the shipped definitions pass the guard',
      ok.code === 0 && /check:tool-descriptions OK/.test(ok.out),
      ok.out.trim().split('\n').slice(-2).join(' | '),
    );
    report(
      'every shipped tool was checked (eight checks per tool)',
      /^40 checks, 0 failures$/.test(summary),
      summary,
    );

    console.log('red/green probe');
    const bad = path.join(tmp, 'bad.json');
    fs.writeFileSync(
      bad,
      JSON.stringify([{ ...defs.find((d) => d.name === 'ask'), promptSnippet: 'ask: talk to a companion' }]),
    );
    const red = runGuard(bad);
    report(
      'a shipped tool with a name-prefixed snippet fails the guard naming the rule',
      red.code === 1 && /FAIL promptSnippet carries no name prefix/.test(red.out),
      red.out.trim().split('\n').slice(-2).join(' | '),
    );
    const inflated = path.join(tmp, 'inflated.json');
    const inflatedDef = { ...defs.find((d) => d.name === 'forum-write') };
    inflatedDef.parameters = {
      ...inflatedDef.parameters,
      properties: {
        ...inflatedDef.parameters.properties,
        filler: { type: 'string', description: 'x'.repeat(400) },
      },
    };
    fs.writeFileSync(inflated, JSON.stringify([inflatedDef]));
    const schemaRed = runGuard(inflated);
    report(
      'a shipped tool with an inflated parameters schema fails the guard naming the budget',
      schemaRed.code === 1 && /FAIL parameters schema under 1200 bytes/.test(schemaRed.out),
      schemaRed.out.trim().split('\n').slice(-2).join(' | '),
    );
    const self = runGuardWithSelfTest();
    report(
      'the guard self-test passes',
      self.code === 0 && /self-test OK/.test(self.out),
      self.out.trim().split('\n').slice(-1).join(''),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(failures === 0 ? 'check:tooldescriptions OK' : 'check:tooldescriptions FAILED');
  process.exit(failures === 0 ? 0 : 1);
}

function runGuardWithSelfTest() {
  const r = spawnSync(process.execPath, [GUARD, '--self-test'], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
