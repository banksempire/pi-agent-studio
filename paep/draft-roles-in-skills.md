---
number: null
title: Roles live in skills
type: standards
status: wip
author: banksempire
discussions-to: topic #276
resolution: 279
requires: PAEP-0013
supersedes: null
superseded-by: null
created: 2026-12-17
---

# PAEP DRAFT — Roles live in skills

## Abstract

Roles for `workflow` nodes and companions are skill files: every skill the harness discovers may carry a `roles.json` beside its `SKILL.md`. There is no team file — none shipped with the product, none read from or seeded into the XDG config home. A role name belongs to one skill; a collision fails loud. A skill references only its own roles. Replaces the Team decision of PAEP-0013; its other companion decisions stay in force.

## Motivation

PAEP-0013 folded the per-skill `roles.json` files into one product-level team file. Every role that actually ships is skill-specific — five `pdca-*` and four `debug-*` — so the "generic" team file is a dump of process skills' internals, it seeds a copy into every user's config home, and nothing stops one skill leaning on another's roles. Roles go back to the skills that use them, and the team file disappears. Debate and decision: topic #276.

## Specification

- **Roles are skill files.** Any skill the harness already discovers — package skills, workspace `.pi/skills/`, user skills, session skill paths — may carry a `roles.json` beside its `SKILL.md` — a `{ "roles": [...] }` object like the team file it replaces — with the per-role schema `name`, `description`, `prompt`, `tier`, optional `mode` and `tools`. Discovery rides on the harness's own skill enumeration; there is no second registry. Roles are re-read on every call. The harness's skill precedence applies whole: a same-named user or workspace skill shadows a product skill — instructions and roles alike — and the shadow owns the roles it needs.
- **No team files.** No shipped default; the loader reads and seeds nothing in the XDG config home.
- **One name, one skill.** Two skills defining the same role name is an error naming both skill files. There is no override and no shadowing; changing a shipped role means editing its skill on a branch.
- **Same seam for `workflow` and `ask`.** Both resolve a role from the merged skill set; an unknown role errors listing the available roles with their skill and names any skill shadowed by name, whose roles are therefore not loaded. Companions keep their frozen-at-creation behaviour — a recorded role name resolves unchanged; the `ask` description's example role is `pdca-librarian`.
- **Skills reference only their own roles.** A skill's `SKILL.md` and its role prompts name no other skill's roles; routing mentions between skills ("planned work → the `pdca` skill") stay allowed. Role files pass the skills' leak guard: no workspace paths, hosts or recipes.
- **Shipped roles.** `pdca` ships `pdca-explorer`, `pdca-ep-reviewer`, `pdca-coordinator`, `pdca-coder`, `pdca-checker` and `pdca-librarian` — a read-only companion for the consultant that reads corpora (EPs, forum topics, large code areas) and answers with `url-read` citations so the main agent's context receives only the useful answer; tier mid, mode read, tools `url-read`. `debug` ships `debug-explorer`, `debug-runner`, `debug-fixer`, `debug-verifier`. Prompts move verbatim from PAEP-0013's team default, except that the coordinator states its mutation-check procedure in its own words instead of pointing at another skill's, and points at this skill's `roles.json` instead of the team.
- **Guards.** `check:roles` covers discovery across skills, collision fail-loud, unknown-role errors, the leak guard and the ten shipped roles (`pdca-coordinator` on mode write with the `workflow` grant); `check:skills` gains the cross-skill guard.

## Scope

`src/pi-nest/src/roles.mjs` (the loader, renamed from `team.mjs`: skill discovery, no team file), `layout.mjs` (`teamPath` removed), `workflow-engine.mjs` and `subagents.mjs` (role resolution from the merged skill set; the `workflow` and `ask` descriptions), `skills/pdca/roles.json`, `skills/debug/roles.json`, `team.default.json` (deleted), the `pdca` and `pi-studio-services` skill texts (role-source and config-home wording), `scripts/check-roles.cjs` (replaces `check-team.cjs`), `scripts/check-skills.cjs`, `check-companions.cjs` and `check-subagents.cjs` (fixture roles from a fixture skill directory; assertions keep their meaning), `scripts/lib/skill-guard.cjs` (the shared leak guard) and the stub SDK's `loadSkills` (the enumeration's test double), the `package.json` script entry, the repo manual, and the EP pointers in PAEP-0002, PAEP-0003, PAEP-0007 and PAEP-0013 that name the team file. Enactment: the deployment's config-home team file is removed and the backend restarted at merge.

## Rejected Ideas

- A team file kept as an override layer over skill roles — rejected: no shadowing layer over roles; a role name belongs to one skill (PAEP-0013's no-role-shadowing decision stands), and skill-name precedence stays PAEP-0007's item 8, unchanged here; a shipped role changes through its skill on a branch.
- `supersedes: PAEP-0013` — rejected: that would replace the whole EP against "the companion decisions stay"; the frontmatter carries `requires: PAEP-0013` and the Team bullet gets a pointer.
- The team file wins on collision — rejected: fail loud.
- Only package skills may ship roles — rejected: any discovered skill.
- Amending PAEP-0013 in place instead of a new EP — rejected: a replaced decision gets its own EP, and the board's status tag is exclusive per topic.
- Banning cross-skill routing mentions too — rejected: skills may point to skills; the ban is on roles.

## Backwards Compatibility

PAEP-0013's Team decision — one JSON file in the XDG config home, seeded from the product default — is replaced by this EP; its companion decisions stand except its "no librarian role ships", which `pdca-librarian` reverses; its Team bullet carries a pointer here. PAEP-0003's "Role contracts are discovered, never configured" is the law again. PAEP-0002's and PAEP-0007's clauses that name the team file point at skill `roles.json`; PAEP-0003's "no skill's role names appear in code" is scoped to the engine's logic and the `workflow` surface (the `ask` surface names `pdca-librarian` as its example); PAEP-0004's "a companion's tools are its role's config" stands; PAEP-0007's consumed-SDK-surface list gains `loadSkills`. Companion transcripts recorded under the old role names keep resolving — the names are unchanged. `check:team` retires and `check:roles` replaces it. The deployment's config-home `team.json` is deleted at enactment; roles edited only in that file do not carry over.
