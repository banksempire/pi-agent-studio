const fs = require('node:fs');
const os = require('node:os');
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

  console.log('env-manager: port plan shapes');
  report(
    'pair plan publishes the pas range 17002-17009',
    JSON.stringify(plan.container.ports) === JSON.stringify([{ app: 'pas', range: [17002, 17009] }]),
    JSON.stringify(plan.container.ports),
  );
  report(
    'pas-only plan publishes the same pas range',
    JSON.stringify(m.planEnvAdd({ name: 'unit-x', repo: 'pas' }).container.ports) ===
      JSON.stringify([{ app: 'pas', range: [17002, 17009] }]),
  );
  report(
    'qs plan publishes the qs range 17012-17019',
    JSON.stringify(m.planEnvAdd({ name: 'unit-x', repo: 'qs' }).container.ports) ===
      JSON.stringify([{ app: 'qs', range: [17012, 17019] }]),
  );
  report(
    'sf-only plan publishes nothing',
    JSON.stringify(m.planEnvAdd({ name: 'unit-x', repo: 'sf' }).container.ports) === '[]',
  );
  report(
    'publish:false publishes nothing',
    JSON.stringify(m.planEnvAdd({ name: 'unit-x', repo: 'pair', publish: false }).container.ports) === '[]',
  );

  console.log('env-manager: published-port parsing');
  const portsFixture =
    '{"17002/tcp":[{"HostIp":"0.0.0.0","HostPort":"17002"},{"HostIp":"::","HostPort":"17002"}],"22/tcp":null,"17010/tcp":[{"HostIp":"127.0.0.1","HostPort":"17010"}]}';
  report(
    'publishedPortsOf reads a compose-style inspect map: pas for 17002, other ports ignored',
    JSON.stringify(m.publishedPortsOf(portsFixture)) === JSON.stringify([{ app: 'pas', port: 17002 }]),
    JSON.stringify(m.publishedPortsOf(portsFixture)),
  );
  report(
    'publishedPortsOf names the qs app for a 17012 binding',
    JSON.stringify(m.publishedPortsOf('{"17012/tcp":[{"HostIp":"0.0.0.0","HostPort":"17012"}]}')) ===
      JSON.stringify([{ app: 'qs', port: 17012 }]),
  );
  report(
    'publishedPortsOf returns none for unparseable, unpublished or missing maps',
    m.publishedPortsOf('not-json').length === 0 &&
      m.publishedPortsOf('{"22/tcp":null,"5901/tcp":[{"HostIp":"0.0.0.0","HostPort":"5901"}]}').length ===
        0 &&
      m.publishedPortsOf(null).length === 0,
  );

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

    const pasName = `envtools-e2e-pas-${Date.now()}`;
    let pasPlan = null;
    try {
      pasPlan = m.planEnvAdd({ name: pasName, repo: 'pas', memory: '512m' });
      report(
        'live: pas plan carries the pas port range',
        JSON.stringify(pasPlan.container.ports) === JSON.stringify([{ app: 'pas', range: [17002, 17009] }]),
        JSON.stringify(pasPlan.container.ports),
      );
      const add = m.executeEnvAdd(pasPlan);
      const published = add.ports ?? [];
      report(
        'live: pas box publishes one port in 17002-17009 and the add result lists it',
        published.length === 1 &&
          published[0].app === 'pas' &&
          published[0].port >= 17002 &&
          published[0].port <= 17009,
        JSON.stringify(published),
      );
      const listed = m.envList().find((e) => e.name === pasName);
      report(
        'live: env ls lists the published port',
        JSON.stringify(listed?.ports) === JSON.stringify(published),
        JSON.stringify(listed?.ports),
      );
    } finally {
      if (pasPlan) {
        const rm = m.executeEnvRm(m.planEnvRm(pasName));
        report(
          'live: env rm removes the pas box (container + worktree + ref)',
          !fs.existsSync(path.join(m.envsRoot(), pasName)),
          JSON.stringify(rm.notes),
        );
      }
    }

    const exName = `envtools-e2e-exhaust-${Date.now()}`;
    const holders = [];
    try {
      for (let p = 17012; p <= 17019; p++) {
        const holder = `envtools-e2e-holder-${p}`;
        require('node:child_process').spawnSync(
          'docker',
          ['run', '-d', '--name', holder, '-p', `${p}:${p}`, m.DEFAULT_IMAGE, 'sleep', 'infinity'],
          { encoding: 'utf8' },
        );
        holders.push(holder);
      }
      let exhaustError = '';
      try {
        m.executeEnvAdd(m.planEnvAdd({ name: exName, repo: 'qs', memory: '512m' }));
      } catch (e) {
        exhaustError = String(e);
      }
      report(
        'live: exhausted qs range fails loud naming the range and rolls back clean',
        exhaustError.includes('no free port in 17012-17019') &&
          exhaustError.includes('rolled back') &&
          !fs.existsSync(path.join(m.envsRoot(), exName)) &&
          require('node:child_process').spawnSync('docker', ['inspect', `sf-dev-${exName}`], {
            encoding: 'utf8',
          }).status !== 0 &&
          require('node:child_process')
            .spawnSync(
              'git',
              ['-C', path.join(m.workspaceRoot(), 'quant-studio'), 'branch', '--list', exName],
              {
                encoding: 'utf8',
              },
            )
            .stdout.trim() === '',
        exhaustError.split('\n')[0],
      );
    } finally {
      for (const h of holders) {
        require('node:child_process').spawnSync('docker', ['rm', '-f', h], { encoding: 'utf8' });
      }
      try {
        m.executeEnvRm(m.planEnvRm(exName));
      } catch {}
    }

    const ghostName = `envtools-e2e-ghost-${Date.now()}`;
    const ghostContainer = `sf-dev-${ghostName}`;
    const holder = require('node:child_process').spawnSync(
      'docker',
      ['run', '-d', '--name', ghostContainer, m.DEFAULT_IMAGE, 'sleep', 'infinity'],
      { encoding: 'utf8' },
    );
    let ghostError = '';
    let holderRunning = false;
    let nothingCreated = false;
    try {
      if (holder.status !== 0) {
        ghostError = `holder container failed to start: ${(holder.stderr || holder.stdout || '').trim()}`;
      } else {
        try {
          m.executeEnvAdd(m.planEnvAdd({ name: ghostName, repo: 'sf', memory: '512m' }));
          ghostError = 'executeEnvAdd unexpectedly succeeded';
        } catch (e) {
          ghostError = String(e);
        }
        const state = require('node:child_process').spawnSync(
          'docker',
          ['inspect', '-f', '{{.State.Running}}', ghostContainer],
          { encoding: 'utf8' },
        );
        holderRunning = state.status === 0 && state.stdout.trim() === 'true';
        const branchListed = require('node:child_process')
          .spawnSync(
            'git',
            ['-C', path.join(m.workspaceRoot(), 'StudioFramework'), 'branch', '--list', ghostName],
            { encoding: 'utf8' },
          )
          .stdout.trim();
        nothingCreated =
          !fs.existsSync(path.join(m.envsRoot(), ghostName)) &&
          branchListed === '' &&
          !fs.existsSync(m.envWorktreePath(ghostName, 'StudioFramework'));
      }
    } finally {
      try {
        m.executeEnvRm(m.planEnvRm(ghostName));
      } catch {}
    }
    report(
      'live: pre-existing container blocks env add — pre-flight fails loud, holder untouched, nothing created',
      holder.status === 0 &&
        ghostError.includes(`a container named ${ghostContainer} already exists`) &&
        ghostError.includes(`env rm ${ghostName} first`) &&
        holderRunning &&
        nothingCreated,
      ghostError.split('\n')[0],
    );
  }

  console.log('mount-source resolver (fake docker on PATH)');
  const stubRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-stub-'));
  const savedPath = process.env.PATH;
  const savedWsDir = process.env.WORKSPACE_HOST_DIR;
  try {
    const pasVolumeMount = {
      Type: 'volume',
      Name: 'pas-config',
      Source: '/var/lib/docker/volumes/pas-config/_data',
      Destination: '/home/user/.config/pi-agent-studio',
      Driver: 'local',
      Mode: 'rw',
      RW: true,
      Propagation: '',
    };
    const mountReply = JSON.stringify([
      {
        Type: 'bind',
        Source: '/host/workspaces/sf',
        Destination: '/workspace',
        Mode: 'rw',
        RW: true,
        Propagation: 'rprivate',
      },
      pasVolumeMount,
    ]);
    const noMountReply = JSON.stringify([pasVolumeMount]);
    writeDockerStub(stubRoot, 'mount', mountReply);
    writeDockerStub(stubRoot, 'nomount', noMountReply);
    writeDockerStub(stubRoot, 'fail');
    const recLog = path.join(stubRoot, 'rec', 'argv.log');
    writeDockerStub(stubRoot, 'rec', mountReply, recLog);
    delete process.env.WORKSPACE_HOST_DIR;
    process.env.PATH = `${path.join(stubRoot, 'mount')}:${savedPath}`;
    report(
      'resolver: pas /workspace mount source wins when the env is unset',
      m.resolveMountSource() === '/host/workspaces/sf',
      m.resolveMountSource(),
    );
    process.env.PATH = `${path.join(stubRoot, 'rec')}:${savedPath}`;
    process.env.WORKSPACE_HOST_DIR = '/host/workspaces/from-env';
    fs.rmSync(recLog, { force: true });
    const envValue = m.resolveMountSource();
    report(
      'resolver: WORKSPACE_HOST_DIR wins without consulting docker',
      envValue === '/host/workspaces/from-env' && !fs.existsSync(recLog),
      fs.existsSync(recLog) ? `docker invoked: ${fs.readFileSync(recLog, 'utf8').trim()}` : envValue,
    );
    delete process.env.WORKSPACE_HOST_DIR;
    fs.rmSync(recLog, { force: true });
    const dockerValue = m.resolveMountSource();
    const recArgv = fs.existsSync(recLog) ? fs.readFileSync(recLog, 'utf8').trim().split('\n') : [];
    report(
      'resolver: env unset consults docker exactly once with inspect -f <mounts> pas',
      dockerValue === '/host/workspaces/sf' &&
        recArgv.length === 1 &&
        recArgv[0] === 'inspect -f {{json .Mounts}} pas',
      `${dockerValue} argv=${JSON.stringify(recArgv)}`,
    );
    process.env.PATH = `${path.join(stubRoot, 'fail')}:${savedPath}`;
    let resolverError = '';
    try {
      m.resolveMountSource();
    } catch (e) {
      resolverError = String(e);
    }
    report(
      'resolver: neither source → loud failure naming both',
      resolverError.includes('WORKSPACE_HOST_DIR') && resolverError.includes('pas'),
      resolverError,
    );
    process.env.PATH = `${path.join(stubRoot, 'nomount')}:${savedPath}`;
    resolverError = '';
    try {
      m.resolveMountSource();
    } catch (e) {
      resolverError = String(e);
    }
    report(
      'resolver: a pas container without a /workspace mount is not a source',
      resolverError.includes('WORKSPACE_HOST_DIR') && resolverError.includes('pas'),
    );
  } finally {
    process.env.PATH = savedPath;
    if (savedWsDir === undefined) delete process.env.WORKSPACE_HOST_DIR;
    else process.env.WORKSPACE_HOST_DIR = savedWsDir;
    fs.rmSync(stubRoot, { recursive: true, force: true });
  }

  console.log('workspace root resolution');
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

  console.log('ghost rollback (docker stub, never touches the real docker socket)');
  const ghostStubRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-stub-'));
  const ghostWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-ws-'));
  const savedGhostPath = process.env.PATH;
  const savedGhostWsDir = process.env.WORKSPACE_HOST_DIR;
  const ghostName = `ghost-stub-${Date.now()}`;
  let ghostError = '';
  let ghostArgv = [];
  let rollbackRemoved = false;
  try {
    for (const repo of ['pi-agent-studio', 'StudioFramework']) {
      fs.mkdirSync(path.join(ghostWs, repo));
      require('node:child_process').spawnSync('git', ['init', '-q'], { cwd: path.join(ghostWs, repo) });
      require('node:child_process').spawnSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'init'],
        { cwd: path.join(ghostWs, repo) },
      );
    }
    fs.mkdirSync(path.join(ghostWs, '.branch'));
    const recLog = path.join(ghostStubRoot, 'rec', 'argv.log');
    fs.mkdirSync(path.join(ghostStubRoot, 'rec'), { recursive: true });
    const stubBody = [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(recLog)}`,
      'case "$1" in',
      '  inspect) exit 1 ;;',
      '  run) echo "docker: Error response from daemon: OCI runtime create failed: executable file not found" >&2; exit 125 ;;',
      '  *) exit 0 ;;',
      'esac',
    ].join('\n');
    fs.writeFileSync(path.join(ghostStubRoot, 'rec', 'docker'), `${stubBody}\n`, { mode: 0o755 });
    m.setEnvWorkspaceRoot(ghostWs);
    process.env.WORKSPACE_HOST_DIR = '/host/ghost-ws';
    process.env.PATH = `${path.join(ghostStubRoot, 'rec')}:${savedGhostPath}`;
    try {
      m.executeEnvAdd(m.planEnvAdd({ name: ghostName, repo: 'sf', memory: '512m' }));
      ghostError = 'executeEnvAdd unexpectedly succeeded';
    } catch (e) {
      ghostError = String(e);
    }
    ghostArgv = fs.existsSync(recLog) ? fs.readFileSync(recLog, 'utf8').trim().split('\n') : [];
    const branchListed = require('node:child_process')
      .spawnSync('git', ['-C', path.join(ghostWs, 'StudioFramework'), 'branch', '--list', ghostName], {
        encoding: 'utf8',
      })
      .stdout.trim();
    rollbackRemoved =
      !fs.existsSync(m.envWorktreePath(ghostName, 'StudioFramework')) &&
      branchListed === '' &&
      !fs.existsSync(path.join(ghostWs, '.branch', ghostName));
  } finally {
    process.env.PATH = savedGhostPath;
    if (savedGhostWsDir === undefined) delete process.env.WORKSPACE_HOST_DIR;
    else process.env.WORKSPACE_HOST_DIR = savedGhostWsDir;
    m.setEnvWorkspaceRoot(PRODUCT_ROOT);
    fs.rmSync(ghostStubRoot, { recursive: true, force: true });
    fs.rmSync(ghostWs, { recursive: true, force: true });
  }
  report(
    'stub ghost: docker run attempted and the add failed with the rollback message',
    ghostArgv.some((l) => l.startsWith(`run -d --name sf-dev-${ghostName} `)) &&
      ghostError.includes(`env add '${ghostName}' failed and was rolled back`) &&
      ghostError.includes('docker run failed'),
    ghostError.split('\n')[0],
  );
  report(
    'stub ghost: rollback issued rm -f sf-dev-<name>',
    ghostArgv.includes(`rm -f sf-dev-${ghostName}`),
    JSON.stringify(ghostArgv),
  );
  report('stub ghost: rollback removed the worktree, branch and env dir', rollbackRemoved);
  if (m.dockerCliAvailable()) {
    report(
      'stub ghost: pre-flight consulted the stub for the container name',
      ghostArgv.includes(`inspect --type=container sf-dev-${ghostName}`),
      JSON.stringify(ghostArgv),
    );
  }

  console.log(fail === 0 ? `check:envtools PASSED (${pass} ✓)` : `check:envtools FAILED (${fail} ✗)`);
  process.exitCode = fail === 0 ? 0 : 1;
}

function writeDockerStub(root, name, reply, logPath) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  let body = '';
  let status = 1;
  if (logPath) body += `printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\n`;
  if (reply !== undefined) {
    fs.writeFileSync(path.join(dir, 'reply.json'), reply);
    body += `cat ${path.join(dir, 'reply.json')}\n`;
    status = 0;
  }
  fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\n${body}exit ${status}\n`, { mode: 0o755 });
}

function pathToFileURL(p) {
  const { pathToFileURL: toURL } = require('node:url');
  return toURL(p).href;
}

main().catch((e) => {
  console.error('check:envtools ERROR', e);
  process.exit(1);
});
