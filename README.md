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

Two processes, both served from `/workspace/sf`:

```bash
npm run server   # backend (HTTP+SSE + agents in one process): → 127.0.0.1:7494
npm run dev      # frontend: vite → 0.0.0.0:17000 (proxies /api → 7494)
```

Open http://localhost:17000. Backend config resolves argv > env > default —
the CLI wires services via argv (`--port`, `--sessions`, `--db`, …) and injects
one env var, `PI_STUDIO_DIR` (the instance's layout root). For manual/container
starts, env works directly: `PI_STUDIO_DIR` (the one product env var — the
state root, default `~/.pi-agent-studio/`; every state path derives from it),
`PI_STUDIO_PORT` (7494), `NEW_CHAT_CWD` (new-chat working dir, default home —
`PI_STUDIO_CWD` is removed; instances pin the cwd via instance config, passed
as `--cwd`), `PI_SDK_DIR` (test seam; default resolves the pinned dep
`@earendil-works/pi-coding-agent` from this checkout's `node_modules` — no
global pi install), `PI_STUDIO_DRAIN_MS` (grace period for in-flight prompts
on SIGTERM, default 45000), `PI_STUDIO_SPILL_PATH` (override for where queued
prompts are spilled across a graceful restart; default derives from the layout
root). On SIGTERM the backend drains running prompts
(aborting at the deadline), spills queued prompts to disk and exits 0; on
boot a leftover spill file is consumed and the queued prompts resume.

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
