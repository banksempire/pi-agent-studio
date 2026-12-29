# Verification

## What a test asserts

A test asserts behavior, never the wording of an agent's instructions. Instruction text is whatever an agent reads to know what to do — a tool's `description`, `promptSnippet`, `promptGuidelines` and parameter descriptions, a generated system prompt or child contract, a manual, skill, role or EP sentence — wherever it lives, a `.md` file or a string in code. Rewording instruction text is not a regression; a test that pins a phrase of it breaks on every edit and guards nothing.

- Never assert that instruction text contains or avoids a phrase (eg. `description.includes('one backend-wide request pool')`; `contract.includes('Never git commit')`). Delete such an assertion; the behavior it pointed at gets a behavior test or none.
- Every other string in code stays testable by its wording — an error message, CLI stderr, UI copy, a tool result footer, a log line — even when an agent reads it.
- Instruction text is testable only as a machine contract — a string a program or an agent parses or matches (eg. a tool name, a param name, a result header, a fixture marker, frontmatter) — as a size or shape property (the `instruction-writing` guard: bytes under a cap, a field present, no sentence repeated) — or through a data-driven guard (the leak guard's ban list, `check-docs`).
- Generated text assembled from a source is checked against the exported source constant (eg. `contract.includes(SUBAGENT_CONTRACT)` and its position), never against a sentence copied out of it.
- A document's content is guarded by the docs guards, never by a suite that reads the document and matches a sentence.

## Mutation check

Used for every small direct bug fix and during the debug loop's Verify phase:

1. Work in a disposable copy or worktree cut after the fix is committed.
2. Copy the fixed files aside.
3. Revert the fix while keeping the new regression test.
4. Run the affected test suite (one suite per command, never piped through `head`). The regression test must fail.
5. Restore the fixed files from your copy and verify byte-identical with `cmp` before running any further suite or drawing any conclusion.
6. If the regression test unexpectedly passes, restore first, then investigate why the test does not actually catch the bug.

## Fix verification checklist

- Name the root cause in one sentence before judging the fix.
- Confirm the fix acts at the layer where the cause lives, not where the symptom surfaced.
- Confirm no test was rewritten, loosened, or skipped to hide the failure, and that if the bug returns the failure will be louder rather than silent.
- Run machine gates one suite per command (affected suites, typecheck where relevant, project linter).
- Run a debris sweep for temporary debug statements, scratch files, and unintended edits.

## Small-work review (an amendment or a deletion)

The consultant sends one fresh `reviewer` the record and the diff. The rubric is the reviewer's own merged-diff rubric (`roles/reviewer.md`), the records check first: the text against the code base's existing records of its kind. On the main lane the reviewer that runs commands - the gates, `git diff` - is spawned a write node and runs them itself; a textual review stays a read node.
