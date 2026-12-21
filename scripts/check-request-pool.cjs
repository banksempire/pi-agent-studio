const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'request-pool-'));

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
setTimeout(() => {
  console.log('check:requestpool FAILED (watchdog: the suite did not settle within 30s)');
  process.exit(1);
}, 30000);

const PHYSICAL_MODEL = { provider: 'fake', id: 'physical-1', api: 'fake-api' };
const VIRTUAL_MODEL = { provider: 'fake', id: 'virtual-1', api: 'pi-virtual' };

function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function messageOf(text, extra = {}) {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'fake-api',
    provider: 'fake',
    model: 'physical-1',
    usage: zeroUsage(),
    stopReason: 'stop',
    timestamp: Date.now(),
    ...extra,
  };
}

async function loadModules() {
  const poolMod = await import(pathToFileURL(path.join(NEST, 'request-pool.mjs')).href);
  const laneMod = await import(pathToFileURL(path.join(NEST, 'write-lane.mjs')).href);
  const bridgeMod = await import(pathToFileURL(path.join(NEST, 'sdk-bridge.mjs')).href);
  return {
    RequestPool: poolMod.RequestPool,
    DEFAULT_POOL_LIMITS: poolMod.DEFAULT_POOL_LIMITS,
    keyOf: poolMod.keyOf,
    WriteLane: laneMod.WriteLane,
    AssistantMessageEventStream: bridgeMod.AssistantMessageEventStream,
  };
}

async function unitPoolLimits({ RequestPool, DEFAULT_POOL_LIMITS }) {
  console.log('pool limits');
  report(
    'defaults are 10 global, 4 per provider, 4 per model',
    JSON.stringify(DEFAULT_POOL_LIMITS) === JSON.stringify({ globalMax: 10, providerMax: 4, modelMax: 4 }),
    JSON.stringify(DEFAULT_POOL_LIMITS),
  );
  {
    const pool = new RequestPool();
    const stats = pool.stats();
    report(
      'stats exposes inflight, queued main/sub and limits',
      stats.inflight === 0 &&
        stats.queued.main === 0 &&
        stats.queued.sub === 0 &&
        JSON.stringify(stats.limits) === JSON.stringify(DEFAULT_POOL_LIMITS),
      JSON.stringify(stats),
    );
  }
  {
    const pool = new RequestPool();
    const releases = [];
    for (let i = 0; i < 10; i++) {
      releases.push(await pool.acquire({ provider: `p${i}`, model: `p${i}/m${i}` }, 'main'));
    }
    report(
      'a default pool admits 10 distinct requests',
      pool.size === 10 && pool.stats().queued.main === 0,
      JSON.stringify(pool.stats()),
    );
    const eleventh = pool.acquire({ provider: 'px', model: 'px/mx' }, 'main');
    await delay(20);
    report(
      'the 11th request parks',
      pool.size === 10 && pool.stats().queued.main === 1,
      JSON.stringify(pool.stats()),
    );
    releases[0]();
    const releaseEleventh = await eleventh;
    report('a freed slot goes to the parked 11th', pool.size === 10, String(pool.size));
    releaseEleventh();
    for (let i = 1; i < 10; i++) releases[i]();
    report('the limits block drains to empty', pool.size === 0, String(pool.size));
  }
  {
    const pool = new RequestPool({
      globalMax: 4,
      providerMax: 2,
      modelMax: 2,
      perCallerMax: 1,
      writePerCwd: 3,
    });
    report(
      'no per-caller key in limits',
      !('perCallerMax' in pool.limits) &&
        !('writePerCwd' in pool.limits) &&
        pool.limits.globalMax === 4 &&
        pool.limits.providerMax === 2 &&
        pool.limits.modelMax === 2,
      JSON.stringify(pool.limits),
    );
    pool.setLimits({ perCallerMax: 9, writePerCwd: 9 });
    report(
      'setLimits ignores per-caller and write-lane keys',
      JSON.stringify(pool.limits) === JSON.stringify({ globalMax: 4, providerMax: 2, modelMax: 2 }),
      JSON.stringify(pool.limits),
    );
    pool.setLimits({ globalMax: 0 });
    report(
      'setLimits keeps the current value for zero',
      pool.limits.globalMax === 4,
      JSON.stringify(pool.limits),
    );
    pool.setLimits({ globalMax: 2.5 });
    report(
      'setLimits keeps the current value for non-integers',
      pool.limits.globalMax === 4,
      JSON.stringify(pool.limits),
    );
    pool.setLimits({ globalMax: 'x', providerMax: -1 });
    report(
      'setLimits keeps the current values for garbage',
      pool.limits.globalMax === 4 && pool.limits.providerMax === 2,
      JSON.stringify(pool.limits),
    );
    pool.setLimits({ globalMax: 6, providerMax: 8 });
    report(
      'setLimits applies valid integers and keeps absent keys',
      pool.limits.globalMax === 6 && pool.limits.providerMax === 8 && pool.limits.modelMax === 2,
      JSON.stringify(pool.limits),
    );
  }
}

async function unitFifoAndClasses({ RequestPool }) {
  console.log('fifo, classes and no per-caller cap');
  {
    const pool = new RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const key = { provider: 'fifo', model: 'fifo/one' };
    const releaseHeld = await pool.acquire(key, 'main');
    const order = [];
    let firstRelease = null;
    let secondRelease = null;
    const first = pool.acquire(key, 'main').then((release) => {
      firstRelease = release;
      order.push('first');
    });
    const second = pool.acquire(key, 'main').then((release) => {
      secondRelease = release;
      order.push('second');
    });
    await delay(20);
    report(
      'fifo parks both waiters while the cap holds',
      order.length === 0 && pool.size === 1 && pool.stats().queued.main === 2,
      JSON.stringify([order, pool.stats()]),
    );
    releaseHeld();
    await first;
    report('fifo admits the first-arrival waiter first', order.join(',') === 'first', JSON.stringify(order));
    firstRelease();
    await second;
    report(
      'fifo admits the second waiter after the first releases',
      order.join(',') === 'first,second',
      JSON.stringify(order),
    );
    secondRelease();
    report(
      'fifo drains to empty',
      pool.size === 0 && pool.stats().queued.main === 0,
      JSON.stringify(pool.stats()),
    );
  }
  {
    const pool = new RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const key = { provider: 'cls', model: 'cls/one' };
    const releaseHeld = await pool.acquire(key, 'sub');
    const granted = [];
    let mainRelease = null;
    let subRelease = null;
    const subWaiter = pool.acquire(key, 'sub').then((release) => {
      subRelease = release;
      granted.push('sub');
    });
    await delay(10);
    const mainWaiter = pool.acquire(key, 'main').then((release) => {
      mainRelease = release;
      granted.push('main');
    });
    await delay(20);
    report(
      'main and sub waiters both park',
      granted.length === 0 && pool.stats().queued.main === 1 && pool.stats().queued.sub === 1,
      JSON.stringify([granted, pool.stats()]),
    );
    releaseHeld();
    await mainWaiter;
    await delay(20);
    report(
      'the main waiter is granted first even though it arrived later',
      granted.join(',') === 'main',
      JSON.stringify(granted),
    );
    report(
      'the sub waiter stays parked behind the main waiter',
      pool.stats().queued.sub === 1,
      JSON.stringify(pool.stats()),
    );
    mainRelease();
    await subWaiter;
    report(
      'the sub waiter is granted on the next release',
      granted.join(',') === 'main,sub',
      JSON.stringify(granted),
    );
    subRelease();
    report('class test drains to empty', pool.size === 0, String(pool.size));
  }
  {
    const pool = new RequestPool({ globalMax: 2, providerMax: 9, modelMax: 1 });
    const keyA = { provider: 'skip', model: 'skip/one' };
    const keyB = { provider: 'skip', model: 'skip/two' };
    const keyC = { provider: 'skip', model: 'skip/three' };
    const releaseHeldOne = await pool.acquire(keyA, 'main');
    const releaseHeldTwo = await pool.acquire(keyB, 'main');
    let blockedRelease = null;
    let laterRelease = null;
    const blocked = pool.acquire(keyA, 'main').then((release) => {
      blockedRelease = release;
    });
    const later = pool.acquire(keyC, 'main').then((release) => {
      laterRelease = release;
    });
    await delay(20);
    report(
      'skip-when-blocked: the model-blocked waiter and the later waiter both park',
      blockedRelease === null && laterRelease === null && pool.size === 2,
      JSON.stringify([blockedRelease !== null, laterRelease !== null, pool.size]),
    );
    releaseHeldTwo();
    await later;
    report(
      'skip-when-blocked: the model-blocked head does not block the later waiter on another model',
      laterRelease !== null && blockedRelease === null && pool.size === 2,
      JSON.stringify([blockedRelease !== null, laterRelease !== null, pool.size]),
    );
    releaseHeldOne();
    await blocked;
    report(
      'skip-when-blocked: the model-blocked waiter is admitted once its model frees',
      blockedRelease !== null && pool.size === 2,
    );
    laterRelease();
    blockedRelease();
    report('skip-when-blocked drains to empty', pool.size === 0, String(pool.size));
  }
  {
    const pool = new RequestPool();
    const pending = [];
    for (let i = 0; i < 12; i++) {
      pending.push(pool.acquire({ provider: `p${i}`, model: `p${i}/m${i}` }, 'main'));
    }
    const granted = await Promise.all(
      pending.map((acquiring) => Promise.race([acquiring.then(() => true), delay(50).then(() => false)])),
    );
    report(
      'one caller’s requests fill the whole pool',
      granted.filter(Boolean).length === 10 && pool.size === 10 && pool.stats().queued.main === 2,
      JSON.stringify([granted, pool.stats()]),
    );
    await Promise.all(
      pending.map((acquiring, i) =>
        granted[i] ? acquiring.then((release) => release()) : Promise.resolve(),
      ),
    );
    const everyRelease = await Promise.all(pending);
    for (const release of everyRelease) release();
    report(
      'the filled pool drains to empty',
      pool.size === 0 && pool.stats().queued.main === 0,
      JSON.stringify(pool.stats()),
    );
  }
}

async function unitAbort({ RequestPool }) {
  console.log('abort');
  {
    const pool = new RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const key = { provider: 'ab', model: 'ab/one' };
    const controller = new AbortController();
    controller.abort();
    let rejection = null;
    await pool.acquire(key, 'main', controller.signal).catch((error) => {
      rejection = error;
    });
    report(
      'an already-aborted signal rejects at once',
      rejection instanceof Error && rejection.name === 'AbortError',
      String(rejection),
    );
    report('a pre-aborted acquire never occupies the pool', pool.size === 0, String(pool.size));
  }
  {
    const pool = new RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const key = { provider: 'ab', model: 'ab/one' };
    const releaseHeld = await pool.acquire(key, 'main');
    const controller = new AbortController();
    const parked = pool.acquire(key, 'main', controller.signal);
    let rejection = null;
    const settled = parked.catch((error) => {
      rejection = error;
      return null;
    });
    await delay(10);
    report(
      'the waiter parks with its signal attached',
      pool.stats().queued.main === 1,
      JSON.stringify(pool.stats()),
    );
    controller.abort();
    report(
      'an aborted waiter leaves the queue at once',
      pool.stats().queued.main === 0,
      JSON.stringify(pool.stats()),
    );
    await settled;
    report(
      'the queued rejection is an Error named AbortError',
      rejection instanceof Error && rejection.name === 'AbortError',
      String(rejection),
    );
    const next = pool.acquire(key, 'main');
    let nextGranted = false;
    const nextSettled = next.then((release) => {
      nextGranted = true;
      return release;
    });
    await delay(10);
    report(
      'the aborted waiter is never granted',
      !nextGranted && pool.stats().queued.main === 1,
      JSON.stringify([nextGranted, pool.stats()]),
    );
    releaseHeld();
    const nextRelease = await nextSettled;
    report('the next free slot goes to the next waiter', nextGranted && pool.size === 1, String(pool.size));
    nextRelease();
    report(
      'the abort section drains to empty',
      pool.size === 0 && pool.stats().queued.main === 0,
      JSON.stringify(pool.stats()),
    );
  }
}

async function unitProxyGating({ RequestPool, keyOf, AssistantMessageEventStream }) {
  console.log('proxy gating');
  report(
    'AssistantMessageEventStream resolves from sdk-bridge',
    typeof AssistantMessageEventStream === 'function',
    String(typeof AssistantMessageEventStream),
  );
  if (typeof AssistantMessageEventStream !== 'function') return;
  const withTimeout = (promise, ms = 2000) => {
    const timeout = delay(ms).then(() => {
      throw new Error(`stream never settled within ${ms}ms`);
    });
    timeout.catch(() => {});
    return Promise.race([promise, timeout]);
  };
  const drain = async (stream) => {
    const events = [];
    for await (const event of stream) events.push(event);
    return events;
  };
  const makeFixture = (limits) => {
    const calls = [];
    const makeStream = (label, fail) => {
      const stream = new AssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: 'text_start', label });
        if (fail) {
          stream.push({
            type: 'error',
            reason: 'boom',
            error: messageOf(label, { stopReason: 'error', errorMessage: 'boom' }),
          });
        } else {
          stream.push({ type: 'done', message: messageOf(label) });
        }
      });
      return stream;
    };
    const target = {
      someField: 42,
      failNext: false,
      throwSync: false,
      streamSimple(model, context, options) {
        calls.push({ method: 'streamSimple', model: model.id, api: model.api ?? null });
        if (model.api === 'pi-virtual') return this.streamSimple(PHYSICAL_MODEL, context, options);
        if (this.throwSync) throw new Error('sync-boom');
        return makeStream(`inner:${model.id}`, this.failNext);
      },
      stream(model, _context, _options) {
        calls.push({ method: 'stream', model: model.id });
        if (this.throwSync) throw new Error('sync-boom-stream');
        return makeStream(`stream:${model.id}`, this.failNext);
      },
      async complete(model, _context, _options) {
        calls.push({ method: 'complete', model: model.id });
        return messageOf(`complete:${model.id}`);
      },
      helper() {
        calls.push({ method: 'helper' });
        return 'helper-ok';
      },
    };
    const pool = new RequestPool(limits);
    pool.attach(target);
    return { pool, target, calls, proxy: pool.runtimeFor('main') };
  };
  {
    const bare = new RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
    report('runtimeFor returns undefined when nothing is attached', bare.runtimeFor('main') === undefined);
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const subProxy = fx.pool.runtimeFor('sub');
    report(
      'runtimeFor exposes requestClass per kind',
      fx.proxy.requestClass === 'main' && subProxy.requestClass === 'sub',
      JSON.stringify([fx.proxy.requestClass, subProxy.requestClass]),
    );
    report('runtimeFor caches one proxy per kind', fx.pool.runtimeFor('main') === fx.proxy);
    report('non-gated fields read through', fx.proxy.someField === 42);
    report(
      'non-gated methods read through bound to the target',
      fx.proxy.helper() === 'helper-ok' && fx.calls.length === 1,
      JSON.stringify(fx.calls),
    );
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const holdRelease = await fx.pool.acquire(keyOf(PHYSICAL_MODEL), 'main');
    const outer = fx.proxy.streamSimple(PHYSICAL_MODEL, [], {});
    await delay(20);
    report(
      'gated streamSimple calls the target only after a grant',
      fx.calls.length === 0 && fx.pool.stats().queued.main === 1,
      JSON.stringify([fx.calls, fx.pool.stats()]),
    );
    holdRelease();
    const events = await withTimeout(drain(outer));
    const finalMessage = await withTimeout(outer.result());
    report(
      'gated streamSimple forwards every inner event',
      events.length === 2 && events[0].type === 'text_start' && events[1].type === 'done',
      JSON.stringify(events.map((event) => event.type)),
    );
    report(
      'gated streamSimple resolves the result with the done message',
      finalMessage === events[1].message && finalMessage.content[0].text === 'inner:physical-1',
      JSON.stringify(finalMessage),
    );
    report(
      'gated streamSimple releases the slot once the inner result settles',
      fx.pool.size === 0 && fx.pool.stats().queued.main === 0,
      JSON.stringify(fx.pool.stats()),
    );
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    fx.target.failNext = true;
    const holdRelease = await fx.pool.acquire(keyOf(PHYSICAL_MODEL), 'main');
    const outer = fx.proxy.streamSimple(PHYSICAL_MODEL, [], {});
    await delay(20);
    holdRelease();
    const events = await withTimeout(drain(outer));
    const result = await withTimeout(outer.result());
    report(
      'gated streamSimple forwards the error event and releases on a failed result',
      events.at(-1)?.type === 'error' && result === events.at(-1).error && fx.pool.size === 0,
      JSON.stringify([events.map((event) => event.type), fx.pool.size]),
    );
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    fx.target.throwSync = true;
    const outer = fx.proxy.streamSimple(PHYSICAL_MODEL, [], {});
    const events = await withTimeout(drain(outer));
    const result = await withTimeout(outer.result());
    report(
      'a synchronous target throw yields one error event with reason error',
      events.length === 1 && events[0].type === 'error' && events[0].reason === 'error',
      JSON.stringify([events.map((event) => event.type), events[0]?.reason]),
    );
    report(
      'the sync-throw result is an assistant message with stopReason error and the thrown message',
      result.role === 'assistant' && result.stopReason === 'error' && result.errorMessage === 'sync-boom',
      JSON.stringify(result),
    );
    report('a synchronous target throw releases the granted slot', fx.pool.size === 0, String(fx.pool.size));
    fx.target.throwSync = false;
    fx.proxy.streamSimple(PHYSICAL_MODEL, [], {});
    report(
      'a following request is admitted directly after the sync-throw release',
      fx.pool.stats().queued.main === 0,
      JSON.stringify(fx.pool.stats()),
    );
    await delay(20);
    report(
      'the following request settles and leaves the pool free',
      fx.pool.size === 0 && fx.pool.stats().queued.main === 0,
      JSON.stringify(fx.pool.stats()),
    );
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const holdRelease = await fx.pool.acquire(keyOf(PHYSICAL_MODEL), 'main');
    const outer = fx.proxy.streamSimple(VIRTUAL_MODEL, [], {});
    await delay(20);
    report(
      'a virtual entry calls the target ungated with the proxy as receiver',
      fx.calls.length === 1 &&
        fx.calls[0].method === 'streamSimple' &&
        fx.calls[0].model === 'virtual-1' &&
        fx.calls[0].api === 'pi-virtual',
      JSON.stringify(fx.calls),
    );
    report(
      'the virtual re-entry parks keyed on the physical model',
      fx.pool.stats().queued.main === 1 && !fx.calls.some((call) => call.model === 'physical-1'),
      JSON.stringify([fx.calls, fx.pool.stats()]),
    );
    holdRelease();
    const events = await withTimeout(drain(outer));
    report(
      'the virtual entry completes through the physical model and frees the slot',
      fx.calls.length === 2 &&
        events.at(-1)?.message?.content[0].text === 'inner:physical-1' &&
        fx.pool.size === 0,
      JSON.stringify([fx.calls, fx.pool.size]),
    );
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const holdRelease = await fx.pool.acquire(keyOf(PHYSICAL_MODEL), 'main');
    const pending = fx.proxy.completeSimple(PHYSICAL_MODEL, [], {});
    await delay(20);
    report(
      'completeSimple parks behind a full pool without calling the target',
      fx.calls.length === 0 && fx.pool.stats().queued.main === 1,
      JSON.stringify([fx.calls, fx.pool.stats()]),
    );
    holdRelease();
    const result = await withTimeout(pending);
    report(
      'completeSimple acquires once through the gated streamSimple and settles with the message',
      fx.calls.length === 1 &&
        fx.calls[0].method === 'streamSimple' &&
        !fx.calls.some((call) => call.method === 'complete') &&
        result.content[0].text === 'inner:physical-1' &&
        fx.pool.size === 0,
      JSON.stringify([fx.calls, fx.pool.size]),
    );
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const holdRelease = await fx.pool.acquire(keyOf(PHYSICAL_MODEL), 'main');
    const pending = fx.proxy.completeSimple(VIRTUAL_MODEL, [], {});
    await delay(20);
    report(
      'completeSimple on a virtual model passes the entry through and parks on the physical model',
      fx.calls.length === 1 && fx.calls[0].model === 'virtual-1' && fx.pool.stats().queued.main === 1,
      JSON.stringify([fx.calls, fx.pool.stats()]),
    );
    holdRelease();
    const result = await withTimeout(pending);
    report(
      'completeSimple on a virtual model acquires once keyed on the physical model',
      fx.calls.length === 2 &&
        fx.calls[1].model === 'physical-1' &&
        result.content[0].text === 'inner:physical-1' &&
        fx.pool.size === 0,
      JSON.stringify([fx.calls, fx.pool.size]),
    );
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const holdRelease = await fx.pool.acquire(keyOf(PHYSICAL_MODEL), 'main');
    const outer = fx.proxy.stream(PHYSICAL_MODEL, [], {});
    await delay(20);
    report(
      'gated stream parks and calls the target only after a grant',
      fx.calls.length === 0 && fx.pool.stats().queued.main === 1,
      JSON.stringify([fx.calls, fx.pool.stats()]),
    );
    holdRelease();
    const events = await withTimeout(drain(outer));
    await withTimeout(outer.result());
    report(
      'gated stream delegates to the target stream and forwards its events',
      fx.calls.length === 1 &&
        fx.calls[0].method === 'stream' &&
        events.at(-1)?.type === 'done' &&
        fx.pool.size === 0,
      JSON.stringify([fx.calls, events.map((event) => event.type), fx.pool.size]),
    );
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    fx.target.throwSync = true;
    const outer = fx.proxy.stream(PHYSICAL_MODEL, [], {});
    const events = await withTimeout(drain(outer));
    const result = await withTimeout(outer.result());
    report(
      'gated stream handles a synchronous target throw like streamSimple',
      events.length === 1 &&
        events[0].type === 'error' &&
        events[0].reason === 'error' &&
        result.role === 'assistant' &&
        result.stopReason === 'error' &&
        result.errorMessage === 'sync-boom-stream' &&
        fx.pool.size === 0,
      JSON.stringify([events.map((event) => event.type), result.stopReason, fx.pool.size]),
    );
    fx.target.throwSync = false;
    fx.proxy.stream(PHYSICAL_MODEL, [], {});
    report(
      'gated stream admits a following request directly after the sync-throw release',
      fx.pool.stats().queued.main === 0,
      JSON.stringify(fx.pool.stats()),
    );
    await delay(20);
    report(
      'gated stream leaves the pool free after the following request settles',
      fx.pool.size === 0 && fx.pool.stats().queued.main === 0,
      JSON.stringify(fx.pool.stats()),
    );
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const holdRelease = await fx.pool.acquire(keyOf(PHYSICAL_MODEL), 'main');
    const pending = fx.proxy.complete(PHYSICAL_MODEL, [], {});
    await delay(20);
    report(
      'gated complete parks and calls the target only after a grant',
      fx.calls.length === 0 && fx.pool.stats().queued.main === 1,
      JSON.stringify([fx.calls, fx.pool.stats()]),
    );
    holdRelease();
    const result = await withTimeout(pending);
    report(
      'gated complete delegates to the target complete and releases when it settles',
      fx.calls.length === 1 &&
        fx.calls[0].method === 'complete' &&
        result.content[0].text === 'complete:physical-1' &&
        fx.pool.size === 0,
      JSON.stringify([fx.calls, fx.pool.size]),
    );
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const holdRelease = await fx.pool.acquire(keyOf(PHYSICAL_MODEL), 'main');
    const controller = new AbortController();
    const outer = fx.proxy.streamSimple(PHYSICAL_MODEL, [], { signal: controller.signal });
    await delay(20);
    controller.abort();
    const events = await withTimeout(drain(outer));
    const result = await withTimeout(outer.result());
    report(
      'an aborted parked wait yields an error stream without calling the target',
      fx.calls.length === 0 &&
        events.length === 1 &&
        events[0].type === 'error' &&
        events[0].reason === 'aborted',
      JSON.stringify([fx.calls, events]),
    );
    report(
      'the aborted error message is an assistant message with stopReason aborted',
      result.role === 'assistant' &&
        result.content.length === 0 &&
        result.stopReason === 'aborted' &&
        result.provider === 'fake' &&
        result.model === 'physical-1' &&
        result.usage.totalTokens === 0 &&
        result.usage.cost.total === 0 &&
        typeof result.errorMessage === 'string' &&
        typeof result.timestamp === 'number',
      JSON.stringify(result),
    );
    holdRelease();
    report('the aborted wait leaves the pool drainable', fx.pool.size === 0, String(fx.pool.size));
  }
  {
    const fx = makeFixture({ globalMax: 1, providerMax: 9, modelMax: 9 });
    const controller = new AbortController();
    controller.abort();
    const outer = fx.proxy.streamSimple(PHYSICAL_MODEL, [], { signal: controller.signal });
    const events = await withTimeout(drain(outer));
    report(
      'a pre-aborted signal yields the aborted error stream at once',
      fx.calls.length === 0 && events.length === 1 && events[0].reason === 'aborted',
      JSON.stringify([fx.calls, events]),
    );
  }
}

async function unitWriteLane({ WriteLane }) {
  console.log('write lane');
  const lane = new WriteLane();
  report(
    'write lane limits pin writePerCwd',
    JSON.stringify(lane.limits) === JSON.stringify({ writePerCwd: 1 }),
    JSON.stringify(lane.limits),
  );
  const first = await lane.waitForSlot('/wl-a');
  report('write lane admits one writer per lane', lane.size === 1, String(lane.size));
  let parkedDone = false;
  const parked = lane.waitForSlot('/wl-a').then((slot) => {
    parkedDone = true;
    return slot;
  });
  await delay(20);
  report(
    'write lane parks the second writer in the same lane',
    !parkedDone && lane.size === 1,
    JSON.stringify([parkedDone, lane.size]),
  );
  const other = lane.tryAcquire('/wl-b');
  report('write lane admits another lane while one is parked', other !== null);
  lane.release(first);
  const parkedSlot = await parked;
  report(
    'write lane grants the parked writer on release',
    parkedDone && lane.size === 2,
    JSON.stringify([parkedDone, lane.size]),
  );
  lane.release(parkedSlot);
  lane.release(other);
  report('write lane drains to empty', lane.size === 0, String(lane.size));
}

async function unitAttachGate() {
  console.log('attach without the stream class throws');
  const fakeSdkDir = path.join(TMP, 'fake-sdk');
  fs.mkdirSync(path.join(fakeSdkDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(fakeSdkDir, 'dist', 'index.js'), 'export {};\n');
  const probePath = path.join(TMP, 'attach-probe.mjs');
  fs.writeFileSync(
    probePath,
    [
      "import { pathToFileURL } from 'node:url';",
      'const { RequestPool } = await import(pathToFileURL(process.env.POOL_PATH).href);',
      'const pool = new RequestPool();',
      'let threw = null;',
      'try {',
      '  pool.attach({ streamSimple() {} });',
      '} catch (error) {',
      '  threw = { message: error instanceof Error ? error.message : String(error) };',
      '}',
      "console.log(JSON.stringify({ threw, attached: pool.runtimeFor('main') !== undefined }));",
    ].join('\n'),
  );
  const child = spawn(process.execPath, [probePath], {
    cwd: TMP,
    env: {
      ...process.env,
      PI_SDK_DIR: STUB_SDK,
      PI_REAL_SDK_DIR: fakeSdkDir,
      POOL_PATH: path.join(NEST, 'request-pool.mjs'),
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {}
  report(
    'attach without the stream class throws',
    code === 0 && Boolean(parsed?.threw),
    `code=${code} threw=${JSON.stringify(parsed?.threw ?? null)}`,
  );
  report(
    'attach throws before storing the runtime',
    Boolean(parsed?.threw) && parsed?.attached === false,
    JSON.stringify(parsed),
  );
  const gateLines = stderr.split('\n').filter((line) => line.includes('pi-ai not resolvable'));
  report(
    'the missing stream class is reported once with its own wording',
    gateLines.length === 1,
    JSON.stringify(gateLines),
  );
}

async function main() {
  const modules = await loadModules();
  await unitPoolLimits(modules);
  await unitFifoAndClasses(modules);
  await unitAbort(modules);
  await unitProxyGating(modules);
  await unitWriteLane(modules);
  await unitAttachGate(modules);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? 'check:requestpool FAILED' : 'check:requestpool OK');
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
