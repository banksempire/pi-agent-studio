const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const STUB_SDK = path.join(PRODUCT_ROOT, 'scripts', 'lib', 'stub-sdk');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'request-pool-'));
Object.assign(process.env, xdgIsolationEnv(TMP));
delete process.env.PI_SDK_DIR;
delete process.env.PI_REAL_SDK_DIR;

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
setTimeout(() => {
  console.log('check:requestpool FAILED (watchdog: the suite did not settle within 150s)');
  process.exit(1);
}, 150000);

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
    sdk: bridgeMod.sdk,
    sdkDir: bridgeMod.sdkDir,
    piAi: bridgeMod.piAi,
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
  {
    const pool = new RequestPool();
    let threw = null;
    let returned = 'unset';
    try {
      returned = pool.acquire({ provider: 'kind', model: 'kind/one' }, 'other');
    } catch (e) {
      threw = e;
    }
    report(
      'acquire throws synchronously on an unknown request class — the TypeError names the class before any promise exists',
      threw instanceof TypeError &&
        String(threw?.message).includes("'other'") &&
        returned === 'unset' &&
        pool.size === 0 &&
        pool.stats().queued.main === 0,
      String(threw ?? returned),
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

async function waitFor(predicate, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() > deadline) return false;
    await delay(10);
  }
}

function withTimeout(promise, ms, what) {
  const timeout = delay(ms).then(() => {
    throw new Error(`${what} did not settle within ${ms}ms`);
  });
  timeout.catch(() => {});
  return Promise.race([promise, timeout]);
}

const SEAM_MODEL_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

async function seamBoot({ sdk }) {
  const agentDir = path.join(process.env.XDG_CONFIG_HOME, 'pi-agent-studio', 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  const tmpRoot = path.join(TMP, 'seam');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const runtime = await sdk.ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    refreshOnCreate: false,
  });
  return { sdk, runtime, agentDir, tmpRoot };
}

async function seamProvider(harness, providerId, models) {
  const faux = harness.piAi.fauxProvider({ provider: providerId, api: `${providerId}-api`, models });
  harness.runtime.registerNativeProvider(faux.provider);
  const configured = await waitFor(() => harness.runtime.hasConfiguredAuth(providerId), 10000);
  if (!configured) throw new Error(`provider ${providerId} never became configured on the runtime`);
  return faux;
}

async function seamSession(harness, name, model, runtime, options = {}) {
  const cwd = path.join(harness.tmpRoot, `${name}-cwd`);
  fs.mkdirSync(cwd, { recursive: true });
  if (options.settings) {
    fs.mkdirSync(path.join(cwd, '.pi'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, '.pi', 'settings.json'),
      `${JSON.stringify(options.settings, null, 2)}\n`,
    );
  }
  const { session } = await harness.sdk.createAgentSession({
    cwd,
    sessionManager: harness.sdk.SessionManager.inMemory(cwd),
    agentDir: harness.agentDir,
    modelRuntime: runtime,
    model,
    thinkingLevel: 'off',
    ...(options.customTools ? { customTools: options.customTools } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
  });
  return session;
}

const disposeSession = (session) => {
  try {
    session.dispose();
  } catch {}
};

function hangingSteps(harness, faux, count) {
  const resolvers = [];
  const steps = [];
  for (let i = 0; i < count; i += 1) {
    steps.push(() => new Promise((resolve) => resolvers.push(resolve)));
  }
  faux.appendResponses(steps);
  return {
    get started() {
      return resolvers.length;
    },
    resolveAt(index, text) {
      const resolve = resolvers[index];
      if (!resolve) throw new Error(`no hanging step ${index} started (started: ${resolvers.length})`);
      resolve(harness.piAi.fauxAssistantMessage(text));
    },
  };
}

const seamUserContext = (text) => ({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] });
const seamStream = (proxy, model, text) => proxy.streamSimple(model, seamUserContext(text), {});
const seamDrained = (pool) =>
  pool.size === 0 && pool.stats().queued.main === 0 && pool.stats().queued.sub === 0;

async function seamSlotHeldDuringStream(harness) {
  console.log('seam: slot held only during the stream');
  const faux = await seamProvider(harness, 'seam-a', [
    {
      id: 'a1',
      name: 'A1',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ]);
  const pool = new harness.RequestPool({ globalMax: 2, providerMax: 4, modelMax: 4 });
  pool.attach(harness.runtime);
  const session = await seamSession(harness, 'seam-a', faux.models[0], pool.runtimeFor('main'), {
    tools: [],
  });
  const observations = [];
  let promptSettled = false;
  session.subscribe((event) => {
    if (event.type === 'message_end' || event.type === 'turn_end') {
      observations.push({ event: event.type, size: pool.size, settled: promptSettled });
    }
  });
  const hangs = hangingSteps(harness, faux, 1);
  const prompt = session.prompt('hello');
  prompt.then(
    () => {
      promptSettled = true;
    },
    () => {
      promptSettled = true;
    },
  );
  const held = await waitFor(() => pool.size === 1, 15000);
  report(
    'a hanging turn holds exactly one pool slot',
    held && pool.size === 1 && pool.stats().queued.main === 0,
    JSON.stringify({ stats: pool.stats(), held }),
  );
  report(
    'the provider was called once and the turn has not settled while the stream hangs',
    faux.state.callCount === 1 && !promptSettled,
    JSON.stringify({ callCount: faux.state.callCount, settled: promptSettled }),
  );
  hangs.resolveAt(0, 'stream done');
  await withTimeout(prompt, 20000, 'the seam-a turn');
  const finalMessage = observations.filter((entry) => entry.event === 'message_end').at(-1);
  report(
    'the slot releases with the stream, before the turn settles',
    Boolean(finalMessage) && finalMessage.size === 0 && finalMessage.settled === false,
    JSON.stringify({ finalMessage: finalMessage ?? null, sizeNow: pool.size }),
  );
  report(
    'the turn settles and leaves the pool empty without a warming request',
    seamDrained(pool) && faux.state.callCount === 1,
    JSON.stringify({ stats: pool.stats(), callCount: faux.state.callCount }),
  );
  disposeSession(session);
}

async function seamFreeDuringToolExecution(harness) {
  console.log('seam: free during tool execution');
  const faux = await seamProvider(harness, 'seam-b', [
    {
      id: 'b1',
      name: 'B1',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ]);
  const pool = new harness.RequestPool({ globalMax: 1, providerMax: 4, modelMax: 4 });
  pool.attach(harness.runtime);
  let toolRelease = null;
  const tool = {
    name: 'pool_wait',
    label: 'Pool Wait',
    description: 'blocks until the suite releases it',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async execute() {
      await new Promise((resolve) => {
        toolRelease = resolve;
      });
      return { content: [{ type: 'text', text: 'tool finished' }], details: undefined };
    },
  };
  const session = await seamSession(harness, 'seam-b', faux.models[0], pool.runtimeFor('main'), {
    customTools: [tool],
  });
  let toolStart = null;
  let promptSettled = false;
  session.subscribe((event) => {
    if (event.type === 'tool_execution_start') toolStart = { size: pool.size, settled: promptSettled };
  });
  faux.appendResponses([
    harness.piAi.fauxAssistantMessage([harness.piAi.fauxToolCall('pool_wait', {})], {
      stopReason: 'toolUse',
    }),
  ]);
  const hangs = hangingSteps(harness, faux, 1);
  const prompt = session.prompt('use the tool');
  prompt.then(
    () => {
      promptSettled = true;
    },
    () => {
      promptSettled = true;
    },
  );
  const toolStarted = await waitFor(() => toolRelease !== null, 20000);
  report(
    'the pool is free while the tool blocks on a promise',
    toolStarted && toolStart?.size === 0 && toolStart?.settled === false && pool.size === 0,
    JSON.stringify({ toolStarted, toolStart: toolStart ?? null, sizeNow: pool.size }),
  );
  report(
    'no provider call happens while the tool runs',
    faux.state.callCount === 1,
    JSON.stringify({ callCount: faux.state.callCount }),
  );
  toolRelease();
  const reacquired = await waitFor(() => pool.size === 1, 15000);
  report(
    'the follow-up request acquires a slot again',
    reacquired && faux.state.callCount === 2,
    JSON.stringify({ reacquired, callCount: faux.state.callCount, stats: pool.stats() }),
  );
  hangs.resolveAt(0, 'after the tool');
  await withTimeout(prompt, 20000, 'the seam-b turn');
  report(
    'the turn settles and leaves the pool empty',
    seamDrained(pool) && faux.state.callCount === 2,
    JSON.stringify({ stats: pool.stats(), callCount: faux.state.callCount }),
  );
  disposeSession(session);
}

async function seamMainBeforeSubAtGrant(harness) {
  console.log('seam: main before sub at grant time (global cap 1)');
  const faux = await seamProvider(harness, 'seam-c', [
    {
      id: 'c1',
      name: 'C1',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ]);
  const pool = new harness.RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
  pool.attach(harness.runtime);
  const model = faux.models[0];
  const hangs = hangingSteps(harness, faux, 4);
  const inFlight = seamStream(pool.runtimeFor('sub'), model, 'sub in flight');
  await waitFor(() => hangs.started === 1, 15000);
  const queuedSub1 = seamStream(pool.runtimeFor('sub'), model, 'sub waiter one');
  await delay(30);
  const queuedSub2 = seamStream(pool.runtimeFor('sub'), model, 'sub waiter two');
  await delay(30);
  const queuedMain = seamStream(pool.runtimeFor('main'), model, 'main waiter');
  await delay(30);
  report(
    'the in-flight sub holds the only slot; one main and two subs are parked',
    pool.size === 1 &&
      pool.stats().queued.main === 1 &&
      pool.stats().queued.sub === 2 &&
      faux.state.callCount === 1,
    JSON.stringify(pool.stats()),
  );
  hangs.resolveAt(0, 'sub in flight done');
  await withTimeout(inFlight.result(), 15000, 'the in-flight sub stream');
  const grantedMain = await waitFor(() => hangs.started === 2, 10000);
  report(
    'the parked main request is granted before the parked subs',
    grantedMain &&
      pool.stats().queued.main === 0 &&
      pool.stats().queued.sub === 2 &&
      faux.state.callCount === 2,
    JSON.stringify({ grantedMain, stats: pool.stats(), callCount: faux.state.callCount }),
  );
  hangs.resolveAt(1, 'main done');
  await withTimeout(queuedMain.result(), 15000, 'the queued main stream');
  const grantedSub1 = await waitFor(() => hangs.started === 3, 10000);
  report(
    'the first parked sub is granted next, FIFO within its class',
    grantedSub1 && pool.stats().queued.sub === 1,
    JSON.stringify({ grantedSub1, stats: pool.stats() }),
  );
  hangs.resolveAt(2, 'sub one done');
  await withTimeout(queuedSub1.result(), 15000, 'the first queued sub stream');
  const grantedSub2 = await waitFor(() => hangs.started === 4, 10000);
  report(
    'the second parked sub follows',
    grantedSub2 && pool.stats().queued.sub === 0,
    JSON.stringify(pool.stats()),
  );
  hangs.resolveAt(3, 'sub two done');
  await withTimeout(queuedSub2.result(), 15000, 'the second queued sub stream');
  report('the class block drains to empty', seamDrained(pool), JSON.stringify(pool.stats()));
}

async function seamNoPreemption(harness) {
  console.log('seam: no preemption');
  const faux = await seamProvider(harness, 'seam-d', [
    {
      id: 'd1',
      name: 'D1',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ]);
  const pool = new harness.RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
  pool.attach(harness.runtime);
  const model = faux.models[0];
  const hangs = hangingSteps(harness, faux, 2);
  const inFlight = seamStream(pool.runtimeFor('sub'), model, 'sub in flight');
  await waitFor(() => hangs.started === 1, 15000);
  const queuedMain = seamStream(pool.runtimeFor('main'), model, 'main waiter');
  await delay(30);
  await delay(150);
  report(
    'a main request queued behind an in-flight sub waits',
    pool.stats().queued.main === 1 && pool.size === 1 && faux.state.callCount === 1,
    JSON.stringify({ stats: pool.stats(), callCount: faux.state.callCount }),
  );
  report(
    'the in-flight request is untouched while the main waits',
    hangs.started === 1,
    JSON.stringify({ startedSteps: hangs.started, callCount: faux.state.callCount }),
  );
  hangs.resolveAt(0, 'sub completes');
  const message = await withTimeout(inFlight.result(), 15000, 'the in-flight sub stream');
  const granted = await waitFor(() => hangs.started === 2, 10000);
  report(
    'the in-flight sub completes normally and the main is granted when it ends',
    message?.stopReason === 'stop' && granted && pool.stats().queued.main === 0,
    JSON.stringify({ stopReason: message?.stopReason ?? null, granted, stats: pool.stats() }),
  );
  hangs.resolveAt(1, 'main completes');
  await withTimeout(queuedMain.result(), 15000, 'the queued main stream');
  report('the preemption block drains to empty', seamDrained(pool), JSON.stringify(pool.stats()));
}

async function seamAbortWhileQueued(harness) {
  console.log('seam: abort while queued');
  const faux = await seamProvider(harness, 'seam-e', [
    {
      id: 'e1',
      name: 'E1',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ]);
  const pool = new harness.RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
  pool.attach(harness.runtime);
  const sessionA = await seamSession(harness, 'seam-e-a', faux.models[0], pool.runtimeFor('main'), {
    tools: [],
  });
  const sessionB = await seamSession(harness, 'seam-e-b', faux.models[0], pool.runtimeFor('main'), {
    tools: [],
  });
  const sessionC = await seamSession(harness, 'seam-e-c', faux.models[0], pool.runtimeFor('main'), {
    tools: [],
  });
  const hangs = hangingSteps(harness, faux, 2);
  const promptA = sessionA.prompt('hold the slot');
  promptA.catch(() => {});
  await waitFor(() => hangs.started === 1 && pool.size === 1, 20000);
  const promptB = sessionB.prompt('queued behind session A');
  promptB.catch(() => {});
  const parked = await waitFor(() => pool.stats().queued.main === 1, 20000);
  report(
    'a second session parks while the pool is full',
    parked && faux.state.callCount === 1 && hangs.started === 1,
    JSON.stringify({ parked, stats: pool.stats(), callCount: faux.state.callCount }),
  );
  await sessionB.abort();
  await withTimeout(promptB, 20000, 'the aborted session B turn');
  const lastB = sessionB.messages.filter((message) => message.role === 'assistant').at(-1);
  report(
    'session.abort() drops the queued request at once and the provider is never called for it',
    pool.stats().queued.main === 0 && faux.state.callCount === 1 && hangs.started === 1,
    JSON.stringify({ stats: pool.stats(), callCount: faux.state.callCount }),
  );
  report(
    'the aborted turn settles with an aborted assistant message',
    lastB?.stopReason === 'aborted',
    JSON.stringify(lastB ? { stopReason: lastB.stopReason } : { lastB: null }),
  );
  const promptC = sessionC.prompt('the next waiter');
  promptC.catch(() => {});
  await waitFor(() => pool.stats().queued.main === 1, 20000);
  hangs.resolveAt(0, 'session A done');
  await withTimeout(promptA, 20000, 'the session A turn');
  const grantedC = await waitFor(() => hangs.started === 2 && pool.stats().queued.main === 0, 15000);
  report(
    'the next free slot goes to the next waiter (session C)',
    grantedC && faux.state.callCount === 2,
    JSON.stringify({ grantedC, callCount: faux.state.callCount, stats: pool.stats() }),
  );
  hangs.resolveAt(1, 'session C done');
  await withTimeout(promptC, 20000, 'the session C turn');
  report('the abort block drains to empty', seamDrained(pool), JSON.stringify(pool.stats()));
  disposeSession(sessionA);
  disposeSession(sessionB);
  disposeSession(sessionC);
}

async function seamVirtualCountsAsPhysical(harness) {
  console.log('seam: a virtual model counts as its physical model');
  const runtime = harness.runtime;
  const faux = await seamProvider(harness, 'seam-f', [
    {
      id: 'f1',
      name: 'F1',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ]);
  const pool = new harness.RequestPool({ globalMax: 4, providerMax: 4, modelMax: 1 });
  pool.attach(runtime);
  runtime.registerVirtualModel({
    provider: 'seam-f',
    id: 'vf1',
    name: 'Seam Virtual F',
    route: () => ({ model: runtime.getPhysicalModel('seam-f', 'f1'), thinkingLevel: 'off' }),
  });
  const registered = await waitFor(() => runtime.getModel('seam-f', 'vf1')?.api === 'pi-virtual', 10000);
  report(
    'the virtual model is registered on the runtime',
    registered,
    JSON.stringify({ api: runtime.getModel('seam-f', 'vf1')?.api ?? null }),
  );
  if (!registered) return;
  const hangs = hangingSteps(harness, faux, 2);
  const hold = seamStream(pool.runtimeFor('main'), faux.models[0], 'hold the physical slot');
  await waitFor(() => hangs.started === 1 && pool.size === 1, 15000);
  const session = await seamSession(
    harness,
    'seam-f',
    runtime.getModel('seam-f', 'vf1'),
    pool.runtimeFor('main'),
    {
      tools: [],
    },
  );
  const prompt = session.prompt('virtual hello');
  prompt.catch(() => {});
  const parked = await waitFor(() => pool.stats().queued.main === 1, 20000);
  report(
    'the virtual request waits keyed on its physical model (modelMax 1)',
    parked && pool.size === 1 && faux.state.callCount === 1 && hangs.started === 1,
    JSON.stringify({ parked, stats: pool.stats(), callCount: faux.state.callCount }),
  );
  hangs.resolveAt(0, 'physical hold done');
  await withTimeout(hold.result(), 15000, 'the physical hold stream');
  const granted = await waitFor(() => hangs.started === 2, 15000);
  report(
    'the virtual turn is admitted once the physical slot frees',
    granted && faux.state.callCount === 2,
    JSON.stringify({ granted, callCount: faux.state.callCount }),
  );
  hangs.resolveAt(1, 'virtual answer');
  await withTimeout(prompt, 25000, 'the virtual turn');
  const last = session.messages.filter((message) => message.role === 'assistant').at(-1);
  report(
    'the virtual turn settles through the physical model and frees the pool',
    seamDrained(pool) && last?.provider === 'seam-f' && last?.model === 'f1',
    JSON.stringify({
      stats: pool.stats(),
      last: last ? { provider: last.provider, model: last.model } : null,
    }),
  );
  disposeSession(session);
}

async function seamCompleteSimpleGate(harness) {
  console.log('seam: completeSimple passes the gate');
  const runtime = harness.runtime;
  const faux = await seamProvider(harness, 'seam-g', [
    {
      id: 'g1',
      name: 'G1',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ]);
  const pool = new harness.RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
  pool.attach(runtime);
  const hangs = hangingSteps(harness, faux, 2);
  const hold = seamStream(pool.runtimeFor('main'), faux.models[0], 'hold the slot');
  await waitFor(() => hangs.started === 1 && pool.size === 1, 15000);
  const pending = pool.runtimeFor('main').completeSimple(faux.models[0], seamUserContext('complete me'), {});
  await delay(30);
  report(
    'completeSimple parks behind a full pool without calling the provider',
    pool.stats().queued.main === 1 && faux.state.callCount === 1 && hangs.started === 1,
    JSON.stringify({ stats: pool.stats(), callCount: faux.state.callCount }),
  );
  hangs.resolveAt(0, 'hold done');
  await withTimeout(hold.result(), 15000, 'the hold stream');
  const completeStarted = await waitFor(() => hangs.started === 2, 10000);
  hangs.resolveAt(1, 'complete done');
  const completed = await withTimeout(pending, 20000, 'the completeSimple call');
  report(
    'completeSimple acquires once through the gate and settles with the message',
    completeStarted && completed?.stopReason === 'stop' && faux.state.callCount === 2 && seamDrained(pool),
    JSON.stringify({
      completeStarted,
      stopReason: completed?.stopReason ?? null,
      callCount: faux.state.callCount,
      stats: pool.stats(),
    }),
  );
  runtime.registerVirtualModel({
    provider: 'seam-g',
    id: 'vg1',
    name: 'Seam Virtual G',
    route: () => ({ model: runtime.getPhysicalModel('seam-g', 'g1'), thinkingLevel: 'off' }),
  });
  const registered = await waitFor(() => runtime.getModel('seam-g', 'vg1')?.api === 'pi-virtual', 10000);
  report(
    'the virtual model for the completeSimple half is registered',
    registered,
    JSON.stringify({ api: runtime.getModel('seam-g', 'vg1')?.api ?? null }),
  );
  if (!registered) return;
  const pool2 = new harness.RequestPool({ globalMax: 4, providerMax: 4, modelMax: 1 });
  pool2.attach(runtime);
  const hangs2 = hangingSteps(harness, faux, 2);
  const hold2 = seamStream(pool2.runtimeFor('main'), faux.models[0], 'hold the physical slot');
  await waitFor(() => hangs2.started === 1 && pool2.size === 1, 15000);
  const pendingV = pool2
    .runtimeFor('main')
    .completeSimple(runtime.getModel('seam-g', 'vg1'), seamUserContext('complete virtual'), {});
  await delay(30);
  report(
    'completeSimple on a virtual model parks on its physical model',
    pool2.stats().queued.main === 1 && faux.state.callCount === 3 && hangs2.started === 1,
    JSON.stringify({ stats: pool2.stats(), callCount: faux.state.callCount }),
  );
  hangs2.resolveAt(0, 'hold two done');
  await withTimeout(hold2.result(), 15000, 'the second hold stream');
  const completeStartedV = await waitFor(() => hangs2.started === 2, 10000);
  hangs2.resolveAt(1, 'virtual complete done');
  const completedV = await withTimeout(pendingV, 20000, 'the virtual completeSimple call');
  report(
    'the virtual completeSimple settles through the physical model and frees the pool',
    completeStartedV &&
      completedV?.stopReason === 'stop' &&
      completedV?.model === 'g1' &&
      faux.state.callCount === 4 &&
      seamDrained(pool2),
    JSON.stringify({
      completeStartedV,
      stopReason: completedV?.stopReason ?? null,
      model: completedV?.model ?? null,
      callCount: faux.state.callCount,
      stats: pool2.stats(),
    }),
  );
}

async function seamCompactionSummaryGate(harness) {
  console.log('seam: a compaction summary passes the gate');
  const faux = await seamProvider(harness, 'seam-h', [
    {
      id: 'h1',
      name: 'H1',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 100,
      maxTokens: 4096,
    },
  ]);
  const pool = new harness.RequestPool({ globalMax: 4, providerMax: 4, modelMax: 4 });
  pool.attach(harness.runtime);
  const session = await seamSession(harness, 'seam-h', faux.models[0], pool.runtimeFor('main'), {
    tools: [],
    settings: { compaction: { enabled: true, reserveTokens: 50, keepRecentTokens: 50 } },
  });
  let compactionEnd = null;
  session.subscribe((event) => {
    if (event.type === 'compaction_end') compactionEnd = event;
  });
  faux.appendResponses([
    harness.piAi.fauxAssistantMessage('first answer'),
    harness.piAi.fauxAssistantMessage('second answer'),
  ]);
  const hangs = hangingSteps(harness, faux, 1);
  await withTimeout(session.prompt('word '.repeat(300)), 30000, 'the first seam-h turn');
  const secondTurn = session.prompt('more '.repeat(200));
  secondTurn.catch(() => {});
  const summarizing = await waitFor(() => hangs.started === 1 && pool.size === 1, 30000);
  report(
    'the summarization request occupies a pool slot beyond the two turns',
    summarizing && faux.state.callCount === 3,
    JSON.stringify({ summarizing, callCount: faux.state.callCount, stats: pool.stats() }),
  );
  hangs.resolveAt(0, 'seam compaction summary');
  const ended = await waitFor(() => compactionEnd !== null, 30000);
  const summary = compactionEnd?.result?.summary;
  report(
    'the compaction completes with the provider-written summary',
    Boolean(ended) && typeof summary === 'string' && summary.includes('seam compaction summary'),
    JSON.stringify({ seen: Boolean(ended), summaryHead: String(summary ?? '').slice(0, 60) }),
  );
  await withTimeout(secondTurn, 30000, 'the second seam-h turn');
  report(
    'the compaction block drains to empty',
    seamDrained(pool) && faux.state.callCount === 3,
    JSON.stringify({ stats: pool.stats(), callCount: faux.state.callCount }),
  );
  disposeSession(session);
}

async function seamCaps(harness) {
  console.log('seam: caps key on provider and provider/id');
  const faux = await seamProvider(harness, 'seam-i', [
    {
      id: 'i1',
      name: 'I1',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 128000,
      maxTokens: 4096,
    },
    {
      id: 'i2',
      name: 'I2',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ]);
  const modelA = faux.models[0];
  const modelB = faux.models[1];
  const providerPool = new harness.RequestPool({ globalMax: 8, providerMax: 1, modelMax: 8 });
  providerPool.attach(harness.runtime);
  const hangsP = hangingSteps(harness, faux, 2);
  const holdA = seamStream(providerPool.runtimeFor('main'), modelA, 'hold i1');
  await waitFor(() => hangsP.started === 1 && providerPool.size === 1, 15000);
  const queuedB = seamStream(providerPool.runtimeFor('main'), modelB, 'queued i2');
  await delay(30);
  report(
    'the provider cap parks a different model of the same provider',
    providerPool.stats().queued.main === 1 && faux.state.callCount === 1 && hangsP.started === 1,
    JSON.stringify({ stats: providerPool.stats(), callCount: faux.state.callCount }),
  );
  hangsP.resolveAt(0, 'i1 done');
  await withTimeout(holdA.result(), 15000, 'the i1 hold stream');
  const grantedB = await waitFor(() => hangsP.started === 2, 15000);
  report(
    'the parked request is granted when the provider frees',
    grantedB && providerPool.stats().queued.main === 0,
    JSON.stringify({ grantedB, stats: providerPool.stats() }),
  );
  hangsP.resolveAt(1, 'i2 done');
  await withTimeout(queuedB.result(), 15000, 'the i2 stream');
  report(
    'the provider-cap block drains to empty',
    seamDrained(providerPool),
    JSON.stringify(providerPool.stats()),
  );

  const modelPool = new harness.RequestPool({ globalMax: 8, providerMax: 8, modelMax: 1 });
  modelPool.attach(harness.runtime);
  const callsBeforeModelHalf = faux.state.callCount;
  const hangsM = hangingSteps(harness, faux, 3);
  const holdM = seamStream(modelPool.runtimeFor('main'), modelA, 'hold the model');
  await waitFor(() => hangsM.started === 1 && modelPool.size === 1, 15000);
  const queuedSame = seamStream(modelPool.runtimeFor('main'), modelA, 'same model');
  await delay(30);
  report(
    'the model cap parks a second request for the same model',
    modelPool.stats().queued.main === 1 && hangsM.started === 1,
    JSON.stringify({ stats: modelPool.stats(), startedSteps: hangsM.started }),
  );
  const queuedOther = seamStream(modelPool.runtimeFor('main'), modelB, 'other model');
  await delay(30);
  report(
    'a sibling model on the same provider is admitted, so the cap keys on provider/id',
    hangsM.started === 2 && faux.state.callCount - callsBeforeModelHalf === 2 && modelPool.size === 2,
    JSON.stringify({
      startedSteps: hangsM.started,
      callsThisHalf: faux.state.callCount - callsBeforeModelHalf,
      stats: modelPool.stats(),
    }),
  );
  hangsM.resolveAt(0, 'model hold done');
  await withTimeout(holdM.result(), 15000, 'the model hold stream');
  const grantedSame = await waitFor(() => hangsM.started === 3, 15000);
  report(
    'the parked same-model request is admitted once the model frees',
    grantedSame && modelPool.stats().queued.main === 0,
    JSON.stringify({ grantedSame, stats: modelPool.stats() }),
  );
  hangsM.resolveAt(2, 'same model done');
  await withTimeout(queuedSame.result(), 15000, 'the same-model stream');
  hangsM.resolveAt(1, 'other model done');
  await withTimeout(queuedOther.result(), 15000, 'the other-model stream');
  report('the model-cap block drains to empty', seamDrained(modelPool), JSON.stringify(modelPool.stats()));
}

async function seamRuntimeIdentity(harness) {
  console.log('seam: the session runtime is the gated proxy');
  const faux = await seamProvider(harness, 'seam-j', [
    {
      id: 'j1',
      name: 'J1',
      reasoning: false,
      input: ['text'],
      cost: SEAM_MODEL_COST,
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ]);
  const pool = new harness.RequestPool({ globalMax: 1, providerMax: 9, modelMax: 9 });
  pool.attach(harness.runtime);
  const mainProxy = pool.runtimeFor('main');
  const subProxy = pool.runtimeFor('sub');
  const mainSession = await seamSession(harness, 'seam-j-main', faux.models[0], mainProxy, { tools: [] });
  const subSession = await seamSession(harness, 'seam-j-sub', faux.models[0], subProxy, { tools: [] });
  report(
    'the main session holds the gated main proxy with requestClass main',
    mainSession.modelRuntime === mainProxy &&
      mainSession.modelRuntime.requestClass === 'main' &&
      pool.runtimeFor('main') === mainProxy,
    JSON.stringify({
      requestClass: mainSession.modelRuntime?.requestClass ?? null,
      sameProxy: mainSession.modelRuntime === mainProxy,
    }),
  );
  report(
    'the sub session holds the gated sub proxy with requestClass sub',
    subSession.modelRuntime === subProxy && subSession.modelRuntime.requestClass === 'sub',
    JSON.stringify({
      requestClass: subSession.modelRuntime?.requestClass ?? null,
      sameProxy: subSession.modelRuntime === subProxy,
    }),
  );
  report('the two classes are distinct proxies over the same attached runtime', mainProxy !== subProxy);
  const hangs = hangingSteps(harness, faux, 2);
  const promptMain = mainSession.prompt('the main turn');
  promptMain.catch(() => {});
  await waitFor(() => hangs.started === 1 && pool.size === 1, 20000);
  const promptSub = subSession.prompt('the sub turn');
  promptSub.catch(() => {});
  const parked = await waitFor(() => pool.stats().queued.sub === 1, 20000);
  report(
    'a sub-class turn parks in the sub queue while the main turn holds the pool',
    parked && pool.stats().queued.main === 0 && faux.state.callCount === 1,
    JSON.stringify({ parked, stats: pool.stats(), callCount: faux.state.callCount }),
  );
  hangs.resolveAt(0, 'main done');
  await withTimeout(promptMain, 20000, 'the main turn');
  const grantedSub = await waitFor(() => hangs.started === 2, 15000);
  report(
    'the sub turn acquires through the same pool when the main releases',
    grantedSub && pool.stats().queued.sub === 0 && faux.state.callCount === 2,
    JSON.stringify({ grantedSub, stats: pool.stats(), callCount: faux.state.callCount }),
  );
  hangs.resolveAt(1, 'sub done');
  await withTimeout(promptSub, 20000, 'the sub turn');
  report('the identity block drains to empty', seamDrained(pool), JSON.stringify(pool.stats()));
  disposeSession(mainSession);
  disposeSession(subSession);
}

async function seamMain(modules) {
  let harness;
  try {
    harness = await seamBoot(modules);
  } catch (error) {
    report(
      'the real engine boots in-process (ModelRuntime.create without network)',
      false,
      error instanceof Error ? error.message : String(error),
    );
    return;
  }
  report('the real engine boots in-process (ModelRuntime.create without network)', true);
  harness.piAi = modules.piAi;
  harness.RequestPool = modules.RequestPool;
  const blocks = [
    seamSlotHeldDuringStream,
    seamFreeDuringToolExecution,
    seamMainBeforeSubAtGrant,
    seamNoPreemption,
    seamAbortWhileQueued,
    seamVirtualCountsAsPhysical,
    seamCompleteSimpleGate,
    seamCompactionSummaryGate,
    seamCaps,
    seamRuntimeIdentity,
  ];
  for (const block of blocks) {
    try {
      await block(harness);
    } catch (error) {
      failed = true;
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
      console.log(`  ✗ FAIL ${block.name} threw — ${detail.split('\n').slice(0, 3).join(' | ')}`);
    }
  }
}

async function main() {
  const modules = await loadModules();
  await unitPoolLimits(modules);
  await unitFifoAndClasses(modules);
  await unitAbort(modules);
  await unitProxyGating(modules);
  await unitWriteLane(modules);
  await unitAttachGate(modules);
  await seamMain(modules);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? 'check:requestpool FAILED' : 'check:requestpool OK');
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
