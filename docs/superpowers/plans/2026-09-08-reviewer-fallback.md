# Reviewer Fallback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a reviewer stage cannot produce a usable review because its implementer failed, the stage runs again on the other configured implementer instead of taking the whole review down.

**Architecture:** Each review stage already resolves a `{ implementer, lane }` pair from the fleet config. A failure now retries that stage exactly once against the *other* review lane's pair. Nothing is invented: the fallback target is a lane the operator already configured and which the code already requires to be read-only. Because the final-say stage resumes the debate model's own session, the actual implementer that ran each stage is now tracked and carried forward, and a session id is dropped whenever the implementer changes — a thread id from one vendor is meaningless to another.

**Tech Stack:** Node.js ESM, no framework, plain `node:assert/strict` test scripts.

**Spec:** This document. The motivating incident: on 2026-09-08 the codex account hit its usage limit mid-session, which would have failed every review outright.

## Global Constraints

- No new dependencies.
- All 11 existing tests must still pass.
- Tests must run from both the repository and the installed tree, using the existing
  `skill/scripts/tests/paths.mjs` and `paths.sh` resolvers. Never hardcode `../../../bin`.
- Prompt substitution in `renderPrompt` is a single pass and must stay that way.
- Do not commit.

## Requirements

- **RF1** A stage whose implementer fails runs again on the other configured review lane's
  implementer.
- **RF2** Exactly one fallback attempt per stage. A failure of the fallback fails the stage.
- **RF3** Both a dispatch failure (relay error, timeout, usage limit) and an unusable
  response (a document that fails validation) count as a failure worth falling back on.
  From the operator's side both mean "this reviewer did not produce a usable review".
- **RF4** When both review lanes name the same implementer there is no fallback target. The
  original error is raised unchanged, with a log line saying why no fallback was possible.
- **RF5** The final-say stage resumes the session of whichever implementer actually ran the
  debate, not whichever the lane names. A session id is never passed to a different
  implementer than the one that created it.
- **RF6** A fallback that makes the main and debate reviewers the same vendor is disclosed
  in the posted review. The debate's entire value is that the second model does not share
  the first one's blind spots; a silently same-vendor debate would look identical to a real
  one while being worth much less.
- **RF7** Specialist jobs, which already tolerate individual failures, retry once on the
  other implementer before being recorded as failed.
- **RF8** Everything above is covered by tests that run from both layouts.

---

### Task 1: A stage can fall back to the other implementer

**Files:**
- Modify: `skill/scripts/review-pr.mjs`
- Test: `skill/scripts/tests/fallback.test.mjs` (create)

**Interfaces:**
- Produces: `fallbackFor(who, roles)` exported from `review-pr.mjs`. Given the `{ implementer, lane }`
  that just failed and the resolved `{ main, debate }` roles, returns the other role's
  `{ implementer, lane }`, or `null` when there is no different implementer to fall back to.
- Produces: `runStage({ role, who, brief, session, send, roles, onFallback })` exported from
  `review-pr.mjs`. Calls `send(role, who, brief, session)`; on a thrown error, resolves a
  fallback and calls `send` again with it, dropping `session` because the thread belongs to
  the failed implementer. Returns `{ run, who }` where `who` is the pair that actually
  succeeded. Rethrows the *original* error if there is no fallback or the fallback also fails.

- [ ] **Step 1: Write the failing test**

Create `skill/scripts/tests/fallback.test.mjs`:

```javascript
import assert from 'node:assert/strict';
import { fallbackFor, runStage } from '../review-pr.mjs';

const roles = {
  main: { implementer: 'codex', lane: 'review-main' },
  debate: { implementer: 'claude', lane: 'review-debate' },
};

// --- fallbackFor -------------------------------------------------------------------
assert.deepEqual(fallbackFor(roles.main, roles), roles.debate,
  'a failed main falls back to the debate lane pair');
assert.deepEqual(fallbackFor(roles.debate, roles), roles.main,
  'a failed debate falls back to the main lane pair');

// Nothing to fall back to when both lanes name the same implementer.
const sameVendor = {
  main: { implementer: 'codex', lane: 'review-main' },
  debate: { implementer: 'codex', lane: 'review-debate' },
};
assert.equal(fallbackFor(sameVendor.main, sameVendor), null,
  'no fallback exists when both lanes are the same implementer');

// --- runStage ----------------------------------------------------------------------
// The happy path does not touch the fallback.
let calls = [];
let result = await runStage({
  role: 'main', who: roles.main, brief: 'b', roles,
  send: (role, who) => { calls.push(who.implementer); return { text: 'ok' }; },
});
assert.deepEqual(calls, ['codex'], 'a working implementer is used once');
assert.equal(result.who.implementer, 'codex', 'the successful implementer is reported');

// A failure falls back to the other vendor.
calls = [];
const switched = [];
result = await runStage({
  role: 'main', who: roles.main, brief: 'b', roles,
  onFallback: (from, to) => switched.push(`${from.implementer}->${to.implementer}`),
  send: (role, who) => {
    calls.push(who.implementer);
    if (who.implementer === 'codex') throw new Error('usage limit');
    return { text: 'ok' };
  },
});
assert.deepEqual(calls, ['codex', 'claude'], 'a failed stage retries on the other implementer');
assert.equal(result.who.implementer, 'claude', 'the fallback implementer is reported');
assert.deepEqual(switched, ['codex->claude'], 'the switch is announced');

// The session belongs to the implementer that made it, so it must not cross vendors.
let sawSession = 'unset';
await runStage({
  role: 'rebuttal', who: roles.debate, brief: 'b', session: 'thread-abc', roles,
  send: (role, who, brief, session) => {
    if (who.implementer === 'claude') throw new Error('down');
    sawSession = session;
    return { text: 'ok' };
  },
});
assert.equal(sawSession, null,
  'a session id must not be handed to a different implementer than the one that created it');

// Exactly one attempt at the fallback, and the original error is what surfaces.
calls = [];
await assert.rejects(
  runStage({
    role: 'main', who: roles.main, brief: 'b', roles,
    send: (role, who) => { calls.push(who.implementer); throw new Error(`${who.implementer} failed`); },
  }),
  /codex failed/,
  'when the fallback also fails, the original error is raised');
assert.deepEqual(calls, ['codex', 'claude'], 'the fallback is attempted exactly once');

// No fallback target means the original error, unchanged, with no second attempt.
calls = [];
await assert.rejects(
  runStage({
    role: 'main', who: sameVendor.main, brief: 'b', roles: sameVendor,
    send: (role, who) => { calls.push(who.implementer); throw new Error('only vendor down'); },
  }),
  /only vendor down/);
assert.deepEqual(calls, ['codex'], 'no second attempt when there is nothing to fall back to');

console.log('fallback.test.mjs: all assertions passed');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node skill/scripts/tests/fallback.test.mjs`
Expected: FAIL — no export named `fallbackFor`.

- [ ] **Step 3: Implement both helpers**

In `skill/scripts/review-pr.mjs`, add near the other stage helpers:

```javascript
/**
 * Where a failed stage goes next: the other review lane's implementer.
 *
 * The fallback target is deliberately a lane the operator already configured rather than an
 * invented one. It is known to exist, known to be read-only, and carries its own model and
 * effort. When both lanes name the same implementer there is nowhere to go, and the caller
 * raises the original error instead of pretending it retried.
 */
export function fallbackFor(who, roles) {
  const other = who.implementer === roles.main.implementer ? roles.debate : roles.main;
  if (!other || other.implementer === who.implementer) return null;
  return other;
}

/**
 * Run one stage, and if its implementer cannot produce a usable result, run it once more on
 * the other one.
 *
 * A vendor outage used to take the whole review down: on 2026-09-08 a usage limit on one
 * account failed every run outright. Both a relay failure and an unusable document count,
 * because from here they are the same thing — this reviewer did not produce a review.
 *
 * The session is dropped on the way across. A thread id names a conversation inside one
 * vendor's service and means nothing to another, so resuming with it would either error or,
 * worse, silently start a cold session while the caller believes it is warm.
 */
export async function runStage({ role, who, brief, session = null, roles, send, onFallback }) {
  try {
    return { run: await send(role, who, brief, session), who };
  } catch (error) {
    const other = fallbackFor(who, roles);
    if (!other) {
      log(`${role}: ${who.implementer} failed and no other implementer is configured to fall back to`);
      throw error;
    }
    log(`${role}: ${who.implementer} failed (${error.message}); retrying on ${other.implementer}`);
    if (onFallback) onFallback(who, other);
    try {
      return { run: await send(role, other, brief, null), who: other };
    } catch (fallbackError) {
      log(`${role}: fallback to ${other.implementer} also failed (${fallbackError.message})`);
      throw error;
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node skill/scripts/tests/fallback.test.mjs`
Expected: PASS.

---

### Task 2: The stages use the fallback, and the final say follows the debate

**Files:**
- Modify: `skill/scripts/review-pr.mjs`
- Test: `skill/scripts/tests/wiring.test.mjs` (extend)

**Interfaces:**
- Consumes: `runStage` and `fallbackFor` from Task 1.
- Produces: `runLog.fallbacks` — an array of `{ role, from, to }` recording every switch.
- Produces: `who.debateActual` — the pair that actually ran the debate, used by the final-say
  and specialist stages.

- [ ] **Step 1: Write the failing test**

Append to `skill/scripts/tests/wiring.test.mjs`, before its final `console.log`:

```javascript
// --- a vendor outage must not take the whole review down --------------------------
assert.match(reviewPr, /runStage\(\{/,
  'stages must run through runStage so a failed implementer can fall back');
assert.match(reviewPr, /debateActual/,
  'the implementer that actually ran the debate must be tracked');
assert.match(reviewPr, /session: debateThreadId/,
  'the final say must resume the debate session explicitly');
assert.doesNotMatch(reviewPr, /send\('rebuttal', who\.debate,/,
  'the final say must not assume the lane implementer ran the debate');
assert.match(reviewPr, /runLog\.fallbacks/,
  'every fallback must be recorded in the run log');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node skill/scripts/tests/wiring.test.mjs`
Expected: FAIL on the `runStage` assertion.

- [ ] **Step 3: Record fallbacks and wire the main stage**

In `skill/scripts/review-pr.mjs`, after `runLog.who = who; save();` add:

```javascript
    runLog.fallbacks = [];
    const noteFallback = (role) => (from, to) => {
      runLog.fallbacks.push({ role, from: from.implementer, to: to.implementer });
      save();
    };
```

Then change the main stage. Replace:

```javascript
      const mainRun = send('main', who.main, mainBrief);
```

with:

```javascript
      const mainStage = await runStage({
        role: 'main', who: who.main, brief: mainBrief, roles: who, send,
        onFallback: noteFallback('main'),
      });
      const mainRun = mainStage.run;
```

Note: `send` is currently synchronous. `runStage` awaits it, which is safe for a synchronous
function. Do not change `send`'s signature.

Note: `roles: who` works because `who` already has `.main` and `.debate`. If `who` has gained
other keys by this point, pass `{ main: who.main, debate: who.debate }` explicitly instead.

- [ ] **Step 4: Wire the debate stage and remember who ran it**

Replace:

```javascript
      const debateRun = send('debate', who.debate, debateBrief);
```

with:

```javascript
      const debateStage = await runStage({
        role: 'debate', who: who.debate, brief: debateBrief, roles: who, send,
        onFallback: noteFallback('debate'),
      });
      const debateRun = debateStage.run;
      // The final say resumes this session, and the specialists run beside it, so both must
      // follow the implementer that actually answered rather than the one the lane names.
      who.debateActual = debateStage.who;
```

Immediately after the `who` object is first built (where `main` and `debate` are resolved),
add a default so a cached resume that skips the debate stage still has the field:

```javascript
    who.debateActual = who.debate;
```

- [ ] **Step 5: Wire the final say to the implementer that actually ran the debate**

Replace:

```javascript
        const rebuttalRun = send('rebuttal', who.debate, rebuttalBrief, debateThreadId);
```

with:

```javascript
        const rebuttalStage = await runStage({
          role: 'rebuttal', who: who.debateActual, brief: rebuttalBrief,
          session: debateThreadId, roles: who, send,
          onFallback: noteFallback('rebuttal'),
        });
        const rebuttalRun = rebuttalStage.run;
```

- [ ] **Step 6: Point the specialists at the same implementer**

In the specialist job construction, replace `who: who.debate,` with:

```javascript
        who: who.debateActual,
```

- [ ] **Step 7: Run the tests**

Run: `node skill/scripts/tests/wiring.test.mjs && node skill/scripts/tests/fallback.test.mjs && node --check skill/scripts/review-pr.mjs`
Expected: all pass.

---

### Task 3: Specialists retry on the other implementer

**Files:**
- Modify: `skill/scripts/review-pr.mjs`
- Test: `skill/scripts/tests/fallback.test.mjs` (extend)

**Interfaces:**
- Consumes: `fallbackFor` from Task 1.

- [ ] **Step 1: Write the failing test**

Append to `skill/scripts/tests/fallback.test.mjs`, before its final `console.log`:

```javascript
// Specialists already tolerate a single failure, but a whole vendor being down should not
// silently cost every axis. Each failed job gets one retry on the other implementer.
import { retrySpecialists } from '../review-pr.mjs';

const attempted = [];
const retried = await retrySpecialists({
  results: [
    { role: 'specialist-logic', text: 'ok' },
    { role: 'specialist-security', error: new Error('usage limit') },
  ],
  who: roles.debate,
  roles,
  runJobs: async (jobs) => {
    attempted.push(...jobs.map(j => `${j.role}:${j.who.implementer}`));
    return jobs.map(j => ({ role: j.role, text: 'recovered' }));
  },
  briefFor: name => `brief for ${name}`,
});

assert.deepEqual(attempted, ['specialist-security:codex'],
  'only the failed specialist is retried, and on the other implementer');
const security = retried.find(r => r.role === 'specialist-security');
assert.equal(security.text, 'recovered', 'the retried specialist replaces the failed result');
assert.ok(!security.error, 'a recovered specialist is no longer an error');
const logic = retried.find(r => r.role === 'specialist-logic');
assert.equal(logic.text, 'ok', 'a specialist that worked is left alone');

// With no fallback target nothing is retried.
const noRetry = await retrySpecialists({
  results: [{ role: 'specialist-logic', error: new Error('down') }],
  who: sameVendor.debate,
  roles: sameVendor,
  runJobs: async () => { throw new Error('must not be called'); },
  briefFor: name => name,
});
assert.ok(noRetry[0].error, 'without a fallback the failure stands');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node skill/scripts/tests/fallback.test.mjs`
Expected: FAIL — no export named `retrySpecialists`.

- [ ] **Step 3: Implement it**

In `skill/scripts/review-pr.mjs`:

```javascript
/**
 * Give every failed specialist one attempt on the other implementer.
 *
 * A single specialist failing is already survivable — the run reports the axis as
 * unexamined and refuses to approve. A whole vendor being unavailable would cost every
 * axis at once, which turns a good review into a COMMENT with nothing in it.
 */
export async function retrySpecialists({ results, who, roles, runJobs, briefFor }) {
  const failed = results.filter(r => r.error);
  if (failed.length === 0) return results;

  const other = fallbackFor(who, roles);
  if (!other) {
    log(`specialists: ${failed.length} failed and no other implementer is configured`);
    return results;
  }

  log(`specialists: retrying ${failed.map(r => r.role).join(', ')} on ${other.implementer}`);
  const jobs = failed.map(r => ({
    role: r.role,
    who: other,
    brief: briefFor(r.role.replace('specialist-', '')),
  }));
  const retried = await runJobs(jobs);
  const byRole = new Map(retried.map(r => [r.role, r]));
  return results.map(r => (r.error && byRole.has(r.role) ? byRole.get(r.role) : r));
}
```

- [ ] **Step 4: Use it in the specialist stage**

In the specialist stage, immediately after `const results = await dispatchAll(...)`, replace
the assignment with:

```javascript
      let results = await dispatchAll({ jobs, cwd: worktree, outDir, timeout: opts.timeout });
      results = await retrySpecialists({
        results,
        who: who.debateActual,
        roles: who,
        runJobs: retryJobs => dispatchAll({
          jobs: retryJobs, cwd: worktree, outDir: path.join(outDir, 'retry'), timeout: opts.timeout,
        }),
        briefFor: name => specialistBrief(name, { baseRef, headSha: pr.head }),
      });
```

Note the separate `outDir` for the retry: `dispatchAll` writes artifacts to
`<outDir>/<role>/`, and reusing the same directory would overwrite the failed attempt's
artifacts, which are what you read to find out why it failed.

- [ ] **Step 5: Run the tests**

Run: `node skill/scripts/tests/fallback.test.mjs && node --check skill/scripts/review-pr.mjs`
Expected: PASS and clean.

---

### Task 4: A same-vendor debate is disclosed

**Files:**
- Modify: `skill/scripts/lib/render.mjs`
- Modify: `skill/scripts/review-pr.mjs` (pass the flag into the body)
- Test: `skill/scripts/tests/render.test.mjs` (extend)

**Interfaces:**
- Consumes: `who.main` and `who.debateActual`.
- Produces: `renderBody({ who, finalDoc, posted, unanchored, fallbacks })` — a new optional
  `fallbacks` argument, an array of `{ role, from, to }`.

- [ ] **Step 1: Write the failing test**

Append to `skill/scripts/tests/render.test.mjs`, before its final `console.log`:

```javascript
// The debate is only worth its cost when the second model does not share the first one's
// blind spots. If a fallback made both reviewers the same vendor, the review must say so
// rather than looking identical to a real cross-vendor debate.
const degraded = renderBody({
  who: { main: { implementer: 'codex' }, debate: { implementer: 'codex' } },
  finalDoc: { head: 'abcdef1234', summary: 's', findings: [] },
  posted: [], unanchored: [],
  fallbacks: [{ role: 'debate', from: 'claude', to: 'codex' }],
});
assert.match(degraded, /same (model|vendor)/i,
  'a same-vendor debate must be disclosed in the posted review');
assert.match(degraded, /claude/,
  'the disclosure must name the implementer that was unavailable');

// A normal cross-vendor run says nothing about fallbacks.
const normal = renderBody({
  who: { main: { implementer: 'codex' }, debate: { implementer: 'claude' } },
  finalDoc: { head: 'abcdef1234', summary: 's', findings: [] },
  posted: [], unanchored: [], fallbacks: [],
});
assert.doesNotMatch(normal, /same (model|vendor)/i,
  'a healthy run must not carry a degradation notice');
assert.doesNotMatch(normal, /unavailable/i,
  'a healthy run must not mention anything being unavailable');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node skill/scripts/tests/render.test.mjs`
Expected: FAIL on the disclosure assertion.

- [ ] **Step 3: Render the disclosure**

In `skill/scripts/lib/render.mjs`, change the signature:

```javascript
export function renderBody({ who, finalDoc, posted, unanchored, fallbacks = [] }) {
```

Then, immediately after the `**Review** on ...` line is appended, add:

```javascript
  // The debate's value is that the second model does not share the first one's blind spots.
  // If falling back collapsed both roles onto one vendor, the reader has to know: the review
  // looks the same either way, and it is worth materially less.
  if (fallbacks.length > 0) {
    const names = [...new Set(fallbacks.map(f => f.from))].join(', ');
    body += `\n\n> [!NOTE]\n`;
    body += `> \`${names}\` was unavailable during this run, so `;
    body += fallbacks.map(f => `the ${f.role} stage ran on \`${f.to}\``).join(' and ');
    body += `.`;
    if (who.main.implementer === who.debate.implementer) {
      body += ` Both reviewers were therefore the same model, so the debate could not `
        + `challenge the first pass from a different vendor's blind spots. Treat this `
        + `review as a single-model pass.`;
    }
    body += '\n';
  }
```

- [ ] **Step 4: Pass the flag from the pipeline**

In `skill/scripts/review-pr.mjs`, change the `renderBody` call to include the fallbacks and
the implementer that actually ran:

```javascript
    const body = renderBody({
      who: { main: who.main, debate: who.debateActual },
      finalDoc, posted: toPost, unanchored, fallbacks: runLog.fallbacks || [],
    });
```

- [ ] **Step 5: Run the tests**

Run: `node skill/scripts/tests/render.test.mjs && node --check skill/scripts/lib/render.mjs && node --check skill/scripts/review-pr.mjs`
Expected: all pass.

---

### Task 5: Documentation and full suite

**Files:**
- Modify: `README.md`
- Modify: `docs/ARCHITECTURE.md`
- Test: every file under `skill/scripts/tests/`

- [ ] **Step 1: Document it in the README**

In `README.md`, after the "Why two vendors" section, add:

```markdown
### When a vendor is down

If a stage's implementer fails — an outage, a timeout, an exhausted usage limit, or a
response that will not validate — that stage runs again once on the other configured review
lane's implementer. One retry, then the stage fails for real.

This keeps a review alive through a single vendor's bad day, at a cost the review states
plainly: if the fallback puts both reviewers on the same model, the posted review says so.
A same-vendor debate cannot challenge the first pass from a different vendor's blind spots,
and it would otherwise look identical to a real one.

There is no fallback when both lanes already name the same implementer. Configure two
vendors, or accept that an outage stops reviews.
```

- [ ] **Step 2: Document it in the architecture notes**

In `docs/ARCHITECTURE.md`, under "Design decisions", add:

```markdown
**Fallback crosses vendors, and says so.** A failed stage retries once on the other
configured lane's implementer. The fallback target is never invented — it is a lane the
operator configured, already required to be read-only. The session id is dropped when the
implementer changes, because a thread id names a conversation inside one vendor's service.
When the fallback collapses both reviewers onto one vendor the posted review discloses it,
since the debate's whole value is the second model's different blind spots.
```

Add to the failure modes table:

```markdown
| `<role>: <implementer> failed ...; retrying on <other>` | That vendor could not produce a usable review. One retry on the other lane's implementer. |
| A review carrying a "was unavailable during this run" note | A fallback fired. If it also says both reviewers were the same model, treat the review as a single-model pass. |
```

- [ ] **Step 3: Run every test from the repository**

Run: `for t in skill/scripts/tests/*.mjs; do node "$t" || exit 1; done && for t in skill/scripts/tests/*.sh; do [ "$(basename "$t")" = "paths.sh" ] && continue; bash "$t" || exit 1; done && echo ALL PASS`
Expected: `ALL PASS`

- [ ] **Step 4: Syntax-check everything**

Run: `for f in $(find . -name '*.mjs' -not -path './.git/*'); do node --check "$f" || exit 1; done && for f in $(find . -name '*.sh' -not -path './.git/*'); do bash -n "$f" || exit 1; done && echo clean`
Expected: `clean`

- [ ] **Step 5: Report**

Report every file changed, the verbatim output of the full test run, and anything in the
plan that did not match the code. Do not commit.
