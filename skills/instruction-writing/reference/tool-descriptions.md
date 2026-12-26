# Tool descriptions

A tool is read by the model on every request, in three fields with one job each. pi's own tools are the reference: `read` describes itself in 300 bytes.

- **`description`** — the JSON schema the model reads to pick the tool and shape the call. One job per tool: what it does, the non-obvious facts that change the call (defaults, required combinations, what a failure means for the next step), how to page or continue. Behavior lives in code and the error teaches at the point of failure — a validation error names the fix, so the description does not.
- **`promptSnippet`** — the one-liner in the base prompt's tool list: `<name>: <what it does>`, under ~100 bytes.
- **`promptGuidelines`** — base-prompt rules: when to reach for the tool and how to use it well; one short line each; never a sentence the description already carries.

## What stays out

Procedure (step lists, settings schemas, resolution algorithms), policy (who may call, when to create or clean up), design and engine internals (pools, caps, scheduling, signal handling) and audience rules (children, companions) never enter a description — each has its home (`their-maintenance.md`): the owning skill or reference, the manual or the role, the EP, the code. A description may point there in one clause (eg. "Settings and procedure: `references/agents/env-tool.md`").

- A sentence passes the deletion test (the repository's `<series>-0000.md`): remove it — if the call the model would make does not change, it does not belong.
- A fact the model needs only after a failure is the error's, not the description's.
- Past ~800 bytes the surplus is procedure in disguise — find its home.

## Adding or rewording a tool

Read this reference first (the repository manual's trigger). Write the three fields, then run the suites that exercise the tool — a suite asserts the behavior, never the wording (`development-pipeline`: `reference/verification.md`).
