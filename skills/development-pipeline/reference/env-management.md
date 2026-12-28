# Env management

One CLI, `skills/development-pipeline/env.mjs` beside the skill's `SKILL.md`: `node …/env.mjs <command>`. It needs the docker socket, so it runs
from a host shell — the consultant's — never inside a dev container, which has no socket.

**Workspace root.** Every command takes `[--workspace <root>]`; without it the root is found by
walking up from the cwd to a directory holding the two product repositories (`pi-agent-studio/`
and the UI framework checkout) and `.branch/`. Running from a checkout inside the workspace
resolves the same root. Without any root the command fails loud. The root resolves to its
physical path — symlinks resolved — so the worktrees, the mounts and the hook agree on it (git
writes real paths into worktree pointers). `rm` and the real `apply` refuse inside a dev
container, naming the host shell they belong to; `--self-test` and `apply --dry-run` run anywhere.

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
- **The framework sibling**: when the UI framework checkout is not a selected repository (e.g. a
  `pas`-only box), `add` symlinks it beside the worktrees under its own directory name once they exist —
  `<root>/.branch/<name>/<framework> → <root>/<framework>`, the root's physical path, the same inside
  and outside the box — so a consumer's sibling-relative `@sf/*` mapping (`../<framework>/src/*` in its
  `tsconfig.json`) resolves from the primary worktree through the read-only mount; with `pair`/`sf` the
  framework's own worktree stands there and no link is made. The link is a file of the branch directory:
  `apply` skips it as a symlink (§apply), a rollback removes it with everything else and `rm` takes it with
  the folder without following it.
- **The hook**: `add` writes `.branch/<name>/.hooks/reference-transaction` (bash, executable) and
  points every git call inside the box at it through a `core.hooksPath` override (`GIT_CONFIG_*`
  container env). Its scope is the workspace's repositories — those whose `.git` lives under the
  workspace root, outside `.branch/` — so test fixtures are untouched; the root is baked in as
  its physical path, quoted, the form `pwd -P` yields for those `.git` directories inside the box.
  Inside that scope it refuses every ref update except `refs/heads/<name>`, `refs/heads/<name>-task-*`,
  the top-level pseudo-refs (`HEAD`, `ORIG_HEAD`, …) and the local scratch refs (`refs/stash`,
  `refs/bisect/*`, `refs/rewritten/*` — `git stash`, `git bisect` and rebase stay usable). Deleting
  `refs/heads/<name>` itself — what a rename of the branch presents — is refused too; a refusal
  names the ref on stderr. The hook sees ref transactions only, so a copy, a rename or a local
  push creates its new name unrefused. Bypassable by design; not adversary-grade.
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

`env.mjs rm <name> [--workspace <root>]` — destroys the container, then per repository the
worktree and the branch ref, then the branch directory `.branch/<name>/` itself — the loop's
`.branch-state/`, `APPLY.md`, the staged root files and `.hooks/` go with it, and the task and
review worktrees that lived under it are removed through git, entry and all — and reports what it
removed (`removed`, `kept`, `notes`). One guard: a repository whose branch ref
`git branch -d` refuses as unmerged keeps its worktree and the folder so the branch can be
finished — the worktree is detached for the deletion attempt and put back on the branch it sat
on, uncommitted changes intact, git's refusal recorded under `kept`. Inside a dev container `rm`
refuses before touching anything: it needs the docker socket, so it belongs to the host shell.

## apply

`env.mjs apply <name> [--dry-run] [--workspace <root>]` — copies the root files staged on the
branch to the live root. A root file without a repository that the branch changes (`AGENTS.md`,
`hooks/pre-commit`, `.agents/skills/<skill>/SKILL.md`, `references/agents/<theme>.md`) is written
at its mirror path under the branch directory — `.branch/<name>/AGENTS.md`,
`.branch/<name>/hooks/pre-commit` — so the branch directory mirrors the workspace root, the
worktrees standing in for the repositories and relative links reading the same; `APPLY.md` at the
branch root lists them. `apply` takes every file under the branch directory outside the
worktrees (the repositories and any worktree at the branch root), `tasks/`, `.hooks/`,
`.branch-state/` and `APPLY.md` itself, and copies each to `<root>/<relative path>`, printing one
line per file (`new`, `exists, identical`, `exists, differs`; `--dry-run` prints the same lines and
copies nothing); a symlink is never followed or copied — one line per skip (`skipped (symlink) <path> →
<target>`, the same under `--dry-run`), so the framework link `add` made at the branch root is never
swept onto the live root. A target inside a repository or a worktree is refused — root files only,
repositories merge. Inside a dev container the copy is refused (the live root is not mounted
there); `--dry-run` runs there too, seeing only the branch directory. One run lands every staged
file: the merge act runs it on the host before the merge when the branch stages a hook (the
`pre-merge-commit` must be there), otherwise after it — and `rm` last.

## Self-test and live verification

- `env.mjs --self-test` — pure: docker stubs on PATH, never the real socket. Runs anywhere — a
  host shell or inside a dev box — and prints `env-management self-test OK (<n> ✓)` on success.
- `env.mjs --live` — the real-docker phase: builds a fixture workspace (under the current branch
  directory when run inside one), creates an environment through the CLI, verifies the narrowed
  mount and the hook from inside the box, and removes everything. It needs the docker socket and
  the dev image, so it runs from the cockpit; anywhere else it prints a `SKIP` line and exits 0.
