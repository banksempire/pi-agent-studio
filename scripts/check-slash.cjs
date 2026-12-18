const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { xdgIsolationEnv } = require('./lib/suite-stack.cjs');

const PRODUCT_ROOT = path.join(__dirname, '..');
const NEST = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'slash-'));

Object.assign(process.env, xdgIsolationEnv(TMP));

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};

const makeRegistry = (reload) => {
  const calls = { open: [], broadcast: [], close: [], state: [] };
  return {
    calls,
    open: async (file) => {
      calls.open.push(file);
      return { session: { reload } };
    },
    broadcast: (type, file, payload) => {
      calls.broadcast.push({ type, file, payload });
    },
    close: async (file) => {
      calls.close.push(file);
    },
    state: (file) => {
      calls.state.push(file);
      return null;
    },
  };
};

async function main() {
  try {
    const { execSlash } = await import(pathToFileURL(path.join(NEST, 'slash.mjs')).href);

    console.log('execSlash /reload through registry doubles');
    const rejectedCause = 'role file /x/consultant.md is malformed: bad tier';
    const rejectedRegistry = makeRegistry(async () => {
      throw new Error(rejectedCause);
    });
    const rejected = await execSlash(rejectedRegistry, { agentId: 'agent-a.jsonl', command: 'reload' });
    report(
      'a rejected session reload is reported with its cause, no success notice, no refresh broadcast, and the registry is not asked to close the session',
      rejected.ok === false &&
        typeof rejected.error === 'string' &&
        rejected.error.includes('Reload failed:') &&
        rejected.error.includes(rejectedCause) &&
        !rejected.notice &&
        !rejectedRegistry.calls.broadcast.some((b) => b.type === 'refresh') &&
        rejectedRegistry.calls.close.length === 0 &&
        rejectedRegistry.calls.open.length === 1,
      JSON.stringify({ result: rejected, registry: rejectedRegistry.calls }),
    );

    const plainRegistry = makeRegistry(() => Promise.reject('plain string'));
    const plain = await execSlash(plainRegistry, { agentId: 'agent-b.jsonl', command: 'reload' });
    report(
      'a reload that rejects with a non-error still names its cause',
      plain.ok === false && typeof plain.error === 'string' && plain.error.includes('plain string'),
      JSON.stringify({ result: plain, broadcasts: plainRegistry.calls.broadcast }),
    );

    const resolvedRegistry = makeRegistry(async () => {});
    const resolved = await execSlash(resolvedRegistry, { agentId: 'agent-c.jsonl', command: 'reload' });
    report(
      'a resolved reload returns the notice and broadcasts refresh once for the session file',
      resolved.ok === true &&
        resolved.notice === 'Reloaded resources (skills, prompts, context files).' &&
        resolvedRegistry.calls.broadcast.length === 1 &&
        resolvedRegistry.calls.broadcast[0]?.type === 'refresh' &&
        resolvedRegistry.calls.broadcast[0]?.file === 'agent-c.jsonl',
      JSON.stringify({
        result: { ok: resolved.ok, notice: resolved.notice },
        broadcasts: resolvedRegistry.calls.broadcast,
      }),
    );
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(failed ? 'check:slash FAILED' : 'check:slash OK');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
