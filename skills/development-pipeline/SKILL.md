---
name: development-pipeline
description: "One development pipeline with three ways in: small work the consultant does directly, a feature through the PDCA loop, an unknown-cause bug through the debug loop. The consultant interviews, records and hands off; the coordinator companion runs the loop from env add to the exit report. Use for big or high-blast-radius work, when the user asks for PDCA or debug, and for bugs whose root cause is unknown; skip for small work with a known cause (fix directly - the regression-test + mutation-check rule still applies)."
---

# Development pipeline

One pipeline for everything too big for ad-hoc delegation. The consultant (the main agent) understands what the owner needs and hands the work off; the coordinator companion runs the loop and returns an exit report. Every loop ends at stop and report; merging stays the owner's order.

## When

Three ways in, judged by the consultant:

- **Small work** - a wording or color tweak, a fix whose cause is known - is done directly: branch → change → checks → report → verify → merge, no sub-agents. The commit message is the record. A bug fix still gets a committed regression test, verified by the mutation check the debug loop's Verify describes - run by you in a disposable worktree cut after the fix is committed, and removed after.
- **A feature, or any direction change** - a convention, a design that constrains future work, multi-file or multi-repo work, a refactor, anything with a high blast radius even when small - runs the **PDCA loop**.
- **A bug whose root cause is unknown** - a crash, wrong behavior or data corruption with no known cause, a flaky test, a performance or misbehavior diagnosis - runs the **debug loop**.

The skip axis is fix size, not diagnosis cost: a small fix with an unknown root cause is diagnosed before any fix. The user may name either loop; otherwise the consultant judges the size.

## The consultant's part

**A feature:**

1. **Discuss.** Check the code, the conventions and the code base's own records first, so every question stands on what exists - a `librarian` companion reads large corpora for you. Ask until the motivation, the design, where the scope stops, how done will be known, the constraints that must not be touched and the risks are all clear. Raise conflicts and regression risks during the talk, not in a later report. The discussion ends when neither side has another question.
2. **Same page and record.** Restate the understanding in the chat as plain text - the motivation, the design, every conflict and risk you raised, and nothing that was not discussed. The owner corrects it until you agree, and may stop there. On approval, write it as-is into the code base's record, per its convention - the confirmed text, not a new draft. No convention: the confirmed summary is the record.
3. **Go.** The owner decides on that record. No-go: it stays as a record and the process ends. Go: the loop runs without further owner input until the exit report, and stops only when a finding would change what was agreed.
4. **Hand off.** Hand the work to the coordinator companion by `ask`, naming the loop, the confirmed requirement and its record, and a new branch name. Nothing is set up by hand: the branch, its box and the plan are the coordinator's.
5. **Report.** Return the exit report to the owner in plain English and stop.

On the owner's merge order: in every repository the branch touches, merge dev → main; restart the services the merge affects; `env rm <name>` - the name comes from the exit report; close the records per the code base's convention.

Resume point: before continuing in-flight work, read the record's discussion, `plan.md` or `ledger.md` in the dev worktree and the branch's state, and continue from there.

**A debug job.** No interview: the consultant hands off the symptom and the environment facts - the exact failure (error message, stack trace, exit code, wrong output), the commit SHA, dependency versions, runtime, config flags, a sample payload or seed where there is one, and which service or suite showed it - in one ask naming the debug loop and a branch name. The coordinator cuts the snapshot branch and runs the debug loop.

## The PDCA loop

Run by the coordinator companion, from the hand-off to the exit report.

**Plan - the coordinator**

- **Branch first.** `env add` for every repository the work touches, with no box for docs-only work: the branch is cut from main's HEAD and is the snapshot.
- **Documents.** Complete what the code base's convention requires on top of the approved record - its formal proposal, its ticket - following that convention. Such a document restates the approved record; nothing in it may be untraceable to that record.
- **Plan.** Map the real files first (`explorer` sub-agents), then write the plan as `plan.md` in the dev worktree of the repository the work mainly touches - never committed: task breakdown, files touched, testable acceptance criteria per task, the checks that gate the work, one task worktree per implementation task, provisioned by the coordinator per the repository manual's recipe. A criterion worth keeping belongs in the formal document where the convention keeps one, else in the record - never only in the plan. Sub-agents see only their prompt, so each task prompt points at the plan and inlines its own acceptance criteria.
- **Review before coding.** A fresh `reviewer` that never saw the discussion gets the approved record, the documents and the plan - never the session transcript. It checks that they are faithful to what the owner approved, build all of it and nothing beyond, and are written so they are easy to read and hard to misinterpret. A blocker: fix and have the reviewer look again, two rounds at most - still blocked, back to the consultant. A slip in the record itself is corrected by a reply, never an edit. A finding that would change what was agreed stops the work and goes back to the consultant.

**Do - coders**

- One `coder` per task worktree through `workflow`; independent tasks in parallel, dependent tasks chained. An unknown-cause bug met on the way goes to the debug loop, not to a patch.
- The coordinator integrates: merges task branches into the dev branch one at a time and verifies after each.

**Check - reviewers**

- Machine: the coordinator runs typecheck, linter and the relevant test/check suites, one suite per command.
- Fresh eyes: a new `reviewer` that never saw the implementation, spawned as a write node in a disposable worktree the coordinator cuts off the dev branch at the merged head, provisioned per the repository manual's recipe, and removes afterwards. It knows only its prompt, so hand it everything: the approved record, the plan with its acceptance criteria, the worktree path and the commit range to review. It takes the diff itself and runs the code itself. It trusts no claims and checks: the code against the request and engineering best practice; shortcuts and cut corners; anything broken that should not be; maintainability - simplification, decoupling, cleaner structure. The rubric lives in the `reviewer` role.
- On the merged result, not task by task: sub-agents cannot see each other, so cross-task problems show only after merge. A shared library change gets one reviewer per consumer.
- Every finding is a blocker, a minor or a nit.

**Act - coders**

- Fix the blockers and the minors the coordinator judges worth fixing; nits go in the report, not the code. A fresh `coder` does the fixing, in a fresh task worktree off the dev branch - a finished sub-agent cannot be resumed. Remove a shortcut, do not hide it; fix at the layer where the cause lives, not where it surfaced.
- Stop and return to the consultant when a fix would change what was agreed, contradicts a committed test (never change the test - name it, what it asserts and why the fix breaks it), or shows the plan itself was wrong.

**Loop and exit**

- Check → Act repeats, and each fix round is checked again: leave as soon as no blocker stands, two fix rounds at most. A blocker still standing after the second goes in the report.
- Exit, once the acceptance criteria pass, the tests, checks and linter are green and the work is committed on the dev branch. Report to the consultant: the paths of the record, its formal documents and the plan, each acceptance criterion with its evidence, the review port (or the diff, for docs-only work), the reviewer's findings, the environment's name for `env rm`, and anything deferred.

## The debug loop

Five phases for a bug whose root cause is unknown: Observe, Hypothesis, Test, Fix, Verify. Run by the coordinator companion from the hand-off. The unit of progress is not a fix but one loop turn that eliminated uncertainty: the loop ends when a confirmed hypothesis explains every observed fact and the fix falls out of it mechanically.

**Branch first - the coordinator**

- `env add`: the branch is cut from main's HEAD, and reproduction, experiments and the fix all happen on it or on sub-branches of it - a disposable worktree per experiment or bisect checkout and a task worktree for the fix, each provisioned per the repository manual's recipe. If main moves, the branch does not follow; the merge reconciles.

**Observe - coordinator, `coder`, `explorer`**

- Record the exact failure and the environment as facts, not interpretation; the hand-off carries most of it.
- Reproduce before any edit: a `coder` builds a minimal reproducer in `/tmp` until it fails reliably; intermittent → log inputs, timing and state transitions until a minimal reproduction exists. Not reproducible → the coordinator returns to the consultant for exactly what only the owner can supply.
- Never theorize without a reproducer. Probes are throwaway; the guard is the committed regression test. Where the territory is unfamiliar, an `explorer` maps it: entry points, data flow, config, the layers the symptom crosses.

**Hypothesis - the coordinator**

- Start from the most promising hypothesis - the one the evidence most strongly supports, not the one that is easiest to test. State it so it can fail: the observable outcome that would kill it.
- Keep a ledger as `ledger.md` in the dev worktree of the repository the work mainly touches - where a PDCA plan would sit - never committed - hypothesis × experiment × outcome, with the discarded ones and what killed them; one update per turn. It is how a fresh coordinator picks the loop up.
- Read the actual code path at the failing revision, not memory of it. A killed hypothesis hands over to the next most promising one. Two experiments in a row surprise you → the mental model is wrong: step back and form a new one before a third.

**Test - `coder`, one experiment per child**

- Pick the experiment that settles the current hypothesis - by how much it promises, not by how easy it is, and one that can prove it wrong, never only confirm it. `git bisect` is the archetype: every run halves the space whichever way it goes. Along the boundaries first: recent changes, system layers, reduced inputs.
- Each experiment runs in its own disposable worktree - a bisect checks out commits and would dirty the branch - and reports the raw output plus whether the outcome keeps or kills the hypothesis. Its branch is never merged; delete it once the experiment is dead.

**Fix - `coder`**

- A fresh `coder` fixes red-green-refactor in a task worktree: the failing regression test first, then the smallest clean fix at the layer where the cause lives, then cleanup under the test's safety net. The role carries the steps.
- The coordinator commits the fix on the task branch, merges it into the branch, then removes the task worktree and branch.

**Verify - `reviewer`, always**

- A fresh `reviewer` that never saw the fix gets the symptom, the reproducer's content (not just its path), the ledger, the fix's commit range and the path of a disposable worktree the coordinator creates off the branch, provisioned per the repository manual's recipe, and removes afterwards. Spawn it as a write node: the mutation check reverts files. It reads the diff and runs the code itself and never works on the branch itself; it judges the fix against the cause and runs the machine gates and the debris sweep - the role carries the rubric.
- Not a hotfix, not a suppressed test: the reviewer names the cause in one sentence, then checks that the fix acts where the cause lives rather than where the symptom surfaced, and that no test was rewritten, loosened or skipped to make the failure disappear. If the bug came back, the failure should be louder, not silent.
- Mutation check: copy the fixed files aside, revert the fix, run the affected suite - the regression test must fail; restore and cmp-verify byte-identical before anything else. An unexpected pass → restore first, investigate second.
- Every finding is a blocker, a minor or a nit.

**Loop and exit**

- Test → Hypothesis repeats until an experiment confirms the hypothesis; about five experiments without a confirmed one → stop and report the ledger as it stands.
- Fix → Verify repeats the way Check → Act does: leave as soon as no blocker stands, two fix rounds at most, then exit and report what still stands.
- Also stop and return to the consultant when the fix contradicts a committed test (never change the test - name it, what it asserts and why the fix breaks it) or turns out to be a feature of its own.
- Disposable worktrees are deleted with their branches, never merged; the branch outlives the loop.
- Exit, once the regression test is committed in a suite, the affected suites and linter are green, the fix is committed on the branch and the experiment branches are deleted. Report to the consultant: the root cause in one sentence, the ledger, the discriminating evidence, fix and test paths, the mutation-check result, the reviewer's findings, the environment's name for `env rm`, anything deferred - and, when the bug was non-obvious, a postmortem note: why it escaped testing and the guardrail that now covers it.
