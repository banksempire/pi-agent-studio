# The debug loop

Run by the coordinator from hand-off to exit report. Five phases: Observe, Hypothesis, Test, Fix, Verify. The unit of progress is one loop turn that eliminates uncertainty. **Ledger first:** after every result and before the next dispatch, update `ledger.md` in `.branch/<branch>/.branch-state/` (the file contract in `SKILL.md`) - its `Next` line is where a fresh coordinator starts.

## Branch first

When the hand-off names an existing branch, the loop is in flight: read the ledger and continue from its `Next` line, never creating the environment again. Otherwise the consultant creates the environment through this skill's `env.mjs add` (`reference/env-management.md`) before the first `ask` and the hand-off names the branch and the env; cut from `main` HEAD and open the ledger. Reproduction, experiments, and the fix all happen on this branch or on sub-branches of it - a disposable worktree per experiment or bisect checkout and a task worktree for the fix, each provisioned per the repository manual's recipe. If `main` moves, do not follow it; the merge reconciles.

## Observe

- Record the exact failure and environment as facts, not interpretation.
- Reproduce before editing: have a `coder` build a minimal reproducer in `/tmp` until it fails reliably (for intermittent bugs, log inputs, timing, and state transitions). If not reproducible, stop and report exactly what missing input the owner needs to supply.
- Never theorize without a reproducer. Use `explorer` to map unfamiliar entry points, data flow, configs, and layers.

## Hypothesis

- Start from the most promising hypothesis - the one the evidence most strongly supports, not the one that is easiest to test - stated so it can fail: the observable outcome that kills it.
- The ledger is the hypothesis ledger: the current hypothesis, each experiment and whether it kept or killed it, and the discarded hypotheses with what killed them. Write it after every result, before the next dispatch.
- Read the actual code path at the failing revision. If two consecutive experiments surprise you, stop and form a new mental model before running a third.

## Test

- Pick the experiment that settles the current hypothesis - by how much it promises, not by how easy it is, and one that can prove it wrong, never only confirm it. `git bisect` is the archetype; go along the boundaries first - recent changes, system layers, reduced inputs.
- Dispatch one `coder` per experiment in its own disposable worktree. Capture the raw output and whether the outcome keeps or kills the hypothesis.
- Never merge experiment branches; delete them once the experiment is complete.

## Fix

- Dispatch a fresh `coder` in a task worktree, or under the size rule take the fix yourself, to run red-green-refactor: failing regression test first, minimal clean fix at the root layer, then cleanup under the test's safety net.
- Inspect the actual diff, commit the fix on the task branch, merge it into `dev`, and remove the task worktree and branch.

## Verify

- Always run a fresh `reviewer` (the fix rubric) in a disposable worktree you cut off `dev` at the merged fix, provisioned per the repository manual's recipe and removed afterwards. Spawn it as a write node: the mutation check reverts files. Hand it the symptom, the reproducer content (not just its path), `ledger.md`, the commit range, and the disposable worktree path; it takes the diff and runs the code itself. The mutation check and the fix checklist it runs are in `reference/verification.md`. Record the verdict, the fix round, and every classified finding in the ledger.

## Loop and exit

- Repeat Test → Hypothesis until an experiment confirms the hypothesis. After about five experiments without confirmation, stop and report `ledger.md` as it stands.
- Repeat Fix → Verify up to two fix rounds. Leave as soon as no blocker stands.
- Stop immediately if the fix contradicts a committed test (never change the test; name it, what it asserts, and why the fix breaks it), turns out to be a separate feature, or your box is gone.
- Delete the disposable worktrees and branches; keep `dev`. Assemble the exit report from the ledger and stop: the root cause in one sentence, `ledger.md`, the discriminating evidence, fix and test paths, the mutation-check result, the reviewer's findings, the environment name for the consultant's `env.mjs rm <name>`, deferred items, and a postmortem note for non-obvious bugs explaining why testing missed it and what guardrail now covers it.
