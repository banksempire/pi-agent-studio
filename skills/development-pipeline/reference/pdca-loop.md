# The PDCA loop

Run by the coordinator from hand-off to exit report.

## Plan

- **Branch first.** Run `env add` for every repository the work touches (no box needed for docs-only work). Cut from `main` HEAD as the snapshot.
- **Formal documents.** Draft the proposals or tickets the code base's convention requires, on the branch, strictly traceable to the approved record.
- **Plan.** Map the real files with `explorer` sub-agents, then write an uncommitted `plan.md` in the primary dev worktree: task breakdown, files touched, testable acceptance criteria per task, gate checks, and one task worktree per implementation task provisioned per the repository manual. Keep durable criteria in the formal document or the record, never only in `plan.md`. Sub-agents see only their prompt: inline each task's acceptance criteria in its prompt.
- **Review before coding.** Send a fresh `reviewer` (no session transcript) the approved record, the formal documents, and `plan.md` (Artifact 1). Fix blockers and re-review, two rounds at most. Still blocked, or a finding changes what was promised: stop and return to the caller. Correct record slips by reply, never by editing agreed records.

## Do

- Dispatch one `coder` per task worktree through `workflow`: independent tasks in parallel, dependent tasks chained. Route any newly discovered unknown-cause bug to the debug loop instead of patching around it.
- Integrate task branches into `dev` one at a time and verify after each merge.

## Check

- Run typecheck, linter, and the relevant test/check suites, one suite per command.
- Spawn a fresh `reviewer` as a write node in a disposable worktree cut from the merged `dev` HEAD (Artifact 2). Hand it the approved record, `plan.md`, acceptance criteria, worktree path, and commit range. For a shared-library change, run one review per downstream consumer.
- Review the merged result, not task by task, so cross-task issues surface.

## Act

- Dispatch a fresh `coder` in a fresh task worktree off `dev` to fix the blockers and the minors worth fixing. Put nits in the report, not the code. Fix at the root layer and remove shortcuts rather than hiding them.
- Stop immediately and return to the caller if a fix would change what was agreed, contradicts a committed test (never change the test; name it, what it asserts, and why the fix breaks it), or shows the plan itself was wrong.

## Loop and exit

- Repeat Check → Act up to two fix rounds. Leave as soon as no blocker stands; report any blocker still standing after the second round.
- Once the acceptance criteria pass, the gates are green, and `dev` is committed, return the exit report and stop: the paths to the record, the formal documents, and `plan.md`; each acceptance criterion with its evidence; the review port (or the diff, for docs-only work); the reviewer's findings; the environment name for `env rm`; and anything deferred.
