# pi-agent-studio — product manual

Task-specific manual. The workspace contract (ground rules, workflow) lives in [`../AGENTS.md`](../AGENTS.md) and always applies. When this manual disagrees with the code, the code wins. Direction changes for this repo go through PAEPs — `references/enhancement-proposals/` proposal files, convention in [`references/enhancement-proposals/paep-0000.md`](references/enhancement-proposals/paep-0000.md), procedure in the repo's `doc-management` skill (`.agents/skills/doc-management/`); debate on the forum.

## Theme references

Read on demand; a line's keywords name when.

- [`references/agents/cli.md`](references/agents/cli.md) — `up`/`down`/`restart`/`daemon`, `--allow-host`, serve modes, `settings.json` precedence, `tui`, `doctor`, `audit.log`, OOM snapshots, state homes, the code root, fixed ports
- [`references/agents/suites-and-seams.md`](references/agents/suites-and-seams.md) — a new `check:*` suite, the stub stack (`suite-stack.cjs`), `STUB_*` / `PI_SDK_DIR` / `PI_REAL_SDK_DIR` seams, suite logs, the standalone suite list
- [`references/agents/skills-and-roles.md`](references/agents/skills-and-roles.md) — adding a skill or role, role discovery and shadowing, the `consultant` session role, `check:skills`, `scripts/skill-leaks.json`
- [`skills/instruction-writing/SKILL.md`](skills/instruction-writing/SKILL.md) — before adding or rewording a tool (its `description`, `promptSnippet`, `promptGuidelines`: `reference/tool-descriptions.md`); the craft of manuals, skills and roles
- [`references/agents/sdk-contract.md`](references/agents/sdk-contract.md) — before an engine pin move; `createAgentSession`, `ModelRuntime`, `SessionManager`, `SettingsManager`, `DefaultResourceLoader`, `loadSkills`, `getAgentDir`
- [`references/agents/env-tool.md`](references/agents/env-tool.md) — dev environments through `development-pipeline's env-management procedure (`env.mjs`), the narrowed mount, the container bash, `ask`'s env, `check:envtools`
- [`references/agents/product-behaviors.md`](references/agents/product-behaviors.md) — composer Send / Queue / Stop / Retry, the message queue, the default model, the request pool, sub-agents and companions, task worktrees, the forum app, `url-read`

## Checks

- Suites: `npm run check:<name>` — full list in `package.json`; the script name names its scenario and every run prints per-assertion ✓ lines describing what is checked (code files carry no comment headers, so read the script's assertions for its exact contract). Browser suites run minutes — one suite per command (workspace check-suite safety rules apply).
- `typecheck` is `vue-tsc` (plain `tsc` does NOT check `.vue`); `build` is the prod build.

## Setup

- Run the stack via the CLI, never by hand: `npm run pi-agent-studio -- …` from this repo, or `node pi-agent-studio/bin/pi-agent-studio.mjs …` from the pair root. Service-lifecycle commands and rules: the `pi-studio-services` skill.
- **Engine: no global pi.** The engine is the exact-pinned dependency `@earendil-works/pi-coding-agent@1.7.0`, resolved from this checkout's `node_modules` — no global pi install is required or used; the test seams (`PI_SDK_DIR`, `PI_REAL_SDK_DIR`) are load-bearing and stay first in resolution order ([`references/agents/suites-and-seams.md`](references/agents/suites-and-seams.md); the contract: PAEP-0007 §I).
- Frontend: `src/pi-studio/` (Vue). The whole UI is declarative JSON — `layout/app.layout.json` + `layout/panelData.ts` (viewmodels, action handlers, dialogs); new product UI goes through layout JSON + providers, not new components. Product-specific UI never touches `StudioFramework`; framework gaps are fixed there (manual: [`../StudioFramework/AGENTS.md`](../StudioFramework/AGENTS.md) — keep its demo + suites green, verify both consumers).
- **Tab resource protocol** — downstream must obey (the protocol: the StudioFramework manual's tabs reference, `../StudioFramework/references/agents/tabs.md` — its "Tab resource protocol" section; the law: SFEP-0003; pinned by `check:tabresources`).
- **Tab id ≠ session identity**: chat tab ids (`chat-tab-…`) are opaque workspace handles; the session a tab shows is `def.props.sessionId`. Never decode session ids out of tab ids; find tabs by props (`chatTabIdOf`). Realized drafts are canonical sessions and their tabs survive reloads (the adoption protocol: PAEP-0001; pinned by `check:newchat`).
