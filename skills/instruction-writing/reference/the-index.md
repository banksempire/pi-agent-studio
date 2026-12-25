# The index

A manual's theme-reference list and a skill's reference index are both indexes: a list of paths, each with the situations that send a reader there. The heading or the intro states the action once — read on demand; a line's keywords name when — and no line repeats it.

- A line is a path, then the situations as keywords — not a sentence (eg. "git-guard refusals, hooks, compose, edits outside a repository"). In a guide or a manual the path is a link; in a skill it is the reference's basename in a code span.
- `before` survives only where order matters — a reference read before acting (eg. "before fixing a lint diagnostic"; "before every commit"); a reference read when a situation arises carries no `before`.
- A skill's index names every `reference/*.md` of the skill: the guard checks that each basename appears in `SKILL.md`, not the wording.
- When a reference is added or a trigger changes, its index line follows (`their-maintenance.md`).
