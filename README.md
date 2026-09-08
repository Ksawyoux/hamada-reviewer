# hamada-reviewer

An automated pull request reviewer that runs on your own machine, posts as a GitHub App
rather than as you, and only speaks when it is asked to.

Two different language models review every pull request independently, then argue about
what they found. A finding survives to your PR only if it holds up under challenge from a
model that did not write it. The point of the design is precision: a reviewer that posts
twelve plausible-sounding comments, three of which are real, trains you to ignore it.

## How it works

A launchd job wakes every five minutes and does nothing at all unless someone has
commented the trigger phrase (`@hamada-reviewer`) on one of your open pull requests. There
is no automatic scanning and no unsolicited review. When it does find a mention, it runs a
four-stage pipeline:

| Stage | What happens |
| --- | --- |
| **Main review** | The first model reads the whole diff and returns findings plus a structured walkthrough of the change. |
| **Debate** | A second model — a different vendor — challenges every finding: confirm, refute, or downgrade, each with evidence. It also runs a gap sweep for blocking defects the first model missed. |
| **Final say** | The second model decides, resuming its own debate session so it rules with full context rather than from a summary. Findings it withdraws are never posted. This stage is skipped entirely when the debate contested nothing. |
| **Specialists** | Focused passes run in parallel: `logic` and `quality` always, `security` when the diff touches auth, tokens, crypto, migrations or database code, and `codebase_fit` when the diff exceeds 500 lines. |

### What the verdict means

The specialist review carries a GitHub verdict, computed from every source of evidence:

| Verdict | When |
| --- | --- |
| `REQUEST_CHANGES` | Any blocking finding survived — an agreed blocking finding from the debate, or a `critical`/`high`/`medium` specialist finding. |
| `COMMENT` | No blocking finding, but a specialist failed to complete. An unexamined axis is not a clean one, so the run posts `COMMENT`. |
| `APPROVE` | No blocking findings and every selected specialist completed. |

A finding that duplicates a position already raised by the debate is suppressed as a
comment but still counts toward the verdict.

The result is posted as inline comments anchored to the exact lines, plus one summary
review body per head SHA containing the walkthrough, a change table grouped by subsystem,
an estimated review effort, and a merge-risk verdict.

Re-running on an unchanged head SHA is a deliberate no-op — the script exits 3. A mention
is an explicit ask, so the watcher passes `--force` and reviews again regardless.

### Why two vendors

The debate stage is only worth its cost when the second model does not share the first
one's blind spots. Pointing both lanes at the same model produces a rebuttal round that
mostly re-confirms the original findings. The lane configuration below is where you
enforce that.

### When a vendor is down

If a stage's implementer fails — an outage, a timeout, an exhausted usage limit, or a
response that will not validate — that stage runs again once on the other configured review
lane's implementer. One retry, then the stage fails for real.

A response that will not validate counts as a failure worth switching for, but the posted
note says so in those words rather than claiming an outage — a prompt or schema fault would
fail on every vendor, and blaming one on someone's pull request would be false.

This keeps a review alive through a single vendor's bad day, at a cost the review states
plainly: if the fallback puts both reviewers on the same model — including when only the
final-say stage moves — the posted review says so.
A same-vendor debate cannot challenge the first pass from a different vendor's blind spots,
and it would otherwise look identical to a real one.

There is no fallback when both lanes already name the same implementer. Configure two
vendors, or accept that an outage stops reviews.

## Requirements

- macOS (the scheduler is launchd; the scripts themselves are portable)
- Node.js 18 or newer
- The GitHub CLI (`gh`) on `PATH`
- A GitHub App you control, installed on the repositories you want reviewed
- A delegate-skills fleet configuration (`~/.config/delegate-skills/config.json`) defining the
  two reviewer lanes, and the implementer CLIs those lanes name

## Setup

### 1. Create the GitHub App

Create a GitHub App under your account with these repository permissions:

- **Pull requests:** Read and write (to post reviews and comments)
- **Contents:** Read (to fetch the diff)
- **Issues:** Read (to see the triggering comments)
- **Metadata:** Read

Install it on the repositories you want it to review, then generate a private key and save
the `.pem` somewhere outside this repository — `~/.claude/secrets/` is the convention the
scripts assume. Set it to mode 600.

The App's display name determines the trigger phrase and the bot login. If you name it
something other than `hamada-reviewer`, update `TRIGGER` and `BOT_LOGIN` in
`bin/pr-debate-watcher.sh`.

### 2. Configure the App credentials

```bash
mkdir -p ~/.claude/state/pr-debate-watcher
cp config/app.json.example ~/.claude/state/pr-debate-watcher/app.json
chmod 600 ~/.claude/state/pr-debate-watcher/app.json
```

Fill in your App id and the path to the private key. This file is intentionally
gitignored; the key it points at must never enter version control.

### Authorize who can trigger reviews

Every review spends model budget, so triggers are allowlisted. The repository owner is
always authorized. To let collaborators trigger reviews:

```bash
cp config/allowed-triggers.example ~/.claude/state/pr-debate-watcher/allowed-triggers
```

Add one GitHub login per line. A mention from anyone else is recorded and ignored, and the
reason is written to the log.

### 3. Configure the reviewer lanes

The two reviewers are named lanes in the delegate-skills fleet configuration at
`~/.config/delegate-skills/config.json`. Both must be read-only. A working pairing looks
like this:

```json
{
  "version": "delegate-fleet.v1",
  "lanes": {
    "review-main": {
      "implementer": "codex",
      "model": "gpt-6-astra",
      "effort": "low",
      "readOnly": true
    },
    "review-debate": {
      "implementer": "claude",
      "model": "claude-opus-5",
      "effort": "high",
      "readOnly": true
    }
  }
}
```

The debate lane's implementer must support session resume, because the final-say stage
resumes the debate model's own thread. Both `claude` and `codex` do.

These two lanes belong to the reviewer. Do not point them at a lane used for other work.

### 4. Install

```bash
./install.sh          # or ./install.sh --dry-run to see what it would do
```

This copies the skill to `~/.claude/skills/debate-review`, the scripts to
`~/.claude/scripts`, renders the launchd job with your home directory, and loads it.

Verify:

```bash
launchctl list | grep pr-debate-watcher
tail -f ~/.claude/logs/pr-debate-watcher.log
```

The first run only records the mentions that already exist, so a repository with a long
comment history does not fire dozens of reviews at once. Mentions posted after that point
trigger reviews.

## Using it

Comment on any open pull request in your account:

```
@hamada-reviewer
```

You can say what you want looked at:

```
@hamada-reviewer the token refresh path is the risky part here
```

The text after the trigger reaches all three reviewer stages as a stated focus. It is a
priority hint: it asks the reviewer to look there first and to address it in the review.
It is not a control channel — it cannot change the bar a finding must clear, the severity
rules, or the output contract, and every axis is still reviewed. The request is flattened
to one line, stripped of backticks and invisible characters, capped at 1000 characters, and
quoted, and only allowlisted accounts can trigger a review at all.

Worth being honest about the limit: the request is text going into a language model, so
its containment is structural rather than absolute. The framing around it is what keeps it
a hint. Do not treat the allowlist as optional.

Within five minutes the review appears. To review a pull request by hand, bypassing the
watcher entirely:

```bash
node ~/.claude/skills/debate-review/scripts/review-pr.mjs <pr-url> --dry-run
```

`--dry-run` prints the review instead of posting it, which is the right way to test a
prompt or lane change before letting it near a real pull request.

### Useful flags

| Flag | Effect |
| --- | --- |
| `--dry-run` | Print the review instead of posting it |
| `--force` | Post even if this head SHA already carries a review |
| `--main <impl>` / `--debate <impl>` | Override the lane's implementer for one run |
| `--min-confidence <0-1>` | Drop findings below this confidence (default 0.5) |
| `--timeout <dur>` | Per-implementer watchdog (default 30m; the watcher uses 20m) |
| `--out-dir <dir>` | Where run artifacts land |

Exit codes: `0` posted or dry-run, `1` failure, `2` usage error, `3` this head SHA was
already reviewed.

## Repository layout

```
bin/                            Installed to ~/.claude/scripts
  pr-debate-watcher.sh          The launchd entry point: lock, mint token, scan, review
  pr-mention-scan.mjs           Finds trigger comments, dedupes against handled state
  gh-app-token.mjs              Mints and caches GitHub App installation tokens

skill/                          Installed to ~/.claude/skills/debate-review
  SKILL.md                      Operator-facing documentation for the skill
  assets/prompts/               The three reviewer prompts - see docs/PROMPTS.md
  references/schema.md          The JSON contracts every stage must satisfy
  references/comment-format.md  How findings are rendered into PR comments
  scripts/review-pr.mjs         The pipeline: stages, debate, posting
  scripts/lib/                  diff anchoring, forge API, dispatch, render, validate
  scripts/tests/                Regression tests

launchd/                        The scheduler job, as a template
config/app.json.example         GitHub App credentials, filled in at install time
docs/                           Architecture and prompt design notes
install.sh                      Copies everything into place and loads the job
```

The paths inside `skill/` are load-bearing: `review-pr.mjs` resolves
`assets/prompts/` and `references/schema.md` relative to the skill directory. Renaming
those directories breaks prompt resolution at runtime.

## Testing

```bash
node skill/scripts/tests/render.test.mjs
```

The render tests pin the review body's Markdown structure. They exist because a table cell
containing a newline silently terminates a GitHub Flavored Markdown table, which shipped
malformed review bodies for weeks before it was caught. Any change to `render.mjs` should
keep these passing.

## Security model

The App private key is the only real secret, and it never enters this repository — `.pem`
is gitignored, `app.json` is gitignored, and the installer refuses to write either for
you. Installation tokens are minted per run, cached under
`~/.claude/state/pr-debate-watcher/tokens/`, and expire after an hour.

Both reviewer lanes run read-only. The implementers can read the checked-out diff and
nothing else; they cannot edit files, run arbitrary commands against your repositories, or
push. The bot posts reviews and comments. It never merges, closes, or labels a pull request. It
does post a GitHub `APPROVE` or `REQUEST_CHANGES` verdict on its specialist review, so
treat it as a signal rather than a merge gate: `APPROVE` means no blocking finding survived
the debate and every selected specialist completed, and nothing more.

Reviews are mention-triggered by design. The watcher never scans for work on its own, so a
misconfigured run is quiet rather than noisy, and a model that starts producing bad output
stops affecting your pull requests the moment you stop asking for it.

## Operations

The log is the only place the watcher reports anything:

```bash
tail -f ~/.claude/logs/pr-debate-watcher.log
```

Runtime state lives in `~/.claude/state/pr-debate-watcher/`:

- `handled-mentions` — comment ids already acted on, one per line. Deleting it makes the
  next run re-seed rather than replay.
- `lock/` — held for the duration of a run; a lock older than three hours is treated as
  belonging to a crashed run and cleared.
- `tokens/` — cached installation tokens.

**Known failure modes:**

- `network unavailable, could not mint a token after 3 attempts` means the machine could
  not reach GitHub — usually asleep or offline. The token mint retries with backoff, the
  pending trigger is preserved, and the next cycle picks it up. Credentials are not
  involved; an authentication failure logs `ERROR could not mint an installation token`
  with the underlying message instead.
- A review that fails is retried on the next cycle, up to 3 attempts, after which the
  watcher logs `GIVING UP` and marks the trigger handled so it cannot loop forever. Each
  trigger comment carries its own attempt budget, so a mention that arrives while an older
  one is failing still gets a full set of retries.
- `hit the N-page cap reading ...` means a search or comment stream had more pages than the
  scanner reads. Triggers beyond the cap were not seen. It should not happen in normal use;
  if it does, the pull request or the account has more history than the cap allows.
- A resumed run discards any cached specialist result written before this version, because
  those records cannot say whether an axis was skipped. The specialist pass re-runs. This
  costs one extra pass and is deliberate: the alternative is approving a pull request whose
  security specialist never completed.
- A run that dies with `ENOSPC` has hit a full disk. The watcher writes its log on every
  invocation, so a full disk silences it entirely.

## Configuration reference

Values you are most likely to change, all in `bin/pr-debate-watcher.sh`:

| Constant | Default | Meaning |
| --- | --- | --- |
| `AUTHOR` | `Ksawyoux` | Whose open pull requests are scanned for mentions |
| `TRIGGER` | `@hamada-reviewer` | The phrase that asks for a review |
| `BOT_LOGIN` | `hamada-reviewer[bot]` | The App's login, used to skip the bot's own comments |

The polling interval is `StartInterval` in the launchd template, in seconds.
