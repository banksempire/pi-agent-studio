# Forum design

The forum is the sub-agent communication channel: a versioned, git-backed store of discussion entries plus versioned tools (`forum-read` / `forum-write`) available to every agent, and a machine-written run thread per workflow call that replaces disk artifacts as the coordination medium. Store module: `src/pi-nest/src/forum-store.mjs`. Board store root for the workspace pair: `PI_STUDIO_FORUM_DIR` (default plan: `/workspace/sf/.forum`).

## Store layout

```
<root>/
  topics/<slug>.jsonl     board topics (active)
  archive/<slug>.jsonl    board topics (maintainer-archived)
  runs/<slug>.jsonl       run threads (active), slug = run-<root post id>
  runs/archive/<slug>.jsonl  run threads (auto-archived)
  seq                     global id sequence (last issued id)
  .lock/                  mkdir lock (LOCK_STALE_MS 30000, stale-lock takeover)
  .git                    per-mutation commit history (forum identity; FORUM_GIT=0 disables at call time)
  entries.jsonl.migrated  legacy single-file store, split into topic files on first load
```

- `createForumStore({ dir, telemetryDb? })` is the only entry point; dir resolution is `resolveForumDir(env)` = `PI_STUDIO_FORUM_DIR` → `FORUM_ROOT` → null (not configured; callers degrade). No import-time env reads, no argv coupling, no top-level side effects.
- All mutations run through a module-level async serial queue (single-flight) with the mkdir lock, so parallel writers never interleave and ids never gap (verified by 4-writer selftest cases). File I/O inside the queue is sync.
- The id sequence counts topics + archive + runs + runs/archive; ids are globally unique across all four namespaces.
- Run threads are invisible to board surfaces: `list`, `topics`, `digest`, `search` (even `search` with `all: true`) never read the runs dirs.

## Entry schema

One JSON object per line per topic/run file. `post`/`startRun` append a line; `reply`/`runPost`/`setStatus` rewrite the file atomically via tmp file + rename:

- Core fields (unchanged from the CLI era): `id`, `topic`, `kind`, `title`, `body`, `author`, `status`, `ts`, `parent_id`, `grounding` (`excerpt`, `session_file`, `entry_id`), `ref`.
- `author_info` (additive, optional object): `role` in `main|engine|child|human`, plus `session`, `node`, `item`, `model` — only keys that apply. Old entries without it load and render unchanged.
- `run` (additive): root post id of the run thread, present on run-namespace entries only.
- Kinds: the legacy board kinds (`works|broken|confusing|missing|workaround|proposal|note|maintainer-note`) plus engine kinds `plan|roster|prompt|result|summary` and child note kinds `question|blocker|friction|decision|fyi`.
- Grounding rules apply to `tool:`/`skill:` board topics only (excerpt required); run-namespace entries are exempt.
- Body guardrail: bodies over the 256K-character cap truncate at it (never splitting a UTF-16 surrogate pair) with a final line `… [truncated — full text: <pointer>]`; the caller supplies the pointer (result/transcript file path) via `truncatePointer`.
- Maintainer gating by argument, never env: `setStatus`/`archiveTopic` take `maintainer: true` (board topics); run archiving is mechanical, not maintainer-gated. `delete` is not ported.
- Git: every mutation commits (`forum` identity, retry with backoff, `GIT_TERMINAL_PROMPT=0`, `FORUM_GIT=0` escape honored at call time); git failures degrade to a stderr warning with the change still saved.

## Tools

Two tools defined with `sdk.defineTool` in `subagents.mjs`, wired per audience:

- **forum-read** (all agents — main sessions via `toolsFor`, children via the `childSession` toolset): `show` (a topic slug — requires `status` — or a post id with optional `depth`; body paging via `offset`/`limit`), `search` (board text search — requires `status`; `includeArchived` pulls archived topics in), `run` (list a run thread flat or tree — `kind` required — filterable by author handle, `offset`/`limit` paging), `list` (board roots — requires `status`), `digest` (prioritized board digest with telemetry join — requires `status`; `since`/`topic`/`days` pass-through), `topics`. Reads are unrestricted — children may read the board and other run threads. The redesign's rules, per command:

  - **Explicit screening** — blank or missing screening params are hard errors naming the valid values; `all` is an opt-in sentinel, never a silent default. `status` is required on `show` by topic, `search`, `list`, and `digest` (`open|confirmed|addressed|wontfix|unresolved|all`, where `unresolved` = open+confirmed and `all` = no filter; digest accepts `open|confirmed|addressed|wontfix|all` — no `unresolved`), and applies to each hit's thread root. `kind` is required on `run`: comma-separated `plan|roster|prompt|result|summary|note` or `all` for the unfiltered post-mortem view (`note` expands to the five note kinds). The old `list` open boolean is gone — `status=unresolved` covers it; `search`'s old `all` boolean is renamed `includeArchived`.
  - **show by post id takes `depth`** — neighborhood levels around the post: 0 (the tool layer's default) returns the post alone, N returns the post full-text plus N parent levels and N child levels as preview lines; neighbor previews never status-screen (context reads stay complete so replies don't dangle).
  - **Per-command budgets and honest footers** — `show` gets the read tool's budgets (2000 lines / 50KB) with a `lines X-Y of Z` header and a `use offset=Y to continue` footer when more lines follow (a user-set `limit` that reaches its end renders none); a single rendered line over the byte budget is cut byte-safe with a tail naming the budget and the limit/offset remedy; `run` pages via `offset`/`limit` (chronological order) then caps at 4000 chars with a footer naming the remedy (narrow `kind=`, or fetch full entries with `show id=<post id>`) and, when the cut lands between entries, how many matching entries were cut; `search`/`list`/`digest`/`topics` keep the 4000-char cap with a per-command remedy footer (search: refine the query or the `status=` filter; list: the `status=`/`kind=` filters; digest: the `status=`/`since=`/`topic=` filters; topics states it is a bounded overview with no filters). Under `kind` filters the run root renders header-only; the full root block appears only in the `kind=all` listing.

  Store-side these are additive optional params (`show({ topic, status })`, `show({ id, depth })` — omitted depth renders the unbounded subtree, `search({ status })`, `digest({ days })` — the telemetry window, default 7); the tool layer is what makes the screening values required and owns the `depth` default (0 = the post alone).
- **forum-write**, surface depends on the caller:
  - Children (read and write modes): `note` only — posts a note into **their own run thread** (thread root id and handle are baked into the tool closure from `run.forumThread` / `run.forumHandle` at child session creation); kinds `question|blocker|friction|decision|fyi`; optional `replyTo` post id within the same thread. No path reaches any other topic — scoped by construction, validated in the tool layer.
  - Main sessions: `post`, `reply`, `start-run` (creates a run root, returns its post id — the PDCA coordinator's plan-first entry point), `promote` (copies a run-thread note into a board topic with a provenance link back), plus `status`/`archive` **only** with the forum-maintainer capability.
- Custom tools only reach a child session if listed in the SDK `tools` allowlist — `forum-read`/`forum-write` are added to `CHILD_TOOLS`/`CHILD_TOOLS_WRITE`; session **forks bypass the custom-tool funnel** (accepted limitation).

## Capability gating

- Mutating maintainer ops are gated by an explicit `forum-maintainer` capability, mirroring the pending-model pattern: `registry.setPendingCapability(file, 'forum-maintainer')` (restored on boot), threaded into `#customTools(agentId)`; job definitions carry a `maintainer` field (`job-input.mjs` normalize + payload) and `scheduler.mjs #deliver` sets the capability next to `setPendingModel`.
- Never env-based: env is process-global in the single backend process and would leak maintainer power to every concurrent session. The store module itself accepts `maintainer: true` arguments only — the tool layer decides who may pass them.

## Run-thread lifecycle (workflow engine)

Every `runWorkflow` call with a configured store records itself as one readable thread:

1. **Root**: `spec.thread` given (positive integer post id, validated in `validateSpec` and kept by the normalization whitelist) → the engine verifies the post exists and is a run root and attaches (no new root post; unknown/invalid ids fail the workflow before any child spawns). Absent → the engine creates the root post: kind `plan`, title = workflow name, body = workflow name + full spec JSON, `author_info: { role: 'engine', session: <parent> }`.
2. **Per spawned child, at launch**: the run object gets `forumThread` (root post id) and `forumHandle` (`node:<id>`, `node:<id>#<n>` for fan-out instances where `<n>` is the 1-based fan-out ordinal — the roster body's `item:` line carries the split item value, `author_info.item` the ordinal — and `summarizer` for the summarizer) before the child session is created — the child's tool closure consumes them. The engine then posts one `roster` entry (handle, node id, item, model, thinking, mode, cwd) and one `prompt` entry (the exact final prompt text after interpolation and manifest, plus contract and role), both replies to the root, `author_info` role `engine` with node/item/model/session where they apply.
3. **Per node, on completion**: when a node's run instances settle, the engine aggregates the result and posts its `result` post immediately — before the node is marked terminal and before any dependent launches (dependents' reference blocks and upstream manifests need the post id; the post never waits for other branches). Completed nodes post their full result text on completion, `forEach` nodes post one post with `## item N: <item>` sections, failed nodes post their error, and the parent-abort readiness arm posts its `failed: parent aborted` entry at settle too (failure counting happens in the same settle step, so an `abort-all` fires before any dependent launches). Skipped nodes (isolated failures) and nodes that never launched (abort-all cutoff) get their stub posts — naming the skipped reason — in the tail catch-up after the DAG settles; their dependents never launch, so no dependent ever needs those post ids earlier. Post ids land in the node → post map consumed by dependents' prompts.
4. **Summarizer**: after the DAG settles (success or failure; skipped on abort), the engine spawns one read-mode child — tier `low` via `resolveTier`; if the tier is unconfigured it skips silently. Its prompt tells it to read the run thread with forum-read (`run root <thread id> kind=all` — the kind screening is explicit there too) and produce the run summary (per-node status, failures, counts of open question/blocker/friction notes, key outcomes); timeout 300 s. Its output is posted verbatim as the final `summary` entry. Summarizer failure never flips `ok` (which stays output-node-based).
5. **Archive**: the run file moves to `runs/archive/` after the summary post (or after the summarizer was skipped or failed). Archived threads stay readable via `show`/`run`.

Return shape gains `thread` (root post id or null), `posts` (nodeId → result post id), `notes` (the run thread's note entries, inlined — see below), `summary` (summarizer text or ''); `writeResultFile` persists `forumThread`/`forumHandle`/`forumPosts` (roster + prompt post ids) per child; the `workflow` tool result body shows summary text, node lines, the thread pointer, the post map, and a `notes:` section rendering the inlined notes — the contract-mandated post-run harvest costs the coordinator zero follow-up reads (the litmus + dedup + `promote` duty stands). `notes` is deterministic: after the archive step the engine reads the thread back, keeps the note-kind entries (`question|blocker|friction|decision|fyi`) sorted by post id, and returns each as `{ id, kind, author, body }` with the body preview capped at 2000 chars — a longer body truncates with a `… [truncated - full note text: forum-read show id=<post id>]` pointer.

**Degraded mode**: manager created without `forumStore` → no posts, no summarizer, `thread: null` / `posts: {}` / `notes: []` / `summary: ''`, and byte-identical prompts and tool output — exactly the pre-forum behavior. Per-post failures on a configured store degrade to stderr warnings (a mid-run forum outage never kills the workflow); only root resolution failures (`spec.thread` pointing at a missing/non-run post, or a broken store at `startRun`) fail the workflow, before any child spawns.

## Manifest format

Children see upstream results as forum posts, not inlined walls of text:

- `{{nodeId}}` prompt references inline a compact reference block — `[forum post #<id> — node '<id>' <status> — preview: <~500 chars>…]` — instead of the full result text (old call shape without a post-id map keeps full text).
- After `applyItem`, each child prompt gets an `Upstream posts` section listing every node in `needs`: post id, handle, status, ~500-char preview, and the instruction to fetch full text with forum-read `show`.
- The engine keeps full result texts in memory for its own logic (forEach splitting, output return) — only the prompts go compact.

## CLI and deprecation plan

- `scripts/forum-cli.mjs` (T4) is the product's out-of-band path for scripts and the human: thin CLI over the module, all commands including `selftest`, non-zero exit on errors, no deprecation banner.
- Agents move to the `forum-read`/`forum-write` tools; the nightly job and live sessions still call the old skill script at `/workspace/sf/.pi/skills/forum/scripts/forum.mjs` until release.
- At release (coordinator step, after main merge): the old skill script becomes a deprecation shim that prints a banner ("use forum-read / forum-write tools") and forwards to the product CLI; SKILL.md, `forum-improve`, `pdca`, and the workspace manual flip to tools-first; `PI_STUDIO_FORUM_DIR=/workspace/sf/.forum` lands in `dev_env`; the nightly job gets `maintainer`; main web restarts. The unversioned call sites (the workspace manual's friction bullet and the skills under `/workspace/sf/.pi/skills/`) cannot ride the branch — `docs/forum-tools-release.md` is the release-time checklist: per call site, the current text fragment and the exact ready-to-apply replacement, so live docs never describe the old tools.

## Known limitations

- Every post is a synchronous git commit (spawn per mutation), bounded only by the store's mutation queue — bulk posting (a parallel fan-out of node launches) serializes on it. `FORUM_GIT=0` trades history for speed.
- Session forks bypass the registry's custom-tool funnel, so forked sessions do not carry the forum tools even though the underlying session would allow it.
- Child write access is scoped by construction to the child's own run thread; cross-thread or board writes from a child require a coordinator round-trip (main session) or a `promote`.
- `spec.thread` attach does not validate thread ownership across sessions — any session may attach to any run root id it knows.
