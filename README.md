# pi-agent-studio

Web UI for the **pi agent**, built on the [StudioFramework](../StudioFramework/) UI
framework (Vue 3 + TypeScript, single-JSON layout).

## Status — live

The Chat app is wired to the **real pi agent**:

```
APP: Chat
    Section: Chat
        Subsection: Chat History   → real sessions from ~/.pi/agent/sessions; click opens the window
        Subsection: Sessions       → sessions with an open view or generating in the background
```

- **Real chat history** — session files on disk are parsed and rendered
  (user messages, assistant replies, thinking blocks, tool calls + results,
  compaction summaries).
- **Real agent** — sending a message runs the pi agent in-process (pi SDK),
  the reply streams into the window live; tool executions show up as they
  run. The TUI-live session appears with a 🔒 read-only banner (never
  prompted from two places at once). The lock **follows the TUI lifecycle**:
- **Closing a tab closes only the view** — a running chat keeps generating
  in the backend; the Sessions list shows `running · bg`.
- **Right panel** — live session stats of the activated chat window (like
  `/session`): model, tokens in/out, cost, duration, cwd, message count.

## Running

One stack, run through the CLI (never by hand):

```bash
node bin/pi-agent-studio.mjs up      # backend (loopback, default 7494) + web (vite, settings webPort, default 17000)
```

Open http://localhost:17000. Volatile state lives at the XDG homes
(`$XDG_CONFIG_HOME/pi-agent-studio`: settings + the SDK agent profile;
`$XDG_DATA_HOME/pi-agent-studio`: sessions, journal, forum store;
`$XDG_STATE_HOME/pi-agent-studio`: logs, audit, pidfiles;
`$XDG_CACHE_HOME/pi-agent-studio`: ephemera). The code base is the
configured app dir — `PI_STUDIO_APP_DIR` env > settings `appDir` >
`~/.pi-agent-studio/app` — holding this repo plus the StudioFramework
sibling (the `@sf` alias); vite consumes the framework from source, so edits
to either repo hot-reload in the same server.

Services are wired via argv only (`--port`, `--sessions`, `--cwd`, `--db`,
`--spill`, `--states`) — nothing is injected into their environ. Env
remains the manual/container channel for the service-side knobs:
`PI_STUDIO_PORT` / `PI_STUDIO_HOST` (backend bind), `PI_STUDIO_WEB_PORT` /
`PI_STUDIO_WEB_HOST` (web bind), `PI_STUDIO_DRAIN_MS` (SIGTERM drain
deadline, default 45000), `PI_STUDIO_SERVE_DIST` (force static serving on
`=1` / off `=0`; default auto-detects a built `dist/`), `PI_SDK_DIR` (test
seam — default resolves the pinned dep `@earendil-works/pi-coding-agent`
from this checkout's `node_modules`; no global pi install). On SIGTERM the
backend drains running prompts (aborting at the deadline), spills queued
prompts to the journal and exits 0; on boot the journal restores them
identically after graceful and SIGKILL restarts.

Two serve modes — `PI_STUDIO_SERVE` env > settings `serve` > `source`:

- **source** (default): the two-service stack above — vite serves the
  frontend from source on the web port and proxies `/api` to the backend.
- **dist**: backend-only — the backend binds `0.0.0.0` on the web port with
  `PI_STUDIO_SERVE_DIST=1` and serves the built `dist/` (`npm run build`);
  no vite service exists (`status/restart/down web` refuse naming the mode).
  The deployment image bakes the pair and runs this mode
  (`dockerfiles/pas/`).

The deployment daemon — `pi-agent-studio daemon` — is the container
entrypoint (compose contract in `dockerfiles/pas/`); agents restart services
through the same CLI (`restart backend` keeps the drain covenant,
`restart web` covers frontend changes).

TUI lock lifecycle (polled every 3s): TUI running → its session is locked;
TUI exits → lock released; a (new) TUI starts → lock re-engages on that
TUI's session (found via the TUI's cwd-encoded sessions dir, falling back
to the freshest session file; a TUI resuming an existing session is caught
when it first writes to it).

## Architecture

| Path | Role |
|:---|:---|
| `server/index.mjs` | Dependency-free Node backend, one process: HTTP+SSE API, session-file parsing, and the agent runtime (`src/pi-nest/src/` — registry with per-agent FIFO queues, drain/spill for graceful restart, slash catalog) via the pi SDK |
| `src/layout/app.layout.json` | Single JSON: menu, docker (Chat app), left panel (Chat History + Sessions), right panel (Session Stats), workspace, status bar |
| `src/shell/StudioShell.vue` | Root shell: mounts the framework with the app layout, handles actions (New Chat…) |
| `src/store/chat.ts` | Store: real backend client (fetch + EventSource), workspace-API binding, live message merging |
| `src/components/ChatWindow.vue` | Tab content: real messages, thinking/tools rendering, streaming cursor, stop/abort |
| `src/components/ChatHistory.vue` / `ChatSessions.vue` | Custom panel components (click to open) |
| `src/components/SessionStats.vue` | Right-panel live stats (`session-stats`) |

StudioFramework source is consumed via the `@sf` vite alias
(`../StudioFramework/src`) — edits to either repo hot-reload in the same
server. When a framework feature is missing, change it there (the framework
must stay generic; all pi-specific content lives in this repo).
