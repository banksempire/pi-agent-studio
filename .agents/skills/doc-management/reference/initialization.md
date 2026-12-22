# Initialization

The template is the `wep` repository's copy of this skill and of its series 0000. Each repository that carries the convention owns its copy, and the copies are meant to be identical — drift is caught at initialization and at review.

## Bring the convention to a repository

1. Copy `.agents/skills/doc-management/` from the template into the repository, byte-identical (`diff -r` empty).
2. Copy the template's 0000 as the new series' `<series>-0000.md`; edit the series name, the directory and the documentation map to the repository's own surfaces — nothing else.
3. Create `<series>/index.md`: the series' one-sentence description, one line pointing at the 0000, and the table (Number, Title, Status, Type) with the 0000 row.
4. Add one line to the repository's AGENTS.md pointing at its 0000.
5. Commit on a branch and land by the repository's own merge rules; the hook and the suites are the repository's.

## Keep the copies identical

When a reference changes, change the template first and copy it to every other repository in the same change — or record in the commit message why a copy differs.
