# Review integrity: audit findings and requirements

**Status:** accepted, awaiting implementation
**Date:** 2026-09-08
**Source:** external audit of the deployed bot, independently re-verified against the code
at commit `f95684e` before acceptance.

## What the system is

`hamada-reviewer` is a mention-triggered pull request reviewer. It runs locally under
launchd, posts as a GitHub App, and produces two GitHub reviews per run: a `COMMENT`
review carrying the debated findings, and a second review carrying the specialist pass
whose event is either `APPROVE` or `REQUEST_CHANGES`.

That second review is the problem this document addresses. It is a merge signal, and it is
currently computed from a subset of the evidence.

## The defects

Every finding below was re-verified against the source before being accepted. The audit's
diagnosis of the operational failure was wrong and is corrected here.

### D1 — Approval ignores debated findings (High)

`review-pr.mjs` derives the posted verdict from `specialistVerdict(specialists.findings)`
alone. The debated findings — the output of the main review, the challenge round and the
final-say pass, which is the pipeline's primary product — are posted as comments but never
consulted for the verdict.

A pull request with an agreed blocking finding and no specialist findings is therefore
approved.

### D2 — Deduplication removes corroborating blockers (High, same root)

`dedupeSpecialists` drops any specialist finding whose `file:line` matches a position
already taken by a debated finding. The intent was to avoid duplicate comments. The effect,
combined with D1, is that the specialist finding most likely to corroborate a real
blocker is the one guaranteed to be discarded before the verdict is computed.

### D3 — A failed specialist still yields APPROVE (Medium)

When a specialist run errors or returns an unusable document, `review-pr.mjs` logs a
warning and continues. The failed specialist is simply absent from `ran`. If the remaining
specialists return no findings, the run posts `APPROVE` — an unexamined axis is reported
as a clean one. A failed security specialist is indistinguishable from a security
specialist that found nothing.

### D4 — No trigger authorization (Medium)

`pr-mention-scan.mjs` accepts a trigger from any comment author except the bot itself.
Anyone who can comment on an in-scope pull request can spend the operator's model budget,
without rate limit, cooldown, or allowlist.

### D5 — Failed reviews lose their trigger (Reliability)

`pr-mention-scan.mjs` appends comment ids to the handled-state file before printing them,
so the trigger is consumed before the caller has attempted the review. Any failure —
network, timeout, model error — discards the request permanently. The user sees silence
and must comment again.

### D6 — Only the first 100 results are seen (Reliability)

The pull request search and both comment streams request `per_page=100` and read a single
page. Beyond that, mentions are silently invisible.

### D7 — `--force` does not force a fresh pass (Reliability)

`loadCachedStages` is called unconditionally. The function's own docstring states that
`--force` ignores the cache because a mention is an explicit ask for a fresh pass; the code
does not implement it. A user who comments a second time asking for a re-review receives
the cached stage documents from the first run.

### D8 — Documentation contradicts the code (Maintenance)

`README.md` states the bot "does not merge, close, label, or approve". It approves.

### D9 — Tests do not cover the verdict (Maintenance)

The only committed test covers Markdown rendering. Nothing pins approval logic, specialist
failure handling, deduplication, retry behaviour, or pagination.

### Corrected: the operational outage was not a credential fault

The audit reported token-fetch failures through September 8 with an unverified cause and
implied a credential or configuration problem. Re-running `gh-app-token.mjs --any` by hand
succeeds immediately. The log stops at `01:49Z` while the machine clock reads `15:37Z`, and
every failure is `fetch failed` at the network layer. The machine was asleep or offline.

The credentials are healthy. The real defect is that a transient network failure is
indistinguishable from a permanent one, is not retried, and — via D5 — destroys the
request that triggered it. That is covered by D5 and D10.

### D10 — No retry on transient failure (Reliability)

`pr-debate-watcher.sh` treats a failed token mint as fatal and exits. There is no retry and
no distinction between a transient network failure and a real authentication failure.

## Requirements

**R1 — The verdict considers all evidence.** `APPROVE` is posted only when no blocking
finding exists from any source: agreed debated findings and specialist findings alike.

**R2 — Two severity vocabularies must both be honoured.** Debated findings use
`blocking | non-blocking` (`validate.mjs`). Specialist findings use
`critical | high | medium | low`, of which `critical`, `high` and `medium` are blocking
(`specialists.mjs`). The unified verdict must map both correctly. Neither vocabulary may be
changed; both are enforced by validators and appear in stored run documents.

**R3 — Deduplication never suppresses evidence.** A specialist finding at a position
already taken may be suppressed as a *comment*, but must still count toward the verdict.

**R4 — An incomplete review cannot approve.** If any selected specialist failed to produce
a usable document, the run must not post `APPROVE`. It posts `COMMENT` and states which
axis went unexamined.

**R5 — Triggers are authorized.** Only accounts on an allowlist may trigger a review. The
repository owner is always authorized. An unauthorized mention is recorded as handled and
ignored, and must not silently consume budget.

**R6 — A trigger survives a failed review.** A comment id is marked handled only after the
review attempt succeeds. A failed attempt leaves the trigger available for retry, with a
bounded attempt count so a permanently failing review cannot loop forever.

**R7 — Pagination is complete.** All pages of the search and both comment streams are read.

**R8 — `--force` bypasses the stage cache**, matching the documented behaviour.

**R9 — Transient failures are retried.** The token mint retries with backoff before the run
is abandoned, and the log distinguishes a transient failure from an authentication failure.

**R10 — Documentation matches behaviour**, including the fact that the bot approves and
under what conditions.

**R11 — Every behaviour above is covered by a committed regression test** that fails
against the current code.

## Out of scope

- Passing the mention comment's free text through to the reviewer prompts. Separate work.
- Sandbox and isolation hardening of the delegate processes. The audit marked this
  unverified rather than broken, and it needs its own investigation.
- Benchmarking review accuracy.
