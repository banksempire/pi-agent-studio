---
name: debug
description: "Structured debugging loop — Observe (capture & freeze state, reproduce), Hypothesis (falsifiable hypotheses in a ledger), Test (discriminating experiments on throwaway branches), Fix (root-cause fix via red-green-refactor), Verify (fresh-eyes write sub-agent: hotfix sweep, mutation check, machine gates). Use when the main agent judges the problem big — unknown root cause, cross-layer symptom, flaky test, performance or misbehavior diagnosis — or when the user explicitly asks for debug. Skip for known-cause small fixes (fix directly; the regression-test + mutation-check rule still applies), text/color tweaks, and planned features or refactors (the pdca skill)."
---

# Debug

Five-phase loop for bugs the main agent judges big or the user explicitly names: Observe, Hypothesis, Test, Fix, Verify. The unit of progress is not a fix, it is one loop turn that eliminated uncertainty — the loop exits only when a single surviving hypothesis explains every observed fact and the fix falls out mechanically. Ends at stop-and-report; merges stay user-initiated. Sub-agents do the token-heavy work (exploration, reproduction, experiments, the fix loop, final verification) under their role presets in `roles.json`; hypotheses and decisions stay with the coordinator.

## When

- The user asks for debug.
- The main agent judges the problem big: a failure whose root cause is unknown — crash, wrong behavior, data corruption; a cross-layer symptom; a flaky test (order/timing-dependent is unknown-cause by definition; the reproducer may be statistical — rerun N times, vary seed or order); performance or misbehavior diagnosis (the probe is a measurement; the baseline is an Observe fact, not a theory).
- Not for: known cause + known fix → fix directly and satisfy the regression-test + mutation-check rule, no loop. Text/color tweaks. Planned features, refactors, multi-workstream work → the `pdca` skill.
- Handoff: diagnosis reveals a big fix → stop, carry the ledger into PDCA's Plan. A small bug inside a big plan runs this loop for its diagnosis only.

## Sub-agent map

| Phase | Role | Mode |
|---|---|---|
| Observe / explore | `debug-explorer` | read — optional |
| Observe / reproduce | `debug-runner` | write |
| Hypothesis | coordinator only | never delegated |
| Test | `debug-runner` | write |
| Fix | `debug-fixer` | write |
| Verify | `debug-verifier` | write — always |

**Role-only default:** each role has a preset model tier bound in `roles.json`. For every registered-role node on a `workflow` call, pass **only** `role` — omit node `tier`, `model`, `thinking`, and workflow-level `spec.tier` / `spec.model`+`spec.thinking`. Never pick or override a sub-agent's tier or model on your own judgment. Only when the user explicitly asks to use a different tier or model for a sub-agent, keep `role` (so its contract still applies) and add a **node-level** `tier` or `model`+`thinking` override (`spec.tier` / `spec.model` cannot override a role's preset tier).

## Observe

- **Capture & freeze state**: record the exact failure symptom — error message, stack trace, exit code, or wrong output — and the environment: commit SHA, dependency versions, OS/runtime, config flags, sample payload or seed. Facts, not interpretation.
- **Reproduce deterministically before editing code.** The reproduce child (role `debug-runner`) builds and iterates a minimal reproducer in `/tmp` until it fails reliably; intermittent → log inputs, timing, and state transitions until a minimal reproduction exists. Its report carries the script path, the raw failing output byte-exact, and the environment facts.
- Not reproducible → the child reports exactly what it tried; the coordinator decides what only the user can supply (some bugs reproduce only on the user's environment) and asks the user for precisely that.
- Optional explore child (role `debug-explorer`) maps the ground: entry points, data flow, config, and the system layers the symptom crosses — client/input, business logic, data/storage, external network/runtime — with file paths and line numbers. Runtime environment (service status, ports) stays with the coordinator: status CLIs are one-liners.
- Never theorize without a reproducer. Probes are disposable — `/tmp` scripts, log captures, temporary instrumentation — discovery only; the guard is the committed regression test.

## Hypothesis

- Convert evidence into **≥2 competing falsifiable hypotheses** ("stale cache entry returned before TTL expiry", "off-by-one slice index on empty input"), each predicting a different observable outcome — one hypothesis is a guess; two that predict differently is a test.
- Keep a **hypothesis ledger** — hypothesis × discriminating experiment × outcome. Discarded hypotheses stay recorded with the evidence that killed them; the ledger lands in the final report. It is the audit trail that the loop converged on truth rather than got tired.
- Never delegated: hypothesis formation needs the full evidence picture only the coordinator holds, and it costs a few tokens.
- Read the actual code path at the failing revision — the file, the branch actually taken — not memory of it.
- Two experiments in a row surprise you → the mental model is wrong: rebuild hypotheses before a third experiment.

## Test

- The coordinator picks the **cheapest experiment that discriminates** between hypotheses — an outcome that differs per hypothesis is decisive whichever way it goes; never one that merely confirms the favorite. `git bisect` is the archetype: every run halves the space regardless of outcome.
- Bisect along the boundaries first: recent changes (`git bisect`, recent diffs when a working baseline exists), system layers (client/input, logic, data/storage, network/runtime), reduced inputs (smallest case that still triggers).
- **One experiment per child run** (role `debug-runner`): it executes exactly the probe specified and reports raw output byte-exact plus which hypotheses the outcome keeps or kills. Instrumentation at layer boundaries — targeted logs, assertions, breakpoints; narrow edits, never broad. Inspect actual values at the failure point, not assumed types, nullability, ordering, or concurrency timing. Check logs and metrics around the failure timestamp for correlated errors or resource exhaustion.
- Experiments that need code changes — including `git bisect` runs, which check out commits and would dirty a shared checkout — run in **throwaway task worktrees**. Create the dev branch at the first code-touching experiment and reuse it for the fix; provision one disposable git worktree per experiment (`git worktree add`). The child edits code there; the experiment branch is **never merged back** — delete the worktree and branch when the experiment is dead or the loop closes (`git worktree remove` + `git branch -D`). Children never branch or commit — the coordinator owns version control.
- Timebox experiment children generously — a timed-out child reports only its failure; its findings are lost. One loop turn = one ledger update; loop rate beats plan quality.
- Hypothesis false → back to Hypothesis: make new, update, or test the next. True → Fix.
- Cap: ~5 discriminating experiments without a unique surviving hypothesis → stop and report the ledger as it stands.

## Fix

- Reuse the dev branch created at the first code-touching experiment, or create it now if no experiment needed one. Provision a task worktree (`git worktree add`) for the fix child (role `debug-fixer`), which runs red-green-refactor:
  1. **Red** — write the failing regression test first, run it, watch it fail **for the right reason**: because the bug exists, not a typo or missing setup; confirm it covers the reproduction case. A test that cannot fail is testing nothing.
  2. **Green** — the smallest clean fix that addresses the root cause rather than masking symptoms — no swallowed exceptions, no arbitrary sleeps, no special-casing the observed input. Disqualifiers: symptom patched where it surfaced instead of where the bad value originates; the failing input special-cased while the same failure mode still reaches other inputs; the signal suppressed along with the symptom.
  3. **Refactor** — cleanup under the test's safety net, then loop.
- The fixer runs the checks relevant to its change in its worktree and reports exact commands and results. Children never commit — the coordinator reads the actual diff in the task worktree (never just the child's summary), commits it on the task branch, merges the task branch into the dev branch, then removes the task worktree and task branch.

## Verify — always

- Never conditional, never skipped. The verifier (role `debug-verifier`, **write** — the mutation check reverts and restores code) never saw the implementation; it gets the symptom, the reproducer (its content in the prompt — `/tmp` does not survive restarts), the hypothesis ledger, and the fix's file paths/diff.
- It runs in its own fresh disposable git worktree off the dev branch — the mutation check's revert/restore blast radius is that disposable worktree, so the dev branch can never be left reverted. Remove the worktree and branch after verification.
- It trusts no claims. Four checks:
  1. **Fix ↔ cause** (hotfix sweep): name the cause in one sentence before judging the fix; if you cannot, or the change does not act at that cause's layer, flag it — "does this address why it broke, or only what we saw when it broke?", "if it comes back, is the failure louder or silent?" (a hotfix usually suppresses the signal along with the symptom).
  2. **Test ↔ bug** (mutation check, the proof the regression test guards): copy the fixed files aside, revert the fix, run the affected suite — the regression test must fail; restore from the pre-mutation copy and `cmp`-verify byte-identical immediately, before any further suite run or conclusion. Unexpected PASS → restore first, investigate second.
  3. **Machine gates**: affected test/check suites, typecheck where relevant, and the project linter — one suite per command, never piped through `head`.
  4. **Debris**: temporary debug statements, scratch files, unintended edits left behind.
- Findings classified blocker | minor | nit. Blockers → fresh fixer child (children are one-shots — context reuse is not possible) on a new task worktree, merge, re-Verify. Cap 2 Fix→Verify cycles, then stop and report the findings as they stand.

## Stop / escalate

- ~5 discriminating experiments, no unique surviving hypothesis → stop and report the ledger.
- The fix contradicts a committed test → stop and ask.
- The fix turns out big → PDCA, ledger in hand as Plan's evidence base.

## Clean up & document

- Delete every experiment and verify worktree with its branch — never merged, gone when the debug is done (`git worktree remove --force` + `git branch -D`).
- The dev branch outlives the loop — the project workflow owns its merge and later removal.
- Temp files and scratch dirs removed; stray processes stopped by PID, never by pattern.
- Postmortem note in the final report when the bug was non-obvious: root cause in one sentence, why it escaped testing, the guardrail that now covers it.

## Exit

Regression test committed in a suite, affected suites and linter green, fix committed on the dev branch, experiment branches deleted → **stop and report**: root cause in one sentence, the ledger, the discriminating evidence, fix + test paths, mutation-check result, verifier findings, anything deferred. Merges stay user-initiated unless the project workflow says otherwise.

## Tool facts

| Fact | Value |
|---|---|
| children | read: `read`/`grep`/`find`/`ls` + `forum-read`; write: those + `edit`/`write`/`bash`; write children never commit, push, branch, or create worktrees — the coordinator owns version control; one writer per cwd (`writePerCwd` pinned to 1); a write node's `cwd` selects the worktree the child works in (AGENTS.md manuals load from the child's cwd upward); each child's final message is saved as `report.txt` next to its transcript |
| `workflow` | the only delegation tool; blocking — the parent waits for the whole DAG; every node must resolve to an explicit model (provider-qualified `provider/model` **plus explicit `thinking`**), tier, or registered role (node-level or workflow-level `spec.tier` / `spec.model`+`spec.thinking`; no session-model fallback); `timeout` in seconds, absent = unbounded, still bounded by the operator caps `PI_STUDIO_SUBAGENT_TIMEOUT_MS`/`PI_STUDIO_SUBAGENT_WRITE_TIMEOUT_MS` |
| forum | children consult the board read-only via `forum-read`; child-surfaced friction rides the final message — the coordinator owns `forum-write` and surfaces or posts it per the workspace contract |
| roles | this skill ships `roles.json` next to `SKILL.md`; registered names are namespaced `<skill>-<key>` — `debug-explorer`, `debug-runner` (shared by Reproduce and Test), `debug-fixer`, `debug-verifier`; a registered role injects its contract and binds its preset tier (precedence: node `model`+`thinking` > node `tier` > role tier > `spec.tier` / `spec.model`+`spec.thinking`; node `thinking` alone overrides role-tier thinking); in this skill, follow the role-only default above (override at the node level alongside `role` only when the user explicitly asks); registry re-read on every workflow call; unknown names fail validation listing the registered names |
