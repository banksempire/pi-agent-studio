---
name: development-pipeline
description: "One development pipeline with three ways in: small work the consultant does directly, a feature through the PDCA loop, an unknown-cause bug through the debug loop. The consultant interviews, records and hands off; the coordinator companion runs the loop from env add to the exit report. Use for big or high-blast-radius work (eg. a new capability, a cross-cutting refactor), when the user asks for PDCA or debug, and for bugs whose root cause is unknown; skip for small work with a known cause (fix directly - the regression-test + mutation-check rule still applies)."
---

# Development pipeline

One pipeline for everything too big for ad-hoc delegation. The consultant - the main agent, whose part lives in the `consultant` role - understands what the owner needs and hands the work off; the coordinator companion runs the loop and returns an exit report. Every loop ends at stop and report; merging stays the owner's order.

## File contract

The loop's files, so that a coordinator who runs out of context can be replaced and the next one continues where the last one stopped. The ledger is the resume point: written after every result and before the next dispatch, its `Next` line is where a fresh coordinator starts. Children are synchronous, so context can only run out during a call - never between a result and its ledger line.

| File | Where | Written by | Read by | Lives |
|---|---|---|---|---|
| `ledger.md` | the dev worktree of the main repository, uncommitted | the coordinator, after every result | a fresh coordinator, first of all; the `reviewer` of a fix | until `env rm` |
| `plan.md` (PDCA) | the same place, uncommitted | the coordinator, once in Plan | each `coder` (its prompt names the file); the `reviewer` of Artifacts 1 and 2 | until `env rm` |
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

## Reference index (when to read)

Load only the reference file needed for your current phase:

- **`reference/pdca-loop.md`** - Read when the coordinator is running a feature or direction change from `env add` through Plan, Do, Check, Act, and the PDCA exit report.
- **`reference/debug-loop.md`** - Read when the coordinator is running an unknown-cause bug from `env add` through Observe, Hypothesis, Test, Fix, Verify, and the debug exit report.
- **`reference/verification.md`** - Read before running a mutation check on a small direct bug fix, and before dispatching a fresh `reviewer` for a fix verification, and before reporting small work that amends an EP or deletes content.
- **`reference/forum-record.md`** - Read when the loop's record is a forum topic: the record's anatomy and status tags, the go verdict, the posts the coordinator makes under it, the merge and flip post, and record keeping.
- **`reference/debate.md`** - Read when a report leaves doubts, a plan shows a flaw, or a finding needs a decision.
