# pi-agent-studio — product manual

Task-specific manual. The workspace contract (ground rules, workflow, ports) lives in [`../agents.md`](../agents.md) and always applies. When this manual disagrees with the code, the code wins.

## Setup

- Run the stack via the CLI, never by hand: `npm run pi-agent-studio -- …` from this repo, or `node pi-agent-studio/bin/pi-agent-studio.mjs …` from the pair root. Service-lifecycle commands and rules: the `pi-studio-services` skill.
- `up`/`restart web` accept `--allow-host <name>` (repeatable or comma-separated): names are merged into vite `allowedHosts` through a generated wrapper config in the instance state dir (vite spawned with `--configLoader runner`). Defaults already allow `localhost`, `.local`, `.ts.net`; machine-specific hostnames ride the CLI — **agents must pass `--allow-host mbp` on every `up` and `restart web`** so LAN-name access keeps working.
- One process: `src/pi-studio/server/index.mjs` serves the HTTP/SSE API and owns the agent registry in-process; the agent core lives in `src/pi-nest/src/` (registry, sdk-bridge, slash, journal). No separate daemon. The journal is SQLite at `<state>/studio.db`; every queue transition is committed before it happens, so graceful and SIGKILL restarts recover identically.
- Frontend: `src/pi-studio/` (Vue). The whole UI is declarative JSON — `layout/app.layout.json` (panels bound to data providers, strict three-level hierarchy: h3 sections nest inside their owning h2's `components`, empty `components` arrays are illegal, the loader fails startup on violations) + `layout/panelData.ts` (viewmodels, action handlers, dialogs); `components/` holds workspace-tab widgets and the backend status component only. Product-specific UI never touches `StudioFramework`; framework gaps are fixed there (keep its demo + suites green). Framework-provided docker apps are builtins: **enabled by default** (an unplaced builtin is appended to the docker bar) — PAS pins the saved-workspaces app's position with `{ "builtin": "workspaces" }` in its docker array; `"builtins": { "workspaces": false }` opts out. `workspaceStorage.ts` only talks to the backend once the list panel actually renders.
- **Tab resource protocol** (StudioFramework `useTabResources` — downstream must obey): every workspace-tab widget requests its resources in `_on_tab_open_request_resources` and releases them in `_on_tab_close_release_resources`; resource-bearing state changes reload via `_on_tab_states_change_reload_resources` (diff `change.prev`/`change.next` — the hook fires pre-flush). ChatWindow owns its session's backend view subscription through it: open → `acquireChatView`, close → `releaseChatTab` (also sweeps transient never-sent sessions), session switch → release + re-acquire; the store only refcounts held files and posts `/api/events/open|close` diffs. Jobs/ModelCatalog/PeakHours tabs fetch in the open hook. Covered by `check:tabresources`.
- **Tab id ≠ session identity**: chat tab ids (`chat-tab-…`) are opaque workspace handles; the session a tab shows is `def.props.sessionId` — mutable content state (framework deep-watches `tabDefs` and fires the resource-reload hook on props identity change; auto-snapshots persist props). Never decode session ids out of tab ids; find tabs by props (`chatTabIdOf`). A lazy draft realizes via an adoption protocol: the send carries the draft id as `clientId`, `/api/new-chat` records an in-memory `clientId → file` alias (TTL ~2 min, `PI_STUDIO_DRAFT_ALIAS_TTL_MS`), `session_upsert` echoes the `clientId` while it lives, and the store's `adoptDraftSession` re-keys the draft to the canonical `encodeURIComponent(file)` id in place — migrating id-keyed UI maps and re-pointing open tabs — so realized drafts are canonical sessions and their tabs survive reloads (covered by `check:newchat`).
- Vite proxies `/api` (incl. SSE) to the backend — main: 17000 → 7494.

## pi-agent-studio CLI notes

- Config precedence: CLI args > `PI_STUDIO_*` env > instance config (`.studio/config/instances/`) > defaults. Services are wired via argv only — the CLI injects no env; env remains the manual/container channel (and the reason for the workspace strip ritual).
- `worktree add` copies `node_modules` as a real (never hardlinked) tree: hardlinked files share one backing file, and npm rewrites `node_modules/.package-lock.json` in place, so an install in one checkout would silently leak into every sibling checkout’s bookkeeping while their real package directories drift (npm then trusts the stale file and skips needed installs).
- Sub-command groups: `worktree add|rm` (no `ls`; `--purge` leaves the git ref), `jobs list|add|edit|rm|run|enable|disable|runs`, `subagents ls|gc`, `guard install`. Full design doc: `docs/cli-design.md`.
- `restart backend` reuses the recorded backend port so the running web proxy keeps working, and completes via a detached `__finish-restart` helper even if its caller dies. Other lifecycle rules: the `pi-studio-services` skill.

## Testing

Area → suite (`npm run <script>`; full list in `package.json`):

| Area | Suites |
|---|---|
| pi-agent-studio CLI | `check:cli`, `check:worktree-nm` |
| composer send/stop/queue/retry, drafts, grip reorder | `check:queue`, `check:send-stop`, `check:drafts` |
| context reload button | `check:reload` |
| image attachments | `check:image-attach` |
| image-only prompt delivery (blank text guard) | `check:image-blank` |
| new chat creation | `check:newchat` |
| workspace save/load (backend-backed, cross-frontend, CRUD) | `check:workspaces` |
| tab resource protocol (subscribe on open, unsubscribe on close) | `check:tabresources` |
| gateway message queue | `check:msgqueue` |
| chat windows / tabs / cross-window | `check:crosswin` |
| session list / sync / states | `check:sync`, `check:states` |
| pinned sessions | `check:pinned` |
| transcript rows, streaming + scroll | `check:transcript`, `check:stream-scroll`, `check:bubble-anchor` |
| action-group flash (exactly one flash per group completion, never mid-run) | `check:flash` |
| action-group toggle independence (tool/text interleaving splits one assistant message into groups that must toggle separately) | `check:workgroups` |
| transcript load race (fetch response landing on a merged session object) | `check:transcript-race` |
| message pagination | `check:pagination` |
| mobile shell | `check:mobile` |
| SSE robustness | `check:sse` |
| model picker / models API | `check:modelapi` |
| model catalog peak hours | `check:peakhours` |
| scheduler + job dialog UI | `check:scheduler`, `check:jobeditor` |
| sub-agents + workflow engine | `check:subagents` |
| sub-agent card live state + stream-order rendering | `check:subagent-card` |
| background agent swarm (spawn/status/send/stop, wakes, ttl, sweep) | `check:swarm` |
| journal drain/recover, stale-run force-settle | `check:registry` |
| tool usage telemetry (journal + registry wiring) | `check:toolusage` |
| registry open race (one session per in-flight open; lazy-draft realization) | `check:openrace` |
| restart recovery (SIGTERM/SIGKILL mid-generation) | `check:backend-restart`, `check:restart`, `check:restart-selfkill` |
| docker icon geometry | `check:dockericons` |
| types / prod build | `typecheck` (vue-tsc — plain `tsc` does NOT check `.vue`), `build` |

Conventions:

- Suites boot a private stub stack and must use `scripts/lib/suite-stack.cjs` (`spawnStackProc` + `installStackCleanup` + `sweepStaleStackProcesses` + `assertMemoryHeadroom` — startup sweep of previous-run strays, signal/exit cleanup, cgroup memory guard). The guard measures unreclaimable memory only (`anon + kernel` from `memory.stat`; auto-reclaimable page cache is excluded — free mem = real free mem + cache the OS will reclaim). Browser suites run minutes; unit-style suites are fast. Plan accordingly — one suite per command, never piped through `head`.
- Suite logs land in `/tmp/<suite>-backend.log` and `/tmp/<suite>-vite.log` — read them when a suite fails mysteriously.
- Model seams: `PI_STUDIO_CLIENT_MODULE` swaps the agent client for the stub (`scripts/lib/stub-backend.cjs`; controlled by `STUB_CONTROL_FILE`, prompts/aborts logged to `STUB_PROMPT_LOG`/`STUB_ABORT_LOG` — extend there when a suite must assert backend delivery). `check:backend-restart` / `check:restart*` use the `PI_SDK_DIR` stub SDK (`scripts/lib/stub-sdk`): real registry + real journal, prompts hang until `STUB_STATE_DIR/release` appears.

## Product behaviors (the suites are the spec — read the `check:*` sources for exact semantics)

- Composer action button is four-state (Send / Queue / Stop / Retry); typed text never interrupts a running session — Stop is the only UI interrupt path.
- Action-group flash semantics: a group's border flashes exactly once when the group truly completes (run settles, a reply text closes it, or a following user message closes it) — green, or red when any bubble failed. Never mid-run: the live tail group stays wip while the session runs, even in the gap between a finished tool and the next turn's streaming (the store's `upsert` carries merged toolCall results across same-id re-broadcasts, so the registry's turn-end replay can't reset a finished tool to pending).
- The message queue is gateway-side and durable: FIFO flushed on session-idle, edit-hold gate, drag reorder, queued compact and model changes, error pause cleared by retry.
- New Chat shows the effective default model/thinking in the Session panel's Model section; Change Model on a never-sent chat stores a client-side choice that is applied to the pending session between `/api/new-chat` and the first prompt (`check:modelapi`).
- Sub-agents: read-only child sessions by default; the `subagent`/`workflow` tool guidelines nudge agents to file grounded feedback to the workspace `forum` skill (`/workspace/sf/.pi/skills/forum`, board store `/workspace/sf/.forum/`, seeded topics `tool:subagent`/`tool:workflow`/`tool:forum`; statuses are the human's). The registry also journals per-tool usage telemetry (calls/errors per day, `tool_usage` table in `studio.db`, schema v6) which the forum skill's `stats`/`digest` join read-only next to the agents' reports. `mode: "write"` children get edit/write/bash for coding work (write children must each target their own task worktree — one writer per cwd, enforced by a governor lane — and never commit, push, or branch: the coordinator owns VCS and merges task branches back sequentially, verifying after each merge); `subagent` (parallel tasks) and `workflow` (deterministic JSON DAG — every node requires `model` + `thinking`, validated before any child spawns; no runtime replanning). Both tool calls are synchronous and blocking for the parent session — "parallel" is between tasks, never between the parent and its children. Task worktrees for the product pair: `pi-agent-studio worktree add-task <parent> <task>` — a plain git worktree branched off the parent dev branch under `.branch/<parent>/tasks/<task>/` (commit-legal per the guard; flat ref name `<parent>-task-<task>` — git forbids nesting a branch under an existing leaf name), node_modules copied from the parent pair worktree, StudioFramework sibling symlinked, no instance. Child artifacts land under `<SESSIONS_ROOT>/_subagents/`, hidden from the chat list, cleanable via `pi-agent-studio subagents ls|gc`; `result.json` records `mode` + `branch`.
- Background agent swarm: the `swarm` tool (`spawn`/`status`/`send`/`stop` ops) runs detached sub-agents that outlive the parent's tool call. `spawn` returns immediately; the backend re-prompts the parent with a `[swarm] …` user message through the durable registry queue (debounced batching) whenever an agent settles, plus a health heartbeat while agents run (`stuck` flag on event silence; per-agent lifetime TTL; per-turn timeout; per-parent wake budget — after which `status` remains the pull path). Agents are persistent child sessions: `send` continues the same context (its mailbox queues behind the current turn); a finished turn leaves the agent `idle`; `stopped`/`failed`/`timed-out`/`interrupted` are terminal — spawn a replacement, never resurrect. Parent Stop interrupts only the parent's turn (the swarm keeps running); `stop all` or closing the parent session retires it. Artifacts live under the same `_subagents/<parent>/bg<N>/` (`kind: "swarm"`, per-turn `turns[]` history); `/api/subagents` overlays live swarm rows and `gc` spares them; a backend restart marks live agents `interrupted` and wakes the parent once after journal recovery. Shares the SlotGovernor with blocking sub-agents (same per-model caps, one writer per cwd). Env: `PI_STUDIO_SWARM_MAX_AGENTS` (8), `PI_STUDIO_SWARM_WAKE_DEBOUNCE_MS` (5000), `PI_STUDIO_SWARM_HEARTBEAT_MS` (300000), `PI_STUDIO_SWARM_TTL_MS` (3600000), `PI_STUDIO_SWARM_WAKE_BUDGET` (50); per-turn timeouts reuse `PI_STUDIO_SUBAGENT_TIMEOUT_MS` / `PI_STUDIO_SUBAGENT_WRITE_TIMEOUT_MS`. Its guidelines route friction (bugs, difficulties, recommendations, feature requests) to forum topic `tool:swarm`.
- No TUI lock: the web UI can prompt any session, including one live in the pi TUI.

## Operational notes

- `doctor` orphan sweeps are registry-scoped to the instance's own pair roots — run from `/workspace/sf` for a global sweep. It also sweeps PPID-1 browser strays; some survive doctor — kill them by PID. Every CLI-initiated terminate is audited in `<state>/audit.log` (ts, reason, service, pid, caller) — check it first when a process died unexpectedly.
- OOM: the backend runs with `--heapsnapshot-near-heap-limit=2` (snapshots land in the start CWD; `pi-agent-studio clean --snapshots` deletes them after analysis). Container cgroup limit is 16 GiB.

## Repo-specific Biome overrides

`suspicious/noExplicitAny` and `suspicious/noConfusingVoidType` are off for `store/chat.ts` + `slash/commands.ts` — `any` at the backend-JSON boundary; picker callbacks may resolve to nothing or to a slash result. All other biome rules/conventions: see the workspace guide.
