# auth-catalog — spec (PAEP-0007 amendment implementation)

Goal in one sentence: the Model Catalog ports to the StudioFramework `Table` component (flat rows, provider column, keyed-models default), and gains a provider management utility — add/remove API keys through the SDK's public `ModelRuntime.login`/`logout` — per PAEP-0007 law 7 (amended) and the owner's session decisions of 2026-12-08.

Dev branch: `auth-catalog` (pair worktree `.branch/auth-catalog/`, off `standalone-p1` at `9f47c25`). Coordinator owns commits/merges; children never commit.

## Owner decisions (binding)

1. The table defaults to models whose provider has an API key; a toggle shows all models. Removing a key auto-hides the now-unavailable models (the catalog reloads after every auth mutation and the availability filter re-applies live).
2. No group collapse in the table — provider is a sortable, filterable column.
3. The add button sits next to the Refresh button; clicking opens the provider management dialog.
4. The provider management dialog uses the framework `PanelList` (the same shape as quant-studio's heat-subplots list: items with label + muted line + per-row buttons, an add section listing addable options).
5. The add flow is the two-field dialog already specced: provider dropdown (preselected when launched from the add section) + masked token input; re-adding overwrites (the store's `modify` semantics); GET never returns key material (booleans/status only).

## Verified SDK facts (do not re-derive; confirm only if contradicted)

- `ModelRuntime` is exported from the SDK index (`dist/index.js`) with public `login(providerId, 'api_key', interaction, options)` and `logout(providerId, options)`.
- The `interaction` object for login: `{ signal, prompt({type: 'select'|'secret'|..., message, options, placeholder, signal}) => answer, notify(event) }`. For an api_key login a `secret` prompt asks for the key; a programmatic interaction supplies it directly. The CLI's own flow (`dist/cli/auth-login.js` `createLoginInteraction`) is the reference — read it before implementing.
- `login` writes through the credential store: `auth.json` = `{ "<providerId>": { "type": "api_key", "key": "..." } }`, 2-space JSON, mode 0600, proper-lockfile guarded; it then synchronizes provider availability (the catalog's availability refreshes).
- `logout(providerId)` removes the entry. `credentials.list()` returns metadata only (providerId + type).
- PAS's session pattern for runtime work: `refreshCatalog` in `src/pi-nest/src/models.mjs` builds a session via `sdk.createAgentSession({ sessionManager, agentDir: layoutPaths().agentDir, ...resourceOptions })` and uses `session.modelRuntime` — the auth routes follow the same pattern.
- SF `Table` (`StudioFramework/src/components/Table.vue`): props `columns` (TableColumn: key, label, min, align, mobile), `rows` (Record<string, unknown>[]), `rowKey`, `rowTitle`, `rowClass`, `emptyText`, `searchable` + `searchText`, `rowNumbers`, `pager`, `resizable`; emits `row-click`, `update:columns`, `page-size-change`; slots `actions`, `search-lead`, `search-end`. No cell slots — cells render values as text; selection via `rowClass`; per-column sort + filters built in.
- SF `PanelList` (`StudioFramework/src/components/PanelList.vue`) + `PanelListData`/`PanelListItem` types: the heat-subplots pattern in `quant-studio/src/layout/panelData.ts` (`registerPanelData('heat-subplots', ...)`) is the reference — items `{id, label, lines: [{text, muted}], action, buttons: [{id, icon, title, danger}]}` + `add: {action, options: [{id, label}]}`.
- The loud-degradation law: when the SDK surface lacks `login`/`logout` (stub mode), the auth routes answer 503 with a named reason — mirroring the forum degraded-mode style; never a silent empty.

## Tasks

### T1 backend (worktree `backend`)
Files: `src/pi-studio/server/index.mjs` (routes), `src/pi-nest/src/models.mjs` (auth actions + catalog auth status), possibly a new `src/pi-nest/src/auth-actions.mjs`.
- `GET /api/auth` → `{ providers: [{ id, hasKey: true }] }` — provider ids from the catalog's provider set, keyed status from the credential store list. Zero key material.
- `POST /api/auth` body `{provider, apiKey}` → `modelRuntime.login(provider, 'api_key', programmaticInteraction(apiKey))` via the session pattern; 400 on missing/empty fields; 503 with named reason in stub mode; on success `{ok: true, provider}` and the catalog availability is synchronized.
- `DELETE /api/auth/:provider` → `logout(provider)` → `{ok: true}`; same error discipline.
- Catalog view: the models payload gains provider-level auth status (e.g. per-model `hasAuth: boolean` derived from the credential list + catalog providers) so the table can default-filter; keep the existing view shape additive (no field removals).
- Route registration order: static serving and `/api` precedence untouched.

### T2 frontend (worktree `frontend`) — after T1 merged
Files: `src/pi-studio/components/ModelCatalog.vue` (port), a new `src/pi-studio/components/ProviderManagerDialog.vue` (or equivalent, following how other product dialogs live), `src/pi-studio/modelInfo.ts` (API client functions), layout files only if the dialog registration requires it.
- Port the catalog body to SF `Table`: columns Model (name), Provider, Input, Context, Cost, Default (default-model marker; text/status cell is fine — no SF changes required for v1); `searchable` replaces the hand-rolled filter (searchText: provider/id/name); `row-click` + `rowClass` preserve selection + detail; per-column `mobile` flags preserve the mobile shape; empty/error/refresh notes stay above the table; toolbar: Config, **Add** (next to Refresh), Refresh with busy state.
- Keyed-only default: a toolbar toggle (default ON) filters rows to `hasAuth`; the model count reflects the filtered set; after every auth mutation the component reloads and the filter re-applies (auto-hide per owner decision).
- Provider manager dialog: `PopupDialog` hosting a `PanelList` — items = providers with keys (label = provider id, muted line = "API key stored", ✕ remove button → DELETE → inline confirm or direct per the framework's dialog conventions); add section = providers without keys (options from the catalog minus keyed) → opens the two-field add dialog (provider preselected, masked token input, POST; inline 400/503 errors; on success close → reload).
- **Suite sweep is in scope**: every check script asserting `.model-catalog-*` selectors or catalog DOM (grep `model-catalog` in `scripts/`) must be updated honestly for the ported DOM (new stable data-testids); no assertion may be deleted — ported, with equivalent strength.

### T3 suites (worktree `suites`) — after T2 merged
Files: new `scripts/check-auth-api.cjs` + `package.json` script `check:authapi`; extensions to catalog-related suites as needed.
- Real-dep probes (the `check:isolation` pattern — temp `PI_STUDIO_DIR`, real pinned SDK, fake provider fixture): boot a real-dep backend, POST `{provider, apiKey}` → `auth.json` contains the exact `{type:'api_key', key}` entry (2-space JSON, 0600 mode), GET shows `{id, hasKey:true}` and zero key bytes anywhere in the response, re-POST with a different key overwrites, DELETE removes and GET flips to false; stub-mode route smoke: 503 with the named reason.
- UI coverage in the existing stub-client suite style: table renders with the ported DOM, keyed-only default + toggle, row-click detail still fires, provider dialog opens, remove/add round-trips surface inline errors on 503 (honest degradation UX).
- Per-assertion ✓ style; mutation-check notes for the coordinator.

## Corrections from T1 findings (binding for T2/T3 — supersedes conflicting text above)

1. **The catalog's model list is already availability-filtered**: `getAvailable()` returns only models whose provider is usable (auth.json OR ambient env credentials — T1 probe: 123 models pre-auth on this machine's env-keyed providers, +18 after keying anthropic). Consequences: (a) the owner's "default shows models with an API" IS today's catalog content; (b) "remove key auto-hides" works via T1's generation-guarded invalidation + refetch; (c) the "show all" toggle needs data the catalog does not carry.
2. **`hasAuth` as implemented is store-keyed only** — env-keyed providers show `false`. For the default filter this is WRONG (env-keyed models are usable and must stay visible). The usable flag is "provider present in the available-model set".
3. **T2 therefore adds, additively**: `GET /api/models` gains `allModels` (the full model universe incl. unconfigured providers, each with `hasAuth` = provider-in-available-set) — `models` stays exactly as today (available-only) so no existing consumer changes semantics; `GET /api/auth` provider list comes from the runtime's FULL provider set (all known providers incl. unconfigured), `hasKey` = store-keyed — so the dialog's add section offers every provider without a stored key (env-keyed ones included: adding a store key is rotation), and the remove rows show store-keyed ones. The UI default-filters `allModels` to `hasAuth` (equivalent to today's view); the toggle reveals the rest.

- Wave 1: T1 (backend).
- Wave 2: T2 (frontend + suite sweep).
- Wave 3: T3 (suites), then the coordinator's fresh-eyes Check (pdca-checker, high) on the merged diff, Act on findings (mid), cap 2 cycles.

## Acceptance (gate to stop-and-report)

Full relevant matrix green on the merged branch — at minimum `check:isolation`, `check:authapi`, `check:modelapi`, `check:model-tiers`, `check:newchat`, `check:states`, `check:cli`, plus every suite touched by the DOM sweep; `npm run typecheck` clean; `biome check .` at the 18-warning baseline; mutation checks on the new regression assertions; the plan doc's owner decisions each verifiable from a suite assertion or an exact documented command.
