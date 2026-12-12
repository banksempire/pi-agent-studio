---
name: pi-studio-services
description: Runbook for pi-agent-studio / quant-studio service lifecycle — start, stop, restart, kill, strays, ports, deployment daemon, maintenance windows. Use when running pi-agent-studio CLI (`pi-agent-studio.mjs`) or quant CLI (`quant-studio.mjs`) lifecycle commands, touching backend or web processes, or planning any downtime.
---

# pi-studio services

Two stacks, two CLIs:

- **pi-agent-studio** (this product): `node pi-agent-studio/bin/pi-agent-studio.mjs <cmd>` from the pair root checkout (or `npm run pi-agent-studio -- …` from the repo). One container, one deployment — there is no `-i`, no instance registry: commands target the local deployment implicitly (PAEP-0009).
- **quant-studio**: `node quant-studio/bin/quant-studio.mjs <cmd> [id]` — **no `-i` flag**; instance id is a positional arg, default `main`. The CLI always manages the checkout it lives in, not the cwd: run it from the checkout that owns the instance.

## Deployment and state (pi-agent-studio)

- **One deployment per container.** Ports are fixed: web from `settings.json` `webPort` (the deployment's browser-facing port), backend on its fixed loopback port (`settings.json` `backendPort`) — no picking, no ranges; the host differentiates deployments through port mapping and container naming. Read live ports from `status` (`--json`); never hardcode or guess them.
- **Volatile state lives at the XDG homes, never in the source tree.**
  - **config** `$XDG_CONFIG_HOME/pi-agent-studio` (default `~/.config/pi-agent-studio`): `settings.json` (the deployment config — ports, host, cwd, serve mode) and `agent/` = the SDK profile home (`auth.json`, models, prompts, tools).
  - **data** `$XDG_DATA_HOME/pi-agent-studio` (default `~/.local/share/pi-agent-studio`): `sessions/`, the `studio.db` journal, session states, the forum store — the work product, backup-worthy.
  - **state** `$XDG_STATE_HOME/pi-agent-studio` (default `~/.local/state/pi-agent-studio`): service logs, `audit.log`, pidfiles, `daemon-status.json` — regenerable bookkeeping.
  - **cache** `$XDG_CACHE_HOME/pi-agent-studio` (default `~/.cache/pi-agent-studio`): ephemera.
- **The code base is a configured root**: `PI_STUDIO_APP_DIR` env > settings `appDir` > `~/.pi-agent-studio/app`, holding the product pair (pi-agent-studio + StudioFramework; web runs vite from source through the `@sf` alias). Restarts run the code as it lies on disk — the CLI never fetches or rebuilds.
- **`settings.json` is the deployment config**: a malformed file is refused loudly (exit 2, stderr names the file and the parse error) — never silently ignored.
- **Serve modes** — `PI_STUDIO_SERVE` env > settings `serve` > `source`: `source` = backend loopback + vite on the web port; `dist` = **backend-only** (the backend binds `0.0.0.0` on the web port and serves the built `dist/`; no vite exists — `status/restart/down web` refuse naming the mode).
- Every CLI-initiated terminate is audited in the state home's `audit.log` (ts, reason, service, pid, caller) — check it first when a process died unexpectedly.
- Only the web port is exposed beyond loopback; everything else binds loopback.
- Dev branches run in sandbox containers (one deployment each) — never point test traffic or suites at a live deployment; suites boot their own isolated stacks.

## Golden rules

- **A stop→start maintenance window is ONE command.** Chain it: `pi-agent-studio down backend --yes && <cleanup> && pi-agent-studio up --allow-host <host>`; quant: `quant-studio down <id> && quant-studio up <id>`. Never leave a stack down across tool calls, turns, or runs — the most fragile moment of any release is "everything is stopped"; never end a turn there. This applies per stack: neither stack may be left stopped.
- **Run lifecycle commands bare.** Never pipe them through `tail`/`head`: their output only appears at exit, and a swallowed result hides progress and can strand the sequence.
- **Announce downtime before causing it.** `down backend` cascades to web by design — the UI goes dark. Say so first. (In dist serve mode there is no web: the backend going down is the whole stack.)
- **Prefer zero-downtime surgery.** Queue/journal fixes can usually go through the backend HTTP API while everything stays up. Reserve `down`/`restart backend` for changes that require process replacement — and then still obey rule one.
- **Run the stacks only via the CLIs** — they own pidfiles, ports, wiring, logs. Never start services by hand except through the manual-start fallback below, and only when the CLI itself is broken (`pi-agent-studio up` adopts afterwards — see caveats). Prefer fixing the CLI.
- **Re-source the environment after every container restart** — env vars die with the container; your environment's guidance names the env file.

## pi-agent-studio commands (`node pi-agent-studio/bin/pi-agent-studio.mjs …`)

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
| `daemon` | the container entrypoint (below) |

## The deployment daemon

Compose runs `pi-agent-studio daemon` as the container entrypoint (`init: true` above it, `restart: unless-stopped` supervising the daemon; `stop_grace_period: 90s` so its graceful drain survives `docker stop`). It bootstraps the layout, runs `npm ci` only when `node_modules` is missing (lockfile assembly — logged and audited), brings the stack up with `up` semantics, then **supervises liveness only**:

- polls pidfiles + `/api/health` every ~2s; a down service with no CLI lock held gets `up` semantics — at most **10 consecutive retries, 6s apart**;
- past the budget it enters **gave-up**: retrying stops, a status file lands in the state home (`daemon-status.json`), the transition is audited, and the web healthcheck stays red in `docker ps`;
- gave-up clears only on an explicit `up` or a daemon restart (SIGTERM / `docker restart`);
- it never fights an in-flight CLI operation (the state lock is respected) and never orchestrates restarts — the CLI is the only restart surface;
- SIGTERM/SIGINT → graceful `down` (the backend drain covenant), exit 0.

**Hot restart is the CLI, from inside the container** — `pi-agent-studio restart backend|web`. The old `docker exec … pkill -f` pattern-kill hot-reboot procedure is retired and forbidden (pattern-kills match your own shell and every service at once).

## quant-studio commands (`node quant-studio/bin/quant-studio.mjs <cmd> [id]`)

| Command | Notes |
|---|---|
| `up [id]` | builds the backend (`cargo build -p qs-server`) then starts backend → web, health-gated; idempotent — adopts services that are alive per pidfile |
| `down [id]` | stops web then backend; **no per-service targeting** |
| `status [id]` | pidfile + port status; a dead pidfile prints `quant-studio doctor --fix` |
| `doctor [--fix]` | without `--fix`: report only. With it: removes stale pidfiles and foreign-pid pidfiles (the process itself is never touched), warns on ports occupied by unknown processes |
| `instances` | list instance ids of this checkout |

There is **no** `restart`, `kill`, or `logs` in quant-studio:

- restart = `quant-studio down <id> && quant-studio up <id>` — one command, never split. `up` rebuilds the backend, so Rust changes are picked up automatically.
- kill by PID from the pidfile (`<state>/instances/<id>/pids/<service>.json`) — never pattern-kill.
- logs are plain files — tail them directly under the quant state dir.

## Restart semantics (pi-agent-studio)

- **Frontend/framework change → `restart web` only** (source serve mode). The backend does not serve frontend code; never restart it for frontend changes. Pass `--allow-host <host>` on every `up`/`restart web` (per the environment's allowed-hosts guidance). In dist serve mode there is no web service — the command refuses naming the mode; ship frontend changes as a new image.
- **Backend change (`src/pi-nest/**`, `src/pi-studio/server/**`) → `restart backend`.** Refused with exit 5 when nothing under those paths changed since it started (`--yes` overrides). Live agents are drained (queue spill + journal restore), never silently discarded. It reuses the recorded backend port so the running web proxy keeps working, and completes via a detached `__finish-restart` helper even if its caller dies — load-bearing, since the requesting agent session lives inside the backend being restarted.
- **After merging into the main checkout and pulling:** `pi-agent-studio up --allow-host <host>` (re-adopts) **and** `pi-agent-studio restart web --allow-host <host>` — a long-running vite serves stale transformed modules. If backend code changed, `restart backend` too (guard permits it — the tree changed). For quant: `quant-studio down <id> && quant-studio up <id>` (rebuild + fresh vite).
- **quant:** vite HMR covers frontend source edits — no restart. Restart (whole-stack window) only for vite config, dependency, or Rust changes.
- Adoption is pidfile + health on this deployment's own state home; quant pidfiles record cwd + instance and `doctor --fix` discards pidfiles whose pid belongs to another checkout.

## Env inheritance

- Services are wired via argv only (`--sessions`/`--cwd`/`--db`/`--spill`/`--states`, ports) — the CLI injects no env into them, so agent shells spawned from a backend inherit no wiring vars. Suite isolation is the four `XDG_*_HOME` vars + `PI_STUDIO_APP_DIR` on temp roots; strip those (and any `PI_STUDIO_*` overrides) before pointing the CLI at a deployment from a shell that ran check suites.
- quant backends inherit `QS_*` env (`QS_SIDECAR_CMD`, `QS_SIDECAR_DIR`, `QS_STATE_DIR` — see the quant manual). Before `quant-studio up <id>` from a shell that ran check suites, unset `QS_SIDECAR_CMD` (`env -u QS_SIDECAR_CMD …`): the mock guard refuses `--mock` sidecars on shared instances unless `QS_ALLOW_MOCK_SIDECAR=1`, but a non-mock override would slip through silently.

## Killing things safely

- **Never pattern-kill** — `pkill -f "index.mjs"` / `pkill -f vite` / `pkill -f qs-server` match your own shell, and any pattern that appears in a managed service's command line kills that service in every deployment at once. Use `pi-agent-studio kill <svc>` / `pi-agent-studio doctor --fix` / `quant-studio doctor --fix`, or kill by PID from pidfiles.
- Reparented (PPID-1) strays can resist `doctor --fix` (pi-agent-studio). After suite sessions verify `pi-agent-studio status` is stray-free; `kill -9` leftovers by PID (find via `ps -eo pid,ppid,cmd | awk '$2==1'` or /proc cwd walk), then re-verify.
- Defunct `[qs-server] <defunct>` entries at PPID 1 are zombies, not strays: the quant CLI daemonizes qs-server (it reparents to PID 1), and every exit — `down`, suite teardown, crash — leaves one behind where the container's PID 1 does not reap orphans. They are already dead: kill is a no-op and no sweep can remove them; they accumulate until the next container restart. Harmless beyond process-table noise — grep them out (`grep -v defunct`) when stray-hunting, and never mistake a defunct entry for a live service.
- `status` reports per-service `stopped`/`up`/`degraded` for this deployment; quant's `status` shows `dead pidfile` / `port not listening!` per service.

## Manual starts (fallback only, when the CLI itself is broken)

- pi-agent-studio backend: `setsid nohup node pi-agent-studio/src/pi-studio/server/index.mjs > /tmp/pi-studio-backend.log 2>&1 < /dev/null &` — binds loopback with layout defaults unless env/config says otherwise.
- pi-agent-studio web (source serve mode): `setsid nohup node pi-agent-studio/node_modules/.bin/vite pi-agent-studio --config pi-agent-studio/vite.config.ts --host 0.0.0.0 --port <web-port> > /tmp/pi-agent-studio-vite.log 2>&1 < /dev/null &` — `<web-port>` from `settings.json` `webPort`.
- `pi-agent-studio up` adopts them afterwards.
- quant backend: `QS_STATE_DIR=<quant-state>/instances/<id> setsid nohup target/debug/qs-server --port <backend-port> --db <quant-state>/instances/<id>/quant.db … &`; quant web: `node_modules/.bin/vite --host 0.0.0.0 --port <web-port> --strictPort … &`. **`quant-studio up` adopts only via a live pidfile** — a bare manual start is not adopted (a second spawn would fight over the port while the health gate passes against the old process). Reconcile by hand (kill by PID, then `quant-studio up`) or write the pidfile to match. Prefer fixing whatever broke the CLI.

## Post-restart verification checklist

1. `pi-agent-studio status` and `quant-studio status <id>` — every expected row up (pi-agent-studio: all rows of the deployment's shape, no missing services; quant: no dead-pidfile or port warnings).
2. `curl -s -o /dev/null -w '%{http_code}'` through the web proxies — the web port `/` and `/api/health` — all 200 (proxy wiring intact). In dist serve mode the web port is the backend itself.
3. Backend log tails — pi-agent-studio (`logs backend`): clean boot lines (`journal recovery: …`, `agent event stream wired`), no error spam. quant (`…/instances/<id>/logs/backend.log`): `qs-server listening on …`, and when the Futu feed is enabled `futu sidecar status: connected`.
4. If the restart followed a release merge: confirm the served code is new (web was restarted, not just the backend).
