---
name: pi-studio-services
description: Runbook for pi-agent-studio / quant-studio service lifecycle — start, stop, restart, kill, strays, ports, instance map, maintenance windows. Use when running pi-agent-studio CLI (`pi-agent-studio.mjs`, `-i <id>`) or quant CLI (`quant-studio.mjs`, `<cmd> [id]`) lifecycle commands, touching backend or web processes, or planning any downtime.
---

# pi-studio services

Two stacks, two CLIs:

- **pi-agent-studio** (this product): `node pi-agent-studio/bin/pi-agent-studio.mjs -i <id> <cmd>` from the pair root checkout (or `npm run pi-agent-studio -- …` from the repo). Instance follows `-i`.
- **quant-studio**: `node quant-studio/bin/quant-studio.mjs <cmd> [id]` — **no `-i` flag**; instance id is a positional arg, default `main`. The CLI always manages the checkout it lives in, not the cwd: run it from the checkout that owns the instance.

## Instances and state

- **Instances have ids; ports come from the instance config.** Instance configs live under the PAS state root (`config/instances/<id>.json`); read ports and wiring from `status --json` or the instance config when you need one — never hardcode or guess port numbers.
- **State lives under the PAS root, never in the source tree.** The root is `PI_STUDIO_DIR` (default `~/.pi-agent-studio/`): `config/` (settings, instance configs, the SDK agent profile), `states/` (sessions, journal db, audit log, forum board, pidfiles, logs), `cache/`. A branch/instance with a configured state dir uses that dir as its PAS root; otherwise the ambient `PI_STUDIO_DIR` or the home default applies.
- Every pi-agent-studio CLI-initiated terminate is audited in `states/audit.log` (ts, reason, service, pid, caller) — check it first when a process died unexpectedly.
- Only the browser-facing web ports are exposed beyond loopback; everything else binds loopback. Never host anything else on an instance's web port.

## Golden rules

- **A stop→start maintenance window is ONE command.** Chain it: `pi-agent-studio -i <id> down backend --yes && <cleanup> && pi-agent-studio -i <id> up --allow-host <host>`; quant: `quant-studio down <id> && quant-studio up <id>`. Never leave a stack down across tool calls, turns, or runs — the most fragile moment of any release is "everything is stopped"; never end a turn there. This applies per stack: neither stack may be left stopped.
- **Run lifecycle commands bare.** Never pipe them through `tail`/`head`: their output only appears at exit, and a swallowed result hides progress and can strand the sequence.
- **Announce downtime before causing it.** `down backend` cascades to web by design — the UI goes dark. Say so first.
- **Prefer zero-downtime surgery.** Queue/journal fixes can usually go through the backend HTTP API while everything stays up. Reserve `down`/`restart backend` for changes that require process replacement — and then still obey rule one.
- **Always name the instance.** pi-agent-studio refuses without `-i <id>` in strict mode; quant-studio defaults to `main` — pass `[id]` explicitly when you mean anything else.
- **Run the stacks only via the CLIs** — they own pidfiles, ports, wiring, logs. Never start services by hand except through the manual-start fallback below, and only when the CLI itself is broken (`pi-agent-studio up` adopts afterwards — see caveats). Prefer fixing the CLI.
- **Re-source the environment after every container restart** — env vars die with the container; your environment's guidance names the env file.
- **Instances you don't own are not test environments.** Never point test traffic or suites at a live review/staging instance — always run check suites against a server you started yourself.

## pi-agent-studio commands (`node pi-agent-studio/bin/pi-agent-studio.mjs -i <id> …`)

| Command | Notes |
|---|---|
| `status` (`--json` for machine-readable) | service states, agent counts, stray warnings |
| `up` | idempotent; re-adopts manual starts; pass `--allow-host <host>` (web) where the environment's guidance names extra hosts |
| `down` / `down backend` | **backend cascades to web**; `down`/`kill backend` refuse with live agents unless `--yes` |
| `restart <svc>` | see guard below; pass `--allow-host <host>` on `restart web` |
| `kill <svc>` [--force] | hard stop (SIGTERM → short grace → SIGKILL); guarded while agents are live |
| `logs [svc] [-f] [-n N]` | instance log dir under the state root |
| `agents` | live agents on this instance's backend |
| `abort <agent-id>` | graceful abort of an agent run |
| `subagents ls/gc …` | sub-agent transcripts + results |
| `jobs …`, `peak-hours …` | scheduled jobs, peak-hour windows |
| `doctor [--fix]` | orphan sweeps are registry-scoped to the instance's own pair roots — run from the pair root for a global sweep; also sweeps PPID-1 browser strays (some survive → kill by PID) |
| `clean [--snapshots]` | snapshots land in the start CWD (`--heapsnapshot-near-heap-limit=2`) |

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

## Restart semantics

- **Frontend/framework change → `restart web` only.** The backend does not serve frontend code; never restart it for frontend changes. Pass `--allow-host <host>` on every `up`/`restart web` (per the environment's allowed-hosts guidance).
- **Backend change (`src/pi-nest/**`, `src/pi-studio/server/**`) → `restart backend`.** Refused with exit 5 when nothing under those paths changed since it started (`--yes` overrides). It reuses the recorded backend port so the running web proxy keeps working, and completes via a detached `__finish-restart` helper even if its caller dies.
- **After merging into the main checkout and pulling:** `pi-agent-studio -i <id> up --allow-host <host>` (re-adopts) **and** `pi-agent-studio -i <id> restart web --allow-host <host>` — a long-running vite serves stale transformed modules. If backend code changed, `restart backend` too (guard permits it — the tree changed). For quant: `quant-studio down <id> && quant-studio up <id>` (rebuild + fresh vite).
- **quant:** vite HMR covers frontend source edits — no restart. Restart (whole-stack window) only for vite config, dependency, or Rust changes.
- Adoption never crosses instances: a studio backend's identity is its journal db under the instance's own state dir; quant pidfiles record cwd + instance and `doctor --fix` discards pidfiles whose pid belongs to another checkout.

## Env inheritance

- Agent shells launched from a studio backend inherit its `PI_STUDIO_*` env. Before `pi-agent-studio -i <other> up` from such a shell (or from a shell that ran check suites), strip the PAS overrides (`env -u PI_STUDIO_DIR …`) so the CLI resolves the instance's own root.
- quant backends inherit `QS_*` env (`QS_SIDECAR_CMD`, `QS_SIDECAR_DIR`, `QS_STATE_DIR` — see the quant manual). Before `quant-studio up <id>` from a shell that ran check suites, unset `QS_SIDECAR_CMD` (`env -u QS_SIDECAR_CMD …`): the mock guard refuses `--mock` sidecars on shared instances unless `QS_ALLOW_MOCK_SIDECAR=1`, but a non-mock override would slip through silently.

## Killing things safely

- **Never pattern-kill** — `pkill -f "index.mjs"` / `pkill -f vite` / `pkill -f qs-server` match your own shell, and any pattern that appears in a managed service's command line kills that service in every instance — a stray pattern-kill has taken down every web of every instance at once. Use `pi-agent-studio kill <svc>` / `pi-agent-studio doctor --fix` / `quant-studio doctor --fix`, or kill by PID from pidfiles. (Incident records live on the archived board — readable via git.)
- Reparented (PPID-1) strays can resist `doctor --fix` (pi-agent-studio). After suite sessions verify `pi-agent-studio status` is stray-free; `kill -9` leftovers by PID (find via `ps -eo pid,ppid,cmd | awk '$2==1'` or /proc cwd walk), then re-verify.
- Defunct `[qs-server] <defunct>` entries at PPID 1 are zombies, not strays: the quant CLI daemonizes qs-server (it reparents to PID 1), and every exit — `down`, suite teardown, crash — leaves one behind where the container's PID 1 does not reap orphans. They are already dead: kill is a no-op and no sweep can remove them; they accumulate until the next container restart. Harmless beyond process-table noise — grep them out (`grep -v defunct`) when stray-hunting, and never mistake a defunct entry for a live service.
- Attributed-but-stale processes show as `stray` per pi-agent-studio instance in `status`; orphans (no instance) show as `unattributed`. quant's `status` shows `dead pidfile` / `port not listening!` per service.

## Manual starts (fallback only, when the CLI itself is broken)

- pi-agent-studio backend: `setsid nohup node pi-agent-studio/src/pi-studio/server/index.mjs > /tmp/pi-studio-backend.log 2>&1 < /dev/null &` — binds loopback with layout defaults unless env/config says otherwise.
- pi-agent-studio web: `setsid nohup node pi-agent-studio/node_modules/.bin/vite pi-agent-studio --config pi-agent-studio/vite.config.ts --host 0.0.0.0 --port <web-port> > /tmp/pi-agent-studio-vite.log 2>&1 < /dev/null &` — `<web-port>` from the instance config.
- `pi-agent-studio up` adopts them afterwards.
- quant backend: `QS_STATE_DIR=<quant-state>/instances/<id> setsid nohup target/debug/qs-server --port <backend-port> --db <quant-state>/instances/<id>/quant.db … &`; quant web: `node_modules/.bin/vite --host 0.0.0.0 --port <web-port> --strictPort … &`. **`quant-studio up` adopts only via a live pidfile** — a bare manual start is not adopted (a second spawn would fight over the port while the health gate passes against the old process). Reconcile by hand (kill by PID, then `quant-studio up`) or write the pidfile to match. Prefer fixing whatever broke the CLI.

## Post-restart verification checklist

1. `pi-agent-studio -i <id> status` and `quant-studio status <id>` — both services up, **stray-free** (no warning line).
2. `curl -s -o /dev/null -w '%{http_code}'` through the web proxies — the instance's web port `/` and `/api/health` — all 200 (proxy wiring intact).
3. Backend log tails — pi-agent-studio (`logs backend`): clean boot lines (`journal recovery: …`, `agent event stream wired`), no error spam. quant (`…/instances/<id>/logs/backend.log`): `qs-server listening on …`, and when the Futu feed is enabled `futu sidecar status: connected`.
4. If the restart followed a release merge: confirm the served code is new (web was restarted, not just the backend).
