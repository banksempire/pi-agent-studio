---
name: development-pipeline
description: "One development pipeline with three ways in: small work the consultant does directly, a feature through the PDCA loop, an unknown-cause bug through the debug loop. The consultant interviews, records and hands off; the coordinator companion runs the loop from env add to the exit report. Use for big or high-blast-radius work, when the user asks for PDCA or debug, and for bugs whose root cause is unknown; skip for small work with a known cause (fix directly - the regression-test + mutation-check rule still applies)."
---

# Development pipeline

One pipeline for everything too big for ad-hoc delegation. The consultant - the main agent, whose part lives in the `consultant` role - understands what the owner needs and hands the work off; the coordinator companion runs the loop and returns an exit report. Every loop ends at stop and report; merging stays the owner's order.

## Reference index (when to read)

Load only the reference file needed for your current phase:

- **`reference/pdca-loop.md`** - Read when the coordinator is running a feature or direction change from `env add` through Plan, Do, Check, Act, and the PDCA exit report.
- **`reference/debug-loop.md`** - Read when the coordinator is running an unknown-cause bug from `env add` through Observe, Hypothesis, Test, Fix, Verify, and the debug exit report.
- **`reference/verification.md`** - Read before running a mutation check on a small direct bug fix, and before dispatching a fresh `reviewer` for a fix verification.
