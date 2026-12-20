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
  const killed = sweepStaleStackProcesses(process.argv[1]);
  fs.writeFileSync(process.argv[2], String(killed));
} catch (err) {
  fs.writeFileSync(process.argv[2], 'ERR:' + (err && err.message ? err.message : err));
}
`;

const MIDDLE_SRC = `const cp = require('node:child_process');
cp.spawn(process.execPath, ['-e', ${JSON.stringify(SWEEPER_SRC)}, process.argv[1], process.argv[2]], { stdio: 'ignore' });
setImmediate(() => process.exit(0));
`;

const LEADER_SRC = `const cp = require('node:child_process');
console.log('leader-ready');
cp.spawn(process.execPath, ['-e', ${JSON.stringify(MIDDLE_SRC)}, process.argv[1], process.argv[2]], { stdio: 'ignore' });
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

let failed = false;
const spawned = [];

const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};

const fmtExit = (r) => (r === null ? 'no-exit-within-budget' : JSON.stringify(r));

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
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      resolve(r);
    };
    const limit = setTimeout(() => finish(null), ms);
    child.once('exit', (code, signal) => finish({ code, signal }));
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

async function scenarioStaleRunsDie(marker) {
  const argvVictim = spawnTracked(['-e', VICTIM_SRC, marker]);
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
    killed >= 2 && a?.code === null && a?.signal === 'SIGKILL' && e?.code === null && e?.signal === 'SIGKILL';
  return { ok, extra: `killed=${killed} argvVictimExit=${fmtExit(a)} envVictimExit=${fmtExit(e)}` };
}

async function scenarioCallerSurvives(marker, dir) {
  const resultFile = path.join(dir, 's2-sweeper-result');
  const aliveFile = path.join(dir, 's2-caller-alive');
  const victim = spawnTracked(['-e', VICTIM_SRC, marker]);
  const victimExit = waitExit(victim.child);
  if (!(await waitReady(victim, 'ready'))) {
    return { ok: false, extra: `victim not ready — err=${JSON.stringify(victim.caps.err)}` };
  }
  const caller = spawnTracked(['-e', CALLER_SRC, marker, resultFile, aliveFile]);
  const callerExit = waitExit(caller.child);
  const result = await waitFile(resultFile);
  const victimEnd = await victimExit;
  const callerEnd = await callerExit;
  const aliveWritten = fs.existsSync(aliveFile);
  const count = result === null ? NaN : Number(result);
  const ok =
    victimEnd?.code === null &&
    victimEnd?.signal === 'SIGKILL' &&
    Number.isFinite(count) &&
    count >= 1 &&
    aliveWritten &&
    callerEnd?.code === 0 &&
    callerEnd?.signal === null;
  return {
    ok,
    extra: `sweeperResult=${JSON.stringify(result)} victimExit=${fmtExit(victimEnd)} callerAliveAfterSweep=${aliveWritten} callerExit=${fmtExit(callerEnd)}`,
  };
}

async function scenarioSessionLeaderSurvives(marker, dir) {
  const resultFile = path.join(dir, 's3-sweeper-result');
  const victim = spawnTracked(['-e', VICTIM_SRC, marker]);
  const victimExit = waitExit(victim.child);
  if (!(await waitReady(victim, 'ready'))) {
    return { ok: false, extra: `victim not ready — err=${JSON.stringify(victim.caps.err)}` };
  }
  const leader = spawnTracked(['-e', LEADER_SRC, marker, resultFile], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!(await waitReady(leader, 'leader-ready'))) {
    return { ok: false, extra: `leader not ready — err=${JSON.stringify(leader.caps.err)}` };
  }
  const result = await waitFile(resultFile);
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
  const count = result === null ? NaN : Number(result);
  const ok =
    victimEnd?.code === null &&
    victimEnd?.signal === 'SIGKILL' &&
    Number.isFinite(count) &&
    count >= 1 &&
    leaderAliveAfterSweep &&
    leaderKilledByTest;
  return {
    ok,
    extra: `sweeperResult=${JSON.stringify(result)} victimExit=${fmtExit(victimEnd)} leaderAliveAfterSweep=${leaderAliveAfterSweep} leaderKilledByTest=${leaderKilledByTest}`,
  };
}

function timeoutOutcome(ms) {
  return new Promise((resolve) => {
    setTimeout(() => resolve({ ok: false, extra: `scenario timed out after ${ms}ms` }), ms);
  });
}

async function main() {
  const marker = path.join(os.tmpdir(), `suite-sweep-check-${randomBytes(8).toString('hex')}`);
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-sweep-run-'));
    console.log('sweepStaleStackProcesses protection of its own ancestry and session leader');
    const scenarios = [
      ['S1 control — stale runs still die', () => scenarioStaleRunsDie(marker)],
      ['S2 regression #349 — the invoking caller survives', () => scenarioCallerSurvives(marker, dir)],
      [
        'S3 — the session leader survives even when it is no longer an ancestor',
        () => scenarioSessionLeaderSurvives(marker, dir),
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
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? 'check:suite-sweep FAILED' : 'check:suite-sweep OK');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
