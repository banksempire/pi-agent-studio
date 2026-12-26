---
number: null
title: Env-management skill, one bash, ask with env
type: standards
status: wip
author: banksempire
requires: wep-0002, paep-0013, paep-0015
supersedes: paep-0008
superseded-by: null
created: 2026-12-27
---

# PAEP DRAFT — Env-management skill, one bash, ask with env

## Abstract

Two product tools become one execution model. The `env` and `sandbox` tools leave the product (PAEP-0008 is superseded): environments are created, listed and removed through a portable, self-contained skill, `env-management`, that anyone can run; every session other than the consultant and a `main`-bound companion runs its shell inside its dev container, mechanically — one `bash` per non-main session, never a host spawn; the coordinator companion is bound to its environment by an argument on `ask`, not by prompt text. Dev containers mount only the branch directory, each selected repository's `.git` and the UI framework's source, and refuse ref updates outside the branch and its task branches.

## Motivation

Today's gates are declarations, not mechanisms: a child's write mode is a tool list, the companion's working directory is the parent's, and a write-mode child's `bash` reaches the host — and through the cockpit's docker socket, every container. Environment handling lives in the product as two tools only the main agent and one companion can see, with no socket inside a dev container to run them there. One execution model closes both: the shell of every non-main session is the container's, mechanically; environments become a skill any agent or human runs from a host shell; and the coordinator's binding to its environment becomes a recorded fact rather than a role sentence.

## Specification

1. **Tools removed.** `env` and `sandbox` are no longer product tools: the main session's tool set is `workflow`, `ask`, `forum-read`, `forum-write` and `url-read`; no child allowlist or role grant names either tool. Docker gating of tools ends with them.
2. **The `env-management` skill.** A product skill, `skills/env-management/` — a `SKILL.md` and a self-contained `env.mjs` built on Node's builtins alone, importing nothing from the product — carries the procedure PAEP-0008 gave the `env` tool: `add`, `ls` and `rm` with the behavior that EP specified (branch, worktrees under `.branch/<name>/`, the container when a selected repository declares an image, review ports, the `node_modules` copy, orphan worktrees, rollback, `rm` refusing unmerged refs) and the same per-repository `.pas/env-tool.json` settings. It runs from a host shell — the consultant's — never inside a dev container (no socket there). It self-tests over a docker stub (`--self-test`) and verifies the real docker phase when a socket is present (`--live`); a product suite delegates to it the way the tool-descriptions suite delegates to the `instruction-writing` guard.
3. **Narrowed mount.** A dev container mounts exactly: `.branch/<branch>/` (read-write, same path), each selected repository's `.git` (read-write, same path — git worktrees require it), and the StudioFramework source (read-only, for the `@sf` alias). Task worktrees live under the branch directory and are inside the mount by construction. A `reference-transaction` hook active only inside the container guards the workspace's repositories — those whose `.git` lives under the workspace root, outside `.branch/` — refusing their ref updates outside `refs/heads/<branch>` and `refs/heads/<branch>-task-*` (top-level pseudo-refs such as `HEAD` and the local scratch refs — `refs/stash`, `refs/bisect/*`, `refs/rewritten/*` — excepted, so `git stash`, `git bisect` and rebase stay usable); any other repository, test fixtures included, is untouched. The hook sees ref transactions only: a rename, a copy or a local push creates its new name outside a transaction and is not refused. WEP-0002 is amended for the mount.
4. **One `bash`, inside the box.** Every child and companion session other than a `main`-bound companion gets the built-in `bash` replaced by a container-backed `bash` — read-mode children included, so `edit` and `write` become the write gate. The replacement delegates to the sandbox exec machinery: the container-state check, the timeout with its kill switch (remote process-group termination), and the spill file named in the result; its result details match the built-in's shape and its text names the container. No host spawn is possible for any non-main session: an unresolvable or not-running container is a loud error, never a fallback.
5. **`ask` takes `env` — always.** Required on the first ask, no exceptions. `main` means the main checkouts with the host `bash` (there is no container for main; the pre-commit guard already refuses commits there without the owner's hatch) and the shape a companion had before this EP: the working directory of the session that asks, `bash` in write mode only. Any other name must have a running `sf-dev-<env>` and a worktree under `.branch/<env>/`, or the ask fails loud before the companion is created. The env is recorded on the `companion-role` entry; later asks and resumption re-derive it. The companion's working directory is that branch's primary worktree; its `bash` override is built with the explicit container `sf-dev-<env>`; the companion's workflow nodes inherit the binding from that record, not from working-directory inference.
6. **Text follows.** The `coordinator` role loses `env`/`sandbox` and its ownership of environments; the loop documents say the consultant creates the environment through the skill before the first ask; the `consultant` role gains the hand-off step; the env-tool reference, the product-behaviors reference, the workspace guide's `env`/`sandbox` sentences and the `sf-services` pointers follow the code.

## Scope

pi-agent-studio: the skill, `src/pi-nest` (the sub-agent and companion engine, the container bash, the workspace-root resolution), the `check:*` suites and the documents the documentation map names. The WEP-0002 amendment (wep repository). The workspace-root files that point at the tools, staged on the branch and applied at the merge act. Done when: all suites green — a `check:subagents` test that a write child's `bash` lands in the container and never spawns on the host, the skill's self-test, the delegation suite, a UI-suite assertion that a `bash` result names its container — typecheck and biome clean, the regression tests mutation-checked, the mount plan verified by a typecheck and a check suite of each product repository inside a narrowed box, every document the map names updated, and the EP numbered at merge.

## Rejected Ideas

- **Keeping `env` and `sandbox` as product tools** — environments stay a privilege two sessions hold, every gate stays a declaration, and no agent inside a container can create one.
- **`spawnHook` instead of exec operations** — the local shell would spawn the `docker exec` client and a timeout would kill only the client; the kill switch must reach the remote process group.
- **Binding the companion by role text** — prompt wording is not a mechanism; the binding is an argument, validated and recorded.
- **An adversary-grade sandbox** — rejected: the hook is bypassable deliberately, which is the bar for agents.
- **Moving the consultant's shell into the box** — the consultant runs the skill and the merges from the host; its `bash` stays.
- **Changing `workflow` DAG semantics** — unchanged.

## Backwards Compatibility

- PAEP-0008 is superseded: its promises live on as the skill's behavior and the amended WEP-0002; its `superseded-by` and index row are set when this EP is numbered.
- WEP-0002 is amended for the mount (its §1 "workspace mount" becomes the narrowed list; §3's cockpit bash for casual commands ends for non-main sessions). PAEP-0009, PAEP-0011, PAEP-0013 and PAEP-0015 are amended in the same change where their operative text named the tools or the parent-cwd companion — each carries a dated record naming this EP.
- The committed suites that pinned the removed tools (`scripts/check-env-tools.cjs`, `scripts/check-subagents.cjs`, `scripts/check-companions.cjs`, `scripts/check-tool-descriptions.cjs`) have their assertions rewritten under this EP — the owner's explicit sanction in the record, each rewrite named in the record's discussion; every new regression test is mutation-checked.
- The narrowed mount removes from inside a box every path outside the branch directory that was visible before: the workspace root's files, hooks and references, the main checkouts' working trees. Consequences a loop must verify rather than assume — a typecheck and a check suite per repository inside the box — and report: the shared pre-commit suites do not run inside the box, where the hooks directory is not mounted.
- The `companion-role` entry gains `env`. A companion recorded before this EP carries none and cannot be resumed: the ask fails naming the remedy — a new name with env — and a fresh coordinator takes an in-flight loop over from the ledger.
- Docker gating of tools ends with the tools: an installation without docker has no container bash for any child — `edit`, `write` and the read tools remain, the shell fails loud naming the missing docker.
- Rests on the engine's per-session tool override (`customTools` replaces a built-in of the same name) and its remote-execution operations contract for `bash`, verified on the pinned engine; an engine pin move re-verifies both.
