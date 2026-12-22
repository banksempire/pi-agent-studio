# Documentation maintenance

One duty: maintain the repository's documentation per its convention — every document the repository's map names that the change touches is updated on the same branch, so it lands by the same merge. The map is the convention's (`<series>-0000.md`).

## The walk

For each surface the map names, one question decides whether the change touches it:

- **EPs** — does a promise change? A new direction change gets an EP; a change to an accepted EP's promise is an amendment (`reference/ep-process.md`).
- **AGENTS.md** — does procedure change? The deletion test: a sentence is procedure iff removing it would change what an agent does. Explanation does not belong here.
- **Skills** — does how-to change? A skill is an index of references; the procedure goes in the reference it indexes.
- **`docs/` and the README** — does reference change? Setup, architecture, contracts, inventories.
- **Commit messages** — carry the change and its reason; write them for `git blame`.
- **Code** — carries the implementation; no comment restates a document.

## One home per fact

Every fact has exactly one canonical document; every other mention is a pointer to it. When a fact moves, re-point the live pointers — the sentences a reader follows as current procedure — and leave historical citations (amendment records, Backwards Compatibility) as they are. When a document is removed, its trace stays where an index lists it.

## Record

The commit message of the change names the documents updated with it.
