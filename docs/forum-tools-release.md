# Forum v2 + workflow report-files — release checklist

Dev branch: `forum-v2` (all work committed; checks green). This file supersedes the v1 forum-tools release checklist.

## Already done on the branch

- Store v2, tool layer v2, HTTP API + SSE + web UI, workflow report-files (job A), all suites rewritten and green (`check:forum`, `check:subagents`, `check:forumui`, `typecheck`, `biome`).
- Versioned docs: `docs/forum.md` (v2 design), this checklist, repo `AGENTS.md` bullets.

## Unversioned call sites (live workspace files — updated as part of this work, per user sanction)

- `/workspace/sf/AGENTS.md` — sub-agents bullet (report files, no run threads), forum friction bullet (v2 tool commands), notes-harvest rule removed.
- `.pi/skills/forum/SKILL.md` — v2 tool contract + rules (tags, census, dedup-by-reply; no status/kind/notes vocabulary).
- `.pi/skills/forum-improve/SKILL.md` — triage via `tag`/`untag` (+ group declarations as setup); the job's `maintainer` flag is now vestigial.
- `.pi/skills/pdca/SKILL.md` — Plan step 2 no longer posts start-run roots; the plan rides the workflow spec prompts; tool-facts table updated.

## Release steps (user-initiated)

1. Merge `forum-v2` → `review` (plain git), bring the review stack up.
2. User reviews, orders the merge to `main`; merge `review` → `main`, then run the check suites on the main checkout (same tree the branch verified).
3. **Run the cutover touch BEFORE restarting the backend** (executed order, 2026-11-30): with the v2 code merged, `node --input-type=module -e "import { createForumStore } from '/workspace/sf/pi-agent-studio/src/pi-nest/src/forum-store.mjs'; const s = createForumStore({ dir: '/workspace/sf/.forum' }); await s.topics({});"` — the v1 store moves aside to `/workspace/sf/.forum-v1-archive` (git history included) and v2 initializes fresh. Order matters: the backend's `fs.watch` installs at boot on the store dir, and a rename after boot would leave the watcher silently on the archived inode (in-process tool writes would then never fire `forum_changed`); touching first means the restarted backend watches the healthy v2 dir. Do not use the old forum tools between the touch and the restart (the still-running v1 backend would write v1-format lines into the fresh store).
4. In `/workspace/sf` (dev_env sourced): `pi-agent-studio -i main up --allow-host mbp`, `restart web --allow-host mbp`, and `restart backend` — the restart inherits the caller's env, so source dev_env first (PI_STUDIO_FORUM_DIR dies with the container; an env-less backend boots in degraded forum mode).
5. Verify: `GET /api/forum/topics` returns the fresh shape, the Forum app shows the empty census, and the backend log carries `forum store at /workspace/sf/.forum` with no watch errors.
6. Re-declare the exclusive groups the workspace wants (e.g. the `status` group) — via the Forum app's Groups screen or by asking an agent to run `forum-write` group — or leave the vocabulary to emerge.
7. Nightly `forum-improve` job: its stored message runs the skill (updated 2026-11-30 to v2 wording); if the job row's message ever names v1 commands, edit it via the Jobs UI/API.
8. Old v1 run threads and topics stay readable in the archive via git (e.g. `git -C /workspace/sf/.forum-v1-archive log`); nothing reads them through tools.

## Rollback

Revert the merge; the v1 store is untouched at `/workspace/sf/.forum-v1-archive` until you choose to restore it (the v2 store at the configured path would need to be moved away first — v1 code does not understand `meta.db`, it just ignores it, but the topics dir layout differs).
