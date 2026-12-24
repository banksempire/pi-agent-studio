# The three kinds

- **`AGENTS.md`, a manual** — carries procedure, what an agent must do in the repository; what belongs is decided by the deletion test in the repository's `<series>-0000.md`.
- **A skill** — carries how-to as an index of references, each reference one procedure; its anatomy: its own `SKILL.md` shape (frontmatter and the index naming when to read each reference) and `roles/` when it ships roles.
- **A role** — carries one agent's contract: who it is, what it does, its boundaries; its anatomy: PAEP-0015 (`references/enhancement-proposals/paep-0015.md`) and the manual's Product skills section (`AGENTS.md`) — frontmatter fields, discovery, precedence, the cross-skill rule.
- **Frontmatter** for all three kinds — `name` matches the directory or file stem; `description` is one line a reader can route by — what it is and when to use it; a description containing `: ` is quoted.
- **The leak guard** — a skill's text, roles and references carry no machine or workspace reference: a repository's ban list is data, passed to the skill's guard (`guard/check-skill-docs.mjs`) as `--forbid-file <json>`: `{ "terms": ["<regex source>"], "exceptions": { "<skill name>": ["<term>"] } }` — each term a regex source applied to every skill's `SKILL.md`, roles and references, default-deny, each exception letting one skill carry one term; a failing line is a blocker.
