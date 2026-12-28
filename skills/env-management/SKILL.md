---
name: env-management
description: "Create, list and remove a dev environment — a git branch with worktrees under .branch/<name>/, its dev container and its review ports — from a host shell with one self-contained CLI. Use when an environment must be created before a loop's first ask, inspected, or torn down; the consultant runs it from its host bash, never inside a dev container."
---

# Env management

One CLI, next to this file: `node …/env.mjs <command>`. It needs the docker socket, so it runs
from a host shell — the consultant's — never inside a dev container, which has no socket.

**Workspace root.** Every command takes `[--workspace <root>]`; without it the root is found by
walking up from the cwd to a directory holding the two product repositories (`pi-agent-studio/`
and the UI framework checkout) and `.branch/`. Running from a checkout inside the workspace
resolves the same root. Without any root the command fails loud.

## add

`env.mjs add <name> [--repo <n>]... [--sandbox|--no-sandbox] [--memory <m>] [--image <tag>] [--publish|--no-publish] [--workspace <root>]`

Creates git branch `<name>` plus a worktree per selected repository under `<root>/.branch/<name>/`
(`git worktree add`; a repository without commits gets an orphan worktree, `git worktree add
--orphan -b`), copies `node_modules` into the worktrees of repositories whose settings declare
`nodeModules: true`, and — unless disabled — creates the dev container `sf-dev-<name>` and
publishes review ports. Every step rolls back on failure, including a half-created container.

- **`--repo`** repeats and accepts comma-separated values; values are discovered repository
  directory names. Repositories are discovered, never fixed: every direct non-hidden subdirectory
  of the workspace root holding `.git`, plus the nested ones under `references/`. Aliases: `pair` —
  the two product repositories, the default; `pas`; `sf` — the UI framework checkout; `qs`; `wep` —
  the proposals repository under `references/`. An unknown name fails loud listing the discovered
  repositories; a list arriving as its JSON text fails loud naming the encoding.
- **Settings** live in `<repo>/.pas/env-tool.json`, all fields optional:
  `{"sandbox": {"image": "<tag>", "memory": "<docker syntax>"}, "nodeModules": true, "ports": {"<app>": [lo, hi]}}`.
  A missing file means no settings; malformed JSON fails loud naming the file.
- **Container**: created iff a selected repository declares `sandbox.image` (first declaration
  wins; memory from the first declaration, else `8g`; `--image`/`--memory` override). `--no-sandbox`
  skips the container and every docker call (such an environment cannot be handed off
  through `ask`: a companion binds only to a running box); `--sandbox` forces one (and fails loud without an
  image).
- **The narrowed mount**: the container mounts exactly the branch directory `.branch/<name>/`
  (read-write, same path), each selected repository's `.git` (read-write, same path —
  `git worktree` requires it), and the UI framework checkout's source (read-only — the `@sf` alias
  resolves through it; always mounted, even when unselected). Nothing else of the workspace is
  visible in the box.
- **The hook**: `add` writes `.branch/<name>/.hooks/reference-transaction` (bash, executable) and
  points every git call inside the box at it through a `core.hooksPath` override (`GIT_CONFIG_*`
  container env). It refuses every ref update except `refs/heads/<name>`, `refs/heads/<name>-task-*`,
  top-level pseudo-refs (`HEAD`, `ORIG_HEAD`, …) and the local scratch refs (`refs/stash`, `refs/bisect/*`,
  `refs/rewritten/*` — `git stash`, `git bisect` and rebase stay usable) — the deletion of `refs/heads/<name>` itself (what a rename of the branch presents) is refused too — a refusal names the ref on stderr;
  the hook sees transactions only, so a copy, a rename or a local push creates its new name unrefused — and only
  inside the workspace's repositories (those whose `.git` lives under the workspace root, outside
  `.branch/`), so test fixtures are untouched. Bypassable by design; not adversary-grade.
- **Review ports**: one per app named in the selected repositories' `ports` settings, the lowest
  port of its range docker accepts (`-p <p>:<p>`, the same number inside and outside); duplicate
  app names across repositories are an error. `--no-publish` publishes nothing. Both the add result
  and `ls` list what was published. The reviewed service starts on request inside the box; suites
  publish nothing.

Results print as JSON — the add result carries the worktree paths, the container name and the
published ports. Failures exit 1 with `env <cmd> failed: <message>` on stderr.

## ls

`env.mjs ls [--workspace <root>]` — lists every `.branch` directory with its container state, the
existing worktrees and the published ports. Settings problems surface as `warning:` lines after
the list.

## rm

`env.mjs rm <name> [--workspace <root>]` — destroys the container, the worktrees and the branch
ref (`git branch -d`; an unmerged ref is refused and reported as a note, everything else still
goes). The env directory is removed when nothing but `.hooks` is left in it and kept — with the
leftovers named — otherwise.

## Self-test and live verification

- `env.mjs --self-test` — pure: docker stubs on PATH, never the real socket. Runs anywhere — a
  host shell or inside a dev box — and prints `env-management self-test OK (<n> ✓)` on success.
- `env.mjs --live` — the real-docker phase: builds a fixture workspace (under the current branch
  directory when run inside one), creates an environment through the CLI, verifies the narrowed
  mount and the hook from inside the box, and removes everything. It needs the docker socket and
  the dev image, so it runs from the cockpit; anywhere else it prints a `SKIP` line and exits 0.
