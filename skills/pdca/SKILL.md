---
name: pdca
description: Plan-Do-Check-Act loop for large or high-blast-radius coding work — plan with the user, delegate Do to workflow (the PAS delegation tool), Check with fresh-eyes agents (check suites + shortcut and hotfix sweeps for debt and symptom patches), Act on classified findings. Use when the work is big (multi-file/multi-repo, new feature, refactor, or a plan with ≥2 independent workstreams), when the user asks for PDCA, or when changes touch shared code both consumers build on. Skip for simple requests (text/color tweaks, simple bug fixes — a fix whose root cause is unknown gets diagnosed before it is fixed).
---

# PDCA

Structure for work too big for ad-hoc delegation. PDCA covers branch + develop and ends at **stop and report** — merging stays user-initiated unless the project workflow says otherwise.

## When

- The user asks for PDCA.
- The work is big: multi-file/multi-repo changes, a new feature, an architectural change, a refactor, or a plan with ≥2 independent workstreams.
- High blast radius even if small: shared libraries or frameworks multiple consumers build on, schema/data changes, anything where a silent miss is expensive.
- Not for: text/color tweaks, simple bug fixes. (Bug fixes still get a committed regression test + mutation check — that rule is independent of PDCA.) The skip axis is fix size, not diagnosis cost — a small fix with an unknown root cause is not simple yet: it skips PDCA and gets diagnosed before any fix instead.

## Roles

| Stage | Role |
|---|---|
| Plan / explore | `pdca-explorer` |
| Do / Act | `pdca-coder` |
| Check | `pdca-checker` |

## Plan

1. Explore before planning: fan out `pdca-explorer` sub-agents over the codebase first so the plan is grounded in real files, not guesses. Plan-making stays with the coordinator.
2. Write the plan where sub-agents can read it: a docs file (e.g. `docs/<task>-spec.md` in the repo — untracked is fine, sub-agents read absolute paths) plus each sub-agent's prompt. Sub-agents see only their prompt and the paths you give them — none of your conversation — so the plan doc is the contract: it carries the goal in one sentence tied to the user request, the task breakdown (files/repos touched per task, dependency edges), acceptance criteria per task (testable; they are Check's rubric), which checks gate the work (typecheck, linter, test suites), and the worktree layout (one task worktree per implementation task) with the proposed fan-out. Each sub-agent's prompt points at the plan doc and inlines its own task's acceptance criteria and constraints.
3. Agent count follows the task decomposition, not a preference — present the task list, not a bare number. The user approves the plan before Do starts.

## Do

- Branch + task worktrees first (one git worktree per implementation task); sub-agents never commit — the coordinator owns VCS.
- Bug fix, root cause unknown → diagnose before touching code: reproduce/measure, then enumerate every code path that can produce the symptom before any patching. On small fixes the diagnosis is where the cost sits — Check discipline moved to the front; serial speculative code-reading is the failure mode this replaces.
- Delegate implementation tasks with `workflow` using role `pdca-coder` (one sub-agent per task worktree; independent tasks in parallel, dependent tasks chained). Work that must overlap with user turns runs in the foreground instead.
- Stay orchestrator + integrator: merge task branches sequentially, verify after each merge, read the actual diffs before committing — never just the sub-agents' summaries.

## Check

Two layers, both mandatory:

1. **Machine**: the project's typecheck, linter, and relevant test/check suites — plus, for bug fixes, a regression test verified by mutation check. One suite per command, never piped through `head`. Mutation-check procedure: revert the fix, run the affected suite (the test must fail), then restore from the pre-mutation copy and `cmp`-verify byte-identical immediately — before any further suite run, diagnosis, or conclusion; treat an unexpected PASS as "restore first, investigate second" (suite runs against a mutation-reverted build manufacture false failure theories).
2. **Fresh eyes**: new sub-agents that never saw the implementation, using role `pdca-checker`.
   - Give each: the user request, the plan, the acceptance criteria, and the merged diff (inlined in the prompt or via absolute file paths).
   - Instruct them: do not trust the implementer's claims; check code↔plan, plan↔request (plans drift from intent), and diff↔cause (a fix can satisfy both and still be a hotfix).
   - **Shortcut sweep — carried verbatim by the `pdca-checker` role contract** (`roles.json` in this skill); the prompt no longer inlines the rubric. Green suites and met acceptance criteria can hide debt whose cost lands after merge — swallowed errors, tests weakened to pass, suppressions instead of fixes, debris, duplication instead of integration, framework bypass, hardcoding, quietly dropped scope, config relaxed to get green. Judge each by **"will this bite in three months?"** — if yes, it is a `blocker`, whatever the suite says; only truly cosmetic residue stays `minor`/`nit`. Run the sweep on the **merged diff**, not per task: sub-agents cannot see each other, so cross-task duplication and smuggled assumptions only show after merge.
   - **Hotfix sweep — carried verbatim by the `pdca-checker` role contract too, run alongside the shortcut sweep.** The shortcut sweep catches debt visible in the diff; the hotfix sweep catches fixes whose mechanism is wrong — diff clean, suites green, bug scheduled to return. This is Check's enforcement of Do's evidence-first rule: for every behavioral fix, name the cause in one sentence first; if you can't, or the change doesn't act at that cause's layer, flag it and make the implementer evidence otherwise (symptom patched while the cause lives elsewhere, instance fixed while the class is alive, masked instead of fixed, narrowed until it can't reproduce, workarounds stacked, blast radius unexamined, cause asserted but never evidenced). Judge by **"does this address why it broke, or only what we saw when it broke?"** plus the recurrence test: **"if it comes back, is the failure louder or silent?"** — a hotfix usually suppresses the signal along with the symptom. Run it on the **merged diff** like the shortcut sweep. A hotfix suspect is a `blocker` unless the checker can argue the cause genuinely lives at the changed layer.
   - Require classified findings: `blocker | minor | nit`.
   - Shared library or framework changes get one checker per downstream consumer.

## Act

- Fix blockers and judged minors; nits go in the report, not the code.
- Spawn a fresh `pdca-coder` sub-agent on the task worktree — sub-agents are one-shots; there is no send to a finished implementer (context reuse is not possible).
- Re-check the affected area after every fix round — Act loops back through Check, and both sweeps apply to the fix diff too (a fix can smuggle its own shortcuts — or be a hotfix itself).
- A flagged shortcut is fixed by removing it, not by hiding it better — renaming, suppressing, or splitting the debt across files is not a fix.
- A flagged hotfix is fixed by moving the correction to the layer where the cause lives and removing the compensating patch — layering the correct fix beside it leaves two mechanisms that drift.
- The plan itself was wrong → back to Plan, with the user if intent changes. New ideas discovered mid-Act → next cycle, user decides.
- Cap: 2 Check→Act cycles. Still red → stop and report the findings as they stand.

## Exit

Acceptance criteria pass + tests/checks and linter green + work committed on the dev branch → **stop and report**. Merges stay user-initiated unless the project workflow says otherwise.
