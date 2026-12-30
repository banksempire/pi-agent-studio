# The rule

A judgment conditional states its condition, up to two examples, its action — in that order (the `if/elseif/else` skeleton, rendered in the file's voice). The examples are the clear cases and calibrate the condition — they never replace it. Never a definition by enumeration: the condition is stated, not inferred from its members. Mechanical rules stay bare.

- A skeleton in a role's voice — "If the change alters what an EP promises (eg. a new capability, a dropped feature) → amend the EP; else (eg. a wording fix) → commit the fix."
- A condition calibrated — "when in doubt" becomes "when in doubt (eg. a repository you have never read; a change that deletes a contract)".
- A mechanical rule, bare — "A role's `name` equals its file stem."

Write procedure only: the deletion test (the repository's `<series>-0000.md`) decides what belongs; explanation belongs in commit messages and EPs.

## The caps

The always-loaded instruction layer carries hard char caps beside the line caps (the convention's §7; the seed of the numbers is the char-caps EP). A cap is enforced by its guard, never checked by eye:

| kind | cap | measured as |
|---|---|---|
| workspace guide (the root `AGENTS.md`) | 8,000 bytes | the whole file |
| repository manual (a repository's `AGENTS.md`) | 4,000 bytes | the whole file |
| skill description | 600 characters | the unquoted frontmatter value |
| role body | 5,000 characters | the text after the frontmatter |
| tool description | 800 bytes | the trimmed `description` string |
| tool schema | 1,200 bytes per tool | the serialized `parameters` object |

A trim that reaches a cap keeps every rule — terser, or moved to the reference the file points at; never lost (`the-pruning.md`). On-demand content — skill bodies, reference bodies — carries no char cap: the line caps and the pruning craft govern it.
