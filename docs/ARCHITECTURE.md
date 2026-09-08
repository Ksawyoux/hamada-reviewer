# Architecture

## Data flow

```
launchd (every 300s)
  └─ bin/pr-debate-watcher.sh
       ├─ acquire lock                    ~/.claude/state/pr-debate-watcher/lock/
       ├─ bin/gh-app-token.mjs --any      mint/reuse an installation token
       ├─ bin/pr-mention-scan.mjs         open PRs -> comments -> unhandled mentions
       │    └─ prints "<pr-url>\t<comment-id>" per line
       └─ for each line:
            skill/scripts/review-pr.mjs <url> --force --timeout 20m
                 ├─ forge.mjs      fetch PR metadata, base/head SHAs, existing reviews
                 ├─ git worktree   check out the head into a temp worktree
                 ├─ stage: main       -> findings.v1   (lane review-main)
                 ├─ stage: debate     -> debate.v1     (lane review-debate)
                 ├─ stage: rebuttal   -> final.v1      (lane review-debate, resumed)
                 ├─ stage: specialists -> parallel briefs (lane review-debate)
                 ├─ diff.mjs       anchor each finding to a line on the new side
                 ├─ render.mjs     build inline comments + the summary body
                 └─ forge.mjs      POST the review
```

## Components

### `bin/pr-debate-watcher.sh`

The launchd entry point, and the only piece with a schedule. Its job is to be boring and
idempotent.

- **One run at a time.** A `mkdir` lock; a lock older than three hours is assumed to belong
  to a crashed run and is cleared. Concurrent launchd firings exit 0 silently.
- **Fails loudly to the log, quietly to GitHub.** Every precondition (skill present, app
  configured, `gh` on `PATH`, token mintable) is checked before any network call, and a
  failure writes one line to the log and exits non-zero.
- **Mint before scan.** The App installation token covers discovery and posting alike, so a
  run never depends on the human keyring being unlocked. This is what lets it work as a
  background job at 3am.
- **Seeds on first run.** If `handled-mentions` does not exist, the first scan records what
  is already there and reviews nothing, so installing on an account with history does not
  fire dozens of reviews at once.

### `bin/gh-app-token.mjs`

Mints a GitHub App installation access token from the App id and private key in
`app.json`. Tokens live one hour; this caches per repository and reuses a cached token
until two minutes before expiry. `--any` mints for the App's single installation, which
covers every repository in it.

### `bin/pr-mention-scan.mjs`

Scans open pull requests in one account for comments containing the trigger phrase, skips
comments whose ids are already in the state file, skips the bot's own comments, and prints
one `url\tcomment-id` per line. Appending to the state file is what makes the trigger
edge-driven rather than level-driven: the same comment never fires twice.

### `skill/scripts/review-pr.mjs`

The pipeline. Notable behaviours:

- **Idempotent by head SHA.** A head that already carries a review exits 3 rather than
  posting a duplicate. The watcher passes `--force` because a mention is an explicit ask.
- **Stage caching.** Every stage's document is written to the run log as it completes. A
  re-run with the same head reuses completed stages instead of re-paying for them.
- **Fail closed.** Each stage's JSON is validated against `references/schema.md` before it
  is used. A malformed document stops the run; nothing partial is posted.

### `skill/scripts/lib/`

| Module | Responsibility |
| --- | --- |
| `forge.mjs` | GitHub/GitLab API: PR metadata, existing reviews, posting |
| `diff.mjs` | Parse the diff, map findings to anchorable lines on the new side |
| `dispatch.mjs` | Resolve a lane to an implementer and run it with a watchdog |
| `validate.mjs` | Enforce the three JSON contracts |
| `render.mjs` | Build inline comment bodies and the summary review body |
| `specialists.mjs` | Specialist selection, briefs, and verdict aggregation |
| `shell.mjs` | Process execution helpers |

## Design decisions

**Mention-triggered, not automatic.** The watcher never looks for work on its own. A
reviewer that comments on every push becomes noise you filter out, and a misbehaving
model's blast radius is bounded by how often you ask for it.

**Two vendors, not two runs of one model.** A model asked to critique its own output
mostly agrees with itself. The debate stage only pays for itself when the second model has
different blind spots, which is why both lanes are configuration rather than hardcoded.

**Findings are unattributed at every stage.** The debate and final-say prompts present
positions as A and B rather than as "yours" and "theirs", so the model rules on the code
instead of on authorship.

**Read-only reviewers.** Both lanes run with the implementer's read-only mode. The
reviewers can read the checked-out diff and nothing else.

**Anchoring is on the new side only.** GitHub and GitLab can only anchor review comments to
lines on the new side of a diff. Findings outside the diff are collected and posted in the
summary body under "Findings outside the diff" rather than dropped.

**The summary body is one comment per head SHA.** Its first line is an HTML marker
comment carrying the head SHA and the finding counts. That marker is the idempotency check
and is parsed by other tooling, so its format is load-bearing.

**A thread id never travels alone.** The final say resumes the debate model's session. A
thread id names a conversation inside one vendor's service, so it is stored with the
implementer that created it and passed only when the two match; otherwise the arbiter starts
cold and says so in the log. The earlier version restored a bare id from disk and could hand
one vendor's thread to another after a fallback.

**Fallback crosses vendors, and says so.** A failed stage retries once on the other
configured lane's implementer. The fallback target is never invented — it is a lane the
operator configured, already required to be read-only. The session id is dropped when the
implementer changes, because a thread id names a conversation inside one vendor's service.
When the fallback collapses both reviewers onto one vendor the posted review discloses it,
since the debate's whole value is the second model's different blind spots.

## Failure modes worth knowing

| Symptom | Cause |
| --- | --- |
| `network unavailable, could not mint a token` | The machine could not reach GitHub, usually asleep or offline. Retried with backoff; the trigger survives. |
| `GIVING UP on <url> after 3 attempts` | A review failed three times. The trigger is marked handled to stop the loop; re-comment to try again. |
| Watcher log stops updating | Usually a full disk. The log is written every invocation, so a full disk silences the bot completely. |
| `exit 3` on a manual run | This head SHA already has a review. Pass `--force`. |
| Review body renders with raw `|` characters | A table cell contained a newline or an unescaped pipe. `render.test.mjs` pins this; run it. |
| Final-say stage never runs | Expected when the debate contested nothing. |
| `<role>: <implementer> failed ...; retrying on <other>` | That vendor could not produce a usable review. One retry on the other lane's implementer. |
| A review carrying a "could not be reached" note | A vendor was unreachable and that stage ran on the other one. |
| A review carrying a "returned a review that failed validation" note | The vendor answered but its document was unusable. This is not an outage; suspect a prompt or schema change, since it would fail on any vendor. |
| Either note plus "single-model pass" | The fallback put both reviewers on one vendor. The debate could not challenge the first pass from different blind spots. |
| `<role>.failed-<vendor>-<timestamp>/` in the run artifacts | A preserved failed attempt. `<role>.previous-...` is a completed earlier attempt kept aside by a `--force` re-run. |
