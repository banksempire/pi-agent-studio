export class WriteLane {
  #inflight = new Set();
  #queues = new Map();

  get limits() {
    return { writePerCwd: 1 };
  }

  get size() {
    return this.#inflight.size;
  }

  tryAcquire(lane) {
    if (lane == null) return { lane: null };
    if (this.#laneCount(lane) >= this.limits.writePerCwd) return null;
    const slot = { lane };
    this.#inflight.add(slot);
    return slot;
  }

  waitForSlot(lane) {
    const direct = this.tryAcquire(lane);
    if (direct) return Promise.resolve(direct);
    return new Promise((resolve) => {
      let queue = this.#queues.get(lane);
      if (!queue) {
        queue = [];
        this.#queues.set(lane, queue);
      }
      queue.push({ resolve });
      this.#drain();
    });
  }

  release(slot) {
    if (!slot || !this.#inflight.delete(slot)) return;
    this.#drain();
  }

  #laneCount(lane) {
    let count = 0;
    for (const slot of this.#inflight) {
      if (slot.lane === lane) count += 1;
    }
    return count;
  }

  #drain() {
    for (const [lane, queue] of this.#queues) {
      while (queue.length > 0 && this.#laneCount(lane) < this.limits.writePerCwd) {
        const waiter = queue.shift();
        const slot = { lane };
        this.#inflight.add(slot);
        waiter.resolve(slot);
      }
      if (queue.length === 0) this.#queues.delete(lane);
    }
  }
}
