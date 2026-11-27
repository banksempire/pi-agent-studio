function normLimit(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

function normKey(key) {
  if (!key) return null;
  const provider = typeof key.provider === 'string' ? key.provider.toLowerCase() : null;
  const model = typeof key.model === 'string' ? key.model.toLowerCase() : null;
  if (!provider || !model) return null;
  return { provider, model };
}

export class SlotGovernor {
  #limits;
  #inflight = new Set();
  #queue = [];
  #changeWaiters = new Set();

  constructor(limits = {}) {
    const globalMax = normLimit(limits.globalMax, 2);
    this.#limits = {
      globalMax,
      providerMax: normLimit(limits.providerMax, 2),
      modelMax: normLimit(limits.modelMax, 1),
      writePerCwd: normLimit(limits.writePerCwd, 1),
      perCallerMax: normLimit(limits.perCallerMax, Math.max(1, Math.floor(globalMax / 2))),
    };
  }

  get limits() {
    return { ...this.#limits };
  }

  get size() {
    return this.#inflight.size;
  }

  setLimits(next = {}) {
    this.#limits = {
      globalMax: normLimit(next.globalMax, this.#limits.globalMax),
      providerMax: normLimit(next.providerMax, this.#limits.providerMax),
      modelMax: normLimit(next.modelMax, this.#limits.modelMax),
      writePerCwd: normLimit(next.writePerCwd, this.#limits.writePerCwd),
      perCallerMax: normLimit(next.perCallerMax, this.#limits.perCallerMax),
    };
    this.#walk();
    this.#notify();
  }

  tryAcquire(key, writeLane = null, callerId = null) {
    const norm = normKey(key);
    if (this.#inflight.size >= this.#limits.globalMax) return null;
    if (norm) {
      let perProvider = 0;
      let perModel = 0;
      for (const slot of this.#inflight) {
        if (!slot.key) continue;
        if (slot.key.provider === norm.provider) perProvider++;
        if (slot.key.model === norm.model) perModel++;
      }
      if (perProvider >= this.#limits.providerMax || perModel >= this.#limits.modelMax) return null;
    }
    if (writeLane) {
      let perLane = 0;
      for (const slot of this.#inflight) {
        if (slot.writeLane === writeLane) perLane++;
      }
      if (perLane >= this.#limits.writePerCwd) return null;
    }
    if (callerId != null && this.#callerShareBlocked(callerId)) return null;
    const slot = { key: norm, writeLane: writeLane ?? null, callerId: callerId ?? null };
    this.#inflight.add(slot);
    return slot;
  }

  release(slot) {
    if (!slot) return;
    this.#inflight.delete(slot);
    this.#walk();
    this.#notify();
  }

  async waitForSlot(key, writeLane = null, callerId = null) {
    const direct = this.tryAcquire(key, writeLane, callerId);
    if (direct) return direct;
    return new Promise((resolve) => {
      this.#queue.push({
        key: normKey(key),
        writeLane: writeLane ?? null,
        callerId: callerId ?? null,
        resolve,
        admitted: false,
      });
      this.#walk();
    });
  }

  async idle() {
    for (;;) {
      if (this.#inflight.size === 0) return;
      const changed = new Promise((resolve) => this.#changeWaiters.add(resolve));
      const nudge = new Promise((resolve) => setTimeout(resolve, 25));
      await Promise.race([changed, nudge]);
    }
  }

  onChange(waiter) {
    this.#changeWaiters.add(waiter);
  }

  #callerShareBlocked(callerId) {
    let own = 0;
    for (const slot of this.#inflight) {
      if (slot.callerId === callerId) own++;
    }
    if (own < this.#limits.perCallerMax) return false;
    for (const slot of this.#inflight) {
      if (slot.callerId !== null && slot.callerId !== callerId) return true;
    }
    for (const waiter of this.#queue) {
      if (waiter.callerId !== null && waiter.callerId !== callerId) return true;
    }
    return false;
  }

  #walk() {
    for (let i = 0; i < this.#queue.length; ) {
      const waiter = this.#queue[i];
      const slot = this.tryAcquire(waiter.key, waiter.writeLane, waiter.callerId);
      if (!slot) {
        i++;
        continue;
      }
      waiter.admitted = true;
      this.#queue.splice(i, 1);
      waiter.resolve(slot);
    }
  }

  #notify() {
    if (this.#changeWaiters.size === 0) return;
    const waiters = [...this.#changeWaiters];
    this.#changeWaiters.clear();
    for (const w of waiters) w();
  }
}
