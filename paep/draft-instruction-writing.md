---
number: null
title: instruction-writing; doc-management = EPs
type: process
status: wip
author: banksempire
requires: paep-0015, wep-0006
supersedes: null
superseded-by: null
created: 2026-12-23
---

# PAEP NNNN — instruction-writing; doc-management = EPs

## Abstract

This PAEP adds a fourth product skill, `instruction-writing` — writing AGENTS.md, skills and roles: the rule for judgment conditionals, the three kinds of instruction document and their anatomy, and their maintenance. As its enactment, `doc-management` narrows to EPs in all four repositories — pi-agent-studio, StudioFramework, quant-studio and wep, whose copy is the template — and `reference/documentation-maintenance.md` is removed. The overfit audit's rewrites of the roles, manuals and skill text ride the same change, in the owner's form. The guards learn the fourth skill.

## Motivation

The audit (26 files, 1,080 lines) found definitions by enumeration and bare judgment conditionals across the roles and manuals — a size rule that listed kinds of work, a reviewer rubric whose judgment tests grew into checklists, a dozen "when it matters" clauses with nothing to calibrate them — and no home for the craft of writing them: `doc-management` carries the EP process beside a documentation walk that belongs with the instructions it walks.

## Specification

### 1. The rule for judgment conditionals

A judgment conditional states its condition, up to two examples, its action — in that order (the `if/elseif/else` skeleton, rendered in the file's voice). Mechanical rules stay bare. Never a definition by enumeration. The examples are the clear cases and calibrate the condition; they never replace it.

### 2. The new product skill `instruction-writing`

A new product skill `instruction-writing` joins pi-agent-studio's `skills/` — for AGENTS.md, skills and roles: the rule (§1); procedure only (the deletion test, pointed at each repository's `0000`); one home per fact; what each kind carries and its anatomy (pointers: PAEP-0015, the manual's Product skills section); frontmatter and the leak guard; their maintenance — procedure changed → the manual, how-to → the skill, a role's contract → the role, live pointers re-pointed. Generic wording throughout (the `check:skills` leak guard).

### 3. `doc-management` manages EPs only

`doc-management` manages EPs only: the EP process and initialization; `reference/documentation-maintenance.md` is removed; the four copies stay byte-identical, `wep` the template. The general duty — every document the map names that a change touches is updated on the same branch — already lives in `pdca-loop.md`'s Documentation bullet and keeps covering `docs/` and the README.

### 4. The audit's rewrites

The audit's rewrites ride the same change, in the owner's format: the consultant's "Judge the size" becomes one skeleton (direction change → PDCA; a bug whose cause you cannot name → debug; else → directly) and loses "multi-file or multi-repo"; the coordinator's size rule takes the owner's text (big / high blast radius → a coder; small and direct → yourself); the explorer rule, the Act "worth fixing", "needs owner input", "where the code base keeps a record", "the cost is real", "when it matters", "markers only when they aid scanning", "This layer" in `references/agents/documentation.md`, the successor-EP clause and the skill description each gain their examples; the reviewer's signal lists are trimmed to two examples per judgment test.

### 5. The guards learn the fourth skill

The guards follow: `check:skills` and `check:isolation` pin "three product skills" — they learn the fourth; the manual's "three generic skills" becomes four.

## Scope

- **pi-agent-studio:** the new skill `skills/instruction-writing/` with its references; the guards `check:skills` and `check:isolation` (and the `check:roles` count pin); the manual's two lines — `AGENTS.md`'s "three generic skills" line and its "all three product skills" line — become four; the audit's rewrites in the product roles and the `development-pipeline` skill (its `roles/`, its references, its description); the repository's `doc-management` copy (`.agents/skills/doc-management/`); this EP file, numbered at merge, with its row in `paep/index.md`.
- **StudioFramework:** its `doc-management` copy.
- **quant-studio:** its `doc-management` copy.
- **wep:** its `doc-management` copy — the template; WEP-0006 amended — §3 and the Abstract follow, with a dated record under Backwards Compatibility naming this PAEP (number taken at merge).
- The four copies change together as this PAEP's enactment: EPs only, byte-identical, `reference/documentation-maintenance.md` removed from each.
- **Workspace files without a repository** (staged on the branch's `workspace-files/` with `APPLY.md`, applied at the merge act): `references/agents/documentation.md`.
- One branch across the four repositories, sandbox on; root files in place at the merge act; the EP is drafted on the branch and numbered at merge.

## Rejected Ideas

The record names no alternatives; each line below is the inverse of a decision above.

- **Keeping the definitions by enumeration and the bare judgment conditionals.** Lost to the rule: a judgment conditional states condition, up to two examples, action, in that order; mechanical rules stay bare; the examples calibrate the condition and never replace it (§1, §4).
- **Leaving the craft where it is — the documentation walk staying inside `doc-management`.** Lost to the split: a dedicated product skill for AGENTS.md, skills and roles; `doc-management` manages EPs only (§2, §3).
- **Separating the audit's rewrites from the skill change.** Lost to one change: the rewrites ride the same change, in the owner's format (§4).
- **A WEP for the cross-repo `doc-management` copies, or separate EPs in each series (each 0000's Series rule, both halves).** Waived at the owner's ruling: one PAEP for the skill, the four copies changing as its enactment, `wep` included (§3).
- **Moving the craft into WEP-0000.** Non-goal at the owner's ruling: WEP-0000 stays EP management only (§2).
- **Rewriting the runbooks (`pi-studio-services`, `sf-services`) and the EP files' own text.** Non-goals: they already carry their examples (§4).

## Backwards Compatibility

- `reference/documentation-maintenance.md` is removed from all four `doc-management` copies; historical citations of it stay as they are (the rule: wep-0000 §7; the precedent: WEP-0006's Backwards Compatibility).
- The guards' "three" becomes four: `check:skills`, `check:isolation` and the `check:roles` count pin read "four product skills" where they read "three", and the manual's "three generic skills" becomes four; main still reads three until this change merges.
- The four `doc-management` copies change together in one merge and stay byte-identical; the `wep` copy is the template and later copies initialize from it — drift is caught by initialization from the template and the loop's doc sweep.
- WEP-0006 is amended on this branch: §3 and the Abstract follow this change, with a dated, owner-directed record under Backwards Compatibility naming this PAEP (number taken at merge); its status moves `accepted → wip` now and back to `accepted` at the merge that carries this change.
- The role lines this change re-rides already carry the `loop-rules` wording: that unmerged branch is stacked under this one by merge, and the two merge under one order.
