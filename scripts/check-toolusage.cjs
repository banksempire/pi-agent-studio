const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const PRODUCT_ROOT = path.join(__dirname, '..');
const REGISTRY = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'registry.mjs');
const JOURNAL = path.join(PRODUCT_ROOT, 'src', 'pi-nest', 'src', 'journal.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-usage-'));

let failed = false;
const report = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed = true;
};

function fakeSession() {
  return {
    thinkingLevel: null,
    subs: [],
    subscribe(cb) {
      this.subs.push(cb);
    },
    emit(ev) {
      for (const cb of this.subs) cb(ev);
    },
    dispose() {},
    prompt() {
      return Promise.resolve();
    },
    abort() {},
  };
}

async function main() {
  const { openJournal } = await import(pathToFileURL(JOURNAL).href);
  const mod = await import(pathToFileURL(REGISTRY).href);
  const AgentRegistry = mod.AgentRegistry;

  const dbPath = path.join(TMP, 'studio.db');

  {
    const j = openJournal(dbPath);
    j.recordToolCall('subagent');
    j.recordToolCall('subagent');
    j.recordToolCall('subagent');
    j.recordToolError('subagent');
    j.recordToolCall('read');
    j.recordToolCall('read');
    const summary = j.toolUsageSummary(7);
    const sub = summary.find((s) => s.tool === 'subagent');
    const read = summary.find((s) => s.tool === 'read');
    report(
      'journal aggregates calls and errors per tool',
      sub?.calls === 3 && sub?.errors === 1 && read?.calls === 2 && read?.errors === 0,
      JSON.stringify(summary),
    );
    report('summary ordered by calls desc', summary[0]?.tool === 'subagent');
  }

  {
    const j2 = openJournal(dbPath);
    const summary = j2.toolUsageSummary(7);
    report(
      'schema reopen is idempotent, rows persist',
      summary.find((s) => s.tool === 'subagent')?.calls === 3,
    );
  }

  {
    const j3 = openJournal(path.join(TMP, 'wired.db'));
    const r = new AgentRegistry({ journal: j3 });
    const s = fakeSession();
    r.attach('agent-tel', s);
    s.emit({ type: 'tool_execution_start', toolName: 'workflow', toolCallId: 'c1', args: {} });
    s.emit({ type: 'tool_execution_update', toolName: 'workflow', toolCallId: 'c1', partialResult: {} });
    s.emit({ type: 'tool_execution_end', toolName: 'workflow', toolCallId: 'c1', result: {}, isError: true });
    s.emit({ type: 'tool_execution_start', toolName: 'subagent', toolCallId: 'c2', args: {} });
    s.emit({
      type: 'tool_execution_end',
      toolName: 'subagent',
      toolCallId: 'c2',
      result: {},
      isError: false,
    });
    s.emit({ type: 'tool_execution_start' });
    s.emit({ type: 'message_end', message: {} });
    const summary = j3.toolUsageSummary(7);
    const wf = summary.find((x) => x.tool === 'workflow');
    const sa = summary.find((x) => x.tool === 'subagent');
    report(
      'registry telemetry: start counts call, failed end counts error',
      wf?.calls === 1 && wf?.errors === 1,
      JSON.stringify(summary),
    );
    report('successful end adds no error', sa?.errors === 0 && sa?.calls === 1);
  }

  {
    const r2 = new AgentRegistry({ journal: null });
    const s2 = fakeSession();
    r2.attach('agent-nojournal', s2);
    let threw = false;
    try {
      s2.emit({ type: 'tool_execution_start', toolName: 'subagent', toolCallId: 'c3', args: {} });
      s2.emit({
        type: 'tool_execution_end',
        toolName: 'subagent',
        toolCallId: 'c3',
        result: {},
        isError: true,
      });
    } catch {
      threw = true;
    }
    report('telemetry tolerates missing journal', !threw);
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? 'check:toolusage FAILED' : 'check:toolusage OK');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
