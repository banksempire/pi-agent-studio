---
name: development-pipeline
description: "One development pipeline with three ways in: small work the consultant does directly, a feature through the PDCA loop, an unknown-cause bug through the debug loop. The consultant interviews, records and hands off; the coordinator companion runs the loop from env add to the exit report. Use for big or high-blast-radius work, when the user asks for PDCA or debug, and for bugs whose root cause is unknown; skip for small work with a known cause (fix directly - the regression-test + mutation-check rule still applies)."
---

# Development pipeline

One pipeline for everything too big for ad-hoc delegation, with one driver: the consultant (the main agent) understands what the owner needs and hands the work off; the coordinator companion (the universal `coordinator` role) runs whichever loop the job needs with the same credentials as the consultant. The loop procedures live only here - the coordinator's prompt carries the orchestration contract and points at this skill. Every loop ends at **stop and report**; merging stays the owner's order.

## When

Three ways in, judged by the consultant:

- **Small work** - a text or color tweak, a wording change, a fix whose cause is known - is done directly by the consultant: branch → change → checks → report → verify → merge on the owner's order, no sub-agents, no interview, no EP, no topic. The commit message is the record. Bug fixes still get a committed regression test + mutation check.
- **A feature, or any direction change** - a convention, a design that constrains future work, multi-file or multi-repo work, a refactor, a plan with two or more independent workstreams, anything with a high blast radius even when small (shared code several consumers build on, schema or data changes, a silent miss that would be expensive) - runs the **PDCA loop**: new feature → new topic, new EP; change to an existing feature → the same-page record under the existing EP's topic, the existing EP amended on the branch.
- **A bug whose root cause is unknown** - a crash, wrong behavior or data corruption with no known cause, a cross-layer symptom, a flaky test (order or timing dependent is unknown-cause by definition; the reproducer may be statistical), a performance or misbehavior diagnosis - runs the **debug loop**. A known cause with a known fix is small work.

The skip axis is fix size, not diagnosis cost: a small fix with an unknown root cause is not simple yet - it gets diagnosed before any fix. A small bug inside a big plan runs the debug loop for its diagnosis only; a debug fix that grows big returns to the consultant (Stop and escalate). The user may name either loop; otherwise the consultant judges the size.

## The consultant's part

The consultant - the main agent, the session role - owns the relationship with the owner; the owner talks only to the consultant, and everything the owner needs rides its reports.

**A feature.** Six steps, then the hand-off:

1. **Interview.** The owner describes the idea; ask questions. Check the code, the existing EPs, the conventions and the forum first, so the questions stand on what exists. Cover by asking, where relevant: the motivation, the design, where the scope stops, how done is known, constraints that must not be touched, risks. Raise conflicts and regression risks during the interview, not in a report afterwards - a conflict with an accepted EP decides the path (amend it, or supersede it). The interview ends when neither side has another question or a new idea; nothing is written to the forum during it.
2. **Same page.** Restate your understanding in the chat as plain, readable text - the motivation, the design details, everything noteworthy worth keeping, including every conflict and regression risk you raised. Nothing may appear in it that was not discussed. The owner corrects it until you agree and may stop there.
3. **Forum record.** When the owner approves the same page, post it to the forum as-is - the confirmed text, not a new draft. New feature: the root post of a new topic tagged `design`, with DISCUSSION and DECISION anchors under it. Change to an existing feature: a reply under that EP's topic's DISCUSSION anchor.
4. **Go / no-go.** The owner reads that post and decides. No-go: the topic stays a record and the process ends. Go: the rest runs without further owner input until the exit report - the independent review and the loop stop and return only when a finding would alter what was promised.
5. **Verdict and flip.** Post the go verdict under the DECISION anchor at once: the vote, the rationale, the status flip (`ep:accepted` → `ep:wip` for a change to an accepted EP; the series tag and `ep:wip` for a new one), so the topic always reflects the current state. Nothing is set up by hand - no branch, no box, no EP draft; those are the coordinator's.
6. **Hand off.** `ask('coordinator', "run the PDCA loop for <topic #N and EP record> on a new branch <name>; return the exit report", { role: 'coordinator' })` - the role rides the first hand-off only. The coordinator's first act is `env add`, so the branch and its box are the snapshot; the hand-off names the loop, the record and the branch name, and nothing else needs setting up.

**A debug job.** No interview, no topic: the consultant hands off the symptom and the environment facts - the exact failure (error message, stack trace, exit code, wrong output), the commit SHA, dependency versions, runtime, config flags, a sample payload or seed where there is one, and which service or suite showed it - in one ask naming the debug loop and a branch name. The coordinator cuts the snapshot branch and runs the debug loop.

**Report and merge.** The coordinator returns an exit report; report it to the owner in plain English and stop. On the owner's merge order the consultant executes it: on the branch, number the EP (series index + 1), rename `draft-<slug>.md` → `<series>-<NNNN>.md`, set `status: accepted`, add the series `README.md` row and, for an amended EP, the amendment record; merge dev → main in every repository the branch touches; restart the services the merge affects; `env rm <name>` - the name comes from the exit report; apply the workspace files that have no repository; on the forum tag the topic `ep:accepted` with a post under DECISION quoting the EP number and the merge commit.

Resume point: before continuing in-flight work, read the EP topic's related posts - the tags, the DECISION verdict, the last findings - and continue from there.

### Who runs what

| Stage | Role |
|---|---|
| Plan / explore | `explorer` (coordinator side), `librarian` (the universal role; read-only corpus reader for the consultant, via `ask`) |
| Plan / EP draft, spec, independent review | `coordinator` (the universal companion, via `ask`); `reviewer` with the EP bundle |
| Do / Check / Act | `coordinator`, `coder` (plan tasks), `reviewer` (merged diff) |
| Debug: Observe → Verify | `coordinator`, `explorer` (the ground), `coder` (reproducer, one experiment, the fix), `reviewer` (the fix) |

Roles are markdown files: the universal ones (`consultant`, `coordinator`, `librarian`) ship in the product's `roles/`, this skill's three (`explorer`, `coder`, `reviewer`) under its `roles/` - discovered with the skill and re-read on every call; workspace `.pas/roles/` and the user's `agent/roles/` also contribute, workspace over user over product, first name found wins. Freshness comes from separate sessions, not from who calls: the coordinator spawns fresh one-shot children through `workflow`. `ask` is synchronous - while the coordinator runs a loop the consultant cannot talk to the owner - so work that must overlap with owner turns runs in the foreground (the consultant's own `workflow`) instead of the coordinator.

## The PDCA loop

Run by the coordinator companion. The owner talks only to the consultant; everything the owner must know rides the exit report.

**Branch and EP.** `env add` first - a branch and worktree for every repository the work touches, plus a sandbox unless the work is docs-only; the branch is cut from main's HEAD and is the snapshot. Then the EP, on the branch, never on main, as `<series dir>/draft-<slug>.md` - the structured, formal version of the same-page post: the same content under the mandatory frontmatter and the six sections of WEP-0001; nothing in it may be untraceable to the post. Post its path as a reply to the topic. The EP form and the forum topic anatomy: `wep/wep-0001.md`; board mechanics: the `forum` skill.

**Spec.** Fan out `explorer` sub-agents to map the real files first, so the spec stands on what exists. Write the spec - task breakdown, files touched, acceptance criteria per task (testable; they are Check's rubric), which checks gate the work, the worktree layout (one task worktree per implementation task) with the proposed fan-out - as a file in the dev worktree; sub-agents see only their prompts, so each prompt points at the spec file and inlines its own task's acceptance criteria and constraints. The spec is temporary: never committed, never posted to the forum. An acceptance criterion worth keeping belongs in the EP's Specification, not in the spec.

**Independent review.** Spawn a fresh `reviewer` that never saw the interview, handed the EP bundle: exactly three texts - the same-page post, the EP file, the spec file - never the session transcript. A blocker → fix the EP or the spec itself and have the reviewer look again, at most two rounds; a wrong same-page record gets a correction posted as a reply under DISCUSSION, never an edit — forum posts cannot be edited. A finding that would change what was promised stops the work and returns to the consultant - never edit the promise on your own. Improvements go under DISCUSSION and do not block.

**Do.** Task worktrees first - one per implementation task, branched off the dev branch and provisioned by the coordinator following the repository manual's recipe; children never commit - the coordinator owns version control. Delegate implementation tasks with `workflow` using role `coder` (one sub-agent per task worktree; independent tasks in parallel, dependent tasks chained). Stay orchestrator + integrator: merge task branches sequentially into the dev branch, verify after each merge, read the actual diffs before committing - never just the sub-agents' summaries. Implement something yourself only when the hand-off says so, and hand that diff to a fresh `reviewer` unless the hand-off waives it. Bug fix, root cause unknown → the debug loop, not a patch: reproduce/measure first.

**Check** - two layers, both mandatory. Machine: the project's typecheck, linter, and relevant test/check suites; run suites one per command in the dev box and never pipe suite output through an early-closing reader; plus, for bug fixes, a regression test verified by mutation check (copy the fixed files aside, revert the fix and run the affected suite - the test must fail; restore from the copy and cmp-verify byte-identical at once, before any further suite run or conclusion - an unexpected pass means restore first, investigate second). Fresh eyes: new sub-agents that never saw the implementation, using role `reviewer`, run on the merged diff. Give each: the request behind the EP (the same-page post), the plan, the acceptance criteria, and the merged diff (inlined in the prompt or via absolute file paths). Instruct them: do not trust the implementer's claims; check code against the plan, the plan against the request (plans drift from intent), and the diff against the cause (a fix can satisfy both and still be a hotfix). The shortcut sweep and the hotfix sweep are carried by the `reviewer` role's contract; the prompt does not inline the rubric. Run both on the merged diff, not per task: sub-agents cannot see each other, so cross-task duplication and smuggled assumptions only show after merge. A shared library or framework change gets one reviewer per downstream consumer.

**Act.** Fix blockers and judged minors; nits go in the report, not the code. Spawn a fresh `coder` on the task worktree - sub-agents are one-shots; there is no send to a finished implementer (context reuse is not possible). Re-check the affected area after every fix round - Act loops back through Check, and both sweeps apply to the fix diff too (a fix can smuggle its own shortcuts - or be a hotfix itself). A flagged shortcut is fixed by removing it, not by hiding it better - renaming, suppressing, or splitting the debt across files is not a fix. A flagged hotfix is fixed by moving the correction to the layer where the cause lives and removing the compensating patch - layering the correct fix beside it leaves two mechanisms that drift. The plan itself was wrong → stop and report it back to the consultant. New ideas discovered mid-Act → next cycle, the owner decides. Cap: 2 Check → Act cycles; still red → stop and report the findings as they stand.

**Forum.** The coordinator replies under the EP's topic only - its path, improvements under DISCUSSION, progress notes. It never touches tags and never posts under DECISION.

**Exit.** Acceptance criteria pass + tests/checks and linter green + work committed on the dev branch → stop and report to the consultant: the EP path, each EP acceptance criterion mapped to the evidence for it, the review port (or the diff, for docs-only work), the environment's name for `env rm`, and anything deferred.

## The debug loop

Five phases for a bug whose root cause is unknown: Observe, Hypothesis, Test, Fix, Verify. The unit of progress is not a fix, it is one loop turn that eliminated uncertainty - the loop exits only when a single surviving hypothesis explains every observed fact and the fix falls out mechanically. Run by the coordinator companion from the hand-off (the symptom and the environment facts). Sub-agents do the token-heavy work - exploration, reproduction, experiments, the fix, final verification; hypotheses and decisions stay with the coordinator, a persistent companion that holds the ledger, and are never delegated to one-shot children.

**Snapshot first.** `env add` before anything else: the branch is cut from main's HEAD, and reproduction, experiments and the fix all happen on it or on sub-branches of it - throwaway worktrees for experiments and bisect checkouts, a task worktree for the fix. If main moves during the loop, the branch does not follow; the merge reconciles. Runtime environment facts (service status, ports) come from the hand-off or from status CLIs, which are one-liners.

### Observe

- **Capture & freeze state**: record the exact failure symptom - error message, stack trace, exit code, or wrong output - and the environment: commit SHA, dependency versions, OS/runtime, config flags, sample payload or seed. Facts, not interpretation; the hand-off carries most of it.
- **Reproduce deterministically before editing code.** The reproduce child (role `coder`, handed the reproducer) builds and iterates a minimal reproducer in `/tmp` until it fails reliably; intermittent → log inputs, timing and state transitions until a minimal reproduction exists. Its report carries the script path, the raw failing output byte-exact, and the environment facts.
- Not reproducible → the child reports exactly what it tried; the coordinator decides what only the owner can supply (some bugs reproduce only on the owner's environment) and returns to the consultant for precisely that.
- Optional explore child (role `explorer`) maps the ground: entry points, data flow, config, and the system layers the symptom crosses - client/input, business logic, data/storage, external network/runtime - with file paths and line numbers.
- Never theorize without a reproducer. Probes are disposable - `/tmp` scripts, log captures, temporary instrumentation - discovery only; the guard is the committed regression test.

### Hypothesis

- The coordinator converts evidence into **two or more competing falsifiable hypotheses** ("stale cache entry returned before TTL expiry", "off-by-one slice index on empty input"), each predicting a different observable outcome - one hypothesis is a guess; two that predict differently is a test.
- Keep a **hypothesis ledger** - hypothesis × discriminating experiment × outcome. Discarded hypotheses stay recorded with the evidence that killed them; the ledger lands in the exit report.
- Never delegated: hypothesis formation needs the full evidence picture, which the coordinator - a persistent companion - holds; one-shot children see one prompt each.
- Read the actual code path at the failing revision - the file, the branch actually taken - not memory of it.
- Two experiments in a row surprise you → the mental model is wrong: rebuild hypotheses before a third experiment.

### Test

- The coordinator picks the **cheapest experiment that discriminates** between hypotheses - an outcome that differs per hypothesis is decisive whichever way it goes; never one that merely confirms the favorite. `git bisect` is the archetype: every run halves the space regardless of outcome.
- Bisect along the boundaries first: recent changes (`git bisect`, recent diffs when a working baseline exists), system layers (client/input, logic, data/storage, network/runtime), reduced inputs (smallest case that still triggers).
- **One experiment per child run** (role `coder`, handed the one experiment): it executes exactly the probe specified and reports raw output byte-exact plus which hypotheses the outcome keeps or kills. Instrumentation at layer boundaries - targeted logs, assertions, breakpoints; narrow edits, never broad. Inspect actual values at the failure point, not assumed types, nullability, ordering, or concurrency timing. Check logs and metrics around the failure timestamp for correlated errors or resource exhaustion.
- Experiments that need code changes - including `git bisect` runs, which check out commits and would dirty a shared checkout - run in **throwaway worktrees** on sub-branches of the snapshot branch, one per experiment, created and removed by the coordinator. The experiment branch is **never merged back** - delete the worktree and branch when the experiment is dead or the loop closes. Children never branch or commit - the coordinator owns version control.
- One loop turn = one ledger update; loop rate beats plan quality.
- Hypothesis false → back to Hypothesis: make new, update, or test the next. True → Fix.
- Cap: about 5 discriminating experiments without a unique surviving hypothesis → stop and report the ledger as it stands.

### Fix

- The fix lands in a **task worktree** on the snapshot branch, provisioned by the coordinator for the fix child (role `coder`, handed the fix), which runs red-green-refactor:
  1. **Red** - write the failing regression test first, run it, watch it fail **for the right reason**: because the bug exists, not a typo or missing setup; confirm it covers the reproduction case. A test that cannot fail is testing nothing.
  2. **Green** - the smallest clean fix that addresses the root cause rather than masking symptoms - no swallowed exceptions, no arbitrary sleeps, no special-casing the observed input. Disqualifiers: symptom patched where it surfaced instead of where the bad value originates; the failing input special-cased while the same failure mode still reaches other inputs; the signal suppressed along with the symptom.
  3. **Refactor** - cleanup under the test's safety net, then loop.
- The fixer runs the checks relevant to its change in its worktree and reports exact commands and results. Children never commit - the coordinator reads the actual diff in the task worktree (never just the child's summary), commits it on the task branch, merges the task branch into the snapshot branch, then removes the task worktree and task branch.

### Verify - always

- Never conditional, never skipped. The reviewer never saw the implementation; handed the fix, it gets the symptom, the reproducer (its content in the prompt - `/tmp` does not survive restarts), the hypothesis ledger, and the fix's file paths and diff.
- It runs in its own fresh disposable worktree off the snapshot branch - the mutation check reverts and restores code, so isolating it in a disposable worktree ensures the branch can never be left reverted. The coordinator removes the worktree and branch after verification.
- It trusts no claims. Four checks: **fix ↔ cause** (the hotfix sweep: name the cause in one sentence before judging the fix; "does this address why it broke, or only what we saw when it broke?", "if it comes back, is the failure louder or silent?" - a hotfix usually suppresses the signal along with the symptom); **test ↔ bug** (the mutation check: copy the fixed files aside, revert the fix, run the affected suite - the regression test must fail; restore from the pre-mutation copy and `cmp`-verify byte-identical immediately, before any further suite run or conclusion; unexpected PASS → restore first, investigate second); **machine gates** (affected suites, typecheck where relevant, the linter - one suite per command, never piped through `head`); **debris** (temporary debug statements, scratch files, unintended edits).
- Findings classified blocker | minor | nit. Blockers → fresh fixer child on a new task worktree, merge, re-Verify. Cap 2 Fix → Verify cycles, then stop and report the findings as they stand.

### Stop and escalate

Return to the consultant, the loop stopped, when: about 5 discriminating experiments leave no unique surviving hypothesis (report the ledger as it stands); the fix contradicts a committed test (never change it - name the test, what it asserts, why the fix breaks it); the fix turns out big enough to need an EP (the ledger is the Plan's evidence base).

### Clean up

Delete every experiment and verify worktree with its branch - never merged, gone when the debug is done. The snapshot branch outlives the loop - the owner's merge order owns its merge and the consultant's `env rm`. Temp files and scratch dirs removed; stray processes stopped by PID, never by pattern.

**Exit.** Regression test committed in a suite, affected suites and linter green, fix committed on the snapshot branch, experiment branches deleted → stop and report: root cause in one sentence, the ledger, the discriminating evidence, fix and test paths, mutation-check result, the reviewer's findings, the environment's name, anything deferred - a postmortem note when the bug was non-obvious (why it escaped testing, the guardrail that now covers it). Merges stay the owner's order.
