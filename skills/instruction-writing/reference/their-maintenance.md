# Their maintenance

When a fact changes, one of the three takes it, and the pointers move:

- Procedure changed → the manual (`AGENTS.md`).
- How-to changed → the skill — the reference it indexes; the index line when the trigger changed.
- A role's contract changed → the role file.
- After writing a skill-like doc, run the guard over it (eg. the skill directory, a role file) — `guard/check-skill-docs.mjs`; the hook runs it again at commit.

Every other mention is a pointer: re-point the live pointers — the sentences a reader follows as current procedure; historical citations (amendment records, Backwards Compatibility, dated scope lists) stay as they are. EPs are not touched here — the repository's `doc-management` skill carries their process. One home per fact — the repository's `<series>-0000.md` is the map.
