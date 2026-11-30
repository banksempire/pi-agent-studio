# Workflow role contracts — spec

Goal: skills ship `roles.json` role contracts; a workflow node passes a short `role` name and the engine resolves it to a canned child system-prompt contract plus a default model tier, so the calling agent never copy-pastes rubric text.

## Grounding facts (verified against this worktree)

- `src/pi-nest/src/workflow-engine.mjs`: `validateSpec(spec)` is pure, single caller `runWorkflow` (subagents.mjs:545); `raw.role` is normalized unvalidated (workflow-engine.mjs:207) and never used for resolution. `resolveTier(specTier, nodeTier, tiersGet)` (workflow-engine.mjs:218) is the closure-injection precedent. `TIERS = ['high','mid','low']` at :5.
- `src/pi-nest/src/subagents.mjs`: `childSession` (:331-356) builds `appendSystemPromptOverride: (base) => [...base, [modeContract, run.role].filter(Boolean).join(' ')]`; runNode resolution block (:692-721) — node.model > (node.tier|norm.tier via resolveTier) > norm.model; run object (:723-742) records `role`, `tier: tiered.tier`; `workflowTool` definition (:1098-1150) — description lines, promptSnippet, promptGuidelines, parameters spec string; result.json writer (:499-535) records role/tier whole; status rows (:1181-1213, :1245-1261) slice prompt to 120 but pass role through whole.
- Parent session + cwd: `runWorkflow` gets `parent` at :544; cwd via `parent?.sessionManager?.getCwd() ?? process.cwd()` (resolveRunCwd :318-321).
- pi skill discovery: `.pi/skills` is strictly `cwd/.pi/skills` (no walk-up, trust-gated); `.agents/skills` walks ancestors stopping at git root; agent dir is `sdk.getAgentDir()` (`/home/linuxbrew/.pi/agent`, no skills dir here). `/workspace/sf/.pi/skills` is the only live skills dir and is visible only to sessions whose cwd is `/workspace/sf` — branch-instance sessions (cwd under `.branch/`) see none, so the registry discovery must walk up from the parent cwd.
- Tests: `scripts/check-subagents.cjs` is the hermetic workflow suite — imports pi-nest modules directly, stub SDK via `PI_SDK_DIR`, `mkdtemp` sessions root, fabricated parent session object with `sessionManager.getCwd`, child observation via `STUB_STATE_DIR/subagent-sessions.jsonl` (logs child session params incl. contract), `subagent-prompts.jsonl`, and `result.json` assertions. No services needed.

## Design (settled with the user — do not redesign)

1. **Registry file**: `<skillDir>/roles.json` next to `SKILL.md`, shape `{"roles": {"<key>": {"tier": "high|mid|low", "contract": "non-empty string"}}}`. Registered name = `<skillDirBasename>-<key>` (namespaced, collision-free by construction). `tier` and `contract` required per entry; malformed files/entries are skipped with a `console.error` warning, never throw. Registry is re-loaded on every `runWorkflow` call (no cache).
2. **Discovery** (`loadRoleRegistry({ cwd, agentDir })`): scan `<agentDir>/skills/*/roles.json`, then walk up from `cwd` to the filesystem root collecting `.pi/skills/*/roles.json` and `.agents/skills/*/roles.json` at each level (nearest first). Superset of pi's skill discovery on purpose — branch-instance sessions must resolve workspace roles. Duplicate registered names: first in scan order wins, warn.
3. **Strict roles**: `node.role` must be a string. `'custom'` is a reserved no-op: recorded in metadata, no contract, satisfies nothing. A registered name resolves to its contract + default tier. Any other string is a validation error that lists the registered names. No free-form labels remain.
4. **Tier precedence**: node model+thinking > node tier > role tier > spec model/tier. Role contributes tier only, never a model. `node.thinking` overrides the thinking a role tier resolves to, as it does for plain tiers. A node resolves if it has a model (node or spec), a tier (node or spec), or a registered role — otherwise the existing no-fallback error fires (update its text to mention role).
5. **Injection**: the resolved contract is appended to the child system prompt after the mode contract (`[modeContract, roleContract].filter(Boolean).join(' ')`). `run.role` stays the short name everywhere (result.json, status rows) — never the contract text. Effective tier lands in the existing `tier` fields.
6. **Tool description stays methodology-agnostic**: update the description lines, the "every node must resolve" phrasing (model, tier, or role), the promptGuidelines validation line, and the parameters spec string (`role?` documented as registered name or `"custom"`). Never name pdca roles in code.

## Tasks

### T1 — engine + manager (write child, one worktree)

Files: `src/pi-nest/src/workflow-engine.mjs`, `src/pi-nest/src/subagents.mjs`, `pi-agent-studio/AGENTS.md` (manual paragraph), `scripts/check-subagents.cjs` (tests, same task — the suite is the spec).

- `loadRoleRegistry({ cwd, agentDir })` exported from workflow-engine.mjs, pure, sync fs. Acceptance: unit-called from tests with `mkdtemp` dirs; discovers agentDir skills dir, cwd `.pi/skills`, ancestor `.pi/skills` and `.agents/skills` (walk-up); missing roles.json ignored; malformed JSON or entries skipped with warning; names namespaced `skill-key`.
- `validateSpec(spec, registry)` — registry optional (default empty). Acceptance: non-string role errors; unknown role errors listing registered names; `'custom'` passes validation, contributes no tier, does NOT satisfy the model requirement alone; registered role satisfies it via tier; normalized node carries `role` and `roleContract`; node tier beats role tier beats spec tier in the normalized resolution chain; role+model allowed (model wins, contract still applies).
- `runWorkflow` loads the registry right after the parent-session check (cwd = `parent?.sessionManager?.getCwd() ?? process.cwd()`, agentDir = `sdk.getAgentDir()`), passes it to `validateSpec`, threads contracts into runs. Manager gets an optional construction option to inject the loader (mirror the `resolveTierConfig` closure precedent) so tests can fixture discovery; default = the real loader.
- `childSession`: `[modeContract, run.roleContract].filter(Boolean).join(' ')` — run.role no longer appended raw.
- runNode resolution chain per precedence above; `tiered.tier` (effective tier) persisted as today.
- Tool description/guidelines/spec-string updates per design point 6.
- Update `pi-agent-studio/AGENTS.md` workflow paragraph: role semantics (strict, namespaced, `custom`, tier precedence, contract injection, short name in metadata).
- Tests in `check-subagents.cjs`: extend the existing suite (its helpers: `appendChildRule`, `readChildResults`, child-session observation via `subagent-sessions.jsonl`, fabricated parent with `getCwd`). Cover: registry loader unit tests (temp skill dirs incl. ancestor walk-up + malformed entry); validateSpec strict/unknown/custom/precedence; runWorkflow integration — contract text observed in child session params, effective tier in result.json, role short name in result.json + `list()` rows, unknown role fails the spec before any child spawns. First grep the suite for existing `role` usages in specs and update them (they would now fail strict validation).

### T2 — skill files (coordinator-owned, done before Do)

`/workspace/sf/.pi/skills/pdca/roles.json` (checker tier high, coder tier mid, explorer tier mid) + SKILL.md sections switched to role names, sweep rubrics moved to the role contract with pointers, Tool facts updated.

### T3 — verification (write child, after T1)

Run, each as a separate command, unpiped: `npm run typecheck`, `npm run lint`, `npm run check:subagents`, `npm run check:model-tiers`. All green.

## Acceptance criteria (Check's rubric)

1. A node with only `role: <registered>` resolves and runs; the child's system prompt contains the mode contract AND the role contract; result.json records the short role name and the role's effective tier.
2. `role: 'custom'` runs with no contract; a node with `custom` and no model/tier/spec default fails validation.
3. Unknown role fails validation listing registered names; no child spawns.
4. Precedence holds: node model+thinking > node tier > role tier > spec model/tier; `node.thinking` overrides role-tier thinking.
5. Status/listing rows show the short role name, never contract text.
6. Tool description + manual + SKILL.md + roles.json agree with the code (same semantics, same names, no pdca-specific strings in code).
7. Suites green: typecheck, lint (biome), check:subagents, check:model-tiers.

## Constraints

- No comments in code files (workspace rule); biome clean; 110-col, single quotes, trailing commas.
- Write child never commits — the coordinator owns VCS.
- One suite per command, never piped through head/tail.
- Worktree: `/workspace/sf/.branch/workflow-role-contracts/pi-agent-studio` — work only inside it.
- Registry discovery failure must be loud at validation (unknown role), silent only for absent/malformed registry files (warn to stderr).
