import { countCronMatches, nextCronTime } from './cron.mjs';
import { SlotGovernor } from './governor.mjs';
import { FORUM_MAINTAINER_CAPABILITY } from './registry.mjs';

export const SCHEDULER_TICK_MS = 30_000;
const TIMER_MAX_MS = 2 ** 31 - 1;
export const DEFAULT_SCHED_LIMITS = { globalMax: 2, providerMax: 2, modelMax: 1 };
const ALWAYS_OPEN_PEAK = { isPeakAt: () => false, nextOpenAt: (_p, _m, fromMs) => fromMs };
const DEFER_FALLBACK_MS = 24 * 3600_000;
const DEFER_MIN_MS = 60_000;

function startOfLocalDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function startOfNextLocalDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}

function normLimit(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

function jobModelKey(job) {
  const model = job?.payload?.model;
  if (typeof model !== 'string' || !model) return null;
  const sep = model.indexOf('/');
  if (sep < 1 || sep === model.length - 1) return null;
  return { provider: model.slice(0, sep).toLowerCase(), model: model.toLowerCase() };
}

function nextOpenFrom(peak, key, baseMs) {
  let open = null;
  if (key) {
    try {
      open = peak.nextOpenAt(key.provider, key.model, baseMs);
    } catch {}
  }
  return Number.isFinite(open) ? open : baseMs + DEFER_FALLBACK_MS;
}

export function computeNextDue(job, fromMs, peak = ALWAYS_OPEN_PEAK, { dayAnchored = false } = {}) {
  if (job.scheduleType === 'cron') return nextCronTime(job.cron, fromMs);
  if (job.scheduleType === 'nonpeak') {
    const base = dayAnchored ? startOfNextLocalDay(fromMs) : fromMs + DEFER_MIN_MS;
    return nextOpenFrom(peak, jobModelKey(job), base);
  }
  if (job.scheduleType === 'once') return job.runAt && job.runAt > fromMs ? job.runAt : fromMs;
  return null;
}

export class Scheduler {
  #journal;
  #registry;
  #onEvent;
  #tickMs;
  #peak;
  #governor;
  #interval = null;
  #timer = null;
  #ticking = false;

  constructor({
    journal,
    registry,
    onEvent = null,
    tickMs = SCHEDULER_TICK_MS,
    peak = null,
    limits = {},
  } = {}) {
    this.#journal = journal;
    this.#registry = registry;
    this.#onEvent = onEvent;
    this.#tickMs = tickMs;
    this.#peak = peak ?? ALWAYS_OPEN_PEAK;
    const globalMax = normLimit(limits.globalMax, DEFAULT_SCHED_LIMITS.globalMax);
    this.#governor = new SlotGovernor({
      globalMax,
      providerMax: normLimit(limits.providerMax, DEFAULT_SCHED_LIMITS.providerMax),
      modelMax: normLimit(limits.modelMax, DEFAULT_SCHED_LIMITS.modelMax),
      perCallerMax: limits.perCallerMax,
    });
  }

  start() {
    const swept = this.#journal.sweepInterruptedRuns('backend restarted before delivery');
    if (swept > 0) console.log(`[scheduler] marked ${swept} interrupted run(s) from previous boot`);
    this.#interval = setInterval(() => {
      this.tick().catch((e) => console.error('[scheduler] tick failed:', e?.message ?? e));
    }, this.#tickMs);
    this.#interval.unref?.();
    this.tick().catch((e) => console.error('[scheduler] boot tick failed:', e?.message ?? e));
  }

  stop() {
    if (this.#interval) clearInterval(this.#interval);
    if (this.#timer) clearTimeout(this.#timer);
    this.#interval = null;
    this.#timer = null;
  }

  reschedule() {
    this.armTimer();
  }

  armTimer() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    let earliest = null;
    for (const job of this.#journal.listJobs()) {
      if (!job.enabled) continue;
      if (earliest === null || job.nextDue < earliest) earliest = job.nextDue;
    }
    if (earliest === null) return;
    const rawDelay = earliest - Date.now();
    const delayMs =
      rawDelay < 0 && this.#governor.size > 0 ? this.#tickMs : Math.max(0, Math.min(rawDelay, TIMER_MAX_MS));
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.tick().catch((e) => console.error('[scheduler] timer tick failed:', e?.message ?? e));
    }, delayMs);
    this.#timer.unref?.();
  }

  async tick() {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      const now = Date.now();
      for (const job of this.#journal.dueJobs(now)) {
        if (job.missedPolicy === 'skip') {
          const missedOccurrence =
            job.scheduleType === 'cron'
              ? countCronMatches(job.cron, job.nextDue, now) >= 1
              : job.scheduleType === 'nonpeak'
                ? job.nextDue < startOfLocalDay(now)
                : false;
          if (missedOccurrence) {
            await this.#skipMissed(job, now);
            continue;
          }
        }
        if (job.scheduleType === 'nonpeak' && this.#isPeakNow(job, now)) {
          this.#deferPastPeak(job, now);
          continue;
        }
        const slot = this.#acquire(job);
        if (!slot) continue;
        this.#launch(job, now, slot);
      }
    } finally {
      this.#ticking = false;
    }
    this.armTimer();
  }

  #isPeakNow(job, now) {
    const key = jobModelKey(job);
    if (!key) return false;
    try {
      return !!this.#peak.isPeakAt(key.provider, key.model, now);
    } catch {
      return false;
    }
  }

  #deferPastPeak(job, now) {
    const key = jobModelKey(job);
    let openAt = null;
    try {
      openAt = key ? this.#peak.nextOpenAt(key.provider, key.model, now) : null;
    } catch {}
    const deferTo = Math.max(Number.isFinite(openAt) ? openAt : now + DEFER_FALLBACK_MS, now + DEFER_MIN_MS);
    this.#journal.updateJob({ ...job, nextDue: deferTo, updatedAt: now });
    this.#emit('deferred', this.#journal.getJob(job.id), null);
    console.log(
      `[scheduler] deferred '${job.name}' — ${key ? `${key.provider}/${key.model}` : 'model'} is in a peak window (next attempt ${new Date(deferTo).toISOString()})`,
    );
  }

  #launch(job, now, slot) {
    this.fire(job, now)
      .catch((e) => console.error(`[scheduler] fire '${job.name}' failed:`, e?.message ?? e))
      .finally(() => {
        this.#release(slot);
        this.tick().catch((e) => console.error('[scheduler] retry tick failed:', e?.message ?? e));
      });
  }

  async #skipMissed(job, now) {
    const runId = this.#journal.insertRun(job.id);
    const nextDue = computeNextDue(job, now, this.#peak, { dayAnchored: true });
    this.#journal.updateJob({ ...job, nextDue });
    if (runId !== null) this.#journal.finishRun(runId, 'skipped', 'missed while backend was down');
    this.#emit('skipped', this.#journal.getJob(job.id), runId);
    console.log(`[scheduler] skipped missed occurrence(s) of '${job.name}'`);
  }

  async fire(job, now = Date.now(), { manual = false } = {}) {
    const runId = this.#journal.insertRun(job.id);
    const updated = { ...job, updatedAt: now };
    if (!manual) {
      if (job.scheduleType === 'once') {
        updated.enabled = false;
      } else if (job.scheduleType === 'cron' || job.scheduleType === 'nonpeak') {
        updated.nextDue = computeNextDue(job, now, this.#peak, { dayAnchored: true });
        if (updated.nextDue === null) {
          console.warn(`[scheduler] job '${job.name}' has no future occurrence — disabling`);
          updated.enabled = false;
        }
      }
      this.#journal.updateJob(updated);
    }
    this.#emit('fired', this.#journal.getJob(job.id), runId);
    const fresh = this.#journal.getJob(job.id) ?? job;
    return this.#deliverAndFinish(fresh, runId);
  }

  async #deliverAndFinish(job, runId) {
    let result;
    try {
      result = await this.#deliver(job, runId);
    } catch (e) {
      const msg = String(e?.message ?? e);
      if (runId !== null) this.#journal.finishRun(runId, 'error', msg);
      this.#emit('failed', job, runId, msg);
      console.error(`[scheduler] job '${job.name}' failed: ${msg}`);
      return { ok: false, runId, error: msg };
    }
    if (runId !== null) this.#journal.finishRun(runId, 'ok', '');
    this.#emit('finished', job, runId, '', result?.sessionFile);
    return { ok: true, runId, sessionFile: result?.sessionFile };
  }

  async #deliver(job, runId) {
    const payload = job.payload ?? {};
    const target = payload.target ?? {};
    let file = null;
    if (target.mode === 'file') {
      file = target.sessionFile;
    } else if (target.mode === 'reuse') {
      const prev = this.#journal?.lastRunSessionFor(job.id, target.cwd);
      file = prev ?? (await this.#registry.reuseOrCreateSession(target.cwd)).file;
    } else {
      file = (await this.#registry.createSession(target.cwd)).file;
    }
    if (!file || typeof file !== 'string') throw new Error('job target resolved to no session file');
    if (payload.model) {
      this.#registry.setPendingModel(file, payload.model, payload.thinkLevel ?? null);
    }
    if (payload.maintainer) {
      this.#registry.setPendingCapability?.(file, FORUM_MAINTAINER_CAPABILITY);
    }
    this.#journal.markRunStarted(runId, {
      startedAt: Date.now(),
      sessionFile: file,
      queueItemId: null,
    });
    await this.#registry.prompt(file, payload.message ?? '', {
      interrupt: false,
      onQueued: (queueItemId) => {
        this.#journal.markRunStarted(runId, { startedAt: Date.now(), sessionFile: file, queueItemId });
      },
    });
    return { sessionFile: file };
  }

  async runNow(jobId) {
    const job = this.#journal.getJob(jobId);
    if (!job) return { ok: false, error: 'job not found' };
    const slot = await this.#waitForSlot(job);
    try {
      return await this.fire(job, Date.now(), { manual: true });
    } finally {
      this.#governor.release(slot);
    }
  }

  runNowDetached(jobId) {
    const job = this.#journal.getJob(jobId);
    if (!job) return { ok: false, error: 'job not found' };
    const runId = this.#journal.insertRun(job.id);
    if (!runId) return { ok: false, error: 'run insert failed' };
    this.#emit('fired', this.#journal.getJob(job.id), runId);
    this.#runDetached(job, runId);
    return { ok: true, runId };
  }

  #runDetached(job, runId) {
    this.#waitForSlot(job)
      .then((slot) =>
        this.#deliverAndFinish(this.#journal.getJob(job.id) ?? job, runId).finally(() => {
          this.#governor.release(slot);
        }),
      )
      .catch((e) => {
        const msg = String(e?.message ?? e);
        if (runId !== null) this.#journal.finishRun(runId, 'error', msg);
        console.error(`[scheduler] manual fire '${job.name}' failed: ${msg}`);
      });
  }

  #acquire(job) {
    return this.#governor.tryAcquire(jobModelKey(job));
  }

  #release(slot) {
    this.#governor.release(slot);
  }

  async #waitForSlot(job) {
    return this.#governor.waitForSlot(jobModelKey(job));
  }

  async idle() {
    for (;;) {
      if (this.#governor.size === 0 && !this.#ticking) return;
      const changed = new Promise((resolve) => this.#governor.onChange(resolve));
      const nudge = new Promise((resolve) => setTimeout(resolve, 25));
      await Promise.race([changed, nudge]);
    }
  }

  stats() {
    return {
      running: this.#governor.size,
      waiting: this.#journal.dueJobs(Date.now()).length,
      limits: this.#governor.limits,
    };
  }

  setLimits(next = {}) {
    this.#governor.setLimits(next ?? {});
  }

  #emit(action, job, runId, error = '', sessionFile = '') {
    if (!this.#onEvent) return;
    try {
      this.#onEvent({ action, runId: runId ?? null, error, sessionFile, job });
    } catch {}
  }
}
