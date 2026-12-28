# The CLI

## State layout, code root, serve modes, Vite proxies

- **State layout.** The volatile layers live at the XDG base directories (the law: PAEP-0010); one module owns the map — `src/pi-nest/src/layout.mjs` — and every PAS-owned path derives from it. The homes' contents: the `pi-studio-services` skill.
- **Code root.** A configured root, git-owned from outside (`PI_STUDIO_APP_DIR` env > `settings.json` `appDir` > `~/.pi-agent-studio/app`), holding the product pair; the cockpit/deploy flavors and the run-from-source law: PAEP-0009/PAEP-0010 + PAEP-0007 §III; the runbook: the `pi-studio-services` skill.
- **Serve modes.** `PI_STUDIO_SERVE` env > `settings.json` `serve` > default `source`; `dist` = backend-only — the mode contract: the `pi-studio-services` skill. The server-side settings read (appDir) warns once on stderr and falls back to the default.
- Vite proxies `/api` (incl. SSE) to the backend — fixed ports: 17000 → 7494.

## pi-agent-studio CLI notes

- **Single stack (law: PAEP-0009).** One container, one deployment: the CLI targets the local deployment implicitly — no `-i`, no instance registry; the `init`/`instance`/`worktree` command families are gone (creating environments is `development-pipeline`'s env-management procedure (`env.mjs`), PAEP draft-env-management).
- Ports are fixed: web from `settings.json` `webPort` (default 17000), backend loopback fixed (default 7494); the host differentiates deployments through port mapping and container naming.
- `daemon` — the container entrypoint (compose `command:` runs it): brings the stack up with `up` semantics, then supervises liveness only (retry budget and gave-up semantics: the `pi-studio-services` skill; the law: PAEP-0009 §2/§5). SIGTERM/SIGINT → graceful `down`, exit 0; the daemon owns no product state and respects the state lock.
- Config precedence: CLI args > `PI_STUDIO_*` env > `settings.json` (the config home) > defaults; service wiring is argv-only — nothing is injected into the service environ.
- **Env-key law (PAEP-0007 §III.7).** PAS never reads model API keys from environment values — credentials live in `auth.json` only; ambient channels (AWS_PROFILE / ADC) are keyed through the store. The boot scrub and drift check are pinned by `check:isolation`.
- New chats cwd: `NEW_CHAT_CWD` defaults to home; the deployment pins the working cwd via `settings.json` `cwd`, passed to the backend as `--cwd`.
- `tui [args…]` — the bundled TUI entrance: the emergency fallback when the web stack is down, against the same profile the web UI uses, no global pi (spawn details: `src/pi-nest/src/tui-spawn.mjs`; everything after `tui` passes through to the pi CLI unchanged).
- `up`/`restart web` accept `--allow-host <name>` (repeatable or comma-separated), merged into vite `allowedHosts` through a generated wrapper config in the state home. The machine-specific allowed-hosts policy (`--allow-host mbp`): workspace guide + the `sf-services` skill.
- Sub-command groups: `jobs`, `subagents`, `peak-hours`, `guard`, `clean`, `doctor`, `open`, plus `daemon`, `migrate-from-pi`, `migrate-layout` — see `pi-agent-studio help`; exit codes, the service config surface, and doctor checks: the `pi-studio-services` skill.
- `restart backend` keeps the covenant in full (exit-5 no-change guard, live-agent drain with queue spill + journal restore, detached finisher): the `pi-studio-services` skill; the complete contract: PAEP-0009.

## Operational notes

- `doctor` is pid-scoped to this deployment: tracked pids, stale-pidfile cleanup (`--fix`), health probes — the cross-instance sweeps and the process-attribution forensics are removed. Every CLI-initiated terminate is audited in the state home's `audit.log` (ts, reason, service, pid, caller) — check it first when a process died unexpectedly.
- OOM: the backend runs with `--heapsnapshot-near-heap-limit=2` (snapshots land in the start CWD; `pi-agent-studio clean --snapshots` deletes them after analysis). The container memory limit is the compose flavor's `mem_limit` — 8g in both shipped flavors (`dockerfiles/pas/`).
