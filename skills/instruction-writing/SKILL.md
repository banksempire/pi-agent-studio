---
name: instruction-writing
description: "The craft of writing the instructions agents read — AGENTS.md files, skills and roles: one rule for judgment conditionals (condition, up to two examples, action), what each kind carries and where its anatomy lives, and how the three are maintained. Use when writing or revising a manual, a skill or a role file, when a 'when it matters' clause needs calibrating, or when deciding whether a sentence belongs in a manual, a skill or a role."
---

# Instruction writing

An index of references: the placement rule — which document carries what — is the repository's own convention, its `<series>-0000.md`; this skill is the craft of writing what lands there.

## Reference index (when to read)

- **`reference/the-rule.md`** - Read before writing a sentence that judges: a conditional, a size rule, a "when it matters".
- **`reference/the-three-kinds.md`** - Read when writing or revising an `AGENTS.md`, a skill, or a role file: what each kind carries and where its anatomy lives.
- **`reference/their-maintenance.md`** - Read when a fact changes: which of the three takes the change, and which pointers move.
- **`guard/check-skill-docs.mjs`** - Run after writing a skill-like doc (eg. the skill directory, a role file): frontmatter, names, descriptions, role files, absolute paths in reference prose (code spans aside), indexed references, `roles.json`, other skills' roles, forbidden terms from a forbid file.
- **`guard/check-docs.mjs`** - Run over markdown (eg. a manual, a reference, a README): every link resolves against its own file's directory, anchors as heading slugs; `--workspace-files` adds the workspace root's guide and references when present.
