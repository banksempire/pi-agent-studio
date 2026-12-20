const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { sweepStaleStackProcesses } = require('./lib/suite-stack.cjs');

const WAIT_MS = 10000;
const SCENARIO_MS = 15000;
const LIB_PATH = path.join(__dirname, 'lib', 'suite-stack.cjs');

const VICTIM_SRC = `console.log('ready');
setInterval(() => {}, 1000);
`;

const SWEEPER_SRC = `const fs = require('node:fs');
const { sweepStaleStackProcesses } = require(${JSON.stringify(LIB_PATH)});
try {
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\\s+/);
  const killed = sweepStaleStackProcesses(process.argv[1]);
  fs.writeFileSync(
    process.argv[2],
    JSON.stringify({ killed, ppid: Number(fields[1]), sid: Number(fields[3]) }),
  );
} catch (err) {
  fs.writeFileSync(process.argv[2], JSON.stringify({ error: String(err && err.message ? err.message : err) }));
}
`;

const MIDDLE_SRC = `const cp = require('node:child_process');
const fs = require('node:fs');
fs.writeFileSync(process.argv[3], String(process.pid));
cp.spawn(process.execPath, ['-e', ${JSON.stringify(SWEEPER_SRC)}, process.argv[1], process.argv[2]], { stdio: 'ignore' });
setImmediate(() => process.exit(0));
`;

const LEADER_SRC = `const cp = require('node:child_process');
console.log('leader-ready');
cp.spawn(process.execPath, ['-e', ${JSON.stringify(MIDDLE_SRC)}, process.argv[1], process.argv[2], process.argv[3]], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`;

const CALLER_SRC = `const cp = require('node:child_process');
const fs = require('node:fs');
const sweeper = cp.spawn(process.execPath, ['-e', ${JSON.stringify(SWEEPER_SRC)}, process.argv[1], process.argv[2]], { stdio: 'ignore' });
sweeper.on('exit', () => {
  fs.writeFileSync(process.argv[3], String(process.pid));
  process.exit(0);
});
`;

const SHELL_SRC = `const cp = require('node:child_process');
const fs = require('node:fs');
const sweeper = cp.spawn(process.execPath, ['-e', ${JSON.stringify(SWEEPER_SRC)}, process.argv[1], process.argv[2]], { stdio: 'ignore' });
const sibling = cp.spawn(process.execPath, ['-e', ${JSON.stringify(VICTIM_SRC)}, process.argv[1]], { stdio: 'ignore' });
fs.writeFileSync(process.argv[3], JSON.stringify({ shell: process.pid, sibling: sibling.pid }));
sweeper.on('exit', () => process.exit(0));
`;

const STUB_PROC_SRC = `const fs = require('node:fs');
process.on('SIGTERM', () => {});
fs.writeFileSync(process.argv[1], 'ready');
console.log('ready');
setInterval(() => {}, 1000);
`;

const SUITE_SRC = `const cp = require('node:child_process');
const fs = require('node:fs');
const { installStackCleanup } = require(${JSON.stringify(LIB_PATH)});
const stub = cp.spawn(process.execPath, ['-e', ${JSON.stringify(STUB_PROC_SRC)}, process.argv[3]], {
  stdio: 'ignore',
  env: { SF_SUITE_STACK_STAMP: process.argv[1] },
});
const victim = cp.spawn(process.execPath, ['-e', ${JSON.stringify(VICTIM_SRC)}], {
  detached: true,
  stdio: 'ignore',
  env: { SF_SUITE_STACK_STAMP: process.argv[1] },
});
const procs = [];
procs.push(stub);
installStackCleanup({ procs, stamp: process.argv[1], label: 's6' });
fs.writeFileSync(process.argv[2], JSON.stringify({ suite: process.pid, stub: stub.pid, victim: victim.pid }));
const waitStubReady = setInterval(() => {
  if (!fs.existsSync(process.argv[3])) return;
  clearInterval(waitStubReady);
  console.log('suite-ready');
}, 10);
setInterval(() => {}, 1000);
`;

let failed = false;
const spawned = [];
const extraPids = [];

const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};

const fmtExit = (r) => (r === null ? 'no-exit-within-budget' : JSON.stringify(r));

const parseResult = (content) => {
  if (content === null) return null;
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
};

function trackPid(pid) {
  if (Number.isFinite(pid) && pid > 0 && !extraPids.includes(pid)) extraPids.push(pid);
}

function pidAlive(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat
      .slice(stat.lastIndexOf(')') + 1)
      .trim()
      .split(/\s+/);
    return fields[0] !== 'Z';
  } catch {
    return false;
  }
}

function spawnTracked(args, opts = {}) {
  const child = spawn(process.execPath, args, opts);
  spawned.push(child);
  const caps = { out: '', err: '' };
  child.stdout?.on('data', (chunk) => {
    caps.out += chunk;
  });
  child.stderr?.on('data', (chunk) => {
    caps.err += chunk;
  });
  return { child, caps };
}

function waitReady(p, needle, ms = WAIT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(limit);
      p.child.removeListener('exit', onExit);
      resolve(ok);
    };
    const onExit = () => finish(p.caps.out.includes(needle));
    const poll = setInterval(() => {
      if (p.caps.out.includes(needle)) finish(true);
    }, 10);
    const limit = setTimeout(() => finish(false), ms);
    p.child.once('exit', onExit);
  });
}

function waitExit(child, ms = WAIT_MS) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    let settled = false;
    let limit = null;
    const onExit = (code, signal) => finish({ code, signal });
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (limit) clearTimeout(limit);
      child.removeListener('exit', onExit);
      resolve(r);
    };
    limit = setTimeout(() => finish(null), ms);
    child.once('exit', onExit);
  });
}

function waitFile(file, ms = WAIT_MS) {
  return new Promise((resolve) => {
    const deadline = Date.now() + ms;
    const tick = () => {
      try {
        resolve(fs.readFileSync(file, 'utf8'));
        return;
      } catch {}
      if (Date.now() > deadline) {
        resolve(null);
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

function waitPidGone(pid, ms = WAIT_MS) {
  return new Promise((resolve) => {
    const deadline = Date.now() + ms;
    const tick = () => {
      if (!pidAlive(pid) || Date.now() > deadline) {
        resolve(!pidAlive(pid));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

async function scenarioStaleRunsDie(marker) {
  const argvVictim = spawnTracked(['-e', VICTIM_SRC, marker], { env: { SF_SUITE_STACK_STAMP: marker } });
  const envVictim = spawnTracked(['-e', VICTIM_SRC], { env: { SF_SUITE_STACK_STAMP: marker } });
  const argvExit = waitExit(argvVictim.child);
  const envExit = waitExit(envVictim.child);
  const [argvReady, envReady] = await Promise.all([
    waitReady(argvVictim, 'ready'),
    waitReady(envVictim, 'ready'),
  ]);
  if (!argvReady || !envReady) {
    return {
      ok: false,
      extra: `victims not ready — argvReady=${argvReady} argvErr=${JSON.stringify(argvVictim.caps.err)} envReady=${envReady} envErr=${JSON.stringify(envVictim.caps.err)}`,
    };
  }
  const killed = sweepStaleStackProcesses(marker, { label: 'suite-sweep' });
  const [a, e] = await Promise.all([argvExit, envExit]);
  const ok =
    killed === 2 &&
    a?.code === null &&
    a?.signal === 'SIGKILL' &&
    e?.code === null &&
    e?.signal === 'SIGKILL';
  return { ok, extra: `killed=${killed} argvVictimExit=${fmtExit(a)} envVictimExit=${fmtExit(e)}` };
}

async function scenarioCallerSurvives(marker, dir) {
  const resultFile = path.join(dir, 's2-sweeper-result');
  const aliveFile = path.join(dir, 's2-caller-alive');
  const victim = spawnTracked(['-e', VICTIM_SRC], { env: { SF_SUITE_STACK_STAMP: marker } });
  const victimExit = waitExit(victim.child);
  if (!(await waitReady(victim, 'ready'))) {
    return { ok: false, extra: `victim not ready — err=${JSON.stringify(victim.caps.err)}` };
  }
  const caller = spawnTracked(['-e', CALLER_SRC, marker, resultFile, aliveFile], {
    env: { SF_SUITE_STACK_STAMP: marker },
  });
  const callerExit = waitExit(caller.child);
  const parsed = parseResult(await waitFile(resultFile));
  const victimEnd = await victimExit;
  const callerEnd = await callerExit;
  const aliveWritten = fs.existsSync(aliveFile);
  const ok =
    victimEnd?.code === null &&
    victimEnd?.signal === 'SIGKILL' &&
    parsed?.killed === 1 &&
    aliveWritten &&
    callerEnd?.code === 0 &&
    callerEnd?.signal === null;
  return {
    ok,
    extra: `sweeperResult=${JSON.stringify(parsed)} victimExit=${fmtExit(victimEnd)} callerAliveAfterSweep=${aliveWritten} callerExit=${fmtExit(callerEnd)}`,
  };
}

async function scenarioSessionLeaderSurvives(marker, dir) {
  const resultFile = path.join(dir, 's3-sweeper-result');
  const middleFile = path.join(dir, 's3-middle-pid');
  const victim = spawnTracked(['-e', VICTIM_SRC], { env: { SF_SUITE_STACK_STAMP: marker } });
  const victimExit = waitExit(victim.child);
  if (!(await waitReady(victim, 'ready'))) {
    return { ok: false, extra: `victim not ready — err=${JSON.stringify(victim.caps.err)}` };
  }
  const leader = spawnTracked(['-e', LEADER_SRC, marker, resultFile, middleFile], {
    detached: true,
    env: { SF_SUITE_STACK_STAMP: marker },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!(await waitReady(leader, 'leader-ready'))) {
    return { ok: false, extra: `leader not ready — err=${JSON.stringify(leader.caps.err)}` };
  }
  const middleRaw = await waitFile(middleFile);
  const middlePid = middleRaw === null ? NaN : Number(middleRaw.trim());
  trackPid(middlePid);
  const parsed = parseResult(await waitFile(resultFile));
  const deathWindow = await waitExit(leader.child, 500);
  const leaderAliveAfterSweep = deathWindow === null;
  const victimEnd = await victimExit;
  const finalExit = waitExit(leader.child, 5000);
  let leaderKilledByTest = false;
  try {
    process.kill(leader.child.pid, 9);
    leaderKilledByTest = true;
  } catch {}
  await finalExit;
  const ok =
    victimEnd?.code === null &&
    victimEnd?.signal === 'SIGKILL' &&
    parsed?.killed === 1 &&
    parsed?.sid === leader.child.pid &&
    Number.isFinite(middlePid) &&
    parsed?.ppid !== middlePid &&
    parsed?.ppid !== leader.child.pid &&
    leaderAliveAfterSweep &&
    leaderKilledByTest;
  return {
    ok,
    extra: `sweeperResult=${JSON.stringify(parsed)} middlePid=${middlePid} leaderPid=${leader.child.pid} victimExit=${fmtExit(victimEnd)} leaderAliveAfterSweep=${leaderAliveAfterSweep} leaderKilledByTest=${leaderKilledByTest}`,
  };
}

async function scenarioPipelineSiblingSurvives(marker, dir) {
  const resultFile = path.join(dir, 's4-sweeper-result');
  const shellInfoFile = path.join(dir, 's4-shell-info');
  const victim = spawnTracked(['-e', VICTIM_SRC], { env: { SF_SUITE_STACK_STAMP: marker } });
  const victimExit = waitExit(victim.child);
  if (!(await waitReady(victim, 'ready'))) {
    return { ok: false, extra: `victim not ready — err=${JSON.stringify(victim.caps.err)}` };
  }
  const shell = spawnTracked(['-e', SHELL_SRC, marker, resultFile, shellInfoFile]);
  const shellExit = waitExit(shell.child);
  const infoRaw = await waitFile(shellInfoFile);
  const info = parseResult(infoRaw);
  if (!info || !Number.isFinite(info.shell) || !Number.isFinite(info.sibling)) {
    return {
      ok: false,
      extra: `shell info missing — infoRaw=${JSON.stringify(infoRaw)} shellErr=${JSON.stringify(shell.caps.err)}`,
    };
  }
  trackPid(info.shell);
  trackPid(info.sibling);
  const parsed = parseResult(await waitFile(resultFile));
  const siblingAliveAfterSweep = pidAlive(info.sibling);
  const victimEnd = await victimExit;
  const shellEnd = await shellExit;
  let siblingKilledByTest = false;
  try {
    process.kill(info.sibling, 9);
    siblingKilledByTest = true;
  } catch {}
  const siblingGone = await waitPidGone(info.sibling);
  const ok =
    victimEnd?.code === null &&
    victimEnd?.signal === 'SIGKILL' &&
    parsed?.killed === 1 &&
    siblingAliveAfterSweep &&
    siblingKilledByTest &&
    siblingGone &&
    shellEnd?.code === 0 &&
    shellEnd?.signal === null;
  return {
    ok,
    extra: `sweeperResult=${JSON.stringify(parsed)} victimExit=${fmtExit(victimEnd)} siblingAliveAfterSweep=${siblingAliveAfterSweep} siblingKilledByTest=${siblingKilledByTest} siblingGone=${siblingGone} shellExit=${fmtExit(shellEnd)}`,
  };
}

async function scenarioDetachedVictimDies(marker) {
  const victim = spawnTracked(['-e', VICTIM_SRC], {
    detached: true,
    env: { SF_SUITE_STACK_STAMP: marker },
  });
  const victimExit = waitExit(victim.child);
  if (!(await waitReady(victim, 'ready'))) {
    return { ok: false, extra: `victim not ready — err=${JSON.stringify(victim.caps.err)}` };
  }
  const killed = sweepStaleStackProcesses(marker, { label: 'suite-sweep' });
  const end = await victimExit;
  const ok = killed === 1 && end?.code === null && end?.signal === 'SIGKILL';
  return { ok, extra: `killed=${killed} victimExit=${fmtExit(end)}` };
}

async function scenarioSignalPathEscalates(marker, dir) {
  const resultFile = path.join(dir, 's6-suite-info');
  const stubReadyFile = path.join(dir, 's6-stub-ready');
  const suite = spawnTracked(['-e', SUITE_SRC, marker, resultFile, stubReadyFile]);
  const infoRaw = await waitFile(resultFile);
  const info = parseResult(infoRaw);
  if (info) {
    if (Number.isFinite(info.stub)) trackPid(info.stub);
    if (Number.isFinite(info.victim)) trackPid(info.victim);
  }
  if (!info || !Number.isFinite(info.suite) || !Number.isFinite(info.stub) || !Number.isFinite(info.victim)) {
    return {
      ok: false,
      extra: `suite info missing — infoRaw=${JSON.stringify(infoRaw)} suiteErr=${JSON.stringify(suite.caps.err)}`,
    };
  }
  if (!(await waitReady(suite, 'suite-ready'))) {
    return { ok: false, extra: `suite not ready — err=${JSON.stringify(suite.caps.err)}` };
  }
  const suiteExit = waitExit(suite.child, 10000);
  process.kill(info.suite, 'SIGTERM');
  const end = await suiteExit;
  const stubDead = !pidAlive(info.stub);
  const victimDead = !pidAlive(info.victim);
  const ok = end?.code === 1 && end?.signal === null && stubDead && victimDead;
  return {
    ok,
    extra: `suiteExit=${fmtExit(end)} stubAliveAfterSuiteExit=${!stubDead} untrackedVictimAliveAfterSuiteExit=${!victimDead}`,
  };
}

function timeoutOutcome(ms) {
  return new Promise((resolve) => {
    setTimeout(() => resolve({ ok: false, extra: `scenario timed out after ${ms}ms` }), ms);
  });
}

async function main() {
  const runId = randomBytes(8).toString('hex');
  const markerFor = (n) => `suite-sweep-check-${runId}-s${n}`;
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-sweep-run-'));
    console.log(
      'sweepStaleStackProcesses matches the SF_SUITE_STACK_STAMP environ entry only, spares its own ancestry and session leader; installStackCleanup escalates the SIGTERM teardown (SIGKILL + sweep) before exiting',
    );
    const scenarios = [
      [
        'S1 control — stale runs still die (stamp in environ, with and without the marker in argv)',
        () => scenarioStaleRunsDie(markerFor(1)),
      ],
      ['S2 regression #349 — the invoking caller survives', () => scenarioCallerSurvives(markerFor(2), dir)],
      [
        'S3 — the session leader survives even when it is no longer an ancestor',
        () => scenarioSessionLeaderSurvives(markerFor(3), dir),
      ],
      [
        'S4 — a pipeline sibling with the marker in argv but no stamp in its environ survives',
        () => scenarioPipelineSiblingSurvives(markerFor(4), dir),
      ],
      [
        'S5 — a stamped stale process from another session dies',
        () => scenarioDetachedVictimDies(markerFor(5)),
      ],
      [
        'S6 — the SIGTERM teardown path escalates before exiting: tracked procs SIGKILLed and untracked stamped procs swept',
        () => scenarioSignalPathEscalates(markerFor(6), dir),
      ],
    ];
    for (const [name, run] of scenarios) {
      let outcome;
      try {
        outcome = await Promise.race([run(), timeoutOutcome(SCENARIO_MS)]);
      } catch (err) {
        outcome = { ok: false, extra: `threw: ${err?.message ?? err}` };
      }
      report(name, outcome.ok, outcome.extra);
    }
  } finally {
    for (const child of spawned) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
      try {
        process.kill(child.pid, 9);
      } catch {}
    }
    for (const pid of extraPids) {
      try {
        process.kill(pid, 9);
      } catch {}
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? 'check:suite-sweep FAILED' : 'check:suite-sweep OK');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
