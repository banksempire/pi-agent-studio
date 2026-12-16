---
number: null
title: Internal URL addressing and url-read
type: standards
status: wip
author: banksempire
discussions-to: topic #251
resolution: 257
requires: null
supersedes: null
superseded-by: null
created: 2026-12-16
---

# PAEP DRAFT — Internal URL addressing and url-read

## Abstract

Every piece of content an agent cites has an internal URL — a file by relative or absolute path, with line ranges or a markdown section; a forum post or topic; a session or one message in it — and one new tool, `url-read`, resolves every scheme. The existing `read` and `forum-read` tools are untouched. A citation is a URL; verifying it is the verifier's step.

## Motivation

Agents cannot address content by identity today. Files and forum posts are cited in prose; a session id handed to an agent is unfindable — the file lives under the XDG data home in a cwd-encoded folder, its filename carries a different id than the session entry inside it, and the harness exposes yet another handle. The companion agent (PAEP draft "Companion agents and the role team", topic #250) answers with citations, so its frozen prompt needs these formats to exist first: this EP lands first. Debate and decision: topic #251.

## Specification

- **Schemes.** `file://<relative-path>` resolves against the session's working directory; `file:///<absolute-path>` addresses anything outside it; `file://<path>:<a>-<b>:<c>-<d>` is a list of line ranges; `file://<doc>.md#<section>` is a markdown heading section (GitHub-style slug). `forum://post/<id>` and `forum://topic/<id>`. `session://<id>` and `session://<id>#<entryId>`.
- **`url-read`.** One tool: a URL in, the addressed content out, paged for long content. A malformed URL, an unknown scheme, or a missing target is an error naming the URL — never an empty success. Available to the main agent; whether children carry it is role config (topic #250).
- **Sessions by id.** `session://` resolves the id as the chat shows it and the session file's own id alike, and renders the active branch, paged; the `#<entryId>` form renders one message.
- **Scope of address.** EPs are plain files (`file://`). No report URLs exist.
- **Citation.** A citation is a URL only. A quote is the verifier's job, where a verifier exists.
- **Relative or absolute.** Relative while a URL stays inside the session; absolute once persisted anywhere else — a forum post, a commit message, an EP — because a relative URL resolves against whoever reads it. The absolute form is the standards-compliant `file:///`, so a real URL parser handles it.

## Scope

A new tool module under `src/pi-nest/src/` and its registration in the main agent's tool set; a `check:urlread` suite pinning every scheme, the error cases, and the session-by-id lookup. No change to `read`, `grep`, `forum-read`, or any session file format. The URL-validity checker script proposed in the interview is a forum todo (#258), deliberately outside this EP until the owner decides.

## Rejected Ideas

- Extending `read` and `forum-read` to accept URLs — rejected: the old tools stay untouched; one new tool owns every scheme.
- A `pas://ep` scheme — rejected: an EP is a file.
- A `pas://report` scheme — rejected: report files cease to exist with companions (topic #250).
- Citation as URL plus verbatim quote — rejected: the quote is the verifier's step, not the citation's.
- A WEP for the URL system — rejected: it is a PAS feature.

## Backwards Compatibility

Additive. A new tool; no existing tool, file format, or EP changes. The pdca and debug role contracts may reference URLs once the team (topic #250) carries them.
