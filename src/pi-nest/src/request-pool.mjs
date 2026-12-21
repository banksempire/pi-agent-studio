import { AssistantMessageEventStream } from './sdk-bridge.mjs';

function normLimit(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

export const DEFAULT_POOL_LIMITS = { globalMax: 10, providerMax: 4, modelMax: 4 };

function normKey(key) {
  if (!key) return null;
  const provider = typeof key.provider === 'string' ? key.provider.toLowerCase() : null;
  const model = typeof key.model === 'string' ? key.model.toLowerCase() : null;
  if (!provider || !model) return null;
  return { provider, model };
}

export function keyOf(model) {
  const provider = typeof model?.provider === 'string' ? model.provider.toLowerCase() : '';
  const id = typeof model?.id === 'string' ? model.id.toLowerCase() : '';
  return { provider, model: `${provider}/${id}` };
}

function abortError() {
  const error = new Error('request aborted while waiting for a pool slot');
  error.name = 'AbortError';
  return error;
}

export class RequestPool {
  #limits;
  #inflight = new Set();
  #mainQueue = [];
  #subQueue = [];
  #runtime;
  #proxies = new Map();

  constructor(limits = {}) {
    this.#limits = {
      globalMax: normLimit(limits.globalMax, DEFAULT_POOL_LIMITS.globalMax),
      providerMax: normLimit(limits.providerMax, DEFAULT_POOL_LIMITS.providerMax),
      modelMax: normLimit(limits.modelMax, DEFAULT_POOL_LIMITS.modelMax),
    };
  }

  get limits() {
    return { ...this.#limits };
  }

  get size() {
    return this.#inflight.size;
  }

  stats() {
    return {
      inflight: this.#inflight.size,
      queued: { main: this.#mainQueue.length, sub: this.#subQueue.length },
      limits: this.limits,
    };
  }

  setLimits(next = {}) {
    this.#limits = {
      globalMax: normLimit(next.globalMax, this.#limits.globalMax),
      providerMax: normLimit(next.providerMax, this.#limits.providerMax),
      modelMax: normLimit(next.modelMax, this.#limits.modelMax),
    };
    this.#walk();
  }

  attach(runtime) {
    if (!AssistantMessageEventStream) {
      throw new Error(
        '[pi-nest] request pool: AssistantMessageEventStream unavailable from the pi SDK — requests cannot be gated',
      );
    }
    this.#runtime = runtime;
    this.#proxies.clear();
  }

  runtimeFor(kind) {
    if (!this.#runtime) return undefined;
    let proxy = this.#proxies.get(kind);
    if (!proxy) {
      proxy = this.#buildProxy(kind);
      this.#proxies.set(kind, proxy);
    }
    return proxy;
  }

  acquire(key, kind, signal) {
    if (kind !== 'main' && kind !== 'sub') {
      throw new TypeError(`request pool: unknown request class '${kind}' — acquire takes 'main' or 'sub'`);
    }
    if (signal?.aborted) return Promise.reject(abortError());
    const direct = this.#tryAdmit(key);
    if (direct) return Promise.resolve(() => this.release(direct));
    return new Promise((resolve, reject) => {
      const waiter = {
        key: normKey(key),
        kind,
        resolve,
        reject,
        signal: signal ?? null,
        onAbort: null,
      };
      if (waiter.signal) {
        waiter.onAbort = () => {
          this.#removeWaiter(waiter);
          waiter.signal.removeEventListener('abort', waiter.onAbort);
          reject(abortError());
        };
        waiter.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.#queueFor(waiter.kind).push(waiter);
    });
  }

  release(slot) {
    if (!slot || !this.#inflight.delete(slot)) return;
    this.#walk();
  }

  #queueFor(kind) {
    return kind === 'sub' ? this.#subQueue : this.#mainQueue;
  }

  #removeWaiter(waiter) {
    const queue = this.#queueFor(waiter.kind);
    const index = queue.indexOf(waiter);
    if (index !== -1) queue.splice(index, 1);
  }

  #tryAdmit(rawKey) {
    const key = normKey(rawKey);
    if (this.#inflight.size >= this.#limits.globalMax) return null;
    if (key) {
      let perProvider = 0;
      let perModel = 0;
      for (const slot of this.#inflight) {
        if (!slot.key) continue;
        if (slot.key.provider === key.provider) perProvider += 1;
        if (slot.key.model === key.model) perModel += 1;
      }
      if (perProvider >= this.#limits.providerMax || perModel >= this.#limits.modelMax) return null;
    }
    const slot = { key };
    this.#inflight.add(slot);
    return slot;
  }

  #walk() {
    this.#drain(this.#mainQueue);
    this.#drain(this.#subQueue);
  }

  #drain(queue) {
    for (let i = 0; i < queue.length; ) {
      const waiter = queue[i];
      const slot = this.#tryAdmit(waiter.key);
      if (!slot) {
        i += 1;
        continue;
      }
      queue.splice(i, 1);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.resolve(() => this.release(slot));
    }
  }

  #releaseOnceOf(release) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }

  #obtainInner(obtain, release) {
    try {
      return obtain();
    } catch (error) {
      release();
      throw error;
    }
  }

  async #pump(outer, inner, release) {
    const releaseOnce = this.#releaseOnceOf(release);
    inner.result().then(releaseOnce, releaseOnce);
    for await (const event of inner) outer.push(event);
    outer.end(await inner.result());
  }

  #endWithSetupError(outer, model, error) {
    const aborted = error?.name === 'AbortError';
    const reason = aborted ? 'aborted' : 'error';
    const message = {
      role: 'assistant',
      content: [],
      api: model?.api,
      provider: model?.provider,
      model: model?.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: reason,
      errorMessage: error instanceof Error ? error.message : String(error),
      timestamp: Date.now(),
    };
    outer.push({ type: 'error', reason, error: message });
    outer.end(message);
  }

  #buildProxy(kind) {
    const target = this.#runtime;
    let gated;
    const proxy = new Proxy(target, {
      get(t, prop) {
        if (prop === 'requestClass') return kind;
        if (typeof prop === 'string' && gated && typeof gated[prop] === 'function') return gated[prop];
        const value = t[prop];
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
    gated = {
      streamSimple: (model, context, options) => {
        if (model?.api === 'pi-virtual') return target.streamSimple.call(proxy, model, context, options);
        const outer = new AssistantMessageEventStream();
        this.acquire(keyOf(model), kind, options?.signal)
          .then((release) => {
            const inner = this.#obtainInner(() => target.streamSimple(model, context, options), release);
            return this.#pump(outer, inner, release);
          })
          .catch((error) => this.#endWithSetupError(outer, model, error));
        return outer;
      },
      completeSimple: (model, context, options) => gated.streamSimple(model, context, options).result(),
      stream: (model, context, options) => {
        const outer = new AssistantMessageEventStream();
        this.acquire(keyOf(model), kind, options?.signal)
          .then((release) => {
            const inner = this.#obtainInner(() => target.stream(model, context, options), release);
            return this.#pump(outer, inner, release);
          })
          .catch((error) => this.#endWithSetupError(outer, model, error));
        return outer;
      },
      complete: (model, context, options) =>
        this.acquire(keyOf(model), kind, options?.signal).then((release) => {
          const releaseOnce = this.#releaseOnceOf(release);
          return Promise.resolve()
            .then(() => target.complete(model, context, options))
            .finally(releaseOnce);
        }),
    };
    return proxy;
  }
}
