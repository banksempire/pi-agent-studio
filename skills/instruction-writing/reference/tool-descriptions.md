# Tool descriptions

A tool is read by the model on every request, in three fields with one job each, plus the parameter schema. pi's own tools are the reference: `read` describes itself in 300 bytes.

- **`description`** — the JSON schema the model reads to pick the tool and shape the call. One job per tool: what it does, the non-obvious facts that change the call (defaults, required combinations, what a failure means for the next step), how to page or continue. Behavior lives in code and the error teaches at the point of failure — a validation error names the fix, so the description does not. Hard cap: 800 bytes.
- **`parameters`** — every parameter carries a description; the serialized schema stays under 1,200 bytes per tool — it rides every request like the description (the caps: `the-rule.md`).
- **`promptSnippet`** — the one-liner in the base prompt's tool list, under ~120 bytes, imperative and without the tool's name (the list already prefixes it): `Read file contents`.
- **`promptGuidelines`** — base-prompt rules: when to reach for the tool and how to use it well; one short line each; never a sentence the description already carries.

## What stays out

Procedure (step lists, settings schemas, resolution algorithms), policy (who may call, when to create or clean up), design and engine internals (pools, caps, scheduling, signal handling) and audience rules (children, companions) never enter a description — each has its home (`their-maintenance.md`): the owning skill or reference, the manual or the role, the EP, the code. A description may point there in one clause (eg. "Settings and procedure: `references/agents/env-tool.md`").

- A sentence passes the deletion test (the repository's `<series>-0000.md`): remove it — if the call the model would make does not change, it does not belong.
- A fact the model needs only after a failure is the error's, not the description's.
- Past the 800-byte cap the surplus is procedure in disguise — find its home; the guard fails it.

## Adding or rewording a tool

Read this reference first (the repository manual's trigger). Write the fields, then run the guard over the definitions — `guard/check-tool-descriptions.mjs`: description and snippet under their caps, the parameters schema under its budget, a description on every parameter, no sentence repeated between description and guidelines, no name prefix on the snippet — and the suites that exercise the tool. A suite asserts the behavior, never the wording (`development-pipeline`: `reference/verification.md`).

Never judge what the model receives by reading your own prompt: an agent's recollection of its context is not evidence. Measure — construct a session through the SDK and read its rendered system prompt, or ask the model to echo the schema it sees — before concluding that a field does not arrive as written.
