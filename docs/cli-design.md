# `pi-agent-studio` CLI — Design

A CLI to run, inspect, and restart one pi-agent-studio stack (backend + web)
— the deployment inside its container. One container, one deployment
(PAEP-0009): the CLI targets the local deployment root implicitly; volatile
state lives at the XDG homes (PAEP-0010); the code base is a configured root
(`appDir`), run as it lies on disk at every restart.

Design doc only; implementation notes in §11.

---

## 1. Goals / Non-goals

**Goals**
- One command to start/stop/inspect the two services in dependency order.
- Safe process control: PID-based (pidfiles), never pattern-based `pkill`.
- Encode the drain-restart covenant (§4): restart only when backend code changed; live agents drained, never silently discarded.
- A thin deployment daemon (`daemon`) as the container entrypoint; compose keeps it alive.
- Machine-readable output (`--json`, ndjson events).
- Container-friendly: services configurable purely via ENV; the CLI is the operator surface.

**Non-goals**
- No multi-instance machinery: no instance registry, no `-i`, no cwd→instance resolution, no strict-mode guard, no cross-instance port registries, no pidfile→environ forensics — one deployment per container.
- The daemon supervises liveness only; it never orchestrates agent-requested restarts and owns no product state.
- No auto-update of the code base on restart: restarts run what is on disk; whoever edits the code owns when it is picked up.
- Not managing StudioFramework's test servers (`SF_TEST_PORT` on 7493 / other non-product ports).

## 2. Service model

| Service | Process | Port | Health probe | Restart safety |
|:--|:--|:--|:--|:--|
| `backend` | `node --heapsnapshot-near-heap-limit=2 src/pi-studio/server/index.mjs` (HTTP+SSE + agent registry in one process) | fixed, loopback (default 7494); in dist serve mode the web port instead | `GET /api/health` → `ok:true` | **Graceful** — drains prompts, spills the queue, restores on boot; in-flight prompts abort at the drain deadline |
| `web` | vite dev server (from source, `@sf` alias) — source serve mode only | fixed (settings `webPort`, default 17000) | HTTP 200 on `/` | Free |

Dependency: `backend → web`. `up` honors it; `down`/`kill` reverse it. In dist
serve mode there is no `web` service at all — the stack is backend-only and
service-named commands for `web` refuse (exit 2) naming the mode.

Service state reported by `status`: `stopped | up | degraded¹`
(¹ process alive, health probe failing).

Process identity is the pidfile (state home); adoption is pidfile + health —
no cwd/environ scanning. One state lock, one audit log.

## 3. Ports — fixed

Inside every container the stack is identical: web 17000 (settings
`webPort`), backend 7494 (loopback). No ephemeral picks, no ranges, no
tombstones; the host differentiates deployments through port mapping and
container naming, never CLI port ranges. `restart backend` reuses the
recorded backend port so the web proxy keeps working. 7493 remains the
StudioFramework test port (loopback-reachable only — not a product port).

Hosts: web binds per settings (`host`, default `0.0.0.0`); backend binds
`127.0.0.1` always (loopback-only by design; proxying happens server-side in
vite).

Web-port conflict rule: a live pidfile with a healthy probe is ours →
adopt/keep; a stale pidfile → `doctor --fix`; a foreign process → bind-probe
refusal, exit 4 — the CLI never inspects the holder's identity (no owner
PID/cmdline; the attribution forensics are gone). No auto-relocate.

## 4. Graceful restart (drain → journal → recover)

The backend owns the agents, so its restart is the one destructive path —
made graceful. Durability comes from the SQLite journal (`studio.db` in the
data home, WAL mode): every queue transition is committed **before** it
takes effect in memory, so graceful and ungraceful (SIGKILL, OOM) exits
recover identically on the next boot.

1. **Submit path** — a prompt is INSERTed (`status=queued`) before it joins
   the in-memory queue; the pump UPDATEs it to `inflight` (with `started_at`)
   before calling the SDK, throttled `message_update` deltas are snapshot into
   `partial_text`, and a settled prompt's row is DELETEd. Rows only ever hold
   live work, so the file stays tiny.
2. **SIGTERM** → the backend stops accepting mutations (`503`), then drains:
   per agent it waits for the in-flight prompt to settle (up to
   `PI_STUDIO_DRAIN_MS`, default 45s), aborting still-running prompts at the
   deadline — an abort-at-deadline run keeps its journal row (`inflight` +
   partial text) so it auto-resumes after the restart; its partial transcript
   stays in the session file.
3. **Exit 0**, CLI restarts the process (grace = drain deadline + 20s).
4. **Boot** — `registry.recover()` reads outstanding rows and, per item:
   re-queues `queued` prompts verbatim; for `inflight` prompts it inspects the
   session-file tail — if the conversation advanced while the backend was
   down (e.g. someone prompted via the TUI) the row is skipped, if the user
   message never landed it is replayed verbatim, and if the run was cut off
   mid-reply the agent is nudged to continue (the snapshot of streamed text
   is quoted back when the transcript has no partial on disk). Pending
   model/think-level prefs and per-session UI states are restored too. A
   leftover `backend-spill.json` (pre-journal versions) is imported once and
   consumed.

CLI semantics: `restart backend` is allowed without `--yes` whenever backend
code changed since start (it refuses exit 5 otherwise — `--yes` overrides);
busy agents are drained, never silently discarded. `down`/`kill backend` with
live agents still ask the guard. Every CLI-initiated `terminate()` appends a
line to the audit log in the state home (ts, reason, service, pid, caller
argv).

## 5. Layout & config resolution

The volatile layers live at the XDG homes (PAEP-0010; the repo manual's
"State layout (law)" section is the prose): settings + `agent/` profile in
the config home, sessions/journal/spill/forum in the data home, logs +
audit + pidfiles in the state home, ephemera in the cache home. One sessions
root per deployment — the data home's `sessions/` — shared with the bundled
TUI on purpose (`tui` points at the same profile and sessions dir).
`PI_STUDIO_DIR` is retired; suite isolation is the four `XDG_*_HOME` vars +
`PI_STUDIO_APP_DIR` on temp roots (`scripts/lib/suite-stack.cjs` is the one
seam — suite stacks never bind the product ports; each suite's isolated
config home carries its own `settings.json` `webPort`).

Every tunable resolves through four layers, first hit wins:

| Layer | Example | Who sets it |
|:--|:--|:--|
| 1. CLI args | `pi-agent-studio up --sessions /tmp/s` | Ad-hoc override; never persisted |
| 2. Environment | tuning knobs (`PI_STUDIO_PORT`, `PI_STUDIO_SERVE`, …) | Shell / container |
| 3. Settings | `settings.json` in the config home (`webPort`, `host`, `cwd`, `appDir`, `serve`, …) | The deployment |
| 4. Built-in defaults | see §9 | The services themselves |

A malformed `settings.json` is never silently ignored: the CLI refuses
(exit 2, stderr naming the file and the parse error); the server-side
settings read (appDir resolution) warns once on stderr and falls back to
the default.

- The **services themselves** implement argv > env > default. The CLI passes
  its resolved wiring as **argv** (`--port`, `--sessions`, `--db`, …) — argv
  beats any ambient env, so a CLI-started service can never be re-wired by
  inherited `PI_STUDIO_*` values, and its environ stays exactly as the
  caller set it — agent shells spawned from a backend inherit no wiring
  vars. ENV remains the direct channel for containerized or fully manual
  starts (no CLI): pin env, run the service, done.
- Ports are resolved the same way and passed as argv (`--port`).

## 6. Command tree

```
pi-agent-studio <command> …                        # the local deployment — no instance selection

  up [service]                idempotent start, dependency order, health-gated;
                              default: backend then web
  down [service]              graceful stop, reverse order (web then backend);
                              the backend drains + spills (§4); deliberate
                              stops pass the live-agent guard (§4);
                              `down backend` cascades to web — the stack is
                              the resource unit (`restart backend` and
                              `kill <svc>` stay single-service)
  restart <service>           stop + up; `restart backend` is graceful (§4)
                              and refused (exit 5) when no backend code
                              changed since start — `--yes` overrides
  kill <service> [--force]    SIGTERM → grace (web 5s, backend drain+20s) → SIGKILL;
                              guarded while agents are live
  status [service]            table; --json
  logs [service] [-f] [-n N]        tail managed logs (services log without timestamps,
                                    so no --since filtering; -f follows)
  agents                      live agents via /api/agent-states: id, state, queue, activity
  abort <agent-id>            wraps POST /api/abort

  jobs list                   scheduled jobs (id, schedule, target, next run, last status)
  jobs add <name> …           create a job: --at <time> (once) | --cron <expr> (periodic)
                              | --nonpeak (no fixed time — once a day in the
                              model's off-peak hours; needs --model, no --cron),
                              -m/--message, --session <file> | --cwd <dir> [--mode new|reuse],
                              --model, --think, --missed coalesce|skip, --by, --disabled
  jobs edit <id> …            update (--name/--message/--at/--cron/--nonpeak/--anytime/--session/--cwd/--model/--think/--missed)
  jobs rm <id>                delete job + run history
  jobs run <id> [--wait <sec>]
                              fire now (manual run; schedule untouched;
                              --wait <sec> follows the run, default 600s,
                              0 = exit right after firing)
  jobs enable|disable <id>    toggle without editing
  jobs runs <id> [-n N]       run history

  peak-hours list [--provider <id>]
                              peak-hour windows (id, model, window, UTC, on, note)
  peak-hours add …            add window(s): --provider <id> (every catalog model)
                              | --model <provider/model>; --start/--end HH:MM on the
                              --offset clock (UTC+8 | +8 | -5:30 | minutes, default UTC);
                              --note <text>, --disabled; --weekdays mon-fri |
                              mon,wed,fri | 1-5 | weekend | all (default all);
                              identical windows are skipped
  peak-hours rm <id> | --key <provider/model> | --provider <id>
                              delete window(s)
  peak-hours enable|disable <id>
                              toggle a window

  doctor [--fix]              diagnostics per §10; --fix applies safe fixes
                              (stale pidfiles)
  guard [install|status]      install/inspect core.hooksPath on all three repos
                              (workspace-level hooks dir; pre-commit:
                              main-branch rule + biome gate; pre-push: typecheck)
  clean [--snapshots] [--pidfiles]
  open [--path /]             open the deployment's web URL (human review step)
  tui [args…]                 the bundled TUI entrance into the same profile the
                              web UI uses (repo manual: Setup)
  daemon                      bootstrap + supervise (§7) — the container entrypoint
  migrate-from-pi [flags]     one-time copy from an old pi agent dir into the layout homes
  migrate-layout [flags]      one-time carrier from the legacy bundle to the XDG homes (PAEP-0010)
  help | --version
```

**Start gating in `up`:**
```
start backend → poll /api/health (15s) — ok:true
start web → poll HTTP 200 (15s, vite cold start)
```
On failure: dump the service's last 30 log lines; roll back only what this
invocation started (never kill pre-existing healthy services).

## 7. Deployment daemon (`daemon`)

Compose starts the daemon as the container entrypoint by invoking the CLI's
`daemon` subcommand in the foreground (`init: true` above it for signal
forwarding and orphan reaping; `restart: unless-stopped` supervises the
daemon itself). The daemon:

- **bootstraps**: ensures the layout, then brings the stack up from the code
  root with `up` semantics — fixed ports, wired argv, health-gated; the
  serve mode shapes it (source: backend + web, dist: backend-only). It runs
  `npm ci --no-audit --no-fund` only when `node_modules/.bin/vite` is
  missing (deterministic lockfile assembly — logged and audited, never a
  code change).
- **supervises liveness only**: polls pidfiles + `/api/health` every ~2s;
  when a service is down and no CLI operation holds the state lock, re-runs
  the `up` semantics — at most **10 consecutive retries at a fixed 6s
  interval**; past that it enters **gave-up**: stops retrying, writes a
  status file in the state home (`daemon-status.json`), appends the
  transition to the audit log, and keeps the healthcheck-facing web port
  failing so `docker ps` turns red. Gave-up clears only on an explicit `up`
  or a daemon restart (SIGTERM / `docker restart`).
- **never orchestrates**: restarts requested by agents are not its business
  — it detects an in-flight CLI operation (lock held) and stands down until
  it completes; it re-engages only if the stack stays down after such an
  operation, under the backoff policy.
- **shuts down on SIGTERM/SIGINT**: graceful `down` (backend drain
  covenant, §4), then exit 0 — `docker stop` is prompt.
- **audits**: every daemon-driven start, restart, and gave-up appends to the
  audit log.
- **owns no product state and hosts no agents** — it lives entirely outside
  the product process (the one-process rule stands; this is a deployment
  supervisor, not a gateway daemon). It spawns services exactly as the CLI
  does: pidfiles, logs, argv wiring.

The CLI stays the only restart surface: `restart backend` keeps its guard,
spill, journal restore, and the detached `__finish-restart` finisher that
survives its caller's death — load-bearing, since the requesting agent
session lives inside the backend being restarted. `restart web` covers
frontend changes. No new restart API.

## 8. Code root, serve modes, and flavors

The code base is a **configured root**, not a layout convention — git-owned
from outside, unlike every volatile layer: `PI_STUDIO_APP_DIR` env >
`settings.json` `appDir` > default `~/.pi-agent-studio/app`, holding the
product pair (pi-agent-studio + StudioFramework — web runs vite from source
and consumes the framework through the `@sf` alias). Restarts run the code
as it lies on disk; the daemon never fetches, pulls, or builds on its own.

Serve modes resolve `PI_STUDIO_SERVE` env > settings `serve` > default
`source` and shape the whole lifecycle:

- **source** — backend on loopback + vite on the web port (the two-service
  stack); frontend edits land without a rebuild.
- **dist** — the stack is **backend-only**: `up` spawns the backend bound to
  `0.0.0.0` on the web port with env `PI_STUDIO_SERVE_DIST=1` (it serves
  the built `dist/`); the backend pidfile records the web port, no
  web/vite pidfile or process ever exists, and `up/down/restart/kill/status/
logs web` refuse (exit 2) naming the mode. `restart backend` keeps the
  drain covenant unchanged. The daemon supervises the same single-service
  shape through the identical `up` path.

Two first-class flavors:

- **cockpit** — the code root points at the bind-mounted workspace: agents
  edit the very code the daemon serves, and a hot restart picks up the
  latest code on disk. Frontend edits land without a rebuild; deep vite
  config or dependency changes take `restart web`.
- **deploy** — the image bakes the pair and builds `dist/`; the code root
  ENV points at the baked path and the flavor runs serve mode `dist`
  (Dockerfile `ENV PI_STUDIO_SERVE=dist`, compose `PI_STUDIO_SERVE: dist`);
  updates ship as a new image.

Compose contract (`dockerfiles/pas/`): both flavors run `command:` = the CLI
`daemon`, `init: true`, `restart: unless-stopped`, `stop_grace_period: 90s`
(the daemon's graceful drain needs up to ~70s; docker's 10s default would
degrade SIGTERM to SIGKILL), a healthcheck on
`http://127.0.0.1:17000/api/health`, XDG-state named volumes, `mem_limit
8g`. Cockpit: the dev-stage image plus the workspace mount and docker socket
(the `env` tool's sandboxes), code root at the mounted pair. Deploy: the
deploy-stage image, pair baked, no code mounts. The shell-loop entrypoint
and the `docker exec pkill` hot-reboot procedure are retired for these
containers — restart is the CLI's job.

## 9. Service-side config surface

Every backend tunable resolves argv > env > default (argv flags are what the
CLI passes; env is the container/manual channel):

| argv flag | env fallback | default | behavior |
|:--|:--|:--|:--|
| `--port` | `PI_STUDIO_PORT` | `7494` | backend bind port |
| `--host` | `PI_STUDIO_HOST` | `127.0.0.1` | loopback bind; the web /api proxy is the only intended entry |
| `--sessions` | — | data home `sessions/` | sessions root (`PI_CODING_AGENT_SESSION_DIR` derives from the XDG map) |
| `--cwd` | — | home | new-chat working dir (`NEW_CHAT_CWD`, default home; the deployment pins it via settings `cwd`, passed as argv) |
| `--db` | `PI_STUDIO_DB_PATH` | data home `studio.db` | SQLite journal location |
| `--spill` | `PI_STUDIO_SPILL_PATH` | — | legacy: a leftover `backend-spill.json` here is imported into the journal once on boot |
| `--states` | — | data home `studio-session-states.json` | legacy states import / stub-mode persist |
| — | — | next to the journal | `peak-hours.json` store location |
| — | `PI_API_PROXY` | `http://127.0.0.1:7494` | web proxy target (manual/container); CLI-spawned webs take it from the pid-matched pidfile record instead |
| — | `PI_STUDIO_CACHE_MAX_BYTES` | 128 MB | session-parse cache budget, LRU whole-file eviction |
| — | `PI_STUDIO_DRAIN_MS` | 45000 | SIGTERM drain deadline; CLI stop grace = deadline + 20s |
| — | — | `nudge` | interrupted-run resume mode is fixed at `nudge` |
| — | `PI_STUDIO_CLIENT_MODULE` | — | test seam: ESM module exporting `createClient()` replaces the registry (check suites; passes to CLI-spawned backends via inherited env) |
| — | `PI_SDK_DIR` / `PI_REAL_SDK_DIR` / `STUB_*` | — | SDK resolution and stub-SDK state (test seams; inherited, never injected) |
| web only | `PI_STUDIO_WEB_HOST` / `PI_STUDIO_WEB_PORT` | settings `host` / `webPort` (`0.0.0.0` / `17000`) | web bind host / port, beneath args and above settings |

## 10. `doctor` checks

| Check | Err/Warn |
|:--|:--|
| Node version ≥ expected major | err |
| Web port free or owned by us (pidfile + health) | err (foreign) |
| Tracked PIDs alive | warn if dead |
| Stale pidfiles (dead PID) | warn, auto-fixable via `--fix` |
| Backend `/api/health` (heap %, RSS %) | err unreachable; warn heap ≥85% / RSS ≥80% |
| Live agent count on the backend | info (context for restarts) |
| Heap snapshot files present | warn, auto-fixable via `clean` |
| Pair integrity: `../StudioFramework/src` resolvable, `node_modules` present | err |

## 11. UX & shape

- Shape: ESM bin `bin/pi-agent-studio.mjs` + modules in `bin/lib/`
  (`stack`/`proc`/`manage`/`ui`/`migrate`/`daemon`); npm script
  `npm run pi-agent-studio -- …`. Zero runtime deps beyond Node built-ins +
  the SDK import in the backend.
- State: pidfiles, per-service logs, and the single-writer lock in the state
  home; `settings.json` in the config home (PAEP-0010). Logs are append-only
  (no rotation — delete via the state home if needed); `status` detail reads
  the backend's `/api/health` JSON (agent count, rss, sse clients);
  `clean --snapshots` removes `Heap-*.heapsnapshot` leftovers.
- Human tables by default; `--json` everywhere; `up` emits ndjson events
  `{"event":"starting","service":"backend"}` …; `--quiet` for scripts;
  colors auto-off when not a TTY or `NO_COLOR`.
- Prompts default to the safe answer; `--yes` bypasses prompts (non-TTY
  guard refusals still require explicit `--yes`).
- Exit codes: `0` ok · `1` failure · `2` usage · `3` health timeout ·
  `4` port conflict · `5` guard refusal · `130` interrupted.
- CLI-spawned backends bind `127.0.0.1` (override with `PI_STUDIO_HOST`);
  web binds per settings (`host`, default `0.0.0.0`).
- Regression: `npm run check:cli` pins the single-stack surface (up/down,
  restart guard exit 5, drain/spill/restore, port reuse on restart, partial
  down, full teardown, fixed ports) — it never binds the product ports;
  `npm run check:daemon` pins the daemon lifecycle (boot, crash-restart,
  retry budget, gave-up, signal shutdown, non-interference with an in-flight
  CLI restart); `npm run check:staticserve` pins static serving plus the
  dist serve-mode deployment (backend-only shape on the web port,
  mode-naming refusals, a source-mode control).

## 12. Example sessions

```
$ pi-agent-studio up
  backend  pid 51044  :7494   /api/health ok
  web      pid 51082  :17000  http://127.0.0.1:17000

$ pi-agent-studio status
  SERVICE   PID     STATE  PORT   DETAIL
  backend   51044   up     7494   2 agents (1 running) · rss 412 MB · 3 sse
  web       51082   up     17000

$ pi-agent-studio restart backend
  ⚠ no backend code change since start — restart refused (exit 5); --yes overrides

$ pi-agent-studio down              # web then backend; the backend drains + spills
$ pi-agent-studio daemon            # container entrypoint: bootstrap + supervise
```

## 13. Scheduler (`jobs`)

General-purpose job scheduler, backend-owned. Jobs live in the journal
(`studio.db`: `jobs` + `job_runs` tables), so they survive graceful and
SIGKILL restarts identically — same covenant as the prompt queue.

- **Schedule types**: `once` (absolute `runAt` epoch-ms — e.g. "send this
  off-peak tonight"), `cron` (5-field, server-local time — e.g. nightly
  maintenance) and `nonpeak` (no cron of its own: runs once a day, at the
  first moment the job's model is outside its peak windows — requires a
  `--model`; a new or re-enabled job fires at the next open moment). A due
  occurrence that lands inside a peak window (catalog changed after
  scheduling) defers to the next open moment.
  Hand-rolled parser, no new dependencies.
- **Trigger**: 30s stateless tick + an armed `setTimeout` to the earliest
  `next_due` (`.unref()`'d) + boot catch-up. The tick re-derives everything
  from the clock and the journal, so restarts, clock jumps and lost timers
  self-heal; the timer only adds promptness.
- **Delivery**: a fired job resolves its target session and calls
  `registry.prompt()` — the fired prompt becomes a normal `queue_items` row
  and inherits drain/recover/watchdog semantics. `job_runs.queue_item_id`
  links the history row to the queue item.
- **Targets**: existing session file, fresh session per run (`new`), or one
  session per cwd (`reuse`). `--model/--think` apply prefs to freshly
  created sessions.
- **Concurrency**: simultaneous runs go through a governor — a global cap
  (default 2), a per-provider cap (default 2) and a per-model cap (default 1)
  — so bursty schedules can't hammer one provider or drain the container.
  Caps are journal-backed scheduler config (defaults 2/2/1), edited only in
  the Scheduler panel's "Concurrent Job" subsection and applied at runtime
  via `Scheduler.setLimits` — no env vars.
  A due run that can't get a slot stays due and fires when one frees
  (completion-triggered tick); a manual `jobs run` queues behind the same
  slots in the background.
- **Missed periodic runs** (backend down across occurrences): per-job
  `--missed coalesce` (run once on catch-up, default) or `skip` (advance to
  the next occurrence, record a `skipped` run).
- **Manual `jobs run <id>`** fires without touching the schedule. The fire
  returns the run id immediately (the run sits `queued` through slot wait
  and delivery); delivery continues in the background. `--wait <sec>`
  follows the run and reports its terminal status (default 600s,
  `--wait 0` exits right after firing).
- **Once jobs** auto-disable after firing (kept for history); re-enabling
  recomputes `next_due` (a past `runAt` means "next tick").
- **Boot sweep**: run rows stuck `queued` from a previous boot are marked
  `interrupted` (their prompt may still have been replayed by journal
  recovery via the queue item).
- **Surfaces**: `pi-agent-studio jobs …` CLI (humans + agents), the Scheduler workspace
  tab in the web UI (JobsTab table: enable toggle, run-now, history, edit;
  JobDialog popup for CRUD), SSE
  `job_event` for live updates, REST under `/api/jobs`.

Check suite: `npm run check:scheduler` (cron math, fire/advance, missed
policies, run-now, restart catch-up, boot sweep, timer).

## 14. Peak hours (`peak-hours`)

Rate-limit windows per model, backend-owned (`peak-hours.json` next to the
journal, written through the running backend's `/api/peak-hours`). The UI
surface lives in the Model menu (Model Catalog right panel + the Peak Hours
tab); the CLI is the batch/agent surface.

- **Window model**: `--start/--end` are HH:MM on the `--offset` clock
  (`UTC+8`, `+8`, `-5:30`, or raw minutes; default UTC); the backend stores
  canonical UTC minutes plus the display clock. A window may wrap midnight.
  `--start` must differ from `--end`.
- **Weekdays**: `--weekdays <spec>` scopes the window to specific days —
  `mon-fri` | `mon,wed,fri` | `1-5` | `sun` | `weekend` | `all` (default
  `all`). Days are counted on the window's own clock (the `--offset`
  clock), so a UTC+8 window peaks on Beijing days; a window wrapping
  midnight needs its tail day included too (Mon 22:00–02:00 covering
  Tuesday 01:00 wants `mon,tue`). Weekdays take part in the
  identical-window guard: same clock, different days = distinct rules.
- **Targets**: `--model <provider/model>` (or `--provider <id>` +
  `--model <id>`) for one model, or `--provider <id>` alone to fan out over
  every model of that provider in the live catalog (`GET /api/models`).
  Fan-out is **idempotent**: models that already have an identical window
  are reported as skipped, so re-running converges instead of failing.
- **`list [--provider <id>]`** prints id, model, window (display clock),
  UTC equivalent, days, enabled state, note. `--json` emits the raw entries.
- **`rm`** deletes by entry id, by `--key <provider/model>`, or every window
  of `--provider <id>`; reports how many were removed.
- **`enable|disable <id>`** toggles without editing.
- Errors: exit 2 for usage problems (bad HH:MM, unparseable or ±12h+
  offsets, unknown provider with no catalog models), exit 1 for backend
  failures; the backend re-validates everything (identical-window guard,
  note length, offset range).

Example — rate-limit window for a whole provider, working days only:

```
$ pi-agent-studio peak-hours add --provider zai-coding-cn \
    --start 14:00 --end 18:00 --offset UTC+8 --weekdays mon-fri
created zai-coding-cn/glm-4.7 — (UTC+8) 14:00-18:00 · Mon–Fri
…
10 created, 0 skipped, 0 failed
```

Check suite: `npm run check:cli` (add/list/rm/enable/disable, offset
parsing, canonical UTC round-trip, idempotent fan-out).
