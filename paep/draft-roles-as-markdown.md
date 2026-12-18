---
number: null
title: Roles are markdown files; session role
type: standards
status: wip
author: banksempire
discussions-to: topic #304
resolution: 307
requires: PAEP-0013
supersedes: PAEP-0014
superseded-by: null
created: 2026-12-17
---

# PAEP draft — Roles are markdown files; the consultant is the session role

## Abstract

A role is a markdown file — YAML frontmatter and the prompt as the body — discovered from four places: the product's `roles/` (the universal roles `consultant` and `librarian`), a skill's own `roles/` directory, workspace `.pas/roles/` directories and the user's `agent/roles/` under the PAS XDG config. Precedence is pi's own for skills: workspace, then user, then product; the first name found wins and the shadowed role is named in the error. The main agent gains a session role: at session start the backend resolves `consultant` and appends its body to the system prompt. `roles.json` is retired. A skill references its own roles and the universal roles, never another process skill's. Working-directory skills follow the `.agents/skills/` convention. Supersedes PAEP-0014; its no-team-files and one-seam decisions are restated here, its `roles.json` format and fail-loud collision rule are replaced. Amends PAEP-0002, PAEP-0003, PAEP-0007 and PAEP-0013.

## Motivation

The main agent has no role. The consultant stance — interview first, same page before building, stop and report — exists only as prose inside the `pdca` skill, so it switches on only when that skill is read, and the plain-English and emoji-marker rules live in a workspace manual, so standalone PAS sessions never get them. Roles are a delegation-only concept for `workflow` and `ask`, one escaped JSON string each in `roles.json`, and a user cannot add one without writing a skill. `pdca-librarian` is universal in everything but its name and address. Debate and decision: topic #304.

## Specification

- **A role is a markdown file.** YAML frontmatter — `name`, `description`, `tier`, optional `mode` and `tools`, the schema PAEP-0014 defined — and the prompt as the body; `name` is the file stem. Parsed with the SDK's own `parseFrontmatter`, the `SKILL.md` parser. A malformed role file is logged once, fails `workflow` and `ask` naming the file, and only a malformed `consultant.md` fails the session start. `roles.json` is retired everywhere: one loader, one format.
- **Four locations.** The product's `roles/` directory holds the universal roles. A skill's own roles live in `<skill>/roles/*.md`, for every skill the harness discovers. Workspace roles live in `.pas/roles/*.md`, discovered from the working directory through its ancestors, closest first, stopping at the repository root when one exists — the walk pi applies to `.agents/skills/`. User roles live in `~/.config/pi-agent-studio/agent/roles/*.md` under the PAS XDG layout (PAEP-0010), a sibling of `agent/skills/`. Roles are re-read on every call.
- **Precedence — pi's model.** Workspace, then user, then product; a skill's roles ride at their skill's own level, so a shadowed skill's roles vanish with it; at each level, a dedicated roles directory outranks roles bundled in a same-level skill. The first name found wins; a shadowed role is logged and named in the unknown-role error beside the shadowed skills. The shipped set is duplicate-free — a collision among shipped files is a defect, not a choice, and `check:roles` asserts it. The product reads nothing from the config home and writes nothing there, except discovering the user's own `agent/roles/` directory, which it never seeds.
- **The session role.** At session creation the backend resolves the role named `consultant` from the merged set and appends its body to the main agent's system prompt — the main-agent twin of the children's contract injection. The role is fixed to `consultant` in this EP; a per-chat role picker is a follow-up. `tier`, `mode` and `tools` are unused for a session role: the session's model and tools rule. A malformed `consultant.md` — a shadowing one that is broken included — fails the session start loudly, naming the file.
- **The consultant contract.** The stance: judge the size — small work is done directly, a direction change goes interview → same page → forum record → go/no-go → the `pdca` or `debug` skill; check the code, the EPs, the conventions and the forum before asking; stop and report; never merge on your own initiative; plain English with emoji markers; everything the owner needs rides the report. The `pdca` skill keeps the branch, EP and hand-off steps and references the universal roles.
- **One seam for `workflow` and `ask`.** Both resolve a role from the merged set; an unknown role errors listing the available roles with their files and names every shadowed role and skill. Companions keep their frozen-at-creation behaviour. The `ask` and `workflow` descriptions say a role names a discovered role file; the `ask` description's example role is `librarian`.
- **Skills reference their own roles and the universal roles.** A skill's `SKILL.md` and its role prompts name no other process skill's roles; routing mentions between skills stay allowed. Every role file passes the skills' leak guard: no workspace paths, hosts or recipes.
- **Shipped roles.** `roles/consultant.md` and `roles/librarian.md` ship in the product; the librarian's prompt moves verbatim from `pdca-librarian` — tier mid, mode read, tools `url-read`. `pdca` ships `pdca-explorer`, `pdca-ep-reviewer`, `pdca-coordinator`, `pdca-coder`, `pdca-checker` and `debug` ships `debug-explorer`, `debug-runner`, `debug-fixer`, `debug-verifier` under their `roles/` directories, prompts and names byte-for-byte — with one owner-approved exception: `pdca-coordinator`'s parenthetical that named `roles.json` now names the skill's `roles/` folder.
- **Working-directory skills follow the convention.** `.agents/skills/` is the working-directory skill location, discovered by the engine as today; the `check:skills` duplicate-under-ancestor guard covers both `.pi/skills/` and `.agents/skills/`.
- **Guards.** `check:roles` covers the four locations, precedence and shadowing, unknown-role errors naming the shadowing, the leak guard, the eleven shipped roles and the session-role injection, each pinned by assertions that are red when reverted — the page's pin for the session-role injection, extended to every guard group. `check:skills`, `check:companions` and `check:subagents` follow — assertions re-pointed, none weakened.

## Scope

`src/pi-nest/src/roles.mjs` (the loader: markdown role files, four locations, precedence, shadow diagnostics), `workflow-engine.mjs` (the role listing in errors), `subagents.mjs` (the `workflow` and `ask` descriptions, role resolution), `skills-injection.mjs` and `layout.mjs` (the user roles directory; the consultant append for main sessions), `registry.mjs` and `slash.mjs` (the main-session creation sites), `roles/` (new), `skills/pdca/roles/` and `skills/debug/roles/` (new), `skills/pdca/roles.json` and `skills/debug/roles.json` (deleted), `skills/pdca/SKILL.md`, `scripts/check-roles.cjs`, `scripts/check-skills.cjs`, `scripts/check-companions.cjs`, `scripts/check-subagents.cjs`, `scripts/lib/shipped-roles.cjs`, `scripts/lib/skill-guard.cjs`, the stub SDK where it doubles `loadSkills` or `parseFrontmatter`, the repo manual, and the pointers in PAEP-0002, PAEP-0003, PAEP-0007 and PAEP-0013 that name `roles.json` or restate PAEP-0014's collision rule — PAEP-0007's precedence sentence included. Enactment at merge: the workspace manual's plain-English section is removed with no pointer and its skill-location text names `.agents/skills/` and `.pas/roles/`; the workspace's three skills move from `.pi/skills/` to `.agents/skills/`; the backend restarts; PAEP-0014 gets `superseded-by` and, superseded being rejected (WEP-0001 §3), `status: rejected`, with a `SUPERSEDED:` pointer under topic #276; the amended EPs get their notes under their topics' DECISION anchors.

## Rejected Ideas

- Markdown files for the universal roles only, `roles.json` for skills — rejected: two formats for one concept.
- A `consultant` skill owning the two universal roles — rejected: the whole stance fits in the role file; the skill would exist only to host a directory.
- `.agents/roles/` beside the skills convention — rejected: roles are a PAS-only concept, and `.pas/` is already PAS's in-repo folder (`.pas/env-tool.json`).
- Fail-loud collisions everywhere, PAEP-0014's rule — rejected: roles follow pi's own overwrite behavior for skills, workspace over PAS config over product; a workspace `.pas/roles/consultant.md` replaces the product consultant.
- `~/.pi/…` for user roles — rejected: PAS configuration follows the PAS XDG layout.
- A per-chat role picker — deferred: the mechanism resolves a role by name; the picker is a follow-up.
- Universal `explorer` and `checker` roles merging the `pdca` and `debug` twins — deferred: their prompts carry process-specific rubrics; a separate argument.
- Amending PAEP-0014 in place — rejected: two of its five decisions are replaced and two concepts are added; a replaced decision gets its own EP, as #276 itself held, and the carried decisions are restated here so nothing depends on the superseded text.

## Backwards Compatibility

PAEP-0014 is superseded: its no-team-files and one-seam decisions are restated here and stay in force, as are its re-read-on-every-call rule, its leak guard and its allowance for routing mentions between skills; its `roles.json` format and its fail-loud collision rule are replaced. PAEP-0013's companion decisions stand, frozen-at-creation included. PAEP-0003's "role contracts are discovered, never configured" stands — a user role file is discovered like a user skill, and the product writes nothing. PAEP-0004's "a companion's tools are its role's config" stands. PAEP-0007's consumed-SDK-surface list gains `parseFrontmatter`. Nine role names are unchanged, so every caller of `pdca-coder`, `pdca-checker` and the rest keeps resolving; `pdca-librarian` becomes `librarian`, and a companion created under the old name in a live session no longer resolves — the exposure is that one session. `check:roles` assertions are re-pointed to the file format, none weakened. The engine keeps discovering `.pi/skills/`; the workspace move to `.agents/skills/` changes which paths the session lists, nothing else.
