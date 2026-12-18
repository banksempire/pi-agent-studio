---
name: pdca
description: Plan-Do-Check-Act loop for large or high-blast-radius coding work — the consultant (the main agent) interviews, records the same page on the forum, drafts the EP, then delegates the rest of the loop to the `pdca-coordinator` companion with one `ask`; use when the work is big (multi-file/multi-repo, new feature, refactor, or a plan with ≥2 independent workstreams), when the user asks for PDCA, or when changes touch shared code both consumers build on. Skip for simple requests (text/color tweaks, simple bug fixes — a fix whose root cause is unknown gets diagnosed before it is fixed).
---

# PDCA

Structure for work too big for ad-hoc delegation. The consultant (the main agent) runs the interview, the same page, the forum record, the go/no-go, the branch and the EP draft, then hands the rest of the loop to the `pdca-coordinator` companion with one `ask` — the process the coordinator runs lives in its role prompt (this skill's `roles/` markdown files). PDCA covers branch + develop and ends at **stop and report** — merging stays user-initiated unless the project workflow says otherwise.

## When

- The user asks for PDCA.
- The work is big: multi-file/multi-repo changes, a new feature, an architectural change, a refactor, or a plan with ≥2 independent workstreams.
- High blast radius even if small: shared libraries or frameworks multiple consumers build on, schema/data changes, anything where a silent miss is expensive.
- Ways in, by the work:
  - New feature → the full Plan below (seven steps): new topic, new EP.
  - Change to an existing feature → the same-page record under the existing EP's topic (its DISCUSSION anchor); the existing EP is amended on the branch.
  - Debug, or a change too small to alter what an EP promises (text/color tweaks, wording) → no interview, no EP, no topic: branch → change → checks → report → verify → merge; the commit message is the record. (Bug fixes still get a committed regression test + mutation check — that rule is independent of PDCA.)
- The skip axis is fix size, not diagnosis cost — a small fix with an unknown root cause is not simple yet: it skips PDCA and gets diagnosed before any fix instead.

## Roles

Roles live in this skill's `roles/` markdown files (beside `SKILL.md`), discovered with the skill and re-read on every call; workspace `.pas/roles/` directories, the user's `agent/roles/` and the product `roles/` also contribute, workspace over user over product, first name found wins. `pdca-explorer` and `pdca-ep-reviewer` serve the consultant side of Plan; `pdca-coordinator` is the companion that runs the rest of the loop and calls the implementation and check roles (`pdca-coder`, `pdca-checker`) itself through `workflow` — freshness comes from separate sessions, not from who calls. Work that must overlap with user turns runs in the foreground (the consultant's own `workflow`) instead of the coordinator.

| Stage | Role |
|---|---|
| Plan / explore | `pdca-explorer` (consultant side), `librarian` (the universal role; read-only corpus reader for the consultant, via `ask`) |
| Plan / independent review | `pdca-ep-reviewer` (consultant side) |
| Do / Check / Act | `pdca-coordinator` (the companion, via `ask`) |

## Plan

Seven steps, in order. Resume point: before continuing in-flight work, read the EP topic's related posts — the tags, the DECISION verdict, the last findings — and continue from there.

1. **Interview.** The owner describes the idea; ask questions. Check the code, the existing EPs, the conventions and the forum first, so the questions stand on what exists. Cover by asking, where relevant: the motivation, the design, where the scope stops, how done is known, constraints that must not be touched, risks. Raise conflicts and regression risks during the interview, not in a report afterwards — a conflict with an accepted EP decides the path (amend it, or supersede it). The interview ends when neither side has another question or a new idea; nothing is written to the forum during it.
2. **Same page.** Restate your understanding in the chat as plain, readable text — the motivation, the design details, everything noteworthy worth keeping, including every conflict and regression risk you raised. Nothing may appear in it that was not discussed. The owner corrects it until you agree and may stop there.
3. **Forum record.** When the owner approves the same page, write it to the forum as-is — the confirmed text, not a new draft. New feature: the root post of a new topic tagged `design`, with DISCUSSION and DECISION anchors under it. Change to an existing feature: a reply under that EP's topic's DISCUSSION anchor.
4. **Go / no-go.** The owner reads that post and decides. No-go: the topic stays a record and the process ends. Go: the remaining steps run without further owner input until the final report — step 6 and the independent review stop and ask only when a finding would alter what was promised.
5. **Promote and branch.** Give the topic its series tag and `ep:wip` — a change to an accepted EP flips `ep:accepted` → `ep:wip`. Open the branch with the env tool: a branch and worktree for every repository the work touches, plus a sandbox unless the work is docs-only. Post the go verdict under the DECISION anchor at once, so the topic always reflects the current state.
6. **EP.** Write the EP on the branch, never on main, as `<series dir>/draft-<slug>.md` — the structured, formal version of the same-page post: the same content under the mandatory frontmatter and the six sections of WEP-0001. Fill the frontmatter as the form it is; the body is as simple or as long as the feature needs. Post the path as a reply to the topic. Nothing in the EP may be untraceable to the same-page post.
7. **Hand off.** `ask('coordinator', "run the rest of the PDCA loop for <EP path> on branch <branch>: spec, independent review, Do, Check, Act; return the exit report", { role: 'pdca-coordinator' })` — the role rides the first hand-off only. The coordinator returns when the loop is done; report its exit report to the owner and stop. A later PDCA in the same session continues the same companion and omits the role; a fresh loop that must not carry the previous coordinator's context picks a new companion name and passes the role again.

The EP form and the forum topic anatomy: `wep/wep-0001.md`. Board mechanics — tags, anchors, status flips: the `ep` skill.
