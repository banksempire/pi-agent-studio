# The pruning

Run after authoring any instruction file — a manual, a skill, a role, a tool description — and over text that has grown through revisions: cut what no reader acts on, the deletion test (`the-rule.md`) run in reverse over text that already exists. Pruning cuts text; it never re-homes or restructures — a placement change is its own question, and one that reverses a recorded decision doubly so.

## Three buckets

- **Explainable text** — a clause a competent agent acts identically without: a trailing "so …" or "because …", a harness fact the tool's own description already carries, generic craft advice, exhortation. Keep the sentence that calibrates against a real failure mode (eg. "an ungrounded complaint is worthless"); drop the one that only motivates.
- **Misplaced procedure** — how-to in the wrong reader's file: the caller's procedure inside the worker's reference; a tool's mechanics restated in a skill whose readers hold the tool — the description rides every holder's prompt, so the skill keeps only the delta the description lacks.
- **Restated rules** — one rule, several homes: keep the file its reader actually loads, cut the rest. Two duplications are by design: a role restates what it must stand alone on; a frontmatter description carries one routing clause.

## Before cutting

- Map who loads what — a manual in the working directory's chain loads on every call, a skill and its references on demand, a tool's description in every holder's prompt, a child holds a smaller tool set: a home the reader never opens is not a home.
- Read the record first — the forum, the EPs: what looks restated may be a deliberate decision.

## After cutting

- Every removed fragment has a named, grep-verified surviving home; every reworded sentence still states its rule. The verification answers one question — is any rule lost for its reader? — and checks the no-cut verdicts as hard as the cuts.
- The commit message carries each removal and the rule's surviving home: the explanation's one home.
- Run the guards over the changed files (eg. `guard/check-skill-docs.mjs`, the repository's own suites); the hook runs them again at commit.
