---
name: development-pipeline
description: "One development pipeline with three ways in: small work the consultant does directly, a feature through the PDCA loop, an unknown-cause bug through the debug loop. The consultant interviews, records and hands off; the coordinator companion runs the loop from env add to the exit report. Use for big or high-blast-radius work, when the user asks for PDCA or debug, and for bugs whose root cause is unknown; skip for small work with a known cause (fix directly - the regression-test + mutation-check rule still applies)."
---

# Development pipeline

One pipeline for everything too big for ad-hoc delegation. The consultant (the main agent) understands what the owner needs and hands the work off; the coordinator companion runs the loop and returns an exit report. Every loop ends at stop and report; merging stays the owner's order.

## When

Three ways in, judged by the consultant:

- **Small work** - a wording or color tweak, a fix whose cause is known - is done directly: branch → change → checks → report, no sub-agents. The commit message is the record. A bug fix still gets a committed regression test, verified by mutation check (the debug loop's Verify).
- **A feature, or any direction change** - a convention, a design that constrains future work, multi-file or multi-repo work, a refactor, anything with a high blast radius even when small - runs the **PDCA loop**.
- **A bug whose root cause is unknown** - a crash, wrong behavior or data corruption with no known cause, a flaky test, a performance or misbehavior diagnosis - runs the **debug loop**.

The skip axis is fix size, not diagnosis cost: a small fix with an unknown root cause is diagnosed before any fix. The user may name either loop; otherwise the consultant judges the size.

## The consultant's part

The owner talks only to the consultant; everything the owner needs rides its reports.

**A feature:**

1. **Discuss.** Check the code, the conventions and the code base's own records first, so every question stands on what exists - a `librarian` companion reads large corpora for you. Ask until the motivation, the design, where the scope stops, how done will be known, the constraints that must not be touched and the risks are all clear. Raise conflicts and regression risks during the talk, not in a later report. The discussion ends when neither side has another question.
2. **Same page and record.** Restate the understanding in the chat as plain text - only what was discussed. The owner corrects it until you agree, and may stop there. On approval, write it as-is into the code base's record, per its convention - the confirmed text, not a new draft. No convention: the confirmed summary is the record.
3. **Go.** The owner decides on that record. No-go: it stays as a record and the process ends. Go: the loop runs without further owner input until the exit report, and stops only when a finding would change what was agreed.
4. **Hand off.** `ask('coordinator', "run the PDCA loop for <the confirmed requirement and its record> on a new branch <name>; return the exit report", { role: 'coordinator' })` - the role rides the first hand-off only. The call blocks until the exit report. Nothing is set up by hand: the branch, its box and the plan are the coordinator's.
5. **Report.** Return the exit report to the owner in plain English and stop.

On the owner's merge order: in every repository the branch touches, merge dev → main; restart the services the merge affects; `env rm <name>` - the name comes from the exit report; close the records per the code base's convention.

Resume point: before continuing in-flight work, read the record's discussion and the branch's state, and continue from there.

**A debug job.** No interview: the consultant hands off the symptom and the environment facts - the exact failure (error message, stack trace, exit code, wrong output), the commit SHA, dependency versions, runtime, config flags, a sample payload or seed where there is one, and which service or suite showed it - in one ask naming the debug loop and a branch name. The coordinator cuts the snapshot branch and runs the debug loop.

## The PDCA loop

Run by the coordinator companion, from the hand-off to the exit report.

**Plan - the coordinator**

- **Branch first.** `env add`: the branch and its box are the snapshot; everything happens there.
- **Documents.** Complete what the code base's convention requires on top of the approved record - its formal proposal, its ticket - following that convention. Such a document restates the approved record; nothing in it may be untraceable to that record.
- **Plan.** Map the real files first (`explorer` sub-agents), then write the plan as a temporary file in the dev worktree - never committed: task breakdown, files touched, testable acceptance criteria per task, the checks that gate the work, one task worktree per implementation task. A criterion worth keeping belongs in the record, not in the plan. Sub-agents see only their prompt, so each task prompt points at the plan and inlines its own acceptance criteria.
- **Review before coding.** A fresh `reviewer` that never saw the discussion gets the approved record, the documents and the plan - never the session transcript. It checks that they are faithful to what the owner approved, build all of it and nothing beyond, and are written so they are easy to read and hard to misinterpret. A blocker: fix and have the reviewer look again, two rounds at most - still blocked, back to the consultant. A finding that would change what was agreed stops the work and goes back to the consultant.

**Do - coders**

- One `coder` per task worktree through `workflow`; independent tasks in parallel, dependent tasks chained. An unknown-cause bug met on the way goes to the debug loop, not to a patch.
- The coordinator integrates: merges task branches into the dev branch one at a time, verifies after each, and reads the actual diffs before committing - never only the summaries.

**Check - reviewers**

- Machine: typecheck, linter and the relevant test/check suites, one suite per command.
- Fresh eyes: a new `reviewer` that never saw the implementation, given the approved record, the plan with its acceptance criteria and the merged diff - it knows only its prompt, so hand it everything. It trusts no claims and checks: the code against the request and engineering best practice; shortcuts and cut corners; anything broken that should not be; maintainability - simplification, decoupling, cleaner structure. The rubric lives in the `reviewer` role.
- On the merged result, not task by task: sub-agents cannot see each other, so cross-task problems show only after merge. A shared library change gets one reviewer per consumer.
- Every finding is a blocker, a minor or a nit.

**Act - coders**

- Fix the blockers and the minors the coordinator judges worth fixing; nits go in the report, not the code. A fresh `coder` does the fixing - a finished sub-agent cannot be resumed. Remove a shortcut, do not hide it; fix at the layer where the cause lives, not where it surfaced.
- Stop and return to the consultant when a fix would change what was agreed, contradicts a committed test (never change the test - name it), or shows the plan itself was wrong. New ideas go in the report for the next cycle.

**Loop and exit**

- Check → Act repeats, and each fix round is checked again: leave as soon as no blocker stands, two fix rounds at most. A blocker still standing after the second goes in the exit report.
- Exit report to the consultant: the record and plan paths, each acceptance criterion with its evidence, the review port (or the diff, for docs-only work), the environment's name for `env rm`, and anything deferred.

## The debug loop

Five phases for a bug whose root cause is unknown: Observe, Hypothesis, Test, Fix, Verify. The unit of progress is not a fix, it is one loop turn that eliminated uncertainty - the loop exits only when a single surviving hypothesis explains every observed fact and the fix falls out mechanically. Run by the coordinator companion from the hand-off (the symptom and the environment facts). Sub-agents do the token-heavy work - exploration, reproduction, experiments, the fix, final verification; hypotheses and decisions stay with the coordinator, a persistent companion that holds the ledger, and are never delegated to one-shot children.

**Snapshot first.** `env add` before anything else: the branch is cut from main's HEAD, and reproduction, experiments and the fix all happen on it or on sub-branches of it - throwaway worktrees for experiments and bisect checkouts, a task worktree for the fix. If main moves during the loop, the branch does not follow; the merge reconciles. Runtime environment facts (service status, ports) come from the hand-off or from status CLIs, which are one-liners.

### Observe

- **Capture & freeze state**: record the exact failure symptom - error message, stack trace, exit code, or wrong output - and the environment: commit SHA, dependency versions, OS/runtime, config flags, sample payload or seed. Facts, not interpretation; the hand-off carries most of it.
- **Reproduce deterministically before editing code.** The reproduce child (role `coder`, handed the reproducer) builds and iterates a minimal reproducer in `/tmp` until it fails reliably; intermittent → log inputs, timing and state transitions until a minimal reproduction exists. Its report carries the script path, the raw failing output byte-exact, and the environment facts.
- Not reproducible → the child reports exactly what it tried; the coordinator decides what only the owner can supply (some bugs reproduce only on the owner's environment) and returns to the consultant for precisely that.
- Optional explore child (role `explorer`) maps the ground: entry points, data flow, config, and the system layers the symptom crosses - client/input, business logic, data/storage, external network/runtime - with file paths and line numbers.
- Never theorize without a reproducer. Probes are disposable - `/tmp` scripts, log captures, temporary instrumentation - discovery only; the guard is the committed regression test.

### Hypothesis

- The coordinator converts evidence into **two or more competing falsifiable hypotheses** ("stale cache entry returned before TTL expiry", "off-by-one slice index on empty input"), each predicting a different observable outcome - one hypothesis is a guess; two that predict differently is a test.
- Keep a **hypothesis ledger** - hypothesis × discriminating experiment × outcome. Discarded hypotheses stay recorded with the evidence that killed them; the ledger lands in the exit report.
- Never delegated: hypothesis formation needs the full evidence picture, which the coordinator - a persistent companion - holds; one-shot children see one prompt each.
- Read the actual code path at the failing revision - the file, the branch actually taken - not memory of it.
- Two experiments in a row surprise you → the mental model is wrong: rebuild hypotheses before a third experiment.

### Test

- The coordinator picks the **cheapest experiment that discriminates** between hypotheses - an outcome that differs per hypothesis is decisive whichever way it goes; never one that merely confirms the favorite. `git bisect` is the archetype: every run halves the space regardless of outcome.
- Bisect along the boundaries first: recent changes (`git bisect`, recent diffs when a working baseline exists), system layers (client/input, logic, data/storage, network/runtime), reduced inputs (smallest case that still triggers).
- **One experiment per child run** (role `coder`, handed the one experiment): it executes exactly the probe specified and reports raw output byte-exact plus which hypotheses the outcome keeps or kills. Instrumentation at layer boundaries - targeted logs, assertions, breakpoints; narrow edits, never broad. Inspect actual values at the failure point, not assumed types, nullability, ordering, or concurrency timing. Check logs and metrics around the failure timestamp for correlated errors or resource exhaustion.
- Experiments that need code changes - including `git bisect` runs, which check out commits and would dirty a shared checkout - run in **throwaway worktrees** on sub-branches of the snapshot branch, one per experiment, created and removed by the coordinator. The experiment branch is **never merged back** - delete the worktree and branch when the experiment is dead or the loop closes. Children never branch or commit - the coordinator owns version control.
- One loop turn = one ledger update; loop rate beats plan quality.
- Hypothesis false → back to Hypothesis: make new, update, or test the next. True → Fix.
- Cap: about 5 discriminating experiments without a unique surviving hypothesis → stop and report the ledger as it stands.

### Fix

- The fix lands in a **task worktree** on the snapshot branch, provisioned by the coordinator for the fix child (role `coder`, handed the fix), which runs red-green-refactor:
  1. **Red** - write the failing regression test first, run it, watch it fail **for the right reason**: because the bug exists, not a typo or missing setup; confirm it covers the reproduction case. A test that cannot fail is testing nothing.
  2. **Green** - the smallest clean fix that addresses the root cause rather than masking symptoms - no swallowed exceptions, no arbitrary sleeps, no special-casing the observed input. Disqualifiers: symptom patched where it surfaced instead of where the bad value originates; the failing input special-cased while the same failure mode still reaches other inputs; the signal suppressed along with the symptom.
  3. **Refactor** - cleanup under the test's safety net, then loop.
- The fixer runs the checks relevant to its change in its worktree and reports exact commands and results. Children never commit - the coordinator reads the actual diff in the task worktree (never just the child's summary), commits it on the task branch, merges the task branch into the snapshot branch, then removes the task worktree and task branch.

### Verify - always

- Never conditional, never skipped. The reviewer never saw the implementation; handed the fix, it gets the symptom, the reproducer (its content in the prompt - `/tmp` does not survive restarts), the hypothesis ledger, and the fix's file paths and diff.
- It runs in its own fresh disposable worktree off the snapshot branch - the mutation check reverts and restores code, so isolating it in a disposable worktree ensures the branch can never be left reverted. The coordinator removes the worktree and branch after verification.
- It trusts no claims. Four checks: **fix ↔ cause** (the hotfix sweep: name the cause in one sentence before judging the fix; "does this address why it broke, or only what we saw when it broke?", "if it comes back, is the failure louder or silent?" - a hotfix usually suppresses the signal along with the symptom); **test ↔ bug** (the mutation check: copy the fixed files aside, revert the fix, run the affected suite - the regression test must fail; restore from the pre-mutation copy and `cmp`-verify byte-identical immediately, before any further suite run or conclusion; unexpected PASS → restore first, investigate second); **machine gates** (affected suites, typecheck where relevant, the linter - one suite per command, never piped through `head`); **debris** (temporary debug statements, scratch files, unintended edits).
- Findings classified blocker | minor | nit. Blockers → fresh fixer child on a new task worktree, merge, re-Verify. Cap 2 Fix → Verify cycles, then stop and report the findings as they stand.

### Stop and escalate

Return to the consultant, the loop stopped, when: about 5 discriminating experiments leave no unique surviving hypothesis (report the ledger as it stands); the fix contradicts a committed test (never change it - name the test, what it asserts, why the fix breaks it); the fix turns out to be a feature of its own (the ledger is the Plan's evidence base).

### Clean up

Delete every experiment and verify worktree with its branch - never merged, gone when the debug is done. The snapshot branch outlives the loop - the owner's merge order owns its merge and the consultant's `env rm`. Temp files and scratch dirs removed; stray processes stopped by PID, never by pattern.

**Exit.** Regression test committed in a suite, affected suites and linter green, fix committed on the snapshot branch, experiment branches deleted → stop and report: root cause in one sentence, the ledger, the discriminating evidence, fix and test paths, mutation-check result, the reviewer's findings, the environment's name, anything deferred - a postmortem note when the bug was non-obvious (why it escaped testing, the guardrail that now covers it). Merges stay the owner's order.
