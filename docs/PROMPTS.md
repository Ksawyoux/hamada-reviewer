# The reviewer prompts

The bot's behaviour lives in three prompt files under `skill/assets/prompts/`. The code
around them is plumbing: it fetches a diff, dispatches text to a model, validates the JSON
that comes back, and anchors comments to lines. What the reviewer actually *says* is
decided here.

Each prompt is a template. `review-pr.mjs` substitutes `{{PLACEHOLDER}}` tokens before
dispatch, and every stage must return exactly one fenced ` ```json ` block matching a
contract in `skill/references/schema.md`. A response that fails validation stops the run;
nothing half-formed reaches a pull request.

## review-main.md — the first pass

**Lane:** `review-main`  **Returns:** `debate-review.findings.v1`

The only stage that reads the whole diff. It does two jobs at once.

**Finding the defects.** Three ordered passes, deliberately kept from suppressing each
other:

1. Every hunk line by line, then its enclosing function. A defect on an *unchanged* line
   of a function this PR touches is in scope.
2. Every deleted or replaced line. Name the invariant it enforced, then find where the new
   code re-establishes it. If it does not, that is a finding.
3. Every changed signature or contract. Grep the callers, check each for a new
   precondition, changed return shape, new exception, or ordering dependency.

Then four axes over those candidates: correctness and security, spec conformance, repo
standards, and tests/docs where the diff touches them.

**Describing the change.** The same response carries `walkthrough`, `changes`, `effort`,
and `merge_risk`, which become the summary review body. This stage owns them because it is
the only one that has read the entire diff.

### The precision bar

The passes above generate candidates. Only candidates clearing every one of these become
findings:

- It materially affects one of the four axes.
- It is one discrete, actionable defect at one location.
- Fixing it does not demand more rigour than the rest of the codebase already shows.
- This diff introduced it, or it sits on an unchanged line of a touched function, or it is
  an unchanged caller broken by a contract this diff changed.
- If it claims to break code elsewhere, that code is identified and cited. "May affect" is
  not a finding.
- It does not rest on an unstated assumption about intent.

Explicitly out of scope: anything CI already catches (types, lint, formatting, imports,
failing tests), naming, style, and "consider extracting".

`confidence` is calibrated rather than vibed — `0.9`+ means the trigger was traced through
to the wrong result; `0.5`–`0.7` means a guard elsewhere was not ruled out, and the prompt
requires naming which guard was looked for. Anything below `min_confidence` (default 0.5)
is dropped before the debate ever sees it.

## review-debate.md — the challenge

**Lane:** `review-debate`  **Returns:** `debate-review.debate.v1`

A second model, ideally from a different vendor, receives the findings **unattributed** and
is told explicitly to break confidence in them rather than validate them. Every `F*`
finding gets exactly one verdict:

- `confirm` — it stands.
- `downgrade` — the defect is real but severity or confidence was overstated.
- `refute` — it is wrong. This one **must** carry evidence; a bare disagreement is recorded
  but weighted as a downgrade.

It also runs a gap sweep (`new_findings`, ids `D*`) for blocking defects the first pass
missed. That sweep is a narrow addition, not a second full review — zero new findings is
the expected outcome on most pull requests.

The prompt warns the model that it will be asked to defend these positions in the next
stage, in the same session. That framing matters: a challenge nobody has to defend is
cheap, and cheap challenges produce noise.

## review-rebuttal.md — the final say

**Lane:** `review-debate`, resuming the same session  **Returns:** `debate-review.final.v1`

Despite the filename, this is not a rebuttal by the first model. The *second* model rules
on both positions, presented to it as unattributed Position A and Position B. It must
re-read the code for every `refute` and `downgrade` before deciding.

Each finding ends as:

- `agreed` — posted, severity possibly adjusted.
- `withdrawn` — the challenge was correct. Never posted; the reason is kept in the run log.

A `D*` finding the first pass rejects with evidence is withdrawn, so a rejected claim from
the second model never reaches your pull request. A `D*` duplicating an `F*` is withdrawn
as a duplicate.

This stage is **skipped entirely** when the debate contested nothing — there is no
disagreement left to resolve, so every finding is marked `agreed` and the run saves a model
call.

Session resume is why the debate lane's implementer must support it: the model rules with
its own reasoning still in context rather than from a summary of it.

## The specialist pass

Not prompt files — the briefs live in `skill/scripts/lib/specialists.mjs`, and they run in
parallel against the same diff on the debate lane. Selection is deterministic, from the
changed file paths and diff size:

| Specialist | Runs when | Hunts |
| --- | --- | --- |
| `logic` | always | Off-by-one and boundary errors, swapped arguments, unhandled null paths, race conditions, cache invalidation, error paths that corrupt state |
| `quality` | always | Unhandled rejections, swallowed errors, resource leaks, drifted duplicate logic, dead code, deploy-breaking config |
| `security` | diff touches auth, token, secret, session, cookie, crypto, api, webhook, migration or database paths | OWASP-class defects the diff introduces |
| `codebase_fit` | diff ≥ 500 lines | Reinvented utilities, a second pattern where the repo establishes one, bypassed data-access layers |

Their findings post as a separate specialist comment with its own verdict, kept distinct
from the debated findings.

## Changing a prompt safely

1. **Do not break the contract.** The JSON shape in `skill/references/schema.md` is
   enforced by `skill/scripts/lib/validate.mjs`. Change the schema and the validator
   together, or the run fails closed.
2. **Mind the placeholders.** `review-pr.mjs` substitutes `{{BASE}}`, `{{HEAD}}`,
   `{{PR_TITLE}}`, `{{PR_BODY}}`, `{{SPEC}}`, `{{STANDARDS}}`, `{{FINDINGS_JSON}}`,
   `{{DEBATE_JSON}}`, `{{REQUEST}}`, and the `{{SCHEMA_*}}` sections. An unsubstituted token reaches the
   model as literal text.

   `{{REQUEST}}` is untrusted text from a pull request comment. Before substitution it is
   flattened to a single line, stripped of backticks and invisible or direction-changing
   characters, capped, and rendered as a one-line blockquote. The surrounding framing is
   what makes it a focus hint rather than an instruction channel.

   Substitution is deliberately a **single pass**. Replacing key by key over the rewritten
   body meant a value inserted for an early key was rescanned by later ones, so untrusted
   text could name another placeholder — `{{SPEC}}`, whose content is an issue body the
   same account may have written — and have it expanded inside the quote, escaping it. If
   you change `renderPrompt`, keep it one pass.
3. **`schema.md` is read by heading order.** `schemaSection(n)` pulls sections 1, 2 and 3
   by their `##` headings. Do not reorder them or add a `##` heading above section 3.
4. **Test on a real pull request with `--dry-run`** before letting a change post. Prompt
   edits are not covered by the unit tests, and the failure mode is a worse review rather
   than an error.
5. **Watch what you optimise for.** These prompts are tuned hard for precision over recall.
   Loosening the bar is easy and immediately produces more findings — most of which will be
   wrong, which is the failure mode the whole two-model design exists to prevent.
