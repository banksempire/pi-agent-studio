---
name: pdca
description: Plan-Do-Check-Act loop for large or high-blast-radius coding work — delegate Do to workflow (the PAS delegation tool), Check with fresh-eyes agents (check suites + shortcut and hotfix sweeps for debt and symptom patches), Act on classified findings. Use when the work is big (multi-file/multi-repo, new feature, refactor, or a plan with ≥2 independent workstreams), when the user asks for PDCA, or when changes touch shared code both consumers build on. Skip for simple requests (text/color tweaks, simple bug fixes — a fix whose root cause is unknown gets diagnosed before it is fixed).
---

# PDCA

Structure for work too big for ad-hoc delegation. PDCA covers branch + develop and ends at **stop and report** — merging stays user-initiated unless the project workflow says otherwise.

## When

- The user asks for PDCA.
- The work is big: multi-file/multi-repo changes, a new feature, an architectural change, a refactor, or a plan with ≥2 independent workstreams.
- High blast radius even if small: shared libraries or frameworks multiple consumers build on, schema/data changes, anything where a silent miss is expensive.
- Ways in, by the work:
  - New feature → the full Plan below (eight steps): new topic, new EP.
  - Change to an existing feature → the same-page record under the existing EP's topic (its DISCUSSION anchor); the existing EP is amended on the branch.
  - Debug, or a change too small to alter what an EP promises (text/color tweaks, wording) → no interview, no EP, no topic: branch → change → checks → report → verify → merge; the commit message is the record. (Bug fixes still get a committed regression test + mutation check — that rule is independent of PDCA.)
- The skip axis is fix size, not diagnosis cost — a small fix with an unknown root cause is not simple yet: it skips PDCA and gets diagnosed before any fix instead.

## Roles

| Stage | Role |
|---|---|
| Plan / explore | `pdca-explorer` |
| Plan / step 8 | `pdca-ep-reviewer` |
| Do / Act | `pdca-coder` |
| Check | `pdca-checker` |

## Plan

Eight steps, in order. Resume point: before continuing in-flight work, read the EP topic's related posts — the tags, the DECISION verdict, the last findings — and continue from there.

1. **Interview.** The owner describes the idea; ask questions. Check the code, the existing EPs, the conventions and the forum first, so the questions stand on what exists. Cover by asking, where relevant: the motivation, the design, where the scope stops, how done is known, constraints that must not be touched, risks. Raise conflicts and regression risks during the interview, not in a report afterwards — a conflict with an accepted EP decides the path (amend it, or supersede it). The interview ends when neither side has another question or a new idea; nothing is written to the forum during it.
2. **Same page.** Restate your understanding in the chat as plain, readable text — the motivation, the design details, everything noteworthy worth keeping, including every conflict and regression risk you raised. Nothing may appear in it that was not discussed. The owner corrects it until you agree and may stop there.
3. **Forum record.** When the owner approves the same page, write it to the forum as-is — the confirmed text, not a new draft. New feature: the root post of a new topic tagged `design`, with DISCUSSION and DECISION anchors under it. Change to an existing feature: a reply under that EP's topic's DISCUSSION anchor.
4. **Go / no-go.** The owner reads that post and decides. No-go: the topic stays a record and the process ends. Go: the remaining steps run without further owner input until the final report — steps 6 and 8 stop and ask only when a finding would alter what was promised.
5. **Promote and branch.** Give the topic its series tag and `ep:wip` — a change to an accepted EP flips `ep:accepted` → `ep:wip`. Open the branch with the env tool: a branch and worktree for every repository the work touches, plus a sandbox unless the work is docs-only. Post the go verdict under the DECISION anchor at once, so the topic always reflects the current state.
6. **EP.** Write the EP on the branch, never on main, as `<series dir>/draft-<slug>.md` — the structured, formal version of the same-page post: the same content under the mandatory frontmatter and the six sections of WEP-0001. Fill the frontmatter as the form it is; the body is as simple or as long as the feature needs. Post the path as a reply to the topic. Nothing in the EP may be untraceable to the same-page post.
7. **Spec.** Fan out `pdca-explorer` sub-agents to map the real files first, so the spec stands on what exists. Write the spec — task breakdown, files touched, acceptance criteria per task (testable; they are Check's rubric), which checks gate the work, the worktree layout (one task worktree per implementation task) with the proposed fan-out — as a file in the worktree; sub-agents see only their prompts, so each prompt points at the spec file and inlines its own task's acceptance criteria and constraints. The spec is temporary: never committed, never posted to the forum. An acceptance criterion worth keeping belongs in the EP's Specification, not in the spec.
8. **Independent review.** Spawn a fresh `pdca-ep-reviewer` sub-agent that never saw the interview: it receives exactly three texts — the same-page post, the EP file, the spec file — never the session transcript. A blocker → fix the EP, the spec or the same-page record itself and have the reviewer look again, at most two rounds. A finding that would change what was promised stops the work and goes to the owner — never edit the promise on your own. Improvements go under DISCUSSION and do not block.

The EP form and the forum topic anatomy: `wep/wep-0001.md`. Board mechanics — tags, anchors, status flips: the `ep` skill.

## Do

- Branch + task worktrees first (one git worktree per implementation task); sub-agents never commit — the coordinator owns VCS.
- Bug fix, root cause unknown → diagnose before touching code: reproduce/measure, then enumerate every code path that can produce the symptom before any patching.
- Delegate implementation tasks with `workflow` using role `pdca-coder` (one sub-agent per task worktree; independent tasks in parallel, dependent tasks chained). Work that must overlap with user turns runs in the foreground instead.
- Stay orchestrator + integrator: merge task branches sequentially, verify after each merge, read the actual diffs before committing — never just the sub-agents' summaries.

## Check

Two layers, both mandatory:

1. **Machine**: the project's typecheck, linter, and relevant test/check suites — plus, for bug fixes, a regression test verified by mutation check (procedure: the `debug` skill's Verify — revert the fix, the test must fail, restore byte-identical before anything else). Run suites one per command; never pipe suite output through an early-closing reader.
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
- The plan itself was wrong → back to Plan; a finding that would change what the EP promises goes to the owner. New ideas discovered mid-Act → next cycle, user decides.
- Cap: 2 Check→Act cycles. Still red → stop and report the findings as they stand.

## Exit

Acceptance criteria pass + tests/checks and linter green + work committed on the dev branch → **stop and report**: the report lists the EP path, each EP acceptance criterion mapped to the evidence for it, and the review port (or the diff, for docs-only work). Merging happens on the owner's merge order per the workspace guide.
