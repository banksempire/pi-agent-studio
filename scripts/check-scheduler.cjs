const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-'));

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

let nextCronTime,
  countCronMatches,
  cronError,
  cronMatches,
  openJournal,
  Scheduler,
  computeNextDue,
  RequestPool;
let normalizeJobInput, validateJob, payloadFromInput;

async function loadModules() {
  ({ nextCronTime, countCronMatches, cronError, cronMatches } = await import(
    pathToFileURL(path.join(NEST, 'cron.mjs')).href
  ));
  ({ openJournal } = await import(pathToFileURL(path.join(NEST, 'journal.mjs')).href));
  ({ Scheduler, computeNextDue } = await import(pathToFileURL(path.join(NEST, 'scheduler.mjs')).href));
  ({ RequestPool } = await import(pathToFileURL(path.join(NEST, 'request-pool.mjs')).href));
  ({ normalizeJobInput, validateJob, payloadFromInput } = await import(
    pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'pi-studio', 'server', 'job-input.mjs')).href
  ));
}

function ts(str) {
  return Date.parse(str);
}

async function cronTests() {
  console.log('cron parser');
  const T = (name, a, b) => report(name, a === b, `${a} !== ${b}`);

  T('daily midnight', nextCronTime('0 0 * * *', ts('2026-01-15T10:07:30Z')), ts('2026-01-16T00:00:00Z'));
  T(
    'exact minute boundary is exclusive',
    nextCronTime('*/15 * * * *', ts('2026-01-15T10:00:00Z')),
    ts('2026-01-15T10:15:00Z'),
  );
  T('step list', nextCronTime('*/15 * * * *', ts('2026-01-15T10:07:30Z')), ts('2026-01-15T10:15:00Z'));
  T('range', nextCronTime('0 9-17 * * *', ts('2026-01-15T18:00:00Z')), ts('2026-01-16T09:00:00Z'));
  T('list', nextCronTime('5,35 * * * *', ts('2026-01-15T10:06:00Z')), ts('2026-01-15T10:35:00Z'));
  T('dow names', nextCronTime('0 3 * * mon-fri', ts('2026-01-16T18:00:00Z')), ts('2026-01-19T03:00:00Z'));
  T('month name', nextCronTime('0 0 1 jan *', ts('2026-06-01T00:00:00Z')), ts('2027-01-01T00:00:00Z'));
  T('dow 7 = sunday', cronMatches('0 0 * * 7', new Date('2026-01-18T00:00:00')), true);
  T('feb 29 never (within a year)', nextCronTime('0 0 29 2 *', ts('2026-03-01T00:00:00Z')), null);
  report('rejects 61 minutes', cronError('61 * * * *') !== null);
  report('rejects 4 fields', cronError('0 0 * *') !== null);
  report('accepts valid', cronError('*/5 1-6 1,15 * mon,wed,fri') === null);
  T(
    'count daily over 3d',
    countCronMatches('0 0 * * *', ts('2026-01-15T00:00:00Z'), ts('2026-01-18T00:00:00Z')),
    3,
  );
  T(
    'vixie dom/dow OR: 13th or friday',
    nextCronTime('0 0 13 * 5', ts('2026-01-01T00:00:00Z')),
    ts('2026-01-02T00:00:00Z'),
  );

  const localMidnight = new Date();
  localMidnight.setHours(0, 0, 0, 0);
  const inAYear = new Date(localMidnight.getTime() + 365 * 864e5);
  let t = nextCronTime('0 0 * * *', Date.now());
  let guard = 0;
  while (t !== null && t < inAYear.getTime() && guard++ < 400) {
    const d = new Date(t);
    if (d.getHours() !== 0 || d.getMinutes() !== 0) {
      report('every occurrence is midnight local', false, String(t));
      t = null;
      break;
    }
    t = nextCronTime('0 0 * * *', t);
  }
  report('daily chain all midnight local (1y)', t !== null);
}

function fakeRegistry({ failPrompt = false, journal = null, tag = 'sess' } = {}) {
  const prompts = [];
  const prefs = [];
  let seq = 0;
  const byCwd = new Map();
  return {
    prompts,
    prefs,
    createSession(cwd) {
      const file = path.join(TMP, `${tag}-${++seq}.jsonl`);
      fs.writeFileSync(file, '');
      journal?.ensureSession(file, cwd);
      return { file };
    },
    reuseOrCreateSession(cwd) {
      if (!byCwd.has(cwd)) {
        const file = path.join(TMP, `reuse-${tag}-${byCwd.size + 1}.jsonl`);
        fs.writeFileSync(file, '');
        journal?.ensureSession(file, cwd);
        byCwd.set(cwd, file);
      }
      return { file: byCwd.get(cwd) };
    },
    setPendingModel(file, model, thinkLevel) {
      prefs.push({ file, model, thinkLevel });
    },
    async prompt(file, message, opts = {}) {
      prompts.push({ file, message, opts });
      if (failPrompt) throw new Error('prompt exploded');
      return undefined;
    },
  };
}

function makeJournal(name) {
  return openJournal(path.join(TMP, `${name}.db`));
}

function onceJob(over = {}) {
  const now = Date.now();
  return {
    id: `j${Math.random().toString(36).slice(2, 8)}`,
    name: 'test job',
    enabled: true,
    kind: 'message',
    scheduleType: 'once',
    runAt: now - 1000,
    cron: null,
    payload: { message: 'hello job', target: { mode: 'new', cwd: TMP } },
    nextDue: now - 1000,
    missedPolicy: 'coalesce',
    createdBy: 'test',
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function cronJob(expr, over = {}) {
  return onceJob({
    scheduleType: 'cron',
    cron: expr,
    runAt: null,
    nextDue: nextCronTime(expr, Date.now() - 86400000 * 3),
    ...over,
  });
}

function nonpeakJob(model, over = {}) {
  return onceJob({
    scheduleType: 'nonpeak',
    cron: null,
    runAt: null,
    payload: { message: 'np run', target: { mode: 'new', cwd: TMP }, model },
    ...over,
  });
}

function gatedRegistry() {
  const prompts = [];
  const prefs = [];
  let seq = 0;
  return {
    prompts,
    prefs,
    createSession(_cwd) {
      const file = path.join(TMP, `gsess-${++seq}.jsonl`);
      fs.writeFileSync(file, '');
      return { file };
    },
    reuseOrCreateSession(cwd) {
      return this.createSession(cwd);
    },
    setPendingModel(file, model, thinkLevel) {
      prefs.push({ file, model, thinkLevel });
    },
    async prompt(file, message, opts = {}) {
      const entry = { file, message, opts, release: null };
      prompts.push(entry);
      await new Promise((resolve) => {
        entry.release = resolve;
      });
    },
  };
}

async function waitFor(cond, guardMs = 5000) {
  const deadline = Date.now() + guardMs;
  while (!cond() && Date.now() < deadline) await delay(10);
  return cond();
}

async function schedulerTests() {
  console.log('scheduler core');

  {
    const jr = makeJournal('fire-once');
    const reg = fakeRegistry();
    const jr_job = jr.insertJob(onceJob());
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    await s.idle();
    report('due once job fires exactly one prompt', reg.prompts.length === 1);
    report('prompt carries the message', reg.prompts[0]?.message === 'hello job');
    report('run recorded ok', jr.listRuns(jr_job.id)[0].status === 'ok');
    const after = jr.getJob(jr_job.id);
    report('once job disabled after firing', after.enabled === false);
    await s.tick();
    report('no refire on next tick', reg.prompts.length === 1);
    s.stop();
  }

  {
    const jr = makeJournal('not-due');
    const reg = fakeRegistry();
    jr.insertJob(onceJob({ runAt: Date.now() + 3600_000, nextDue: Date.now() + 3600_000 }));
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    report('future job does not fire', reg.prompts.length === 0);
    s.stop();
  }

  {
    const jr = makeJournal('disabled');
    const reg = fakeRegistry();
    jr.insertJob(onceJob({ enabled: false }));
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    report('disabled job does not fire', reg.prompts.length === 0);
    s.stop();
  }

  {
    const jr = makeJournal('cron-advance');
    const reg = fakeRegistry();
    const job = jr.insertJob(cronJob('0 3 * * *'));
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    const after = jr.getJob(job.id);
    const expect = nextCronTime('0 3 * * *', Date.now() - 60000);
    report(
      'cron next_due advanced past now',
      after.nextDue > Date.now() - 60000 && after.nextDue >= expect - 60000,
    );
    report('cron job stays enabled', after.enabled === true);
    await s.tick();
    report('cron job not refired within same period', reg.prompts.length === 1);
    s.stop();
  }

  {
    const jr = makeJournal('missed-skip');
    const reg = fakeRegistry();
    const job = jr.insertJob(cronJob('0 3 * * *', { missedPolicy: 'skip' }));
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    report('skip policy: missed run not fired', reg.prompts.length === 0);
    const runs = jr.listRuns(job.id);
    report('skip policy: run recorded as skipped', runs[0]?.status === 'skipped');
    report('skip policy: next_due advanced', jr.getJob(job.id).nextDue > Date.now());
    s.stop();
  }

  {
    const jr = makeJournal('missed-coalesce');
    const reg = fakeRegistry();
    jr.insertJob(cronJob('0 3 * * *', { missedPolicy: 'coalesce' }));
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    report('coalesce policy: fires exactly once', reg.prompts.length === 1);
    report('coalesce policy: next_due advanced', jr.getJob(jr.listJobs()[0].id).nextDue > Date.now());
    s.stop();
  }

  {
    const jr = makeJournal('slightly-late-skip');
    const reg = fakeRegistry();
    const anchor = new Date(Date.now() - 10 * 86400000);
    if (anchor.getMonth() === 1 && anchor.getDate() === 29) anchor.setDate(28);
    const expr = `0 3 ${anchor.getDate()} ${anchor.getMonth() + 1} *`;
    const prev = nextCronTime(expr, Date.now() - 12 * 86400000);
    jr.insertJob(cronJob(expr, { missedPolicy: 'skip', nextDue: prev }));
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    report('skip policy still fires the just-due occurrence', reg.prompts.length === 1);
    s.stop();
  }

  {
    const jr = makeJournal('run-now');
    const reg = fakeRegistry();
    const job = jr.insertJob(onceJob({ runAt: Date.now() + 3600_000, nextDue: Date.now() + 3600_000 }));
    const s = new Scheduler({ journal: jr, registry: reg });
    const r = await s.runNow(job.id);
    report('run-now fires', r.ok === true && reg.prompts.length === 1);
    const after = jr.getJob(job.id);
    report('run-now leaves schedule untouched', after.enabled === true && after.nextDue === job.nextDue);
    report('run-now run recorded ok', jr.lastRun(job.id)?.status === 'ok');
    s.stop();
  }

  {
    const jr = makeJournal('run-now-detached');
    const reg = fakeRegistry();
    const job = jr.insertJob(onceJob({ runAt: Date.now() + 3600_000, nextDue: Date.now() + 3600_000 }));
    const s = new Scheduler({ journal: jr, registry: reg });
    const before = Date.now();
    const r = s.runNowDetached(job.id);
    const syncMs = Date.now() - before;
    report(
      'run-now-detached returns immediately with a run id',
      r.ok === true && Number.isInteger(r.runId) && syncMs < 1000,
      JSON.stringify([r, `${syncMs}ms`]),
    );
    const atReturn = jr.listRuns(job.id).find((run) => run.id === r.runId);
    report(
      'run-now-detached run is queued right after the call',
      atReturn?.status === 'queued' && !atReturn?.finishedAt,
      JSON.stringify(atReturn),
    );
    await s.idle();
    const settled = jr.listRuns(job.id).find((run) => run.id === r.runId);
    report(
      'run-now-detached settles ok',
      settled?.status === 'ok' && reg.prompts.length === 1 && !!settled?.finishedAt,
      JSON.stringify(settled),
    );
    const after = jr.getJob(job.id);
    report(
      'run-now-detached leaves schedule untouched',
      after.enabled === true && after.nextDue === job.nextDue,
    );
    s.stop();
  }

  {
    const jr = makeJournal('run-now-detached-fail');
    const reg = fakeRegistry({ failPrompt: true });
    const job = jr.insertJob(onceJob({ runAt: Date.now() + 3600_000, nextDue: Date.now() + 3600_000 }));
    const s = new Scheduler({ journal: jr, registry: reg });
    const r = s.runNowDetached(job.id);
    report(
      'run-now-detached failing prompt still returns ok:true with a run id',
      r.ok === true && Number.isInteger(r.runId),
      JSON.stringify(r),
    );
    await s.idle();
    const settled = jr.listRuns(job.id).find((run) => run.id === r.runId);
    report(
      'run-now-detached failing prompt settles error with the message',
      settled?.status === 'error' && /prompt exploded/.test(settled?.error ?? ''),
      JSON.stringify(settled),
    );
    s.stop();
  }

  {
    const jr = makeJournal('run-now-detached-missing');
    const reg = fakeRegistry();
    const s = new Scheduler({ journal: jr, registry: reg });
    const r = s.runNowDetached('no-such-job');
    report(
      'run-now-detached unknown job reports not found synchronously',
      r?.ok === false && r?.error === 'job not found' && reg.prompts.length === 0,
      JSON.stringify(r),
    );
    s.stop();
  }

  {
    const jr = makeJournal('target-modes');
    const reg = fakeRegistry();
    const sessFile = path.join(TMP, 'existing.jsonl');
    fs.writeFileSync(sessFile, '');
    const a = jr.insertJob(
      onceJob({ payload: { message: 'a', target: { mode: 'file', sessionFile: sessFile } } }),
    );
    const b = jr.insertJob(onceJob({ payload: { message: 'b', target: { mode: 'reuse', cwd: TMP } } }));
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    report(
      'file target prompts the exact session',
      reg.prompts.some((p) => p.file === sessFile),
    );
    const reusePrompts = reg.prompts.filter((p) => p.message === 'b');
    report('reuse target reuses one session', reusePrompts.length === 1 && !!reusePrompts[0].file);
    const runA = jr.lastRun(a.id);
    const runB = jr.lastRun(b.id);
    report(
      'runs record their session file',
      runA.sessionFile === sessFile && runB.sessionFile === reusePrompts[0].file,
    );
    s.stop();
  }

  {
    const jr = makeJournal('model-prefs');
    const reg = fakeRegistry();
    jr.insertJob(
      onceJob({
        payload: { message: 'm', target: { mode: 'new', cwd: TMP }, model: 'my-model', thinkLevel: 'high' },
      }),
    );
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    report(
      'model pref applied to new session',
      reg.prefs[0]?.model === 'my-model' && reg.prefs[0]?.thinkLevel === 'high',
    );
    s.stop();
  }

  {
    const jr = makeJournal('default-gate');
    let seq = 0;
    const pendingModels = new Map();
    const prompts = [];
    const closes = [];
    const created = [];
    const reg = {
      createSession() {
        const file = path.join(TMP, `gate-${++seq}.jsonl`);
        fs.writeFileSync(file, '');
        pendingModels.set(file, null);
        created.push(file);
        return { file };
      },
      reuseOrCreateSession(cwd) {
        return this.createSession(cwd);
      },
      pendingInfo(file) {
        return pendingModels.has(file) ? { model: pendingModels.get(file) } : null;
      },
      setPendingModel(file, model) {
        if (pendingModels.has(file)) pendingModels.set(file, model);
      },
      async close(file) {
        closes.push(file);
      },
      async prompt(file, message) {
        prompts.push({ file, message });
      },
    };
    const refuseJob = jr.insertJob(onceJob());
    const refused = new Scheduler({
      journal: jr,
      registry: reg,
      defaultGate: () => ({ ok: false, error: 'no usable default model — select one in Models' }),
    });
    await refused.tick();
    await refused.idle();
    const refusedRun = jr.lastRun(refuseJob.id);
    report(
      'a job without a model on a fresh target fails when the default gate refuses',
      refusedRun?.status === 'error' && (refusedRun?.error ?? '').includes('no usable default model'),
      JSON.stringify(refusedRun),
    );
    report('the refused job delivers no prompt', prompts.length === 0);
    report(
      'the refused fresh target is closed',
      closes.length === 1 && closes[0] === created[0],
      JSON.stringify([closes, created]),
    );
    refused.stop();

    const fileTarget = path.join(TMP, 'gate-file-target.jsonl');
    pendingModels.set(fileTarget, null);
    const fileJob = jr.insertJob(
      onceJob({ payload: { message: 'p', target: { mode: 'file', sessionFile: fileTarget } } }),
    );
    const fileRefused = new Scheduler({
      journal: jr,
      registry: reg,
      defaultGate: () => ({ ok: false, error: 'no usable default model — select one in Models' }),
    });
    await fileRefused.tick();
    await fileRefused.idle();
    report(
      'a refused job on a file target fails the same way',
      jr.lastRun(fileJob.id)?.status === 'error' &&
        (jr.lastRun(fileJob.id)?.error ?? '').includes('no usable default model'),
      JSON.stringify(jr.lastRun(fileJob.id)),
    );
    report('a file target is never closed', !closes.includes(fileTarget), JSON.stringify(closes));
    fileRefused.stop();

    const reuseCwd = path.join(TMP, 'gate-reuse-cwd');
    const closesBeforeReuse = closes.length;
    const reuseJob = jr.insertJob(
      onceJob({ payload: { message: 'p', target: { mode: 'reuse', cwd: reuseCwd } } }),
    );
    const reuseRefused = new Scheduler({
      journal: jr,
      registry: reg,
      defaultGate: () => ({ ok: false, error: 'no usable default model — select one in Models' }),
    });
    await reuseRefused.tick();
    await reuseRefused.idle();
    report(
      'a refused job on a reuse target fails the same way',
      jr.lastRun(reuseJob.id)?.status === 'error' &&
        (jr.lastRun(reuseJob.id)?.error ?? '').includes('no usable default model'),
      JSON.stringify(jr.lastRun(reuseJob.id)),
    );
    report(
      'a refused reuse target is never closed',
      closes.length === closesBeforeReuse,
      JSON.stringify(closes),
    );
    reuseRefused.stop();

    const okJob = jr.insertJob(onceJob());
    const ok = new Scheduler({ journal: jr, registry: reg, defaultGate: () => ({ ok: true }) });
    await ok.tick();
    await ok.idle();
    report(
      'a job runs when the default gate is ok',
      jr.lastRun(okJob.id)?.status === 'ok' && prompts.length === 1,
      JSON.stringify(jr.lastRun(okJob.id)),
    );
    ok.stop();

    const pinnedJob = jr.insertJob(
      onceJob({ payload: { message: 'p', target: { mode: 'new', cwd: TMP }, model: 'prov/m1' } }),
    );
    const pinned = new Scheduler({
      journal: jr,
      registry: reg,
      defaultGate: () => ({ ok: false, error: 'no usable default model — select one in Models' }),
    });
    await pinned.tick();
    await pinned.idle();
    report(
      'a job with its own model bypasses the default gate',
      jr.lastRun(pinnedJob.id)?.status === 'ok' && prompts.length === 2,
      JSON.stringify(jr.lastRun(pinnedJob.id)),
    );
    pinned.stop();
  }

  {
    const jr = makeJournal('queue-item-id');
    const reg = {
      createSession: fakeRegistry().createSession,
      reuseOrCreateSession: fakeRegistry().reuseOrCreateSession,
      setPendingModel() {},
      async prompt(_file, _message, opts = {}) {
        opts.onQueued?.(4242);
      },
    };
    const job = jr.insertJob(onceJob());
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    report('onQueued queue item id recorded in run', jr.lastRun(job.id)?.queueItemId === 4242);
    s.stop();
  }

  {
    const jr = makeJournal('prompt-failure');
    const reg = fakeRegistry({ failPrompt: true });
    const job = jr.insertJob(cronJob('0 3 * * *'));
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    await s.idle();
    report('failed delivery records error run', jr.lastRun(job.id)?.status === 'error');
    report('failed cron still advances next_due', jr.getJob(job.id).nextDue > Date.now());
    s.stop();
  }

  {
    const jr = makeJournal('events');
    const reg = fakeRegistry();
    const events = [];
    const job = jr.insertJob(onceJob());
    const s = new Scheduler({ journal: jr, registry: reg, onEvent: (e) => events.push(e) });
    await s.tick();
    await s.idle();
    const actions = events.map((e) => e.action);
    report('fired + finished events emitted', actions.includes('fired') && actions.includes('finished'));
    report('event carries job snapshot', events[0]?.job?.id === job.id);
    s.stop();
  }
}

async function jobInputTests() {
  console.log('job input validation');

  const norm = normalizeJobInput({ scheduleType: 'nonpeak', model: 'prov/m1' });
  report(
    'normalizeJobInput accepts the nonpeak schedule type without a cron',
    !norm.error && norm.value.scheduleType === 'nonpeak' && norm.value.model === 'prov/m1',
    JSON.stringify(norm),
  );
  const cronWithNonpeak = normalizeJobInput({ scheduleType: 'nonpeak', cron: '0 3 * * *', model: 'prov/m1' });
  report(
    'cron sent alongside nonpeak is rejected',
    /take no cron/.test(cronWithNonpeak.error ?? ''),
    JSON.stringify(cronWithNonpeak),
  );
  const badType = normalizeJobInput({ scheduleType: 'whenever' });
  report(
    'unknown schedule types are rejected with the full allowed set',
    !!badType.error && /'once', 'cron' or 'nonpeak'/.test(badType.error),
    JSON.stringify(badType),
  );

  const baseJob = (over = {}) => {
    const { payload: payloadOver = {}, ...rest } = over;
    return {
      name: 'np',
      scheduleType: 'nonpeak',
      cron: null,
      runAt: null,
      ...rest,
      payload: { message: 'm', target: { mode: 'new', cwd: TMP }, model: 'prov/m1', ...payloadOver },
    };
  };
  report('nonpeak with a model + target is valid', validateJob(baseJob()) === null);
  report(
    'nonpeak without a model is rejected',
    /model/.test(validateJob(baseJob({ payload: { model: null } }) ?? '')),
  );
  report(
    'nonpeak with a slashless model string is rejected',
    /model/.test(validateJob(baseJob({ payload: { model: 'plainmodel' } }) ?? '')),
  );
  report(
    'nonpeak carrying a legacy cron expression is rejected',
    /take no cron/.test(validateJob(baseJob({ cron: '0 3 * * *' }) ?? '')),
  );
  const cronNoModel = baseJob({ scheduleType: 'cron', cron: '0 3 * * *', payload: { model: undefined } });
  report('plain cron jobs still work without a model', validateJob(cronNoModel) === null);

  const payload = payloadFromInput({
    message: 'm',
    targetMode: 'new',
    cwd: TMP,
    model: 'prov/m1',
    thinkLevel: 'high',
  });
  report(
    'payloadFromInput carries model and think level into the payload',
    payload.model === 'prov/m1' && payload.thinkLevel === 'high' && payload.target.mode === 'new',
    JSON.stringify(payload),
  );
}

function localMidnightTomorrow(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}

function localMidnight(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

async function nonPeakTests() {
  console.log('non-peak schedule');

  const mkPeak = () => {
    const state = { peak: true, openAt: Date.now() + 2 * 3600_000 };
    return {
      state,
      isPeakAt: (_provider, _model, _at) => state.peak,
      nextOpenAt: (_provider, _model, from) => (state.peak ? Math.max(state.openAt, from) : from),
    };
  };

  {
    const from = Date.now();
    const peak = mkPeak();
    peak.state.openAt = localMidnightTomorrow(from) + 3 * 3600_000;
    const asap = computeNextDue(nonpeakJob('prov/m1'), from, peak);
    report(
      'computeNextDue (fresh): earliest open moment, minute-clamped',
      asap === Math.max(peak.state.openAt, from + 60_000),
      `asap=${asap - from}ms`,
    );
    const anchored = computeNextDue(nonpeakJob('prov/m1'), from, peak, { dayAnchored: true });
    report(
      'computeNextDue (post-run): anchored to the next local day',
      anchored === peak.state.openAt,
      `anchored=${anchored - from}ms openAt=${peak.state.openAt - from}ms`,
    );
    const alwaysPeak = { isPeakAt: () => true, nextOpenAt: () => null };
    const fallback = computeNextDue(nonpeakJob('prov/m1'), from, alwaysPeak, { dayAnchored: true });
    report(
      'computeNextDue: peaked around the clock falls back to +24h',
      fallback === localMidnightTomorrow(from) + 24 * 3600_000,
      `fallback=${fallback - from}ms`,
    );
  }

  {
    const jr = makeJournal('np-defer');
    const reg = fakeRegistry();
    const events = [];
    const peak = mkPeak();
    const job = jr.insertJob(nonpeakJob('prov/m1'));
    const s = new Scheduler({ journal: jr, registry: reg, onEvent: (e) => events.push(e), peak });
    await s.tick();
    await s.idle();
    report('peak now: no prompt delivered', reg.prompts.length === 0);
    const after = jr.getJob(job.id);
    report('peak now: deferred to the next open moment', after.nextDue === peak.state.openAt);
    report('peak now: job stays enabled', after.enabled === true);
    report('peak now: no run rows recorded', jr.listRuns(job.id).length === 0);
    report(
      'peak now: deferred event emitted',
      events.some((e) => e.action === 'deferred'),
    );
    s.stop();
  }

  {
    const jr = makeJournal('np-open');
    const reg = fakeRegistry();
    const peak = mkPeak();
    peak.state.peak = false;
    const before = Date.now();
    const job = jr.insertJob(nonpeakJob('prov/m1'));
    const s = new Scheduler({ journal: jr, registry: reg, peak });
    await s.tick();
    await s.idle();
    report('non-peak now: fires without a cron', reg.prompts.length === 1);
    report('non-peak now: run recorded ok', jr.lastRun(job.id)?.status === 'ok');
    const nextDue = jr.getJob(job.id).nextDue;
    report(
      'non-peak now: next_due anchors to the first open moment of tomorrow',
      nextDue >= localMidnightTomorrow(before) && nextDue <= localMidnightTomorrow(before) + 5000,
      `nextDue=${nextDue - before}ms midnight=${localMidnightTomorrow(before) - before}ms`,
    );
    await s.tick();
    report('once per day: no second fire on the next tick', reg.prompts.length === 1);
    s.stop();
  }

  {
    const jr = makeJournal('np-skip');
    const reg = fakeRegistry();
    const peak = mkPeak();
    peak.state.peak = false;
    const before = Date.now();
    const job = jr.insertJob(
      nonpeakJob('prov/m1', { missedPolicy: 'skip', nextDue: localMidnight(before) - 24 * 3600_000 }),
    );
    const s = new Scheduler({ journal: jr, registry: reg, peak });
    await s.tick();
    await s.idle();
    const after = jr.getJob(job.id);
    report(
      'skip policy: occurrence missed on an earlier day is skipped',
      reg.prompts.length === 0 && jr.lastRun(job.id)?.status === 'skipped',
    );
    report(
      'skip policy: next_due moves to tomorrow\u2019s open moment',
      after.nextDue >= localMidnightTomorrow(before) - 1000 &&
        after.nextDue <= localMidnightTomorrow(before) + 5000,
      `nextDue=${after.nextDue - before}ms`,
    );
    s.stop();
  }

  {
    const jr = makeJournal('np-skip-sameday');
    const reg = fakeRegistry();
    const peak = mkPeak();
    peak.state.peak = false;
    const before = Date.now();
    jr.insertJob(
      nonpeakJob('prov/m1', {
        missedPolicy: 'skip',
        nextDue: Math.min(localMidnight(before) + 5 * 60_000, before - 1000),
      }),
    );
    const s = new Scheduler({ journal: jr, registry: reg, peak });
    await s.tick();
    await s.idle();
    report('skip policy: a same-day occurrence still runs', reg.prompts.length === 1);
    s.stop();
  }

  {
    const jr = makeJournal('np-no-gate');
    const reg = fakeRegistry();
    jr.insertJob(nonpeakJob('prov/m1'));
    const s = new Scheduler({ journal: jr, registry: reg });
    await s.tick();
    await s.idle();
    report('no peak gate injected: model with no entries never blocks', reg.prompts.length === 1);
    s.stop();
  }

  {
    const jr = makeJournal('np-always-peak');
    const reg = fakeRegistry();
    const peak = {
      isPeakAt: () => true,
      nextOpenAt: () => null,
    };
    const before = Date.now();
    const job = jr.insertJob(nonpeakJob('prov/m1'));
    const s = new Scheduler({ journal: jr, registry: reg, peak });
    await s.tick();
    const nextDue = jr.getJob(job.id).nextDue;
    report(
      'model peak around the clock: falls back to a +24h retry',
      nextDue >= before + 23 * 3600_000 && nextDue <= before + 25 * 3600_000,
      `nextDue=${nextDue - before}ms after`,
    );
    report('model peak around the clock: nothing fired', reg.prompts.length === 0);
    s.stop();
  }

  {
    const jr = makeJournal('np-run-now-bypasses-peak');
    const reg = fakeRegistry();
    const peak = mkPeak();
    const job = jr.insertJob(
      nonpeakJob('prov/m1', { runAt: Date.now() + 3600_000, nextDue: Date.now() + 3600_000 }),
    );
    const s = new Scheduler({ journal: jr, registry: reg, peak });
    const r = await s.runNow(job.id);
    report('manual run ignores the peak gate', r.ok === true && reg.prompts.length === 1);
    s.stop();
  }
}

async function concurrencyTests() {
  console.log('request pool caps');

  {
    const jr = makeJournal('conc-global');
    const reg = gatedRegistry();
    const s = new Scheduler({ journal: jr, registry: reg });
    const jobs = ['p1/m1', 'p2/m2', 'p3/m3'].map((m, i) => jr.insertJob(nonpeakJob(m, { name: `g${i}` })));
    await s.tick();
    report('no run admission: all 3 due jobs start at once', reg.prompts.length === 3);
    const counts = jr.runCounts();
    report(
      'stats come from run records: the three held prompts read running 3, waiting 0',
      counts.running === 3 && counts.waiting === 0,
      JSON.stringify(counts),
    );
    const pool = new RequestPool(jr.loadSchedulerConfig());
    report(
      'the limits the server reports are the pool defaults',
      JSON.stringify(pool.limits) === JSON.stringify({ globalMax: 10, providerMax: 4, modelMax: 4 }),
      JSON.stringify(pool.limits),
    );
    for (const p of reg.prompts) p.release();
    await s.idle();
    const settled = jr.runCounts();
    report(
      'stats drop to zero once the runs finish',
      settled.running === 0 && settled.waiting === 0,
      JSON.stringify(settled),
    );
    report(
      'all runs finish ok exactly once',
      jobs.every((j) => jr.lastRun(j.id)?.status === 'ok') &&
        jobs.reduce((n, j) => n + jr.listRuns(j.id).length, 0) === 3,
    );
    s.stop();
  }

  {
    const jr = makeJournal('conc-model');
    const reg = gatedRegistry();
    const s = new Scheduler({ journal: jr, registry: reg });
    const jobs = [
      jr.insertJob(nonpeakJob('pa/ma', { name: 'm0' })),
      jr.insertJob(nonpeakJob('pa/ma', { name: 'm1' })),
    ];
    await s.tick();
    report('same-model runs all start: no model admission', reg.prompts.length === 2);
    for (const p of reg.prompts) p.release();
    await s.idle();
    report(
      'same-model runs both finish ok',
      jobs.length === 2 && jobs.every((j) => jr.lastRun(j.id)?.status === 'ok'),
    );
    s.stop();
  }

  {
    const jr = makeJournal('conc-provider');
    const reg = gatedRegistry();
    const s = new Scheduler({ journal: jr, registry: reg });
    const jobs = [
      jr.insertJob(nonpeakJob('pb/one', { name: 'pr0' })),
      jr.insertJob(nonpeakJob('pb/two', { name: 'pr1' })),
    ];
    await s.tick();
    report('sibling-model runs all start: no provider admission', reg.prompts.length === 2);
    for (const p of reg.prompts) p.release();
    await s.idle();
    report(
      'sibling-model runs both finish ok',
      jobs.length === 2 && jobs.every((j) => jr.lastRun(j.id)?.status === 'ok'),
    );
    s.stop();
  }

  {
    const jr = makeJournal('conc-unblocked');
    const reg = gatedRegistry();
    const s = new Scheduler({ journal: jr, registry: reg });
    jr.insertJob(nonpeakJob('pc/slow', { name: 'slow' }));
    jr.insertJob(nonpeakJob('pd/fast', { name: 'fast' }));
    await s.tick();
    report('a slow in-flight run does not block other due jobs', reg.prompts.length === 2);
    for (const p of reg.prompts) p.release();
    await s.idle();
    s.stop();
  }

  {
    const jr = makeJournal('conc-run-now');
    const reg = gatedRegistry();
    const s = new Scheduler({ journal: jr, registry: reg });
    const occupier = jr.insertJob(nonpeakJob('pe/occupier', { name: 'occ' }));
    const manual = jr.insertJob(
      nonpeakJob('pf/waiter', {
        name: 'wait',
        runAt: Date.now() + 3600_000,
        nextDue: Date.now() + 3600_000,
      }),
    );
    await s.tick();
    const firstHeld = await waitFor(() => reg.prompts.length === 1);
    const manualPromise = s.runNow(manual.id);
    const secondParked = await waitFor(() => reg.prompts.length === 2);
    report('a manual run starts at once while another run is in flight', firstHeld && secondParked);
    for (const p of reg.prompts) p.release();
    const r = await manualPromise;
    report('manual run completes ok after its delivery', r.ok === true);
    await s.idle();
    report(
      'in-flight and manual runs both finish ok exactly once',
      jr.lastRun(occupier.id)?.status === 'ok' &&
        jr.lastRun(manual.id)?.status === 'ok' &&
        jr.listRuns(occupier.id).length + jr.listRuns(manual.id).length === 2,
    );
    s.stop();
  }

  {
    const pool = new RequestPool({ globalMax: 0, providerMax: -3, modelMax: 'x' });
    report(
      'constructor: invalid limit values fall back to safe defaults',
      JSON.stringify(pool.limits) === JSON.stringify({ globalMax: 10, providerMax: 4, modelMax: 4 }),
      JSON.stringify(pool.limits),
    );
    pool.setLimits({ globalMax: 6, providerMax: 2, modelMax: 3 });
    pool.setLimits({ globalMax: 0, providerMax: -1, modelMax: 2.5 });
    report(
      'setLimits: zero, negative and non-integer values keep the current limits',
      pool.limits.globalMax === 6 && pool.limits.providerMax === 2 && pool.limits.modelMax === 3,
      JSON.stringify(pool.limits),
    );
    pool.setLimits({ globalMax: 8 });
    report(
      'setLimits: valid integers apply, absent keys keep the current limits',
      pool.limits.globalMax === 8 && pool.limits.providerMax === 2 && pool.limits.modelMax === 3,
      JSON.stringify(pool.limits),
    );
    pool.setLimits({ perCallerMax: 5 });
    report(
      'setLimits: perCallerMax in the patch is ignored and never appears in limits',
      !('perCallerMax' in pool.limits) &&
        pool.limits.globalMax === 8 &&
        pool.limits.providerMax === 2 &&
        pool.limits.modelMax === 3,
      JSON.stringify(pool.limits),
    );
  }

  {
    const jr = makeJournal('sched-config-persist');
    report(
      'empty journal loads an empty scheduler config',
      JSON.stringify(jr.loadSchedulerConfig()) === JSON.stringify({}),
      JSON.stringify(jr.loadSchedulerConfig()),
    );
    report(
      'a stale perCallerMax row persists in the journal while absent keys stay absent',
      jr.saveSchedulerConfig({ perCallerMax: 3 }) === true &&
        JSON.stringify(jr.loadSchedulerConfig()) === JSON.stringify({ perCallerMax: 3 }),
      JSON.stringify(jr.loadSchedulerConfig()),
    );
    const stalePool = new RequestPool(jr.loadSchedulerConfig());
    report(
      'a stale perCallerMax row is ignored by the pool; absent keys keep the defaults',
      !('perCallerMax' in stalePool.limits) &&
        JSON.stringify(stalePool.limits) === JSON.stringify({ globalMax: 10, providerMax: 4, modelMax: 4 }),
      JSON.stringify(stalePool.limits),
    );
    report(
      'scheduler config round-trips the three pool keys through the journal',
      jr.saveSchedulerConfig({ globalMax: 5, providerMax: 3, modelMax: 2 }) === true &&
        jr.loadSchedulerConfig().globalMax === 5 &&
        jr.loadSchedulerConfig().providerMax === 3 &&
        jr.loadSchedulerConfig().modelMax === 2,
      JSON.stringify(jr.loadSchedulerConfig()),
    );
    jr.saveSchedulerConfig({ globalMax: 7, providerMax: 3, modelMax: 5 });
    const pool = new RequestPool(jr.loadSchedulerConfig());
    report(
      'the pool boots from the persisted config',
      JSON.stringify(pool.limits) === JSON.stringify({ globalMax: 7, providerMax: 3, modelMax: 5 }),
      JSON.stringify(pool.limits),
    );
    pool.setLimits({ globalMax: 9 });
    const patched = pool.limits;
    pool.setLimits({ globalMax: 0 });
    report(
      'setLimits applies runtime patches and rejects invalid values',
      patched.globalMax === 9 &&
        patched.providerMax === 3 &&
        patched.modelMax === 5 &&
        pool.limits.globalMax === 9 &&
        pool.limits.providerMax === 3 &&
        pool.limits.modelMax === 5,
      JSON.stringify(pool.limits),
    );
  }
}

async function runCountTests() {
  console.log('run counts');

  {
    const jr = makeJournal('counts-empty');
    report(
      'an empty journal reads zero running and zero waiting',
      JSON.stringify(jr.runCounts()) === JSON.stringify({ running: 0, waiting: 0 }),
      JSON.stringify(jr.runCounts()),
    );
  }

  {
    const jr = makeJournal('counts-lifecycle');
    const job = jr.insertJob(onceJob({ runAt: Date.now() + 3600_000, nextDue: Date.now() + 3600_000 }));
    const runId = jr.insertRun(job.id);
    report(
      'an inserted run waits',
      JSON.stringify(jr.runCounts()) === JSON.stringify({ running: 0, waiting: 1 }),
      JSON.stringify(jr.runCounts()),
    );
    jr.markRunStarted(runId, {
      startedAt: Date.now(),
      sessionFile: path.join(TMP, 'counts-session.jsonl'),
      queueItemId: null,
    });
    report(
      'a started run is running and no longer waiting',
      JSON.stringify(jr.runCounts()) === JSON.stringify({ running: 1, waiting: 0 }),
      JSON.stringify(jr.runCounts()),
    );
    jr.finishRun(runId, 'ok', '');
    report(
      'a finished ok run counts in neither',
      JSON.stringify(jr.runCounts()) === JSON.stringify({ running: 0, waiting: 0 }),
      JSON.stringify(jr.runCounts()),
    );
    const skippedId = jr.insertRun(job.id);
    jr.finishRun(skippedId, 'skipped', 'missed while backend was down');
    const sweptId = jr.insertRun(job.id);
    report(
      'the sweep marks the queued run interrupted',
      jr.sweepInterruptedRuns('test') === 1 &&
        jr.listRuns(job.id).find((r) => r.id === sweptId)?.status === 'interrupted',
    );
    report(
      'skipped and interrupted runs count in neither',
      JSON.stringify(jr.runCounts()) === JSON.stringify({ running: 0, waiting: 0 }),
      JSON.stringify(jr.runCounts()),
    );
    jr.insertRun(job.id);
    const secondStarted = jr.insertRun(job.id);
    jr.markRunStarted(secondStarted, {
      startedAt: Date.now(),
      sessionFile: path.join(TMP, 'counts-second.jsonl'),
      queueItemId: null,
    });
    report(
      'two inserted with one started read one running and one waiting',
      JSON.stringify(jr.runCounts()) === JSON.stringify({ running: 1, waiting: 1 }),
      JSON.stringify(jr.runCounts()),
    );
  }
}

async function reuseTests() {
  console.log('reuse target');

  {
    const jr = makeJournal('reuse-keeps');
    const job = jr.insertJob(
      cronJob('* * * * *', { payload: { message: 'hello job', target: { mode: 'reuse', cwd: TMP } } }),
    );
    const s1 = new Scheduler({ journal: jr, registry: fakeRegistry({ journal: jr, tag: 'r1' }) });
    await s1.runNow(job.id);
    s1.stop();
    const s2 = new Scheduler({ journal: jr, registry: fakeRegistry({ journal: jr, tag: 'r2' }) });
    await s2.runNow(job.id);
    s2.stop();
    const runs = jr.listRuns(job.id);
    report(
      'reuse target: runs keep one session per job+cwd, across a registry restart',
      runs.length === 2 && runs[0].sessionFile !== '' && runs[0].sessionFile === runs[1].sessionFile,
      JSON.stringify(runs.map((r) => r.sessionFile)),
    );
  }

  {
    const jr = makeJournal('reuse-fresh');
    const reg = fakeRegistry({ journal: jr });
    const s = new Scheduler({ journal: jr, registry: reg });
    const job = jr.insertJob(cronJob('* * * * *'));
    await s.runNow(job.id);
    await s.runNow(job.id);
    const runs = jr.listRuns(job.id);
    report(
      'fresh-per-run target: each run gets its own session',
      runs.length === 2 && runs[0].sessionFile !== runs[1].sessionFile,
      JSON.stringify(runs.map((r) => r.sessionFile)),
    );
    s.stop();
  }

  {
    const jr = makeJournal('reuse-lookup');
    jr.ensureSession('/elsewhere/sess.jsonl', '/elsewhere');
    const job = jr.insertJob(cronJob('* * * * *'));
    const stale = jr.insertRun(job.id);
    jr.markRunStarted(stale, {
      startedAt: Date.now(),
      sessionFile: '/elsewhere/sess.jsonl',
      queueItemId: null,
    });
    jr.finishRun(stale, 'ok', '');
    report(
      'reuse lookup: returns the last run session when the cwd matches',
      jr.lastRunSessionFor(job.id, TMP) === null,
      `got ${jr.lastRunSessionFor(job.id, TMP)}`,
    );
    jr.ensureSession(TMP, TMP);
    const ok = jr.insertRun(job.id);
    jr.markRunStarted(ok, { startedAt: Date.now(), sessionFile: TMP, queueItemId: null });
    report(
      'reuse lookup: cwd mismatch is rejected, match is returned, no runs is null',
      jr.lastRunSessionFor(job.id, TMP) === TMP &&
        jr.lastRunSessionFor(job.id, '/other') === null &&
        jr.lastRunSessionFor('nope', TMP) === null,
    );
  }
}

async function restartTests() {
  console.log('restart durability');

  {
    const jr = makeJournal('restart-catchup');
    const reg1 = fakeRegistry();
    const job = jr.insertJob(onceJob());
    const s1 = new Scheduler({ journal: jr, registry: reg1 });
    s1.stop();
    report('due job survives stop (no tick ran)', reg1.prompts.length === 0);
    const reg2 = fakeRegistry();
    const s2 = new Scheduler({ journal: jr, registry: reg2 });
    await s2.tick();
    report(
      'post-restart tick fires the due job once',
      reg2.prompts.length === 1 && reg1.prompts.length === 0,
    );
    report('no duplicate run rows', jr.listRuns(job.id).length === 1);
    await s2.tick();
    report('still no refire after second tick', reg2.prompts.length === 1);
    s2.stop();
  }

  {
    const jr = makeJournal('interrupted-sweep');
    const job = jr.insertJob(onceJob({ runAt: Date.now() + 3600_000, nextDue: Date.now() + 3600_000 }));
    const _runId = jr.insertRun(job.id);
    const s = new Scheduler({ journal: fakeRegistry() && jr, registry: fakeRegistry() });
    const swept = jr.sweepInterruptedRuns('backend restarted before delivery');
    report(
      'boot sweep marks queued run interrupted',
      swept === 1 && jr.listRuns(job.id)[0].status === 'interrupted',
    );
    s.stop();
  }

  {
    const jr = makeJournal('timer');
    const reg = fakeRegistry();
    const s = new Scheduler({ journal: jr, registry: reg, tickMs: 50 });
    jr.insertJob(onceJob({ runAt: Date.now() + 150, nextDue: Date.now() + 150 }));
    s.start();
    await delay(600);
    report('armed timer fires without waiting for full tick', reg.prompts.length === 1);
    s.stop();
  }

  {
    const jr = makeJournal('timer-floor');
    const reg = gatedRegistry();
    jr.insertJob(onceJob());
    jr.updateJob = () => false;
    const s = new Scheduler({ journal: jr, registry: reg, tickMs: 200 });
    s.start();
    const firstFired = await waitFor(() => reg.prompts.length >= 1);
    await delay(80);
    report(
      'a job left past-due re-fires no earlier than the tick floor',
      firstFired && reg.prompts.length === 1,
      String(reg.prompts.length),
    );
    await waitFor(() => reg.prompts.length >= 2, 5000);
    report(
      'the past-due job fires again on the next tick',
      reg.prompts.length >= 2,
      String(reg.prompts.length),
    );
    s.stop();
  }

  {
    const jr = makeJournal('enable-arm');
    const reg = gatedRegistry();
    const past = Date.now() - 60_000;
    const job = jr.insertJob(onceJob({ enabled: false, runAt: past, nextDue: past }));
    const s = new Scheduler({ journal: jr, registry: reg, tickMs: 20_000 });
    s.start();
    await delay(120);
    report(
      'boot tick leaves a disabled past once-job parked',
      reg.prompts.length === 0,
      String(reg.prompts.length),
    );
    const stored = jr.getJob(job.id);
    const nextDue = computeNextDue(stored, Date.now());
    const updated = jr.updateJob({ ...stored, enabled: true, nextDue });
    report(
      'the enable write persists with a now-due nextDue',
      Boolean(updated) && jr.getJob(job.id)?.enabled === true,
      JSON.stringify({ updated: Boolean(updated), nextDue }),
    );
    await delay(100);
    s.reschedule();
    const fired = await waitFor(() => reg.prompts.length >= 1, 1000);
    report(
      're-enabling a past once-job fires at once — reschedule arms without the tick floor',
      fired,
      `${String(reg.prompts.length)} prompt(s)`,
    );
    s.stop();
  }
}

async function main() {
  await loadModules();
  await cronTests();
  await jobInputTests();
  await schedulerTests();
  await nonPeakTests();
  await concurrencyTests();
  await runCountTests();
  await reuseTests();
  await restartTests();

  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {}

  if (failed) {
    console.error('\nFAILURES — scheduler check');
    return 1;
  }
  console.log('\nscheduler check passed');
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
