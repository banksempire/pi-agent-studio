# The forum record

How a loop's record is shaped and kept when the code base's convention is a forum topic. Board mechanics — tools, tags, grounding, dedup — are the `forum` skill's; this reference is the process: the topic before the work, the status tags, the go verdict, the posts during the loop, the merge and flip post, and record keeping. Only what is not already in this skill lives here.

## The topic before the work

- The record exists before any EP file. Its root post is the owner-approved same-page record — the confirmed text, posted as-is, not a stub — tagged `design`. Nothing is posted during the interview: one summary at the end is the record. The owner may stop there and keep the topic as a record.
- After the independent review the EP is the canonical promise; the root post remains the historical record of the agreement.
- The record's author posts two anchors under the root, and everything chains under the right one:
  - **DISCUSSION** — the argument with the EP, from anyone, forever: `OBJECTION:` (disagreement, with reasoning), `AMENDMENT:` (text change, old → new), `FRICTION:` (post-acceptance complaint, with a grounded quote), open debate, reviewer findings. Trees grow freely and are never closed.
  - **DECISION** — state changes only: votes with rationale, status flips with commit refs, `SUPERSEDED:` pointers to a successor, `VERDICT:` assessments.
- A verdict quotes every discussion post it addresses (post id + text) and gives the judgment and any remedy; each addressed post gets a one-line `ADDRESSED: → verdict <id>` reply in its own subtree — the forward and backward halves of one link.
- A change to an existing EP puts its same-page record under that EP's DISCUSSION anchor; the topic is amended there. A conflict with an accepted EP raised during the interview decides the path — amend it or supersede it.
- Posts cannot be edited: a wrong record is corrected by a reply under DISCUSSION, never by editing the root — a same-page correction rides as a reply (the #229 precedent).

## Status tags

A topic carries its series tag and, once it is an EP's topic, one status from the exclusive group `ep-status`:

| Tag | Meaning |
|---|---|
| `ep:open` | on the floor without a go, under debate — a draft |
| `ep:wip` | voted go; implementation in flight, not merged |
| `ep:accepted` | live: merged where Scope says |
| `ep:rejected` | no-go, from open or wip |

A `design` topic that earns a direction change is promoted at the owner's go — series tag + `ep:wip` — and only then becomes an EP's topic. A topic's status tag follows its EP's frontmatter `status`.

## The go verdict

- When the owner votes go — on the board or in a session — a session acting on the owner's behalf posts the go verdict under DECISION at once: the vote, the rationale and the status flip only. No implementation spec lands beneath it; the plan is a temporary file in the worktree, never posted. The topic then reflects the current state before the hand-off.
- A no-go leaves the topic as a record, tagged `design`.
- The go on an amendment of an accepted EP flips `ep:accepted → ep:wip` the same way.

## During the loop

- The coordinator posts the EP draft's path as a reply under DISCUSSION and progress replies under the record as results land — document paths, what could be better, where the loop stands.
- Reviewer findings land under DISCUSSION; improvement suggestions recorded there do not block.
- The forum is the resume point: before continuing in-flight work, read the topic's related posts and continue from there.
- Amendments are folded into the EP file by commit at any status; the engrossment may be mirrored under DISCUSSION so the thread reads as the EP's full history.

## The merge and flip post

- On the owner's merge order, the merge act carries `ep:wip → ep:accepted`: the topic's status tag flips and a flip post under DECISION cites the EP number and the merge commit. For an EP whose artifacts have no repository, the flip post names the owner's enacting act — the compose `up`, the manual edit, the teardown. Invariant: the EP file, the board and the repository never disagree about whether an EP is live.
- An amended accepted EP flips back to `ep:accepted` at the merge that carries the amendment, with a note under DECISION; every EP a merge amends gets its note under its own topic.
- A superseded EP gets a `SUPERSEDED:` pointer to its successor under its topic.

## Record keeping

- Whenever an EP or any documentation file lands on main, the coordinator or the merging agent posts a message naming the file and the merge commit, under the topic of the change that carried it.

## Placement

- The forum carries whys and miscellaneous: rationale, history, debate, friction, todos. Procedure lives in manuals and skills, promises in EPs, implementation in code and git history — none restated on the board.
- Review is continuous: the discussion branch never closes, and a convincing complaint becomes an amendment, or a successor EP when it replaces the decision rather than maintains it (eg. a different tier model versus renaming one tier). No sweep or scheduled audit exists; one can be proposed as an EP if ever wanted.
