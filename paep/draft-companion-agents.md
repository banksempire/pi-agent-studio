---
number: null
title: Companion agents and the role team
type: standards
status: wip
author: banksempire
discussions-to: topic #250
resolution: 256
requires: PAEP draft "Internal URL addressing and url-read" (topic #251)
supersedes: null
superseded-by: null
created: 2026-12-16
---

# PAEP DRAFT — Companion agents and the role team

## Abstract

A companion is a named, multi-turn session the main agent talks to through one synchronous tool, `ask(companion, message) → lastReply`, bound to the parent session's lifetime. Roles for both `workflow` nodes and companions come from one product-level team file. No PAS-level timeout applies to any sub-agent tool; Stop cascades. All sub-agents of one main agent live in one folder with self-describing filenames. Amends PAEP-0002, PAEP-0003, PAEP-0004 and PAEP-0007.

## Motivation

Today's children are one-shot because PAS disposes them after one answer — not because the engine demands it; the engine already supports multi-turn. Two use cases want a session that stays: the librarian, which reads growing corpora so the main agent's context receives only the useful answer (its citation form is the url-read EP's); and the PDCA coordinator, which runs the whole Do → Check → Act loop while the consultant — the main agent — stays the one talking to the user, where today the main agent is frozen for the whole DAG. Roles are scattered per skill with user/project/product shadowing; a single product-level team is cleaner to manage. Per-node timeouts kill working children on underestimated budgets while the engine's own idle timeout already covers a stalled stream. Sub-agent files are spread one directory per run under a parent folder the chat cannot match (#249). Debate and decision: topic #250.

## Specification

- **Companion.** A named, multi-turn child session. Its id is its name — filename-safe: lowercase, digits, dashes. The main agent sees only the id: no file, no path. Multiple companions per main agent. Lifetime is the parent session's; never shared across sessions. A companion works in the parent session's working directory.
- **`ask`.** `ask(companion, message) → lastReply`: synchronous, like every other tool; never async. Returns the companion's final reply in full — no truncation, no report or result file. The first ask carries the role the companion is created from. Only the main agent holds `ask`; companions do not. A second ask to a companion with an ask in flight fails rather than queueing.
- **Visibility.** The user talks only to the main agent. The tool-bubble feed shows a companion's live activity; anything more is an optional later add-on.
- **Roles for a companion** — tools, mode, tier — are team config, not a feature decision. No librarian role ships; the librarian is a use case.
- **Coordinator (PDCA).** Consultant and user agree on the feature → one `ask(coordinator, "run the rest of the PDCA loop")` → returns when Do, Check and Act are done. The coordinator calls the fresh-eyes check roles itself through `workflow`; freshness comes from separate sessions, not from who calls. The pdca skill's consultant side is interview + plan + the ask; the process lives in the coordinator's prompt.
- **Team.** One JSON file in the XDG config home, product level; no user/project/product shadowing. Populated from the PAS default when absent; no drift check. Each role carries `name` and `description` (human-owned, fixed), `prompt` (the contract — AI-drafted once, frozen in the PAS default, regenerated only when the owner asks), and config (tier, mode, tools). Both `workflow` nodes and `ask` resolve roles from the team. One-shot or persistent is the calling tool's decision; the team holds contracts only. The team default ships with the product and stays generic — leak-guarded like the product skills: no workspace paths, recipes or hosts.
- **Timeouts.** None at the PAS level, for `workflow` and `ask` alike: the per-node `timeout` and both env caps are removed. A stalled LLM stream is the engine's job — its HTTP idle timeout, five minutes by default, surfaces as a provider error to the parent. A child sets its own tool-call timeouts like a main agent. Stop on the main agent stops everything beneath it — parent → companion → children — mid-generation or mid-tool-call, and leaves no orphans.
- **Storage.** `_subagents/<main-agent-id>/` holds every sub-agent of one main agent, named by the session id as the chat shows it. `comp.<name>.jsonl` is a companion, one file growing with the conversation; `work.<node-id>.<run-id>.jsonl` is a one-off workflow child, keeping its result and report files alongside, relocated. Parent is the folder, type the prefix, identity the rest — no database. `subagents ls|gc` read the folder and take the chat's session id.

### Amendments

The record's list named examples; the decisions touch every law below, each scoped to workflow children or restated for two delegation tools and two coordinators.

- PAEP-0002, "`workflow` is the only delegation tool" → `workflow` and `ask` are the delegation tools; both synchronous.
- PAEP-0002, "Write isolation: write children get their own task worktree" applies to workflow children; a write companion works in the parent session's working directory under its role contract.
- PAEP-0002, "Children cannot spawn children" applies to workflow children only; a companion may hold `workflow` when its role grants it.
- PAEP-0002, "The parent waits for the whole DAG" is unchanged: `ask` is synchronous.
- PAEP-0002, "Timeouts leave no orphans" becomes "No PAS timeouts; Stop cascades parent → companion → children and leaves no orphans."
- PAEP-0003, "Role contracts are discovered, never configured" is replaced by the team law above.
- PAEP-0003, "Children have no forum-write" and PAEP-0004's read-only clause apply to workflow children; a companion's tools are its role's config (`env` stays mains-only — PAEP-0008).
- PAEP-0003, "VCS belongs to the coordinator" is reworded for two coordinators — the main agent and the coordinator companion. (The record filed this bullet under PAEP-0002; it lives in PAEP-0003 — a placement correction, noted on the topic.)
- PAEP-0007's pointer to the workflow role-registry scan names the team file.
- The url-read EP's "Available to the main agent" gains "companions receive it through role config".

## Scope

`src/pi-nest/src/subagents.mjs` (companions, `ask`, storage, `list`/`gc`), `workflow-engine.mjs` (role resolution from the team; `timeout` removed), the roles registry loader (the team file in the XDG config home, seeded from the PAS default), `bin/lib/subagents.mjs` (the SESSION column, `--session`), the `pdca` and `debug` skills (`roles.json` folded into the team; pdca's consultant side), the repo manual, `docs/forum.md`. Suites: `check-subagents` loses its timeout assertions — the owner's explicit override on topic #250 covers the `validateSpec` cases and the live "kills a hung child" case, and with them the unbounded-timer, invalid-timeout, orphan-pidfile-under-timeout and env-cap cases that exist only for the removed feature, and their section labels; `check:skills` loses its `roles.json` assertions; new `check:companions` and `check:team` (the seed, the lookup, the leak guard). Lands after the PAEP draft "Internal URL addressing and url-read" (topic #251).

## Rejected Ideas

- Async `ask` with push-back into the parent — rejected at this stage: sync only, like every other tool.
- Report files for companions — rejected: the reply is returned in full; the session file is the record.
- Companions shared across sessions — rejected: within the parent session only.
- User > project > product role shadowing — rejected: one product-level team.
- A team-drift check against the PAS default — rejected by the owner.
- A one-shot-only flag on fresh-eyes roles — rejected: persistence is the calling tool's decision.
- PAS-level timeouts, per-node and env caps — rejected: bottom-up; the engine's idle timeout suffices.
- Reading the team straight from the package, never seeding the XDG file — rejected: the file is the live, owner-editable team; the default is only its seed.
- A database for sub-agent identity — rejected: the folder and the filename are the index.

## Backwards Compatibility

PAEP-0002, PAEP-0003, PAEP-0004 and PAEP-0007 amended as listed; WEP-0005's PDCA process is unchanged in law — steps 7-8 and Do, Check and Act execute in the coordinator companion. `pdca/roles.json` and `debug/roles.json` migrate into the team file; `check:skills`' roles.json assertions retire. `PI_STUDIO_SUBAGENT_TIMEOUT_MS` and `PI_STUDIO_SUBAGENT_WRITE_TIMEOUT_MS` cease to be read.
