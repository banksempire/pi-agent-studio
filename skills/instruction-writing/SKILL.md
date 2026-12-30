---
name: instruction-writing
description: "The craft of writing the instructions agents read — AGENTS.md files, skills, roles and tool descriptions: one rule for judgment conditionals (condition, up to two examples, action), what each kind carries and where its anatomy lives, and how they are maintained. Use when writing or revising a manual, a skill, a role file or a tool's description, when a 'when it matters' clause needs calibrating, or when deciding whether a sentence belongs in a manual, a skill, a role or a tool description."
---

# Instruction writing

An index of references: the placement rule — which document carries what — is the repository's own convention, its `<series>-0000.md`; this skill is the craft of writing what lands there.

## Reference index

Read on demand; a line's keywords name when.

- **`reference/the-rule.md`** — before writing a judgment conditional, a size rule, a "when it matters"
- **`reference/the-three-kinds.md`** — writing or revising a manual, a skill, a role file
- **`reference/their-maintenance.md`** — a fact changed: which kind takes it, which pointers move
- **`reference/the-pruning.md`** — after authoring any instruction file, a pass over grown text — restated rules, explainable text, misplaced procedure
- **`reference/tool-descriptions.md`** — before adding or rewording a tool (`description`, `promptSnippet`, `promptGuidelines`)
- **`reference/the-index.md`** — a manual's theme-reference list, a skill's reference index, an index line's wording
- **`guard/check-skill-docs.mjs`** — after writing a skill-like doc: frontmatter, names, the description cap, absolute paths, indexed references, forbidden terms
- **`guard/check-tool-descriptions.mjs`** — after adding or rewording a tool: description and snippet caps, the schema budget, no name prefix, every parameter described, no sentence repeated in the guidelines
- **`guard/check-docs.mjs`** — markdown links: resolution from each file's own directory, anchors; `--workspace-files`
- **`guard/check-caps.mjs`** — after editing the workspace guide, a repository manual or a role body: the char caps, workspace-scoped
