---
name: pi-studio-services
description: "Runbook for pi-agent-studio service lifecycle — start, stop, restart, kill, strays, ports, deployment daemon, maintenance windows. Use when running pi-agent-studio CLI (`pi-agent-studio.mjs`) lifecycle commands, touching backend or web processes, or planning any downtime."
---

# pi-studio services

Run via the CLI: `node pi-agent-studio/bin/pi-agent-studio.mjs <cmd>` from the pair root checkout (or `npm run pi-agent-studio -- …` from the repo). One container, one deployment — there is no `-i`, no instance registry: commands target the local deployment implicitly (PAEP-0009).

## Deployment and state

- **One deployment per container.** Ports are fixed: web from `settings.json` `webPort` (the deployment's browser-facing port), backend on its fixed loopback port (`settings.json` `backendPort`) — no picking, no ranges; the host differentiates deployments through port mapping and container naming. Read live ports from `status` (`--json`); never hardcode or guess them.
- **Volatile state lives at the XDG homes, never in the source tree.**
  - **config** `$XDG_CONFIG_HOME/pi-agent-studio` (default `~/.config/pi-agent-studio`): `settings.json` (the deployment config — ports, host, cwd, serve mode) and `agent/` = the SDK profile home (`auth.json`, `settings.json`, `models.json`, `models-store.json`, `trust.json`, `tools/`, `prompts/`, `themes/`, `bin/`).
  - **data** `$XDG_DATA_HOME/pi-agent-studio` (default `~/.local/share/pi-agent-studio`): `sessions/` (incl. `_subagents/`), the `studio.db` journal, `studio-session-states.json`, spill, the forum store — the work product, backup-worthy.
  - **state** `$XDG_STATE_HOME/pi-agent-studio` (default `~/.local/state/pi-agent-studio`): service logs, `audit.log`, pidfiles, `daemon-status.json` — regenerable bookkeeping.
  - **cache** `$XDG_CACHE_HOME/pi-agent-studio` (default `~/.cache/pi-agent-studio`): ephemera.
- **The code base is a configured root**: `PI_STUDIO_APP_DIR` env > settings `appDir` > `~/.pi-agent-studio/app`, holding the product pair (`pi-agent-studio` + `StudioFramework`; web runs vite from source through the `@sf` alias). Restarts run the code as it lies on disk — the CLI never fetches or rebuilds.
- **`settings.json` is the deployment config**: a malformed file is refused loudly (exit 2, stderr names the file and the parse error) — never silently ignored.
- **Serve modes** — `PI_STUDIO_SERVE` env > settings `serve` > `source`: `source` = backend loopback + vite on the web port; `dist` = **backend-only** (the backend binds `0.0.0.0` on the web port and serves the built `dist/`; no vite exists — `up/down/restart/kill/status/logs web` name the mode and exit 2).
- Every CLI-initiated terminate is audited in the state home's `audit.log` (ts, reason, service, pid, caller) — check it first when a process died unexpectedly.
- Only the web port is exposed beyond loopback; everything else binds loopback.
- Dev branches run in sandbox containers (one deployment each) — never point test traffic or suites at a live deployment; suites boot their own isolated stacks.

## Golden rules

- **A stop→start maintenance window is ONE command.** Chain it: `pi-agent-studio down backend --yes && <cleanup> && pi-agent-studio up --allow-host <host>`. Never leave the stack down across tool calls, turns, or runs; never end a turn there.
- **Run lifecycle commands bare.** Never pipe them through `tail`/`head`.
- **Announce downtime before causing it.** `down backend` cascades to web by design — the UI goes dark. Say so first. (In dist serve mode there is no web: the backend going down is the whole stack.)
- **Prefer zero-downtime surgery.** Queue/journal fixes can usually go through the backend HTTP API while everything stays up. Reserve `down`/`restart backend` for changes that require process replacement — and then still obey rule one.
- **Run the stack only via the CLI** — it owns pidfiles, ports, wiring, logs. Never start services by hand except through the manual-start fallback below, and only when the CLI itself is broken (`pi-agent-studio up` adopts afterwards). Prefer fixing the CLI.
- **Re-source the environment after every container restart** — env vars die with the container; your environment's guidance names the env file.

## Commands (`node pi-agent-studio/bin/pi-agent-studio.mjs …`)

| Command | Notes |
|---|---|
| `status` (`--json` for machine-readable) | service states (`stopped`/`up`/`degraded`), agent counts, serve mode; in dist mode a single backend row |
| `up [svc]` | idempotent; re-adopts manual starts via pidfile + health; pass `--allow-host <host>` (web) where the environment's guidance names extra hosts; refuses (exit 4) when a fixed port is held by a foreign process |
| `down [svc]` | **backend cascades to web**; `down`/`kill backend` refuse with live agents unless `--yes` |
| `restart <svc>` | see guard below; pass `--allow-host <host>` on `restart web` |
| `kill <svc>` [--force] | hard stop (SIGTERM → short grace → SIGKILL); guarded while agents are live |
| `logs [svc] [-f] [-n N]` | state-home service logs |
| `agents` | live agents on the backend |
| `abort <agent-id>` | graceful abort of an agent run |
| `subagents ls/gc …` | sub-agent transcripts + results |
| `jobs …`, `peak-hours …` | scheduled jobs, peak-hour windows |
| `doctor [--fix]` | pid-scoped to this deployment: tracked pids, stale-pidfile cleanup (`--fix`), health probes, heap snapshots |
| `clean [--snapshots]` | snapshots land in the start CWD (`--heapsnapshot-near-heap-limit=2`) |
| `tui [args…]` | the bundled pi TUI against the config home's agent profile — the emergency fallback when the web stack is down |
| `migrate-layout [--source <dir>] [--dry-run] [--yes]` | one-time carrier from a legacy `~/.pi-agent-studio` bundle (or a dev `.studio` root via `--source`) to the XDG homes: copy-only-if-absent (the journal is never overwritten), idempotent, marker + audit; `--dry-run` prints the manifest and exits 0, without `--yes` it prints and exits 1 |
| `migrate-from-pi [--source <dir>] [--dry-run] [--yes]` | one-time copy migration from an old pi agent dir (default `~/.pi/agent`) into the layout homes: profile files + dirs (`settings.json`, `models.json`, `models-store.json`, `trust.json`, `auth.json`, `bin/`, `tools/`, `prompts/`, `themes/`) → the config home's `agent/`; `sessions/` → the data home's `sessions/`; journal + session states → the data home; a forum store under the source → the data home's `forum/`; copy-only and idempotent (the journal never overwritten, the source untouched), env-injected keys not migrated; `--dry-run` prints the manifest and exits 0, without `--yes` prints and exits 1 asking consent |
| `daemon` | the container entrypoint (below) |

## Exit codes

`0` ok · `1` runtime failure · `2` usage error (unknown command/service; dist-mode `web` commands) · `3` startup or health failure (service exited during startup / not healthy after the timeout / backend unreachable) · `4` foreign pidfile or port held · `5` restart guard: no backend code change since start (`--yes` overrides) · `130` SIGINT.

## Service-side config surface

Backend tunables resolve argv > env > default: `--port` / `PI_STUDIO_PORT` (default: the cockpit port, a port fact of the `sf-services` skill); `--host` (127.0.0.1) / `PI_STUDIO_HOST` (loopback — the web /api proxy is the only intended entry); `--sessions` (data home `sessions/`); `--cwd` (home; the deployment pins it via settings `cwd`); `--db` (data home `studio.db`) / `PI_STUDIO_DB_PATH`; `--spill` (legacy spill import) / `PI_STUDIO_SPILL_PATH`; `--states` (legacy states import / stub-mode persist); `PI_API_PROXY` (web proxy target, default: the backend's cockpit address per the `sf-services` skill; CLI-spawned webs read the pid-matched pidfile record instead); `PI_STUDIO_CACHE_MAX_BYTES` (128 MB session-parse cache, LRU whole-file eviction); `PI_STUDIO_DRAIN_MS` (45000 SIGTERM drain deadline; CLI stop grace = deadline + 20 s); `PI_STUDIO_DRAFT_ALIAS_TTL_MS` (120000 — the draft-adoption clientId alias TTL, swept every 30 s); web bind via `PI_STUDIO_WEB_HOST`/`PI_STUDIO_WEB_PORT` beneath args, above settings. Test seams (`PI_STUDIO_CLIENT_MODULE`, `PI_SDK_DIR`/`PI_REAL_SDK_DIR`/`STUB_*`) are inherited, never injected.

## doctor checks

Node major ≥ expected (err); web port free or owned by us (err if foreign); tracked PIDs alive (warn); stale pidfiles (warn, `--fix`); backend `/api/health` — err unreachable, warn heap ≥ 85% or RSS ≥ 1.7 GiB; live agent count (info); heap snapshot files present (warn, `clean`); pair integrity — `../StudioFramework/src` resolvable + `node_modules` present (err). `--fix` also installs the git guard hooks and runs a `deployment repo` check.

## The deployment daemon

Compose runs `pi-agent-studio daemon` as the container entrypoint (`init: true` above it, `restart: unless-stopped` supervising the daemon; `stop_grace_period: 90s` so its graceful drain survives `docker stop`). It bootstraps the layout, runs `npm ci` only when `node_modules/.bin/vite` is missing (lockfile assembly — logged and audited), brings the stack up with `up` semantics, then **supervises liveness only**:

- polls pidfiles + `/api/health` every ~2s; a down service with no CLI lock held gets `up` semantics — at most **10 consecutive retries, 6s apart**;
- past the budget it enters **gave-up**: retrying stops, a status file lands in the state home (`daemon-status.json`), the transition is audited, and the web healthcheck stays red in `docker ps`;
- gave-up clears only on an explicit `up` or a daemon restart (SIGTERM / `docker restart`);
- it never fights an in-flight CLI operation (the state lock is respected) and never orchestrates restarts — the CLI is the only restart surface;
- SIGTERM/SIGINT → graceful `down` (the backend drain covenant), exit 0.

**Hot restart is the CLI, from inside the container** — `pi-agent-studio restart backend|web`. Pattern-kill hot-reboot procedures (`docker exec … pkill -f`) are retired and forbidden.

## Restart semantics

- **Frontend/framework change → `restart web` only** (source serve mode). The backend does not serve frontend code; never restart it for frontend changes. Pass `--allow-host <host>` on every `up`/`restart web` (per the environment's allowed-hosts guidance). In dist serve mode there is no web service — the command refuses naming the mode; ship frontend changes as a new image.
- **Backend change (`src/pi-nest/**`, `src/pi-studio/server/**`) → `restart backend`.** Refused with exit 5 when nothing under those paths changed since it started (`--yes` overrides). Live agents are drained (queue spill + journal restore), never silently discarded. It reuses the recorded backend port so the running web proxy keeps working, and completes via a detached `__finish-restart` helper even if its caller dies.
- **After the owner-ordered dev → main merge:** `pi-agent-studio up --allow-host <host>` (re-adopts) **and** `pi-agent-studio restart web --allow-host <host>` — a long-running vite serves stale transformed modules. If backend code changed, `restart backend` too (guard permits it — the tree changed).
- Adoption is pidfile + health on this deployment's own state home.

## Env inheritance

- Services are wired via argv only (`--sessions`/`--cwd`/`--db`/`--spill`/`--states`, ports) — the CLI injects no env into them, so agent shells spawned from a backend inherit no wiring vars. Suite isolation is the four `XDG_*_HOME` vars + `PI_STUDIO_APP_DIR` on temp roots; strip those (and any `PI_STUDIO_*` overrides) before pointing the CLI at a deployment from a shell that ran check suites.

## Killing things safely

- **Never pattern-kill** (`pkill -f "index.mjs"`, `pkill -f vite`, …). Use `pi-agent-studio kill <svc>` / `pi-agent-studio doctor --fix`, or kill by PID from pidfiles.
- Reparented (PPID-1) strays can resist `doctor --fix`. After suite sessions verify `pi-agent-studio status` is stray-free; `kill -9` leftovers by PID (find via `ps -eo pid,ppid,cmd | awk '$2==1'` or `/proc` cwd walk), then re-verify.
- `status` reports per-service `stopped`/`up`/`degraded` for this deployment.

## Manual starts (fallback only, when the CLI itself is broken)

- Backend: `setsid nohup node pi-agent-studio/src/pi-studio/server/index.mjs > /tmp/pi-studio-backend.log 2>&1 < /dev/null &` — binds loopback with layout defaults unless env/config says otherwise.
- Web (source serve mode): `setsid nohup node pi-agent-studio/node_modules/.bin/vite pi-agent-studio --config pi-agent-studio/vite.config.ts --host 0.0.0.0 --port <web-port> > /tmp/pi-agent-studio-vite.log 2>&1 < /dev/null &` — `<web-port>` from `settings.json` `webPort`.
- `pi-agent-studio up` adopts them afterwards.

## Post-restart verification checklist

1. `pi-agent-studio status` — every expected row up (all rows of the deployment's shape, no missing services).
2. `curl -s -o /dev/null -w '%{http_code}'` through the web proxy — the web port `/` and `/api/health` — both 200 (proxy wiring intact). In dist serve mode the web port is the backend itself.
3. Backend log tail (`logs backend`): clean boot lines (`journal recovery: …`, `agent event stream wired`), no error spam.
4. If the restart followed the owner-ordered dev → main merge: confirm the served code is new (web was restarted, not just the backend).
