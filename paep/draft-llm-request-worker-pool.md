---
number: null
title: LLM request worker pool
type: standards
status: wip
author: banksempire
discussions-to: topic #379
resolution: 382
requires: null
supersedes: null
superseded-by: null
created: 2026-12-21
---

# PAEP 0016 — LLM request worker pool

## Abstract

One pool per backend for every LLM request. A slot is one request — entered right before a request leaves the shared model runtime and left the moment its response stream ends — never a whole run. Three caps: global, per provider, per model (code defaults 10 · 4 · 4); no per-calling-session cap. Two classes by session, strict priority, no preemption: main (chat sessions and the sessions jobs run in) before sub (workflow children and companions), FIFO within each class, and Stop removes a queued request at once. Jobs keep no admission of their own. The write lane stays a per-run lock. Replaces the governor decision of PAEP-0002 and amends the caps line of PAEP-0005. No change to the pi-coding-agent SDK. Debate and decision: topic #379.

## Motivation

The backend runs many agent sessions in one process: chat tabs, their workflow children and `ask` companions, and scheduler jobs. The pool of PAEP-0002 (`SlotGovernor`, `pi-agent-studio/src/pi-nest/src/governor.mjs`) covers only the scheduler and workflow children, holds a slot for a whole run — a child spends its slot while running bash or reading files, not only while calling the model — and leaves chat sessions and companions unlimited; same-model siblings run strictly one after another (topic #326). Two changes: everyone in the pool, and a slot held only for the duration of an LLM request.

## Specification

- **One pool, one rule.** One pool per backend with three caps: global, per provider, per model. No per-calling-session cap — a session may use every free slot.
- **A slot is one LLM request.** The backend creates one shared model runtime and hands it to every session (main sessions directly; children and companions through their parent). The pool is entered right before a request leaves and left the moment the response stream ends — done, error or abort. Nothing else holds a slot: tool execution, waiting on children, waiting on an `ask`, idle time. Every LLM request passes this seam — agent turns, compaction summaries, cache warming. No exceptions.
- **Two classes by session, strict priority, no preemption.** A request carries its session's class. main: a chat session, and the sessions jobs create or reuse (a job run is an ordinary prompt to a main session). sub: workflow children and companions. Everything a session requests — turns, compaction, cache warming — carries that class. When a slot frees, the main queue is served first; FIFO within each class. An in-flight request is never interrupted — a main request that finds the pool full waits for the next free slot like anyone else.
- **Stop cancels the wait.** Aborting a session whose request is still queued removes it from the queue at once; no slot is ever granted to a dead request.
- **Keys.** Provider and model caps key on the request's actual model — a virtual model counts as the physical model it routes to.
- **Write lane stays per run.** "One writer per worktree" is about the whole run, not the LLM call — it stays a separate per-run lock for write children, unchanged.
- **Defaults and config.** Code defaults global 10 · provider 4 · model 4. The three numbers stay editable where they are today — the Jobs panel, relabelled "concurrent LLM requests" — and through the same API; the per-caller cap is removed. A per-provider config UI is a later, separate feature, not in this EP.
- **Jobs.** The scheduler keeps no admission of its own: due jobs start, deliver their prompt to a main session (fresh or existing), and queue at the pool in the main class. The Jobs panel's running and waiting figures come from the journal's run records.

**What changes, per session kind.**

- Chat tab — in the pool, main class. Its turn can wait when every slot is in flight (it never could before).
- Workflow children and companions — in the pool (companions were explicitly out), sub class. They hold nothing between requests, so same-model siblings now genuinely overlap (the #326 symptom disappears).
- Jobs — no run admission; main class, through the session they run in.
- Bundled TUI — a separate process, outside the pool, as before.

**Wordings.** The `workflow` tool's governor sentence and the Jobs panel labels describe the request pool, the two classes and the defaults. Pool visibility — in-flight and waiting counts, a waiting marker — is a later design, not in this EP.

**SDK.** No change to the pi-coding-agent SDK. The feature uses the public `createAgentSession({ modelRuntime })` option and the public `ModelRuntime` (`create`, `streamSimple`, `completeSimple`); PAS wraps those methods on the instance it created. These names join the repo manual's engine-upgrade gate list.

**Guards.** A suite pins the seam against the real engine with a scripted provider: slot held only during the stream, free during tool execution, main-before-sub at grant time, no preemption, abort-while-queued.

## Scope

`src/pi-nest/src/` — the request pool replacing `governor.mjs`; `scheduler.mjs` (no run admission; figures from the run records); `subagents.mjs` (children and companions in the sub class; the write lane; the `workflow` tool's governor sentence); `registry.mjs`, `slash.mjs` and `models.mjs` (main sessions receive the shared runtime); `journal.mjs` (the run-record figures); `sdk-bridge.mjs` (the engine's stream class the seam builds on); `src/pi-studio/server/index.mjs` (the shared runtime, the pool, the caps API); `src/pi-studio/layout/` and `src/pi-studio/components/JobsTab.vue` (the Jobs panel wordings); `scripts/check-request-pool.cjs` (new), the rewritten cases of `scripts/check-subagents.cjs`, `scripts/check-companions.cjs`, `scripts/check-scheduler.cjs` and `scripts/check-job-editor.cjs`; the repo manual's SDK contract list. The committed tests that pinned the old per-run behaviour are rewritten — `check-companions` "an in-flight ask holds no governor slot"; `check-subagents` "second child queued behind governor cap" and "queued child aborted without spawning"; `check-scheduler` "global cap: only 2 of 3 due jobs start" and "stats exposes running, waiting and limits" — together with the other cases that pin the scheduler's run admission and the per-caller cap; the governor's FIFO and write-lane unit tests stay.

## Rejected Ideas

- **A per-calling-session cap** — removed by decision: a session may use every free slot.
- **Preemption of an in-flight request** — rejected: a main request that finds the pool full waits for the next free slot like anyone else.
- **Pool visibility** (in-flight and waiting counts, a waiting marker) — a later design, not in this EP.
- **A per-provider config UI** — a later, separate feature.
- **A change to the pi-coding-agent SDK** — rejected: the public `modelRuntime` option and the public `ModelRuntime` suffice.
- **Keeping a scheduler admission** — rejected: due jobs start and queue at the pool in the main class.

## Backwards Compatibility

Replaces the governor decision of PAEP-0002 (its per-run global/provider/model caps with `perCallerMax`, FIFO admission): PAEP-0002's other decisions stand, so that EP is amended to point here rather than superseded wholesale. Amends one line of PAEP-0005 — the journal-backed caps are request caps and a due run no longer waits for a scheduler slot. PAEP-0013 made no governor promise, so nothing to amend there.

Behaviour that changes, accepted with the record: a chat's own turn can wait for a slot when the pool is saturated — never behind sub requests, but within the main class jobs and the chat share one FIFO, so a burst of due jobs can put the chat behind a few job requests. Many jobs due at once means many live sessions at once; the old job admission is gone by decision. The shared runtime means catalog and credential state is shared across sessions — same files, loaded once; providers and virtual models a project's extensions register land on that one runtime too, for every session's catalog.

A persisted `perCallerMax` row is ignored by the pool; the caps API and the Jobs panel carry the three remaining numbers. The Jobs panel's "waiting" figure counts runs inserted but not yet delivered, "running" the delivered runs not yet finished; a request waiting at the pool is not shown.

Committed tests that pinned the old per-run behaviour are rewritten, none weakened: the five cases the record names, the scheduler cases that pinned run admission by model and provider and the manual run's wait for a slot, and the per-caller fairness cases; the governor's FIFO and write-lane unit tests stay.
