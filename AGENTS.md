# pi-agent-studio — product manual

Task-specific manual. The workspace contract (ground rules, workflow, ports) lives in [`../AGENTS.md`](../AGENTS.md) and always applies. When this manual disagrees with the code, the code wins. Direction changes for this repo go through PAEPs — `paep/` proposal files, process in [`../wep/wep-0001.md`](../wep/wep-0001.md), debate on the forum.

## Setup

- Run the stack via the CLI, never by hand: `npm run pi-agent-studio -- …` from this repo, or `node pi-agent-studio/bin/pi-agent-studio.mjs …` from the pair root. Service-lifecycle commands and rules: the `pi-studio-services` skill.
- **Engine: no global pi.** The engine is the exact-pinned dependency `@earendil-works/pi-coding-agent@1.7.0`, resolved from this checkout's `node_modules` — no global pi install is required or used; the test seams (`PI_SDK_DIR`, `PI_REAL_SDK_DIR`) are load-bearing and stay first in resolution order (Testing below; the contract: PAEP-0007 §I).
- **State layout.** The volatile layers live at the XDG base directories (the law: PAEP-0010); one module owns the map — `src/pi-nest/src/layout.mjs` — and every PAS-owned path derives from it. The homes' contents: the `pi-studio-services` skill.
- **Code root.** A configured root, git-owned from outside (`PI_STUDIO_APP_DIR` env > `settings.json` `appDir` > `~/.pi-agent-studio/app`), holding the product pair; the cockpit/deploy flavors and the run-from-source law: PAEP-0009/PAEP-0010 + PAEP-0007 §III; the runbook: the `pi-studio-services` skill.
- **Serve modes.** `PI_STUDIO_SERVE` env > `settings.json` `serve` > default `source`; `dist` = backend-only — the mode contract: the `pi-studio-services` skill. The server-side settings read (appDir) warns once on stderr and falls back to the default.
- Suite isolation is the four `XDG_*_HOME` vars + `PI_STUDIO_APP_DIR` on temp roots (`scripts/lib/suite-stack.cjs` is the one seam); the SDK profile is isolated from any machine pi (pinned by `check:isolation`).
- Frontend: `src/pi-studio/` (Vue). The whole UI is declarative JSON — `layout/app.layout.json` + `layout/panelData.ts` (viewmodels, action handlers, dialogs); new product UI goes through layout JSON + providers, not new components. Product-specific UI never touches `StudioFramework`; framework gaps are fixed there (manual: [`../StudioFramework/AGENTS.md`](../StudioFramework/AGENTS.md) — keep its demo + suites green, verify both consumers).
- **Tab resource protocol** — downstream must obey (the protocol: StudioFramework manual; the law: SFEP-0003; pinned by `check:tabresources`).
- **Tab id ≠ session identity**: chat tab ids (`chat-tab-…`) are opaque workspace handles; the session a tab shows is `def.props.sessionId`. Never decode session ids out of tab ids; find tabs by props (`chatTabIdOf`). Realized drafts are canonical sessions and their tabs survive reloads (the adoption protocol: PAEP-0001; pinned by `check:newchat`).
- Vite proxies `/api` (incl. SSE) to the backend — fixed ports: 17000 → 7494.

## pi-agent-studio CLI notes

- **Single stack (law: PAEP-0009).** One container, one deployment: the CLI targets the local deployment implicitly — no `-i`, no instance registry; the `init`/`instance`/`worktree` command families are gone (creating environments is the `env` tool's job, PAEP-0008).
- Ports are fixed: web from `settings.json` `webPort` (default 17000), backend loopback fixed (default 7494); the host differentiates deployments through port mapping and container naming.
- `daemon` — the container entrypoint (compose `command:` runs it): brings the stack up with `up` semantics, then supervises liveness only (retry budget and gave-up semantics: the `pi-studio-services` skill; the law: PAEP-0009 §2/§5). SIGTERM/SIGINT → graceful `down`, exit 0; the daemon owns no product state and respects the state lock.
- Config precedence: CLI args > `PI_STUDIO_*` env > `settings.json` (the config home) > defaults; service wiring is argv-only — nothing is injected into the service environ.
- **Env-key law (PAEP-0007 §III.7).** PAS never reads model API keys from environment values — credentials live in `auth.json` only; ambient channels (AWS_PROFILE / ADC) are keyed through the store. The boot scrub and drift check are pinned by `check:isolation`.
- New chats cwd: `NEW_CHAT_CWD` defaults to home; the deployment pins the working cwd via `settings.json` `cwd`, passed to the backend as `--cwd`.
- `tui [args…]` — the bundled TUI entrance: the emergency fallback when the web stack is down, against the same profile the web UI uses, no global pi (spawn details: `src/pi-nest/src/tui-spawn.mjs`; everything after `tui` passes through to the pi CLI unchanged).
- `up`/`restart web` accept `--allow-host <name>` (repeatable or comma-separated), merged into vite `allowedHosts` through a generated wrapper config in the state home. The machine-specific allowed-hosts policy (`--allow-host mbp`): workspace guide + the `sf-services` skill.
- Sub-command groups: `jobs`, `subagents`, `peak-hours`, `guard`, `clean`, `doctor`, `open`, plus `daemon`, `migrate-from-pi`, `migrate-layout` — see `pi-agent-studio help`; exit codes, the service config surface, and doctor checks: the `pi-studio-services` skill.
- `restart backend` keeps the covenant in full (exit-5 no-change guard, live-agent drain with queue spill + journal restore, detached finisher): the `pi-studio-services` skill; the complete contract: PAEP-0009.

## Product skills

- The package ships four generic skills in `skills/`: `pdca`, `debug`, `pi-studio-services` (PAS-only), `forum` (pointed at the XDG data home's `forum/` board). They are kept free of machine-specific and workspace-only references (`quant-studio`, cockpit ports/hosts, removed CLI worktree commands); their placement rule: the workspace guide. `pdca` and `debug` stay two-fold with the `workflow` tool: the skills map each stage to its role name without mentioning `mode`, `tier`, or `thinking` or duplicating tool docs, while full `workflow` usage (including the role-only default for model/tier selection and explicit-user-only overrides) lives in the `workflow` tool's description and guidelines (`src/pi-nest/src/subagents.mjs`). `debug`'s frontmatter description stays quoted (why: board topic #72).
- Injection: `src/pi-nest/src/skills-injection.mjs` (`productSkillsDir`/`sessionSkillPaths` → `buildSessionResourceOptions`/`buildSessionResourceLoader`, used at every session-creation site). It builds a `DefaultResourceLoader` with `additionalSkillPaths: <package>/skills` and calls `reload()`; loader defaults stay on so user/project scopes still load. The product dir is scanned last everywhere (session skills and the workflow role registry), and first-load-wins does the shadowing: user > project > product.
- Guard (`check:skills`): verifies all four product skills have valid YAML-safe frontmatter, valid `roles.json` where declared (`pdca`, `debug`), no machine/workspace leaks, and no duplicate copies under an ancestor `.pi/skills/` directory shadowing the product skills.

## Testing

Suites: `npm run check:<name>` — full list in `package.json`; the script name names its scenario and every run prints per-assertion ✓ lines describing what is checked (code files carry no comment headers, so read the script's assertions for its exact contract). Browser suites run minutes — one suite per command (workspace check-suite safety rules apply). `typecheck` is `vue-tsc` (plain `tsc` does NOT check `.vue`); `build` is the prod build.

- New suites boot a private stub stack via `scripts/lib/suite-stack.cjs` (`spawnStackProc`/`installStackCleanup`/`sweepStaleStackProcesses`/`assertMemoryHeadroom`). Roughly half the older suites predate it and roll their own cleanup — don't copy their pattern.
- Suite logs land under `/tmp` (`*-backend.log` / `*-vite.log`) — grep the script for `BACKEND_LOG` for the exact path; read them when a suite fails mysteriously.
- Model seams (grep the check script you're running to see which it uses): `PI_STUDIO_CLIENT_MODULE` swaps the agent client for the stub (`scripts/lib/stub-backend.cjs`; controlled by `STUB_CONTROL_FILE`, prompts/aborts logged to `STUB_PROMPT_LOG`/`STUB_ABORT_LOG` — extend there when a suite must assert backend delivery). `PI_SDK_DIR` points at the stub SDK (`scripts/lib/stub-sdk`): real registry + real journal, prompts hang until `STUB_STATE_DIR/release` appears. `PI_REAL_SDK_DIR` overrides the real-SDK seam (default: the pinned dep in `node_modules`); both SDK seams are internal test infrastructure — see Setup.
- Standalone suites: `check:isolation` (real-home canary — `~/.pi` byte-identical across a suite-stack boot; layout dirs; SDK resolution order — stub wins with `PI_SDK_DIR`, dep path without; boot-order probe — `getAgentDir()` returns the profile dir after the boot chain; TUI argv builder; deep-import absence is loud; product skills visible from the package dir), `check:migrate` (fixture old tree + temp XDG-home roots: copies land, second run skips everything, source untouched byte-for-byte, dry-run/consent honored), `check:skills` (product skills guard — frontmatter, roles.json validity, machine/workspace leak check, and no duplicate shadowing in ancestor `.pi/skills/`), `check:staticserve` (build once, then curl-only: backend serves `dist/` — index, hashed assets with content types, SPA fallback for non-`/api` routes, `/api/*` untouched; serving is on by default once `dist/index.html` exists, `PI_STUDIO_SERVE_DIST=0` disables, `=1` forces; plus the CLI's dist serve mode — backend-only deployment bound to the web port, single pidfile, `status/restart/down web` refuse naming the mode — with a source-mode control).

## Product behaviors (the suites are the spec — read the `check:*` sources for exact semantics)

- Composer action button is four-state (Send / Queue / Stop / Retry); typing never interrupts a running session — Stop is the only UI interrupt path (PAEP-0001 §II.4/4a).
- Action-group flash semantics: a group's border flashes exactly once when the group truly completes — green, or red when any bubble failed; never mid-run (pinned by `check:flash`).
- The message queue is gateway-side and durable (PAEP-0001 §II.5): FIFO flushed on session-idle, edit-hold gate, drag reorder, queued compact and model changes, error pause cleared by retry.
- New Chat shows the effective default model/thinking in the Session panel's Model section; Change Model on a never-sent chat stores a client-side choice applied to the pending session between `/api/new-chat` and the first prompt (`check:modelapi`).
- Sub-agents: read-only child sessions by default; `mode: "write"` children get edit/write/bash (conduct law: PAEP-0002/0003). `workflow` is the delegation tool — full usage lives in the tool's description and guidelines (`src/pi-nest/src/subagents.mjs`). Children have `forum-read` only; findings ride `report.txt` and coordinators curate the board (PAEP-0003/0004); failure isolation and timeout cleanup are law (PAEP-0002). Child artifacts land under `<SESSIONS_ROOT>/_subagents/` (hidden from the chat list, cleanable via `pi-agent-studio subagents ls|gc`). Tool names carried by children must be listed in `CHILD_TOOLS`/`CHILD_TOOLS_WRITE` — the SDK allowlist silently drops unlisted custom tools.
- Task worktrees for write children (the product pair): plain git worktrees branched off the parent dev branch under `.branch/<parent>/tasks/<task>/`, flat ref name `<parent>-task-<task>` (git forbids nesting a branch under an existing leaf name); `node_modules` is copied from the parent pair worktree and StudioFramework is sibling-symlinked — without both, vite/tsc fail in the child. The coordinator creates and merges them (the CLI ships no scaffolding).
- Per-tool usage telemetry is journaled and the forum skill's `stats`/`digest` join it read-only (pinned by `check:toolusage`).
- Forum: the web Forum app reads and triages the board over `/api/forum/*` (the v2 contract: PAEP-0004; store + HTTP design: `docs/forum.md`; pinned by `check:forum`/`check:forumui`).
- No TUI lock (PAEP-0001 §I.2): the web UI can prompt any session, including one live in the bundled TUI.

## SDK contract (the engine-upgrade gate)

The SDK surface the code actually leans on — check every item when the pinned engine moves. Exact pins only (`@earendil-works/pi-coding-agent@1.7.0`, no ranges); the pin moves on a dev branch with the full `check:*` matrix green; never auto-adopt.

- `sdk.createAgentSession(options)` accepts `cwd`, `agentDir` (auth/models paths derive from it), `resourceLoader` (a custom `DefaultResourceLoader` is allowed), `sessionManager`, `model`, `tools` — PAS always passes `agentDir` explicitly.
- `SessionManager` — `new SessionManager(cwd, dir, agentId, …)` / `SessionManager.open(agentId)` / `.getCwd()`.
- `SettingsManager` is public (`SettingsManager.create(cwd, agentDir)`) but cannot delete settings keys — deleting `defaultModel`/`defaultProvider` under the storage lock needs the one deliberate internal-path dependency: `dist/core/settings-manager.js` (`FileSettingsStorage.withLock`). Absence is loud — a one-time boot `console.error` in sdk-bridge plus the call-site throw (`Settings unavailable`) — never a silent null (the law: PAEP-0007 §I.3).
- typebox instance identity: resolved via `createRequire` from the SDK's own `dist/index.js`, so PAS and the engine share one instance.
- `getAgentDir()` — the SDK caches nothing at module load for it, but the profile envs must be set before the SDK import (internals construct paths during module init in some paths); `setProfileEnv()` at the top of sdk-bridge's module body guarantees it for every entry point.
- `DefaultResourceLoader` with `additionalSkillPaths` + `reload()` — the skills-injection seam (see Product skills).

## Dev environments (WEP-0002 / PAEP-0008)

- `env` (main sessions only, docker-gated): create/list/remove a dev environment — git branch + pair worktrees under `.branch/<name>/` (node_modules copied) + sandbox container `sf-dev-<name>` (memory cap, `STUDIO_BOX=devbox`). `add` publishes one review port per app in the box (PAEP-0011; the ranges: the `sf-services` skill) — per app the lowest port of its range the engine accepts (`-p p:p`, same number inside and outside); `publish: false` and StudioFramework-only boxes publish nothing, and both the add result and `env ls` (`ports` per env) list what was published. The `/workspace` mount source resolves as `WORKSPACE_HOST_DIR`, else the running `pas` container's own `/workspace` mount, else `add` fails loud — never a container path. The reviewed service starts on request inside the box; suites publish nothing. `rm` destroys container + worktrees + branch ref. The coordinator owns environments as it owns merges; children never see this tool.
- `sandbox` (mains + children, docker-gated): run a command in the cwd-resolved dev box (`.branch/<b>/…` → `sf-dev-<b>`), box-marked output, loud missing-container errors, never a cockpit fallback. Suites/builds/servers go through it; git/probes stay in bash. `check:envtools` pins the loop (live E2E: add → exec → rm).
- Suite stacks print a cockpit-box banner when `STUDIO_BOX=cockpit` — bare-cockpit runs are loud. The dev image is the pas Dockerfile `dev` stage (base + playwright).

## Operational notes

- `doctor` is pid-scoped to this deployment: tracked pids, stale-pidfile cleanup (`--fix`), health probes — the cross-instance sweeps and the process-attribution forensics are removed. Every CLI-initiated terminate is audited in the state home's `audit.log` (ts, reason, service, pid, caller) — check it first when a process died unexpectedly.
- OOM: the backend runs with `--heapsnapshot-near-heap-limit=2` (snapshots land in the start CWD; `pi-agent-studio clean --snapshots` deletes them after analysis). The container memory limit is the compose flavor's `mem_limit` — 8g in both shipped flavors (`dockerfiles/pas/`).

## Repo-specific Biome overrides

Scoped exceptions live in `biome.json` (the file is the list); the rationale: board topic #210. Shared workspace rules and their rationale: board topic #207. All other biome conventions: the workspace guide.
