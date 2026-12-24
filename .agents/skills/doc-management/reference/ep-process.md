# The EP process

The convention (`<series>-0000.md`, §1–§5) defines what an EP is, its lifecycle and its landing; this is the procedure — draft, amend, number, merge.

## Is it an EP?

Ask the litmus: does the change outlive its implementation and constrain the future — must future agents behave differently, or will the software behave differently in a way others build on? If yes, it is an EP; if it is a defect, a revert or a hotfix, it follows the regression-test workflow instead. Work too small to alter what an EP promises needs none — the commit message is its record.

## Draft

1. Read the series index (`references/enhancement-proposals/index.md`) for an existing EP on the subject. A change to what it promises is an amendment (below); a different decision is a new EP with `supersedes:`. Duplicate nothing.
2. On a dev branch — never on main — write `references/enhancement-proposals/draft-<slug>.md` with `number: null` and the frontmatter as a form: every field present (`number`, `title` ≤ 44 characters, `type`, `status: draft`, `author`, `requires`, `supersedes`, `superseded-by`, `created`).
3. Fill the six mandatory sections — Abstract, Motivation, Specification, Scope, Rejected Ideas, Backwards Compatibility — each present even as one honest line. The body is the structured, formal version of what was agreed with the owner: nothing in it untraceable to that agreement; what and why, never how.
4. No absolute paths: repository-root-relative paths or EP numbers.
5. Editor gate: the EP is complete before the independent review and before the merge. Refuse to pass either gate while any required part is missing.

## Amend

- An accepted EP is amended on a dev branch: `status: accepted → wip` at the owner's go; the change committed with its reason in the commit message; a dated amendment record under Backwards Compatibility naming the amending EP; `wip → accepted` at the merge that carries it. Every EP a change amends gets its record in the same change.
- `supersedes:` is replacement, not maintenance: the replaced EP gets `superseded-by:` and `status: rejected`, its index row is updated, and when its file is removed the row stays as the record of the removal.

## Number and merge

On the merge order, on the branch, before the merge:
1. Read the series index; the number is the highest number taken plus one.
2. Rename the draft to `<series>-<NNNN>.md`, set `number:` and `status: accepted`; the title heading names the number.
3. Add the index row — Number, Title, Status, Type — and update the row of every EP the merge amends or supersedes.
4. Merge dev → main. `status: accepted` plus the merge commit are the record of acceptance; an EP is live iff its file is on main with that status.

Merges are sequential, so numbers never collide; nothing on main refers to a number before the file lands.

## What an EP never carries

Procedure belongs in AGENTS.md or a skill; implementation in code, suites and git history; the record of a debate is not restated in the EP. One home per fact — the convention's map names the home of each.
