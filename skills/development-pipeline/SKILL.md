---
name: development-pipeline
description: "One development pipeline with three ways in: small work the consultant does directly, a feature through the PDCA loop, an unknown-cause bug through the debug loop. The consultant interviews, records and hands off; the coordinator companion runs the loop from the environment the consultant creates to the exit report. Use for big or high-blast-radius work (eg. a new capability, a cross-cutting refactor), when the user asks for PDCA or debug, and for bugs whose root cause is unknown; skip for small work with a known cause (fix directly - the regression-test + mutation-check rule still applies)."
---

# Development pipeline

One pipeline for everything too big for ad-hoc delegation. The consultant - the main agent, whose part lives in the `consultant` role - understands what the owner needs and hands the work off; the coordinator companion runs the loop and returns an exit report. Every loop ends at stop and report; merging stays the owner's order.

## File contract

The loop's files, so that a coordinator who runs out of context can be replaced and the next one continues where the last one stopped. The ledger is the resume point: written after every result and before the next dispatch, its `Next` line is where a fresh coordinator starts. Children are synchronous, so context can only run out during a call - never between a result and its ledger line.

| File | Where | Written by | Read by | Lives |
|---|---|---|---|---|
| `ledger.md` | `.branch/<branch>/.branch-state/`, uncommitted — inside the mount, writable from the box | the coordinator, after every result | a fresh coordinator, first of all; the `reviewer` of a fix | until the environment is removed — it dies with `rm` |
| `plan.md` (PDCA) | the same place, uncommitted | the coordinator, once in Plan | each `coder` (its prompt names the file); the `reviewer` | until the environment is removed |
| formal documents | on the branch, committed, per the code base's convention | the coordinator | the `reviewer`, the owner | permanent |
| the record | per the code base's convention | the consultant | everyone | permanent |
| progress replies | under the record | the coordinator | the consultant, a fresh coordinator | permanent |
| task worktrees | one per task that goes to a `coder`, per the repository manual | the coordinator creates and removes after the merge | one `coder` each | per task |
| experiment worktrees | one per experiment, never merged | the coordinator creates and removes | one `coder` each | per experiment |
| review worktrees | one per review, cut off `dev` | the coordinator creates and removes | one `reviewer` each | per review |
| exit report | the coordinator's final message | the coordinator | the consultant | the session |

The ledger's shape:

```
# Ledger - <branch>
Record: <reference>   Environment: <name>   Loop: pdca | debug

## State
The loop's current picture: tasks and their state, review rounds with their open
findings, criteria with their evidence - or, for debug, the current hypothesis
and the experiments that kept or killed each one.
## Turns
One line per result, newest last: what was dispatched, what came back.
## Next
The single next action.
```

## Reference index

Read on demand; a line's keywords name when.

- **`reference/pdca-loop.md`** — a feature or a direction change, from the environment's creation through Plan, Do, Check, Act and the exit report
- **`reference/debug-loop.md`** — an unknown-cause bug, from the environment's creation through Observe, Hypothesis, Test, Fix, Verify and the exit report
- **`reference/verification.md`** — before a mutation check on a small direct fix, before dispatching a fix reviewer, before reporting small work that amends an EP or deletes content
- **`reference/forum-record.md`** — the record is a forum topic: anatomy, status tags, go verdict, the coordinator's posts, merge and flip post
- **`reference/debate.md`** — a report leaves doubts, a plan shows a flaw, a finding needs a decision
- **`reference/env-management.md`** — dev environments: `env.mjs add | ls | rm | apply` (branch + worktrees + the narrowed dev box + the reference-transaction hook + review ports, `.pas/env-tool.json` settings, `--self-test`, `--live`; root files staged at their mirror path and applied to the live root; `rm` removes the whole folder), the consultant before a loop's first `ask` and at the merge act
