# The merge act

The owner-ordered merge of a dev branch into `main` — the consultant's act, routed from the `consultant` role. The board side of the act (the `ep:accepted` flip post) is `reference/forum-record.md`; the environment tools themselves (`apply`, `rm`) are `reference/env-management.md`.

- **Apply first when a hook is staged.** When the branch stages a `hooks/` file, run `env.mjs apply <name>` from the host bash before the merge — the workspace's `pre-merge-commit` hook must be on the live root to run. Otherwise `apply` runs after the merge. `apply` copies the root files staged on the branch at their mirror path (they have no repository) to the live root in one run.
- **Merge.** Merge `dev` into `main` with `--no-ff` in every repository the branch touches, on the host — the workspace's `pre-merge-commit` hook runs biome and the docs guards on each merge commit. On a refusal: `git merge --abort`, ask the coordinator (its binding still stands) to fix on `dev`, then retry.
- **After a clean merge.** Restart the affected services; remove the environment with `env.mjs rm <name>` — the name comes from the exit report, and the branch directory goes with it, ledger and plan included; close the records per the code base's convention.
