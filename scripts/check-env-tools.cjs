const fs = require('node:fs');
const path = require('node:path');

const PRODUCT_ROOT = path.resolve(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');

let pass = 0;
let fail = 0;
function report(label, ok, detail = '') {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  const m = await import(pathToFileURL(path.join(NEST, 'env-manager.mjs')));
  const sandbox = await import(pathToFileURL(path.join(NEST, 'sandbox-tool.mjs')));

  console.log('env-manager: plan shapes');
  const plan = m.planEnvAdd({ name: 'unit-x', repo: 'pair', memory: '4g', image: 'img:tag' });
  report(
    'pair plan: two worktrees under .branch/unit-x with matching branches',
    plan.repos.length === 2 &&
      plan.repos.every(
        (w) => w.branch === 'unit-x' && w.worktree.startsWith(path.join(m.envsRoot(), 'unit-x')),
      ),
    JSON.stringify(plan.repos.map((w) => w.repo)),
  );
  report(
    'pas worktree flagged for the node_modules copy; sf not',
    plan.repos.find((w) => w.repo === 'pi-agent-studio').copyNodeModules === true &&
      plan.repos.find((w) => w.repo === 'StudioFramework').copyNodeModules !== true,
  );
  report(
    'container: sf-dev-unit-x, image + memory + workspace mount + STUDIO_BOX=devbox',
    plan.container.name === 'sf-dev-unit-x' &&
      plan.container.image === 'img:tag' &&
      plan.container.memory === '4g' &&
      plan.container.mount.endsWith(':/workspace') &&
      plan.container.env.STUDIO_BOX === 'devbox',
    JSON.stringify(plan.container),
  );
  let threw = false;
  try {
    m.planEnvAdd({ name: 'bad name!', repo: 'pair' });
  } catch {
    threw = true;
  }
  report('invalid env name rejected', threw);
  threw = false;
  try {
    m.planEnvAdd({ name: 'ok', repo: 'nope' });
  } catch (e) {
    threw = String(e).includes('unknown repo');
  }
  report('unknown repo rejected with the option list', threw);

  console.log('sandbox: resolution rule');
  report(
    'cwd under .branch/<b>/… resolves to sf-dev-<b>',
    sandbox.resolveSandboxContainer(path.join(m.envsRoot(), 'mybranch', 'pi-agent-studio')) ===
      'sf-dev-mybranch',
  );
  report(
    'task-nested cwd still resolves the top env name',
    sandbox.resolveSandboxContainer(path.join(m.envsRoot(), 'top', 'tasks', 't1', 'pi-agent-studio')) ===
      'sf-dev-top',
  );
  report(
    'main checkout cwd (workspace root) does not resolve',
    sandbox.resolveSandboxContainer(path.join(m.workspaceRoot(), 'pi-agent-studio')) === null,
  );
  report('outside the workspace does not resolve', sandbox.resolveSandboxContainer('/tmp') === null);

  console.log('sandbox: argv builder');
  const built = sandbox.buildSandboxCommand({
    cwd: '/workspace/sf/.branch/b/pi-agent-studio',
    container: 'sf-dev-b',
    command: 'npm run check:states',
  });
  report(
    'docker exec -w <cwd> <container> bash -lc <command>',
    built.command === 'docker' &&
      JSON.stringify(built.args) ===
        JSON.stringify([
          'exec',
          '-w',
          '/workspace/sf/.branch/b/pi-agent-studio',
          'sf-dev-b',
          'bash',
          '-lc',
          'npm run check:states',
        ]),
    JSON.stringify(built.args),
  );

  console.log('registration wiring');
  const sub = fs.readFileSync(path.join(NEST, 'subagents.mjs'), 'utf8');
  report("CHILD_TOOLS includes 'sandbox'", /export const CHILD_TOOLS = \[[^\]]*'sandbox'/.test(sub));
  report(
    'children get the sandbox tool docker-gated',
    /dockerCliAvailable\(\) \? \[buildSandboxTool\(cwd\)\]/.test(sub),
  );
  report(
    'mains get sandbox + env docker-gated',
    /\[buildSandboxTool\(cwd \?\? process\.cwd\(\)\), buildEnvTool\(\)\]/.test(sub),
  );
  report(
    'env is never in a child allowlist',
    !/CHILD_TOOLS[^\n]*'env'/.test(sub) && !/CHILD_TOOLS_WRITE[^\n]*'env'/.test(sub),
  );
  report('docker gate is a boolean cache', typeof m.dockerCliAvailable() === 'boolean');

  console.log('live phase (docker-gated)');
  if (!process.env.WORKSPACE_HOST_DIR && fs.existsSync('/workspace/ai_bench/.env')) {
    const hit = fs.readFileSync('/workspace/ai_bench/.env', 'utf8').match(/^WORKSPACE_HOST_DIR=(.*)$/m);
    if (hit) process.env.WORKSPACE_HOST_DIR = hit[1].trim().replace(/^"|"$/g, '');
  }
  const imageOk = await (async () => {
    const { spawnSync } = require('node:child_process');
    const r = spawnSync('docker', ['image', 'inspect', m.DEFAULT_IMAGE], { encoding: 'utf8' });
    return r.status === 0;
  })();
  if (!m.dockerCliAvailable() || !imageOk) {
    report(
      'live E2E skipped (docker or dev image absent)',
      true,
      `docker=${m.dockerCliAvailable()} image=${imageOk}`,
    );
  } else {
    const name = `envtools-e2e-${Date.now()}`;
    let ok = false;
    try {
      const add = m.executeEnvAdd(m.planEnvAdd({ name, repo: 'sf', memory: '512m' }));
      ok = add.container === `sf-dev-${name}` && fs.existsSync(add.repos[0].worktree);
      report('live: env add creates worktree + container', ok, JSON.stringify(add.repos[0].worktree));
      const r = require('node:child_process').spawnSync(
        'docker',
        ['exec', '-w', add.repos[0].worktree, `sf-dev-${name}`, 'bash', '-lc', 'git branch --show-current'],
        { encoding: 'utf8' },
      );
      report(
        'live: sandbox exec lands on the branch',
        r.status === 0 && r.stdout.trim() === name,
        r.stdout.trim(),
      );
      const env = require('node:child_process').spawnSync(
        'docker',
        ['exec', `sf-dev-${name}`, 'printenv', 'STUDIO_BOX'],
        { encoding: 'utf8' },
      );
      report('live: sandbox carries STUDIO_BOX=devbox', env.stdout.trim() === 'devbox');
    } finally {
      const rm = m.executeEnvRm(m.planEnvRm(name));
      report(
        'live: env rm removes container + worktree + ref + env dir',
        !fs.existsSync(path.join(m.envsRoot(), name)),
        JSON.stringify(rm.removed),
      );
    }
  }

  console.log('workspace root resolution');
  const os = require('node:os');
  const fakeWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
  for (const d of ['pi-agent-studio', 'StudioFramework', '.branch']) {
    fs.mkdirSync(path.join(fakeWs, d));
  }
  m.setEnvWorkspaceRoot(fakeWs);
  report(
    'setEnvWorkspaceRoot accepts a valid workspace and pins the root',
    m.workspaceRoot() === fakeWs &&
      m.envsRoot() === path.join(fakeWs, '.branch') &&
      m.planEnvAdd({ name: 'ovr-x', repo: 'sf' }).repos[0].sourceRepo ===
        path.join(fakeWs, 'StudioFramework'),
  );
  m.setEnvWorkspaceRoot(os.tmpdir());
  report('setEnvWorkspaceRoot rejects a non-workspace dir', m.workspaceRoot() === fakeWs);
  m.setEnvWorkspaceRoot(path.join(fakeWs, 'pi-agent-studio'));
  report('setEnvWorkspaceRoot walks up from a checkout inside the workspace', m.workspaceRoot() === fakeWs);
  report(
    'findWorkspaceRoot returns undefined outside any workspace',
    m.findWorkspaceRoot(os.tmpdir()) === undefined,
  );

  console.log('image-mode root resolution (code outside any workspace)');
  const alienRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alien-'));
  const alienSrc = path.join(alienRoot, 'src', 'pi-nest', 'src');
  fs.mkdirSync(alienSrc, { recursive: true });
  fs.symlinkSync(
    path.join(PRODUCT_ROOT, 'node_modules'),
    path.join(alienRoot, 'src', 'node_modules'),
    'junction',
  );
  for (const mod of ['env-manager.mjs', 'sdk-bridge.mjs', 'layout.mjs', 'provider-env-keys.mjs']) {
    fs.copyFileSync(path.join(NEST, mod), path.join(alienSrc, mod));
  }
  const am = await import(pathToFileURL(path.join(alienSrc, 'env-manager.mjs')));
  report(
    'code outside any workspace resolves no root (no silent wrong fallback)',
    am.workspaceRoot() === undefined && am.envsRoot() === null,
  );
  threw = false;
  try {
    am.planEnvAdd({ name: 'img-x', repo: 'sf' });
  } catch (e) {
    threw = String(e).includes('no workspace root resolved');
  }
  report('image-mode env add fails loudly instead of doubling paths', threw);
  am.setEnvWorkspaceRoot(fakeWs);
  report(
    'server --cwd override fixes the image-mode resolution',
    am.workspaceRoot() === fakeWs &&
      am.planEnvAdd({ name: 'img-x', repo: 'sf' }).repos[0].sourceRepo ===
        path.join(fakeWs, 'StudioFramework'),
  );

  console.log('cli worktreesRoot rule');
  const binLib = path.join(PRODUCT_ROOT, 'bin', 'lib', 'instances.mjs');
  const probe = (cwd, extraEnv = {}) => {
    const { spawnSync } = require('node:child_process');
    const r = spawnSync(
      process.execPath,
      [
        '-e',
        `import(${JSON.stringify(pathToFileURL(binLib))}).then((mm) => console.log(mm.worktreesRoot()))`,
      ],
      { cwd, encoding: 'utf8', env: { ...process.env, ...extraEnv } },
    );
    return r.status === 0 ? r.stdout.trim() : `ERR:${r.status}`;
  };
  report(
    'cli: worktreesRoot follows the workspace from any cwd inside it',
    probe(fakeWs) === path.join(fakeWs, '.branch') &&
      probe(path.join(fakeWs, 'pi-agent-studio')) === path.join(fakeWs, '.branch'),
  );
  report(
    'cli: packaged fallback stays the pair root outside any workspace (no XDG coupling — the branch root is workspace-derived)',
    probe(os.tmpdir(), { XDG_CONFIG_HOME: path.join(alienRoot, 'config') }) ===
      path.join(path.dirname(PRODUCT_ROOT), '.branch'),
  );

  console.log(fail === 0 ? `check:envtools PASSED (${pass} ✓)` : `check:envtools FAILED (${fail} ✗)`);
  process.exitCode = fail === 0 ? 0 : 1;
}

function pathToFileURL(p) {
  const { pathToFileURL: toURL } = require('node:url');
  return toURL(p).href;
}

main().catch((e) => {
  console.error('check:envtools ERROR', e);
  process.exit(1);
});
