const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const PRODUCT_ROOT = path.resolve(__dirname, '..');
const SKILL = path.join(PRODUCT_ROOT, 'skills', 'env-management', 'env.mjs');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');

let pass = 0;
let fail = 0;
function report(label, ok, detail = '') {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
}
function skip(label, why) {
  console.log(`  - SKIP ${label} — ${why}`);
}
function runSkill(args, opts = {}) {
  const r = spawnSync(process.execPath, [SKILL, ...args], { encoding: 'utf8', ...opts });
  return { code: r.status, out: `${r.stdout ?? ''}`, err: `${r.stderr ?? ''}` };
}
function dockerUsable(image) {
  if (spawnSync('docker', ['version', '-f', '{{.Server.Version}}'], { encoding: 'utf8' }).status !== 0)
    return false;
  return spawnSync('docker', ['image', 'inspect', image], { encoding: 'utf8' }).status === 0;
}
function fixtureGit(args, cwd) {
  return spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  });
}
async function zeroSurvivors(container, needle) {
  for (let i = 0; i < 20; i++) {
    const out = await new Promise((resolve) => {
      const c = spawn('docker', ['exec', container, 'ps', '-eo', 'stat,args']);
      let s = '';
      c.stdout?.on('data', (d) => {
        s += d;
      });
      c.stderr?.resume();
      c.on('error', () => resolve(''));
      c.on('close', () => resolve(s));
    });
    const live = out.split('\n').filter((l) => l.includes(needle) && !/^\s*Z/.test(l));
    if (out !== '' && live.length === 0) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
function waitForReady(updates, limitMs = 12000) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (updates.some((u) => String(u?.content?.[0]?.text ?? '').includes('READY'))) return resolve(true);
      if (Date.now() - startedAt > limitMs) return resolve(false);
      setTimeout(tick, 100);
    };
    tick();
  });
}
function liveFixtureRoot(ws) {
  const branchBase = path.join(ws, '.branch');
  const rel = path.relative(branchBase, process.cwd());
  const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (inside) return path.join(branchBase, rel.split(path.sep)[0], `.envtools-live-${Date.now()}`);
  return path.join(branchBase, `.envtools-live-${Date.now()}`);
}

async function main() {
  console.log('env-management skill: self-test (delegated)');
  const self = runSkill(['--self-test']);
  for (const line of self.out.split('\n')) {
    if (/^\s*(✓|✗)/.test(line)) console.log(`  ${line.trim()}`);
    else if (line.trim()) console.log(`  · ${line.trim()}`);
  }
  const selfCount = (self.out.match(/self-test OK \((\d+) ✓\)/) ?? [])[1] ?? '';
  report(
    'the skill self-test passes over docker stubs (its own ✓ lines above)',
    self.code === 0 && /env-management self-test OK \(/.test(self.out),
    `${self.err.trim().split('\n')[0]}`,
  );
  report('the self-test ran its assertions, not an empty pass', Number(selfCount) >= 80, `${selfCount} ✓`);

  console.log('live phase (docker-gated: the docker socket and the dev image)');
  const settings = JSON.parse(fs.readFileSync(path.join(PRODUCT_ROOT, '.pas', 'env-tool.json'), 'utf8'));
  const image = settings.sandbox?.image ?? null;
  if (!image || !dockerUsable(image)) {
    skip('skill --live and the container-bash live section', 'no docker socket or dev image here');
    console.log(fail === 0 ? `check:envtools PASSED (${pass} ✓)` : `check:envtools FAILED (${fail} ✗)`);
    process.exit(fail === 0 ? 0 : 1);
  }
  const live = runSkill(['--live']);
  for (const line of live.out.split('\n')) {
    if (/^\s*(✓|✗)/.test(line)) console.log(`  ${line.trim()}`);
  }
  report(
    'the skill live phase passes: fixture env through the CLI, narrowed mount seen from inside, hook, rm',
    live.code === 0 && /env-management live OK \(/.test(live.out),
    live.err.trim().split('\n')[0],
  );

  console.log('container bash: live exec semantics (timeout, abort, not running)');
  const { buildContainerBashTool } = await import(pathToFileURL(path.join(NEST, 'container-bash.mjs')).href);
  const fixture = liveFixtureRoot(findWorkspaceRoot(process.cwd()) ?? '/workspace');
  const name = `envtools-bash-${Date.now()}`;
  const container = `sf-dev-${name}`;
  fs.mkdirSync(path.join(fixture, 'pi-agent-studio', '.pas'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'StudioFramework'), { recursive: true });
  fs.mkdirSync(path.join(fixture, '.branch'), { recursive: true });
  for (const dir of ['pi-agent-studio', 'StudioFramework']) {
    fixtureGit(['init', '-q'], path.join(fixture, dir));
    fixtureGit(['commit', '--allow-empty', '-q', '-m', 'init'], path.join(fixture, dir));
  }
  fs.writeFileSync(
    path.join(fixture, 'pi-agent-studio', '.pas', 'env-tool.json'),
    JSON.stringify({ sandbox: { image, memory: '512m' } }),
  );
  try {
    const add = runSkill([
      'add',
      name,
      '--repo',
      'pas',
      '--no-publish',
      '--memory',
      '512m',
      '--workspace',
      fixture,
    ]);
    let worktree = null;
    try {
      worktree = JSON.parse(add.out).repos[0].worktree;
    } catch {}
    report(
      'live bash: the skill creates the fixture env',
      add.code === 0 && Boolean(worktree),
      add.err.split('\n')[0],
    );
    if (!worktree) throw new Error('no fixture env');
    const tool = buildContainerBashTool({ cwd: worktree, container });
    const ok = await tool.execute('live-ok', { command: 'echo READY' }, undefined);
    const okText = ok.content.map((c) => c.text ?? '').join('\n');
    report(
      'live bash: a command lands in the container and the result names it',
      okText.startsWith(`[${container}]`) && okText.includes('READY') && ok.details === undefined,
      JSON.stringify(okText),
    );
    const code = await tool.execute('live-exit', { command: 'echo boom; exit 3' }, undefined);
    const codeText = code.content.map((c) => c.text ?? '').join('\n');
    report(
      'live bash: a non-zero exit is an error result naming the code after the container marker',
      code.isError === true &&
        codeText.startsWith(`[${container}]`) &&
        codeText.includes('boom') &&
        /exited with code 3/.test(codeText),
      codeText.split('\n').slice(-1)[0],
    );
    spawnSync('docker', ['stop', '-t', '1', container], { encoding: 'utf8' });
    const stopped = await tool
      .execute('live-stopped', { command: 'echo READY' }, undefined)
      .catch((e) => e.message);
    report(
      'live bash: a stopped container is a loud error naming it and its state',
      /is not running \(exited\)/.test(String(stopped)) && String(stopped).startsWith(`[${container}]`),
      String(stopped).split('\n').slice(-1)[0],
    );
    spawnSync('docker', ['start', container], { encoding: 'utf8' });
    let timeoutError = '';
    try {
      await tool.execute('live-timeout', { command: 'echo READY; sleep 20 & wait', timeout: 1 }, undefined);
      timeoutError = 'unexpectedly succeeded';
    } catch (e) {
      timeoutError = String(e?.message || e);
    }
    report(
      'live bash: timeout(1s) rejects naming the duration after the container marker',
      String(timeoutError).startsWith(`[${container}]`) &&
        /Command timed out after 1 seconds/.test(timeoutError),
      timeoutError.split('\n')[0],
    );
    report(
      'live bash: timeout kills the remote process group (zero live sleep 20)',
      await zeroSurvivors(container, 'sleep 20'),
    );
    const trapSignal = new AbortController();
    const trapUpdates = [];
    const trapRun = tool.execute(
      'live-abort',
      { command: "trap '' TERM; echo READY; sleep 20 & wait" },
      trapSignal.signal,
      (u) => trapUpdates.push(u),
    );
    const sawReady = await waitForReady(trapUpdates);
    if (sawReady) trapSignal.abort();
    let trapError = '';
    try {
      await trapRun;
      trapError = 'unexpectedly succeeded';
    } catch (e) {
      trapError = String(e?.message || e);
    }
    report(
      'live bash: abort after streamed READY rejects with Command aborted',
      sawReady && String(trapError).startsWith(`[${container}]`) && /Command aborted/.test(trapError),
      `${sawReady} ${trapError.split('\n')[0]}`,
    );
    report(
      'live bash: SIGKILL escalation kills the TERM-immune group (zero live sleep 20)',
      await zeroSurvivors(container, 'sleep 20'),
    );
    const manySignal = new AbortController();
    const manyUpdates = [];
    const manyStartedAt = Date.now();
    const manyRun = tool.execute(
      'live-abort-many',
      { command: "trap '' TERM; for i in $(seq 1 100); do sleep 20 & done; echo READY; wait" },
      manySignal.signal,
      (u) => manyUpdates.push(u),
    );
    const manyReady = await waitForReady(manyUpdates);
    if (manyReady) manySignal.abort();
    let manyError = '';
    try {
      await manyRun;
      manyError = 'unexpectedly succeeded';
    } catch (e) {
      manyError = String(e?.message || e);
    }
    const manyDuration = Date.now() - manyStartedAt;
    report(
      'live bash: abort with 100 TERM-immune children rejects with Command aborted',
      manyReady && /Command aborted/.test(manyError),
      `${manyReady} ${manyError.split('\n')[0]}`,
    );
    report(
      'live bash: the 100-process abort settles via the SIGKILL beat, not the dead-daemon fallback',
      manyDuration < 2000,
      `${manyDuration}ms`,
    );
    report(
      'live bash: SIGKILL escalation leaves zero of the 100 TERM-immune children alive',
      await zeroSurvivors(container, 'sleep 20'),
    );
    const nlUpdates = [];
    let nlText = '';
    try {
      const r = await tool.execute(
        'live-nonewline',
        { command: "printf working; sleep 1; printf '\\rdone\\n'" },
        undefined,
        (u) => nlUpdates.push(u),
      );
      nlText = r.content.map((c) => c.text ?? '').join('\n');
    } catch (e) {
      nlText = `unexpected throw: ${String(e?.message || e)}`;
    }
    report(
      'live bash: onUpdate carries the streamed partial before completion',
      nlUpdates.some((u) => String(u?.content?.[0]?.text ?? '').includes('working')),
      `updates=${nlUpdates.length}`,
    );
    report(
      'live bash: no-newline output lands as one clean line in the result',
      nlText.trimEnd().endsWith('working\rdone'),
      JSON.stringify(nlText),
    );
  } finally {
    runSkill(['rm', name, '--workspace', fixture]);
    fs.rmSync(fixture, { recursive: true, force: true });
  }
  console.log(fail === 0 ? `check:envtools PASSED (${pass} ✓)` : `check:envtools FAILED (${fail} ✗)`);
  process.exit(fail === 0 ? 0 : 1);
}

function findWorkspaceRoot(start) {
  let dir = path.resolve(start);
  while (path.dirname(dir) !== dir) {
    if (
      fs.existsSync(path.join(dir, 'pi-agent-studio')) &&
      fs.existsSync(path.join(dir, 'StudioFramework')) &&
      fs.existsSync(path.join(dir, '.branch'))
    )
      return dir;
    dir = path.dirname(dir);
  }
  return undefined;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
