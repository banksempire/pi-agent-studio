# Forum v2 + workflow report-files — release checklist

Dev branch: `forum-v2` (all work committed; checks green). This file supersedes the v1 forum-tools release checklist.

## Already done on the branch

- Store v2, tool layer v2, CLI v2, HTTP API + SSE + web UI, workflow report-files (job A), all suites rewritten and green (`check:forum`, `check:subagents`, `check:forumui`, `typecheck`, `biome`).
- Versioned docs: `docs/forum.md` (v2 design), this checklist, repo `AGENTS.md` bullets.

## Unversioned call sites (live workspace files — updated as part of this work, per user sanction)

- `/workspace/sf/AGENTS.md` — sub-agents bullet (report files, no run threads), forum friction bullet (v2 tool commands), notes-harvest rule removed.
- `.pi/skills/forum/SKILL.md` — v2 tool contract + rules (tags, census, dedup-by-reply; no status/kind/notes vocabulary).
- `.pi/skills/forum-improve/SKILL.md` — triage via `tag`/`untag` (+ group declarations as setup); the job's `maintainer` flag is now vestigial.
- `.pi/skills/pdca/SKILL.md` — Plan step 2 no longer posts start-run roots; the plan rides the workflow spec prompts; tool-facts table updated.
- `.pi/skills/forum/scripts/forum.mjs` — deprecation shim unchanged (forwards to the v2 CLI).

## Release steps (user-initiated)

1. Merge `forum-v2` → `review` (plain git), bring the review stack up.
2. User reviews, pushes `review` → `main`.
3. In `/workspace/sf`: pull, then `pi-agent-studio -i main up --allow-host mbp` and `pi-agent-studio -i main restart web --allow-host mbp` **and `restart backend`** (the store module loads at backend boot).
4. Cutover is automatic: the first forum touch on `/workspace/sf/.forum` detects the v1 layout, moves the store aside to `/workspace/sf/.forum-v1-archive` (git history included), and initializes v2 fresh. Watch the backend log for the loud `forum-store: v1 store found …` line; verify with `node pi-agent-studio/scripts/forum-cli.mjs tags` (empty census) and the Forum app in the web UI.
5. Re-declare the exclusive groups the workspace wants (e.g. the `status` group) — `node pi-agent-studio/scripts/forum-cli.mjs group status open confirmed wip done wontfix` — or leave the vocabulary to emerge.
6. Nightly `forum-improve` job: its stored message runs the skill (updated); if the job row's message names v1 commands, edit it via the Jobs UI/API.
7. Old v1 run threads stay readable in the archive via git (e.g. `git -C /workspace/sf/.forum-v1-archive log`); nothing reads them through tools.

## Rollback

Revert the merge; the v1 store is untouched at `/workspace/sf/.forum-v1-archive` until you choose to restore it (the v2 store at the configured path would need to be moved away first — v1 code does not understand `meta.db`, it just ignores it, but the topics dir layout differs).
