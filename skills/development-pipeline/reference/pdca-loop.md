# The PDCA loop

Run by the coordinator from hand-off to exit report. **Ledger first:** after every result and before the next dispatch, update `ledger.md` in `.branch/<branch>/.branch-state/` (the file contract in `SKILL.md`) - its `Next` line is where a fresh coordinator starts.

## Plan

- **Branch first.** When the hand-off names an existing branch, the loop is in flight: read the ledger and continue from its `Next` line, never creating the environment again. Otherwise the environment exists before the first `ask` - the consultant creates it for every repository the work touches through this skill's `env.mjs add` (`reference/env-management.md`), the dev box included (`ask` binds a coordinator only to a running box, docs-only work too) - and the hand-off names the branch and the env; the branch was cut from `main` HEAD as the snapshot; open the ledger.
- **Make sense of the hand-off.** Read the record, the code, the EPs and the forum until the requirement is clear. If it is unclear or ambiguous (eg. a term two documents read differently; a scope line the code contradicts) → stop and return to the consultant with every question batched, the ledger's `Next` line naming them; the consultant answers and hands the branch back, and the loop resumes from the ledger. A clear hand-off skips the stop.
- **Formal documents.** Draft the proposals or tickets the code base's convention requires, on the branch: a faithful restatement of the approved record — the same page the owner confirmed — nothing added, dropped or distorted.
- **Documentation.** Maintain the repo's documentation per its convention: every document the convention's map names that the change touches is updated on the same branch, so it lands by the same merge.
- **Plan.** Optional: an `explorer` maps the ground and reports a summary. The trade is its running time against the coordinator's own context — reading the ground yourself costs context, waiting for an explorer costs time; the coordinator decides, and when in doubt (eg. a repository you have never read; a change that deletes a contract) calls the explorer. Then write an uncommitted `plan.md` beside the ledger in `.branch/<branch>/.branch-state/`: task breakdown, files touched, testable acceptance criteria per task, gate checks, and a task worktree for each task that goes to a `coder`, provisioned per the repository manual. Keep durable criteria in the formal document or the record, never only in `plan.md`. Sub-agents see only their prompt: each task prompt names `plan.md` and inlines its own acceptance criteria.

## Do

- Each task goes to a `coder` in its own task worktree through `workflow` — independent tasks in parallel, dependent tasks chained — unless the coordinator takes it itself under its size rule. Whoever does a task writes and runs its checks. Route any newly discovered unknown-cause bug to the debug loop instead of patching around it.
- Task worktrees live under the branch directory, so task branches carry no container of their own - every coder runs in the dev box. Integrate: a single task - read its diff, commit it on its task branch, merge the branch into `dev` yourself and verify. A group of tasks from one fan-out - dispatch one integrator, a `coder` write node whose `needs` names every task of the group with the dev worktree as its cwd, in the same workflow: it reads each task worktree's diff, commits it on the task branch, merges the task branches into `dev` one at a time, resolves conflicts, runs the affected suites, typecheck and biome, and reports per branch (what each branch changed, what it merged, the conflicts it resolved, the checks' results); a semantic conflict - a clean merge that breaks a suite or a contract - comes back to you, and you dispatch that task's coder afresh or fix it under the size rule. Record each task's state in the ledger before the next dispatch.

## Check

- Run typecheck, linter, and the relevant test/check suites, one suite per command.
- Spawn a fresh `reviewer` as a write node in a disposable worktree cut from the merged `dev` HEAD. Hand it the approved record, `plan.md`, the formal documents, acceptance criteria, worktree path, and commit range. For a shared-library change, run one review per downstream consumer.
- Review the merged result, not task by task, so cross-task issues surface. Record the verdict, the fix round, and every classified finding in the ledger.

## Act

- Fix the blockers and the minors worth fixing (eg. a duplicated sentence, a stale pointer — not a matter of taste): a fresh `coder` in a fresh task worktree off `dev`, or the coordinator itself under its size rule. Put nits in the report, not the code. Fix at the root layer and remove shortcuts rather than hiding them.
- Stop immediately and return to the caller if a PROMISE stands, a fix would change what was agreed, contradicts a committed test (never change the test; name it, what it asserts, and why the fix breaks it), shows the plan itself was wrong, or your box is gone.

## Loop and exit

- Repeat Check → Act up to two fix rounds. Leave as soon as no blocker stands; report any blocker still standing after the second round.
- The merge act is the consultant's, on the owner's order: `dev` → `main` with `--no-ff` on the host, where the workspace's `pre-merge-commit` hook runs biome and the docs guards on the merge commit; `env.mjs apply <name>` copies the root files staged at their mirror path to the live root in one run - before the merge when the branch stages a hook, otherwise after it; a refusal means `git merge --abort`, a fix asked of the coordinator on `dev` (its binding still stands), then a retry; after a clean merge the services restart, the skill's `rm <name>` removes the environment with the branch directory (the ledger and the plan go with it), and the flip posts close the records.
- Once the acceptance criteria pass, the gates are green, `dev` is committed, and the documents still restate the record, assemble the exit report from the ledger and stop: the paths to the record, the formal documents, and `plan.md`; each acceptance criterion with its evidence; the documentation maintained per the repo's convention (the documents the change touched); the review port (or the diff, for docs-only work); the reviewer's findings; the environment name for the consultant's `env.mjs rm <name>`; and anything deferred.
