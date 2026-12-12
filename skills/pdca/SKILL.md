---
name: pdca
description: Plan-Do-Check-Act loop for large or high-blast-radius coding work — plan with the user, delegate Do to workflow (the PAS delegation tool), Check with fresh read-only agents (check suites + shortcut and hotfix sweeps for debt and symptom patches), Act on classified findings. Use when the work is big (multi-file/multi-repo, new feature, refactor, or a plan with ≥2 independent workstreams), when the user asks for PDCA, or when changes touch shared code both consumers build on. Skip for simple requests (text/color tweaks, simple bug fixes — a fix whose root cause is unknown gets diagnosed before it is fixed).
---

# PDCA

Structure for work too big for ad-hoc delegation. PDCA covers branch + develop (steps 1–2 of the workspace workflow in the pair root's `AGENTS.md`) and ends at **stop and report** — merging to `review` stays user-initiated.

## When

- The user asks for PDCA.
- The work is big: multi-file/multi-repo changes, a new feature, an architectural change, a refactor, or a plan with ≥2 independent workstreams.
- High blast radius even if small: shared code both consumers build on (StudioFramework), schema/data changes, anything where a silent miss is expensive.
- Not for: text/color tweaks, simple bug fixes. (Bug fixes still get a committed regression test + mutation check — that workspace rule is independent of PDCA.) The skip axis is fix size, not diagnosis cost — a small fix with an unknown root cause is not simple yet: it skips PDCA and gets diagnosed before any fix instead.

## Plan

1. Explore before planning: workflow read children fan out over the codebase first; the plan is grounded in real files, not guesses. Exploration children use role `pdca-explorer` — its registry default tier is `mid` (registry: `roles.json` in this skill); override with a node tier when the coordinator judges. A child entrusted with the plan-making itself (not just gathering input for it) warrants a node-level `high` override.
2. Write the plan where children can read it: a docs file (e.g. `docs/<task>-spec.md` in the pair root checkout — untracked is fine, children read absolute paths) plus each child's prompt. Children see only their prompt and the paths you give them — none of your conversation — so the plan doc is the contract: it carries the goal in one sentence tied to the user request, the task breakdown (files/repos touched per task, dependency edges), acceptance criteria per task (testable; they are Check's rubric), which suites gate the work (`npm run typecheck`, the relevant `check:*`), and the worktree layout (one task worktree per write task) with the proposed fan-out. Each child's prompt points at the plan doc and inlines its own task's acceptance criteria and constraints.
3. Agent count follows the task decomposition, not a preference — present the task list, not a bare number. The user approves the plan before Do starts.

## Do

- Branch + task worktrees first (`worktree add` / `worktree add-task`); write children never commit — the coordinator owns VCS.
- Bug fix, root cause unknown → diagnose before touching code: reproduce/measure, then enumerate every code path that can produce the symptom before any patching. On small fixes the diagnosis is where the cost sits — Check discipline moved to the front; serial speculative code-reading is the failure mode this replaces.
- One delegation tool, picked by shape: `workflow` — dependency DAG (implement → verify per task); independent parallel tasks are nodes with no `needs`, sequential work is a `needs` chain; a node starts the moment its needs are terminal — nodes with no shared needs never wait on each other's completion. Default `onFailure: fail` is correct on verify nodes: a red check fails the run and skips its dependents (unrelated nodes continue, the run reports not-ok). Use `onFailure: continue` only on best-effort fan-out (the failure stops counting against the verdict; dependents are still skipped). Work that must overlap with user turns has no tool: run it as the foreground task instead.
- Prefer role `pdca-coder` for implement children — registry default tier `mid`; interlocking edits or subtle code paths warrant a node-level `high` override.
- One write child per task worktree (`writePerCwd` is pinned to 1 — same-cwd writes serialize; extras queue, they don't fail).
- Stay orchestrator + integrator: merge task branches sequentially, verify after each merge, read the actual diffs before committing — never just the children's summaries.
- Size tasks to the limits: children run unbounded unless you set an explicit `timeout` (seconds) — bound long tasks deliberately; ~10 concurrent children on `main`, children cannot spawn children — all fan-out belongs to the coordinator.

## Check

Two layers, both mandatory:

1. **Machine**: `npm run typecheck`, the relevant `check:*` suites, `biome check .` — plus, for bug fixes, a regression test verified by mutation check. One suite per command, never piped through `head`. Mutation-check procedure: revert the fix, run the affected suite (the test must fail), then restore from the pre-mutation copy and `cmp`-verify byte-identical immediately — before any further suite run, diagnosis, or conclusion; treat an unexpected PASS as "restore first, investigate second" (suite runs against a mutation-reverted build manufacture false failure theories).
2. **Fresh eyes**: new read-only subagents that never saw the implementation, spawned with role `pdca-checker` (registry default tier `high`; the coordinator can override with a node tier, e.g. `mid` to save cost).
   - Give each: the user request, the plan, the acceptance criteria, and diff/file paths. Read children have no bash — paste the diff into the prompt or point at absolute file paths.
   - Instruct them: do not trust the implementer's claims; check code↔plan, plan↔request (plans drift from intent), and diff↔cause (a fix can satisfy both and still be a hotfix).
   - **Shortcut sweep — carried verbatim by the `pdca-checker` role contract** (`roles.json` in this skill); the prompt no longer inlines the rubric. Green suites and met acceptance criteria can hide debt whose cost lands after merge — swallowed errors, tests weakened to pass, suppressions instead of fixes, debris, duplication instead of integration, framework bypass, hardcoding, quietly dropped scope, config relaxed to get green. Judge each by **"will this bite in three months?"** — if yes, it is a `blocker`, whatever the suite says; only truly cosmetic residue stays `minor`/`nit`. Run the sweep on the **merged diff**, not per task: children cannot see each other, so cross-task duplication and smuggled assumptions only show after merge.
   - **Hotfix sweep — carried verbatim by the `pdca-checker` role contract too, run alongside the shortcut sweep.** The shortcut sweep catches debt visible in the diff; the hotfix sweep catches fixes whose mechanism is wrong — diff clean, suites green, bug scheduled to return. This is Check's enforcement of Do's evidence-first rule: for every behavioral fix, name the cause in one sentence first; if you can't, or the change doesn't act at that cause's layer, flag it and make the implementer evidence otherwise (symptom patched while the cause lives elsewhere, instance fixed while the class is alive, masked instead of fixed, narrowed until it can't reproduce, workarounds stacked, blast radius unexamined, cause asserted but never evidenced). Judge by **"does this address why it broke, or only what we saw when it broke?"** plus the recurrence test: **"if it comes back, is the failure louder or silent?"** — a hotfix usually suppresses the signal along with the symptom. Run it on the **merged diff** like the shortcut sweep. A hotfix suspect is a `blocker` unless the checker can argue the cause genuinely lives at the changed layer.
   - Require classified findings: `blocker | minor | nit`.
   - StudioFramework changes get one checker per consumer (pi-agent-studio, quant-studio).

## Act

- Fix blockers and judged minors; nits go in the report, not the code.
- Prefer a fresh write child (role `pdca-coder`) on the task worktree — children are blocking one-shots; there is no send to a finished implementer (context reuse is not possible).
- Re-check the affected area after every fix round — Act loops back through Check, and both sweeps apply to the fix diff too (a fix can smuggle its own shortcuts — or be a hotfix itself).
- A flagged shortcut is fixed by removing it, not by hiding it better — renaming, suppressing, or splitting the debt across files is not a fix.
- A flagged hotfix is fixed by moving the correction to the layer where the cause lives and removing the compensating patch — layering the correct fix beside it leaves two mechanisms that drift.
- The plan itself was wrong → back to Plan, with the user if intent changes. New ideas discovered mid-Act → next cycle, user decides.
- Cap: 2 Check→Act cycles. Still red → stop and report the findings as they stand.

## Exit

Acceptance criteria pass + suites green + `biome check .` clean + work committed on the dev branch → **stop and report**. The workspace workflow takes over from there; merges stay user-initiated per the workspace contract.

## Tool facts (verified against `pi-agent-studio/src/pi-nest/src/`)

| Fact | Value |
|---|---|
| `workflow` | the only delegation tool; blocking (parent waits for the whole DAG); DAG validated before any child spawns; a node starts the moment its needs are terminal — nodes with no shared needs never wait on each other's completion; every node must resolve to an explicit model, tier, or registered role — node model (provider-qualified `provider/model` **plus explicit `thinking`**, bare ids rejected), node tier, a registered role's default tier, `spec.tier`, or `spec.model`+`spec.thinking` as the workflow default; no session-model fallback (a node resolving to none fails validation); `off`/`minimal` map to the model floor on ladders without `off`; `timeout` in seconds, absent = unbounded (`PI_STUDIO_SUBAGENT_TIMEOUT_MS`/`_WRITE_` are operator caps); parent Stop/abort signal cancels children; `{{ref}}` must be listed in `needs`; `forEach` splits upstream text by JSON array or lines, ≤16 entries; each child's final message is saved as `report.txt` next to its transcript and the result returns the absolute report paths (`reports` map — single path, forEach → item-order array) |
| `workflow` failure | default `isolate`: a failed node skips its transitive dependents (never launched, reason rendered) while unrelated nodes continue; `onFailure: continue` keeps a failure from counting against the verdict (dependents still skipped); `spec.failure: 'abort-all'` restores whole-run abort on the first counted failure; no retries |
| `roles` | skills ship `roles.json` next to `SKILL.md` (`{"roles": {"<key>": {"tier": "high|mid|low", "contract": "…"}}}`); registered names are namespaced `<skill>-<key>` (e.g. `pdca-checker`), discovered from the agent-dir skills plus `.pi/skills`/`.agents/skills` walking up from the parent session cwd (superset of pi's skill discovery on purpose — branch-instance sessions must resolve workspace roles); registry re-read on every workflow call; `node.role` is strict — unknown names fail validation listing the registered names, `'custom'` is the reserved skip (no contract, satisfies nothing); a registered role injects its contract into the child system prompt after the mode contract and contributes a default tier — beaten by node model+thinking and node tier, beats spec defaults; run metadata keeps the short role name + effective tier |
| governor | shared by the workflow tool and the scheduler; `main` is configured 10/10/10 (global/provider/model); `writePerCwd` pinned to 1; FIFO admission (a blocked waiter never blocks those behind it); `perCallerMax` (default `max(1, floor(globalMax/2))`) caps one session's concurrent children while another caller is active — alone a caller is uncapped |
| children | read-only by default; write children never commit/push/branch; no sub-agent spawning below them; every child gets `read`/`grep`/`find`/`ls` plus unrestricted `forum-read` (board consultation); no `forum-write` — findings stay in the final message, which lands as `report.txt` |
| forum | `forum-read`/`forum-write` tools in every main session (children: read-only); v2 board under the PAS state root (`states/forum/`): one JSONL file per topic (root post + branching reply tree), free-form case-insensitive tags with mutually exclusive groups, SQLite index, tag-filter expressions evaluated in SQL — commands `topics`/`show`/`search`/`digest`/`tags` (read) and `post`/`reply`/`tag`/`untag`/`group` (write, all open, grounding excerpt required for `tool:*`/`skill:*` tags); no CLI — tools are the only programmatic access, the web Forum app is the human's surface |
