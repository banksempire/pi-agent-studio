# Verification

## Mutation check

Used for every small direct bug fix and during the debug loop's Verify phase:

1. Work in a disposable copy or worktree cut after the fix is committed.
2. Copy the fixed files aside.
3. Revert the fix while keeping the new regression test.
4. Run the affected test suite (one suite per command, never piped through `head`). The regression test must fail.
5. Restore the fixed files from your copy and verify byte-identical with `cmp` before running any further suite or drawing any conclusion.
6. If the regression test unexpectedly passes, restore first, then investigate why the test does not actually catch the bug.

## Fix verification checklist (Artifact 3)

- Name the root cause in one sentence before judging the fix.
- Confirm the fix acts at the layer where the cause lives, not where the symptom surfaced.
- Confirm no test was rewritten, loosened, or skipped to hide the failure, and that if the bug returns the failure will be louder rather than silent.
- Run machine gates one suite per command (affected suites, typecheck where relevant, project linter).
- Run a debris sweep for temporary debug statements, scratch files, and unintended edits.

## Small-work review (an amendment or a deletion)

The consultant sends one fresh `reviewer` the record and the diff. The rubric is the reviewer's own: Artifact 1's check of inherited text against the code base's records (`roles/reviewer.md`), and the diff against the record.
