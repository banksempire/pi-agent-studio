# standalone-phase1 — spec (PAEP-0007 implementation)

Goal in one sentence: PAS embeds pi-coding-agent as an exact-pinned dependency and isolates all state into `~/.pi-agent-studio/` (config/states/cache), with a bundled TUI entrance, one-time copy migration, product skills shipped in the package, backend static serving, and a standalone ai_bench compose test vehicle at host 17002 — per PAEP-0007 (pi-agent-studio/paep/paep-0007.md).

Dev branch: `standalone-p1` (pair worktree `.branch/standalone-p1/`, task worktrees under `.branch/standalone-p1/tasks/`). Coordinator owns: branch setup, engine dep install, all commits and merges, workspace-root edits, ai_bench compose + image, fresh-container trials. Children never commit.

## Verified SDK facts (do not re-derive; confirm only if something contradicts)

- `@earendil-works/pi-coding-agent@1.7.0`, ESM, `main: dist/index.js`, exports map: `.` and `./rpc-entry` only.
- Profile envs: `PI_CODING_AGENT_DIR` (auth.json, settings.json, models.json, models-store.json, tools/, prompts/, themes/, bin/, debug log — all derive from it), `PI_CODING_AGENT_SESSION_DIR` (sessions). The SDK **caches nothing at module load for `getAgentDir()`** but settings/session managers resolve at creation; still, the env must be set before the SDK is imported because internals construct paths during module init in some paths — set it first, always.
- `sdk.createAgentSession(options)` accepts `cwd`, **`agentDir`** (auth/models paths derive from it), `resourceLoader` (custom `DefaultResourceLoader` allowed), `sessionManager`, `settingsManager`, `model`, `tools`.
- Skills: `loadSkills({cwd, agentDir, skillPaths, includeDefaults})` — default scopes are `<agentDir>/skills` (user) and `<cwd>/.pi/skills` (project); `skillPaths` adds extra dirs; first-loaded wins collisions with diagnostics. `DefaultResourceLoader` and `agent-session-services` accept resource loader options; extensions contribute `skillPaths` via `resources.discover` → `extendResources`. Find the working invocation for injecting a package skills dir at session creation (loader options or `extendResources`), and assert user > project > product precedence.
- TUI: `<sdkDir>/dist/bundle/cli.js` is the `pi` bin; `--agent-dir <dir>` sets the profile (CLI form of `PI_CODING_AGENT_DIR`).
- PAS's SDK gateway: `src/pi-nest/src/sdk-bridge.mjs` — currently `PI_SDK_DIR` → `PI_REAL_SDK_DIR` → `npm root -g` (execSync), then dynamic import by file URL, typebox via createRequire from the SDK dist. `PI_SDK_DIR` points suites at `scripts/lib/stub-sdk`; `PI_STUDIO_CLIENT_MODULE` swaps the client to `scripts/lib/stub-backend.cjs`. Both seams are load-bearing test infrastructure — keep them first in resolution order.

## The layout (law)

Root: `PI_STUDIO_DIR` env (the single product env var), default `~/.pi-agent-studio/`.

```
<root>/config/            explicit configuration
  settings.json           PAS's own (ports, host, cwd, forum toggle, tuning)
  instances/              instance configs
  agent/                  PI_CODING_AGENT_DIR (SDK profile home: auth.json, settings.json,
                          models.json, models-store.json, tools/, prompts/, themes/, bin/)
<root>/states/            durable state
  sessions/               PI_CODING_AGENT_SESSION_DIR (incl. _subagents/)
  studio.db               journal
  studio-session-states.json
  audit.log
  forum/                  forum board store
<root>/cache/             ephemera (reserved this phase)
```

One module owns the map: `src/pi-nest/src/layout.mjs` (new). Exports: `rootDir()`, `layoutPaths()` (the map above), `ensureLayout()`, `setProfileEnv()` (idempotent, sets `PI_CODING_AGENT_DIR` + `PI_CODING_AGENT_SESSION_DIR` from the root). It must not import the SDK or sdk-bridge. `sdk-bridge.mjs` calls `setProfileEnv()` at the top of its module body **before** its dynamic SDK import — this makes boot ordering correct for every entry point, not just the server. Additionally every `createAgentSession` call site passes `agentDir: layoutPaths().agentDir` explicitly (belt and suspenders).

Instance roots: an instance with a configured state dir (branch worktrees, suite stacks) uses that dir as its PAS root — the CLI/server derive `PI_STUDIO_DIR` from it. Precedence: instance root > ambient `PI_STUDIO_DIR` > home default. The live `main` instance migrates to `~/.pi-agent-studio` at cutover (coordinator, after user satisfaction).

Env policy after this phase: `PI_STUDIO_DIR` (product), test seams (`PI_SDK_DIR`, `PI_REAL_SDK_DIR`, `PI_STUDIO_CLIENT_MODULE`, `STUB_*`) stay internal; tuning knobs stay env until the settings.json migration (phase 2). Path-type vars die: `PI_STUDIO_SESSIONS`, `PI_STUDIO_STATE_DIR`, `PI_STUDIO_CONFIG_DIR`, `PI_STUDIO_FORUM_DIR`/`FORUM_ROOT`, `PI_STUDIO_PEAK_HOURS_PATH`, `PI_STUDIO_MODEL_TIERS_PATH`, `PI_STUDIO_WORKSPACES_PATH`, `PI_STUDIO_STATES_PATH`, `PI_STUDIO_WORKTREES`, `PI_STUDIO_CWD`, `PI_STUDIO_RESUME`/`_MODE` (resume behavior moves to config or dies — check usage). `NEW_CHAT_CWD` default becomes home.

## Tasks

### W1 sdk-bridge (worktree `sdk-bridge`)
Files: `src/pi-nest/src/sdk-bridge.mjs` (dep already in package.json — coordinator installed it).
- Resolution: `PI_SDK_DIR` → `PI_REAL_SDK_DIR` → resolve `@earendil-works/pi-coding-agent` from PAS's own tree (`createRequire(import.meta.url).resolve('@earendil-works/pi-coding-agent')` → dist/index.js → package root). Delete the `npm root -g` execSync entirely.
- typebox: keep the createRequire-from-SDK-dist pattern, now against the resolved dep path.
- Keep every existing export's name and shape (callers unchanged).
- `setProfileEnv()` call at module top (from layout.mjs — land layout.mjs stub here if W2 hasn't merged; coordinate via coordinator).
Acceptance: with no env, `sdkDir` resolves inside the checkout's `node_modules`; with `PI_SDK_DIR=scripts/lib/stub-sdk` the stub wins; no `execSync`/`npm root` remains in the file; `npm run typecheck` clean.

### W2 layout-root (worktree `layout-root`)
Files: new `src/pi-nest/src/layout.mjs`; `sdk-bridge.mjs` (setProfileEnv + path defaults), `src/pi-studio/server/index.mjs`, `src/pi-studio/server/session-states.mjs`, `src/pi-nest/src/forum-store.mjs`, `src/pi-nest/src/models.mjs`, `src/pi-nest/src/registry.mjs`, `src/pi-nest/src/slash.mjs`, `src/pi-nest/src/subagents.mjs`, plus any peak-hours/model-tiers/workspaces path defaults.
- Implement the layout module; derive every PAS-owned path from it (grep the env list above — every read site either dies or derives).
- `createAgentSession` sites: add explicit `agentDir`.
- `NEW_CHAT_CWD` default → home.
Acceptance: with `PI_STUDIO_DIR=/tmp/x`, a stub-stack boot creates `config/agent`, `states/sessions`, `cache` under it and nothing under the real `~/.pi`; probe `node -e` importing sdk-bridge then `sdk.getAgentDir()` === `/tmp/x/config/agent`; `npm run typecheck` clean; `check:states`, `check:registry` green.

### W3 env-sweep (worktree `env-sweep`)
Files: `src/pi-studio/server/index.mjs`, `bin/pi-agent-studio.mjs`, `scripts/lib/suite-stack.cjs`, every check script referencing removed vars (grep `PI_STUDIO_`).
- Remove the path-type env reads; suites redirect via `PI_STUDIO_DIR` (suite-stack sets it to the suite temp root).
- CLI instance wiring: instance-configured state dir → the instance's `PI_STUDIO_DIR` for spawned services; document precedence.
Acceptance: `grep -rn "PI_STUDIO_SESSIONS\|PI_STUDIO_STATE_DIR\|PI_STUDIO_CONFIG_DIR\|PI_STUDIO_FORUM_DIR\|FORUM_ROOT" src/ scripts/ bin/` returns only comments-free hits you can justify (zero expected outside test seams); `check:cli`, `check:registry`, `check:newchat` green.

### W4 settings-reach-in (worktree `settings-reach-in`)
Files: `src/pi-nest/src/sdk-bridge.mjs`, `src/pi-nest/src/models.mjs`.
- Investigate whether the public `SettingsManager` covers `clearExplicitDefault`'s need (deleting `defaultModel`/`defaultProvider` from global settings under the storage's lock). If yes: drop the `dist/core/settings-manager.js` deep import. If no: keep it, resolved from the dep, and make absence **loud** — console.error once at boot plus the existing throw; never a silent null.
Acceptance: decision + rationale in the final report (it feeds the SDK contract list in the manual); `check:modelapi` green; `npm run typecheck` clean.

### W5 tui (worktree `tui`)
Files: `bin/pi-agent-studio.mjs` (+ a testable helper, e.g. `src/pi-nest/src/tui-spawn.mjs`).
- `pi-agent-studio tui [passthrough args…]`: spawn `node <sdkDir>/dist/bundle/cli.js --agent-dir <root>/config/agent <args>` with `PI_CODING_AGENT_SESSION_DIR` in env, stdio inherit, forward exit code.
- Factor `buildTuiArgv(root, args)` as a pure function.
Acceptance: `pi-agent-studio tui --version` (or equivalent fast-exit passthrough) runs and exits 0 against a temp `PI_STUDIO_DIR` without touching real `~/.pi`; argv builder unit-asserted (in `check:isolation` or `check:cli`).

### W6 migrate (worktree `migrate`)
Files: `bin/pi-agent-studio.mjs` (+ helper module), new `scripts/check-migrate.cjs`.
- `pi-agent-studio migrate-from-pi [--source <dir>] [--dry-run] [--yes]`: default source `~/.pi/agent`, target = layout root. Copy-only manifest: profile files (`settings.json`, `models.json`, `models-store.json`, `trust.json`, `auth.json`, `bin/`, `tools/`, `prompts/`, `themes/`) → `config/agent/`; `sessions/` → `states/sessions/`; `studio.db`, `studio-session-states.json` → `states/`; forum store if it lives under the old agent dir → `states/forum/`. Skip existing (report counts); never delete or write the source; dry-run prints the manifest.
- `check:migrate`: fixture old-tree in temp HOME, run with `PI_STUDIO_DIR` temp, assert copies + idempotent second run skips all + source untouched byte-for-byte.
Acceptance: `check:migrate` green; mutation-check note in report (revert the copy logic → suite must fail).

### W7 skills (worktree `skills`)
Files: new `pi-agent-studio/skills/{pdca,debug,pi-studio-services,forum}/` (SKILL.md + roles.json), session-creation sites, `src/pi-nest/src/workflow-engine.mjs`, new drift assertions (in `check:isolation` or a new `check:skills`).
- Genericize the four skills when copying from `/workspace/sf/.pi/skills/`: strip this machine's instance map/absolute paths (`pi-studio-services`), point `forum` at the state-root board location, keep `pdca`/`debug` discipline intact.
- Diagnose why `debug` silently fails to load into live sessions today (run `loadSkills` with diagnostics over the workspace skills dir; report the exact diagnostic; fix the package copy).
- Inject the package skills dir at session creation (loader options or `extendResources` — verify the working seam; `includeDefaults` must stay true so user/project scopes still load).
- `loadRoleRegistry`: scan package skills dir; ordering/existence-check so user > project > product.
- Drift check: while both copies exist, same-named skills must be content-identical or the check flags.
Acceptance: a stub-stack session's loaded skills include the four from the package dir; roles registry contains `pdca-*` and `debug` roles from the package; drift check green; the debug-load diagnosis in the report.

### W8 isolation-suite (worktree `isolation-suite`)
Files: new `scripts/check-isolation.cjs` (+ package.json script `check:isolation`).
- Suite-stack boot with `PI_STUDIO_DIR` in temp; assertions (per-assertion ✓ style): (a) real-home canary — snapshot `~/.pi` state before/after, byte-identical; (b) layout dirs exist; (c) resolution order — stub wins with `PI_SDK_DIR`, dep path without; (d) boot ordering — `sdk.getAgentDir()` returns the profile dir after importing the boot chain; (e) TUI argv builder; (f) deep-import absence is loud (if W4 kept it); (g) product skills visible from the package dir.
Acceptance: `check:isolation` green; every assertion individually revertable (mutation-check notes in report).

### W9 static-serve (worktree `static-serve`)
Files: `src/pi-studio/server/index.mjs`, new `scripts/check-static-serve.cjs`.
- Serve built `dist/` when present: `/` → index.html, hashed assets with correct content types, SPA fallback for unknown non-`/api` routes, `/api/*` untouched. No vite dependency at runtime.
- `check:staticserve`: build once (`vite build`), boot server with temp root, curl assertions only (no playwright).
Acceptance: `check:staticserve` green; `check:sse` still green (API path priority unchanged).

### W10 docs (worktree `docs`)
Files: `pi-agent-studio/AGENTS.md`.
- Update: setup (no global pi required; engine is a pinned dep), env policy (one var + seams), state layout, `tui` + `migrate-from-pi` commands, resolution order, the SDK contract list (`createAgentSession`, `SessionManager`, `SettingsManager`, typebox instance identity, `getAgentDir`, plus W4's decision), the engine upgrade gate (branch → bump → full matrix → merge), checkout-mode law (run-from-source stays first-class), new suites in the list.
- Draft from this spec; the coordinator reconciles against merged code before commit.
Acceptance: manual sections consistent with the spec; no stale claims left (grep for removed env names).

## Wave order (dependency edges)

- Wave 1 (parallel): W1, W2, W9. W2 lands `layout.mjs` early (W1 needs `setProfileEnv` — if W1 finishes first it lands a one-line import guard the coordinator reconciles).
- Wave 2 (after W1+W2 merged): W3, W4, W5, W6, W7.
- Wave 3 (after wave 2 merged): W8, W10.

## Coordinator checklist (post-wave)

1. Review every task diff; commit per task branch; merge sequentially into `standalone-p1`; verify after each merge.
2. Full machine gates on the merged branch: `npm run typecheck`, `biome check .`, the full `check:*` matrix (one suite per command, never chained, never piped).
3. Mutation-check every new regression assertion (revert → red → restore → cmp-verify).
4. Fresh read-only Check agents (`pdca-checker`, high tier): shortcut + hotfix sweeps on the merged diff.
5. ai_bench deliverables: `dockerfiles/pas` image (node base, npm ci + build from the sf source context, server serving dist), compose `pas` service (host 17002 → container 17000, `ai_bench-pas_data` volume, ro-mount of `ai_bench-pi_data` for migration, env keys, workspace mount), `pi` service port narrowing (17000-17001, 17010-17019) + its new `~/.pi-agent-studio` volume. File edits only — **the owner applies compose changes; agents never touch the pi service lifecycle.**
6. Fresh-container trial: build the image from the merged source, run a disposable container, `migrate-from-pi` against a ro-mount of the pi volume, health check, session list, canary `~/.pi` untouched, then destroy the trial container.
7. Workspace-root edits: `pi-studio-services` skill state-location update; after green, remove the four promoted skills from `/workspace/sf/.pi/skills` (drift check guards).
8. Stop and report. Merge to review/main is user-initiated; `ep:accepted` flips with that merge.
