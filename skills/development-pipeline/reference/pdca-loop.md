# The PDCA loop

Run by the coordinator from hand-off to exit report. **Ledger first:** after every result and before the next dispatch, update `ledger.md` (the file contract in `SKILL.md`) - its `Next` line is where a fresh coordinator starts.

## Plan

- **Branch first.** When the hand-off names an existing branch, the loop is in flight: read the ledger and continue from its `Next` line. Otherwise run `env add` for every repository the work touches (no box needed for docs-only work), cut from `main` HEAD as the snapshot, and open the ledger.
- **Formal documents.** Draft the proposals or tickets the code base's convention requires, on the branch: a faithful restatement of the approved record — the same page the owner confirmed — nothing added, dropped or distorted.
- **Documentation.** Maintain the repo's documentation per its convention: every document the convention's map names that the change touches is updated on the same branch, so it lands by the same merge.
- **Plan.** Optional: an `explorer` maps the ground and reports a summary. The trade is its running time against the coordinator's own context — reading the ground yourself costs context, waiting for an explorer costs time; the coordinator decides, and when in doubt (eg. a repository you have never read; a change that deletes a contract) calls the explorer. Then write an uncommitted `plan.md` in the primary dev worktree: task breakdown, files touched, testable acceptance criteria per task, gate checks, and a task worktree for each task that goes to a `coder`, provisioned per the repository manual. Keep durable criteria in the formal document or the record, never only in `plan.md`. Sub-agents see only their prompt: each task prompt names `plan.md` and inlines its own acceptance criteria.
- **Review before coding.** Send a fresh `reviewer` (no session transcript) the approved record, the formal documents, and `plan.md` (Artifact 1). It checks the alignment first — the documents against the record: a faithful restatement, nothing added, dropped or distorted — then the plan against the documents. Fix blockers and re-review, two rounds at most. Still blocked, or a finding changes what was promised: stop and return to the caller. Record each round's verdict and classified findings in the ledger. Correct record slips by reply, never by editing agreed records.

## Do

- Each task goes to a `coder` in its own task worktree through `workflow` — independent tasks in parallel, dependent tasks chained — unless the coordinator takes it itself under its size rule. Whoever does a task writes and runs its checks. Route any newly discovered unknown-cause bug to the debug loop instead of patching around it.
- Integrate task branches into `dev` one at a time and verify after each merge. Record each task's state in the ledger before the next dispatch.

## Check

- Run typecheck, linter, and the relevant test/check suites, one suite per command.
- Spawn a fresh `reviewer` as a write node in a disposable worktree cut from the merged `dev` HEAD (Artifact 2). Hand it the approved record, `plan.md`, acceptance criteria, worktree path, and commit range. For a shared-library change, run one review per downstream consumer.
- Review the merged result, not task by task, so cross-task issues surface. Record the verdict, the fix round, and every classified finding in the ledger.

## Act

- Fix the blockers and the minors worth fixing (eg. a duplicated sentence, a stale pointer — not a matter of taste): a fresh `coder` in a fresh task worktree off `dev`, or the coordinator itself under its size rule. Put nits in the report, not the code. Fix at the root layer and remove shortcuts rather than hiding them.
- Stop immediately and return to the caller if a fix would change what was agreed, contradicts a committed test (never change the test; name it, what it asserts, and why the fix breaks it), or shows the plan itself was wrong.

## Loop and exit

- Repeat Check → Act up to two fix rounds. Leave as soon as no blocker stands; report any blocker still standing after the second round.
- Once the acceptance criteria pass, the gates are green, `dev` is committed, and the documents still restate the record, assemble the exit report from the ledger and stop: the paths to the record, the formal documents, and `plan.md`; each acceptance criterion with its evidence; the documentation maintained per the repo's convention (the documents the change touched); the review port (or the diff, for docs-only work); the reviewer's findings; the environment name for `env rm`; and anything deferred.
