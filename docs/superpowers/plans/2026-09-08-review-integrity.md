# Review Integrity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the bot's posted `APPROVE` verdict trustworthy, and stop it losing or over-serving review requests.

**Architecture:** The verdict moves from a specialist-only function to a single `reviewVerdict()` that considers every source of blocking evidence and refuses to approve an incomplete review. Deduplication stops destroying evidence — it suppresses a duplicate *comment* while the finding still counts. The watcher becomes the owner of trigger state, marking a mention handled only after a review attempt succeeds, with a bounded retry.

**Tech Stack:** Node.js (ESM, no framework), plain `node:assert/strict` test scripts run directly, bash for the watcher.

**Spec:** `docs/REVIEW-INTEGRITY-SPEC.md`

## Global Constraints

- Node.js 18+. No new dependencies — nothing may be added to any manifest.
- Tests are plain Node scripts under `skill/scripts/tests/`, run as `node <file>`, exiting non-zero on failure. Follow the existing style in `skill/scripts/tests/render.test.mjs`. No test framework.
- Two severity vocabularies exist and neither may be changed:
  - Debated findings: `blocking | non-blocking` (enforced in `skill/scripts/lib/validate.mjs:4`).
  - Specialist findings: `critical | high | medium | low`, blocking set is `critical, high, medium` (`skill/scripts/lib/specialists.mjs:9`).
- Stored run documents (`run.json`) from earlier versions must still load. Any new field on a stage document is additive and must default when absent.
- The HTML marker comment at the top of every posted body is parsed by other tooling. Its format is load-bearing and must not change shape.
- Do not commit. The orchestrator reviews every diff and lands it.

---

### Task 1: Unified verdict across all evidence

Implements R1, R2, R3. This is the High-severity fix.

**Files:**
- Modify: `skill/scripts/lib/specialists.mjs` (replace `specialistVerdict`, change `dedupeSpecialists`)
- Modify: `skill/scripts/review-pr.mjs:390` (call site), `:386` (specialists object)
- Test: `skill/scripts/tests/verdict.test.mjs` (create)

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:
  - `reviewVerdict({ debated, specialists, failedSpecialists })` returning
    `{ event: 'APPROVE'|'REQUEST_CHANGES'|'COMMENT', debatedBlocking: [], specialistBlocking: [], incomplete: [] }`
  - `dedupeSpecialists(specialistFindings, takenPositions)` returning `{ kept: [], suppressed: [] }` (was: a plain array)

- [ ] **Step 1: Write the failing test**

Create `skill/scripts/tests/verdict.test.mjs`:

```javascript
import assert from 'node:assert/strict';
import { reviewVerdict, dedupeSpecialists } from '../lib/specialists.mjs';

// A debated blocking finding must block approval on its own. This is the defect that
// shipped: the verdict used to read specialist findings only.
const debatedBlocker = {
  id: 'F1', status: 'agreed', severity: 'blocking',
  file: 'src/auth.js', line_start: 42, claim: 'token not verified',
};

assert.equal(
  reviewVerdict({ debated: [debatedBlocker], specialists: [], failedSpecialists: [] }).event,
  'REQUEST_CHANGES',
  'an agreed blocking debated finding must prevent APPROVE',
);

// Withdrawn findings are not evidence.
assert.equal(
  reviewVerdict({
    debated: [{ ...debatedBlocker, status: 'withdrawn' }],
    specialists: [], failedSpecialists: [],
  }).event,
  'APPROVE',
  'a withdrawn finding must not block',
);

// Non-blocking debated findings do not block.
assert.equal(
  reviewVerdict({
    debated: [{ ...debatedBlocker, severity: 'non-blocking' }],
    specialists: [], failedSpecialists: [],
  }).event,
  'APPROVE',
  'a non-blocking debated finding must not block',
);

// The specialist vocabulary is different and must still work.
for (const severity of ['critical', 'high', 'medium']) {
  assert.equal(
    reviewVerdict({
      debated: [], specialists: [{ severity, file: 'a.js', line: 1 }], failedSpecialists: [],
    }).event,
    'REQUEST_CHANGES',
    `specialist severity ${severity} must block`,
  );
}
assert.equal(
  reviewVerdict({
    debated: [], specialists: [{ severity: 'low', file: 'a.js', line: 1 }], failedSpecialists: [],
  }).event,
  'APPROVE',
  'specialist severity low must not block',
);

// A clean run still approves.
assert.equal(
  reviewVerdict({ debated: [], specialists: [], failedSpecialists: [] }).event,
  'APPROVE',
  'no findings and no failures must approve',
);

// Deduplication must suppress the duplicate comment without destroying the evidence.
const taken = [{ file: 'src/auth.js', line: 42 }];
const { kept, suppressed } = dedupeSpecialists(
  [{ severity: 'high', file: 'src/auth.js', line: 42, claim: 'same spot' },
   { severity: 'low', file: 'src/other.js', line: 7, claim: 'elsewhere' }],
  taken,
);
assert.equal(kept.length, 1, 'the colliding finding must not be posted as a comment');
assert.equal(suppressed.length, 1, 'the colliding finding must be retained as evidence');
assert.equal(
  reviewVerdict({ debated: [], specialists: [...kept, ...suppressed], failedSpecialists: [] }).event,
  'REQUEST_CHANGES',
  'a suppressed blocking finding must still block approval',
);

console.log('verdict.test.mjs: all assertions passed');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node skill/scripts/tests/verdict.test.mjs`
Expected: FAIL with `SyntaxError: The requested module '../lib/specialists.mjs' does not provide an export named 'reviewVerdict'`

- [ ] **Step 3: Replace `specialistVerdict` with `reviewVerdict`**

In `skill/scripts/lib/specialists.mjs`, delete the `specialistVerdict` function and add:

```javascript
/**
 * The posted verdict, from every source of evidence at once.
 *
 * Two severity vocabularies meet here. Debated findings carry blocking|non-blocking and
 * only count once the final-say pass has marked them agreed; specialist findings carry
 * critical|high|medium|low. Reading only the specialist half is what let an agreed
 * blocking finding ship with an APPROVE.
 *
 * A failed specialist is not a clean specialist: an unexamined axis downgrades the run to
 * COMMENT rather than letting it approve.
 */
export function reviewVerdict({ debated = [], specialists = [], failedSpecialists = [] }) {
  const debatedBlocking = debated.filter(f => f.status === 'agreed' && f.severity === 'blocking');
  const specialistBlocking = specialists.filter(f => BLOCKING.has(f.severity));
  const incomplete = [...failedSpecialists];

  let event = 'APPROVE';
  if (debatedBlocking.length > 0 || specialistBlocking.length > 0) event = 'REQUEST_CHANGES';
  else if (incomplete.length > 0) event = 'COMMENT';

  return { event, debatedBlocking, specialistBlocking, incomplete };
}
```

- [ ] **Step 4: Make deduplication non-destructive**

Replace `dedupeSpecialists` in the same file:

```javascript
/**
 * Split specialist findings into the ones worth posting and the ones a debated finding
 * already covers. Suppressed findings are returned rather than dropped: they are still
 * evidence for the verdict, and the duplicate of a debated blocker is exactly the finding
 * most likely to corroborate a real defect.
 */
export function dedupeSpecialists(specialistFindings, takenPositions) {
  const seen = new Set(takenPositions.map(p => `${p.file}:${p.line}`));
  const kept = [];
  const suppressed = [];
  for (const f of specialistFindings) {
    const key = `${f.file}:${f.line}`;
    if (seen.has(key)) { suppressed.push(f); continue; }
    seen.add(key);
    kept.push(f);
  }
  return { kept, suppressed };
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `node skill/scripts/tests/verdict.test.mjs`
Expected: PASS, printing `verdict.test.mjs: all assertions passed`

- [ ] **Step 6: Wire the new verdict into the pipeline**

In `skill/scripts/review-pr.mjs`:

Change the import on line 27 from `specialistVerdict` to `reviewVerdict`.

Change the specialists assembly (currently around line 385) from:

```javascript
      specialists = { ran, findings: dedupeSpecialists(found, taken) };
```

to:

```javascript
      const split = dedupeSpecialists(found, taken);
      specialists = { ran, failed, findings: split.kept, suppressed: split.suppressed };
```

Change the verdict call (currently line 390) from:

```javascript
    const { event: verdictEvent, blocking: specialistBlocking } = specialistVerdict(specialists.findings);
```

to:

```javascript
    // Cached stage documents written before this field existed have no `suppressed` and no
    // `failed`; both default so an old run.json still loads.
    const specialistEvidence = [...(specialists.findings || []), ...(specialists.suppressed || [])];
    const { event: verdictEvent, debatedBlocking, specialistBlocking, incomplete } = reviewVerdict({
      debated: finalDoc.findings || [],
      specialists: specialistEvidence,
      failedSpecialists: specialists.failed || [],
    });
```

Note: `verdictEvent` must be computed after `finalDoc` exists. If the current line 390 sits before `finalDoc` is assigned, move this block to immediately after the `toPost` filter (currently around line 394) and leave a blank line where it was.

- [ ] **Step 7: Run the full test directory to check nothing regressed**

Run: `for t in skill/scripts/tests/*.mjs; do node "$t" || exit 1; done`
Expected: every test prints its pass line, exit 0.

---

### Task 2: A failed specialist cannot approve

Implements R4. Task 1 already added the `failed` plumbing to `reviewVerdict`; this task populates it and says so in the posted body.

**Files:**
- Modify: `skill/scripts/review-pr.mjs` (specialist result loop around line 373-386, verdict body around line 433-441)
- Test: `skill/scripts/tests/verdict.test.mjs` (extend)

**Interfaces:**
- Consumes: `reviewVerdict` from Task 1.
- Produces: `specialists.failed` — an array of specialist names that errored or returned an unusable document.

- [ ] **Step 1: Write the failing test**

Append to `skill/scripts/tests/verdict.test.mjs`, before its final `console.log`:

```javascript
// An axis that failed is not an axis that came back clean. A run with a failed specialist
// and no findings must not approve.
const incompleteVerdict = reviewVerdict({
  debated: [], specialists: [], failedSpecialists: ['security'],
});
assert.equal(incompleteVerdict.event, 'COMMENT',
  'a failed specialist must downgrade APPROVE to COMMENT');
assert.deepEqual(incompleteVerdict.incomplete, ['security'],
  'the failed axis must be named in the verdict');

// A real blocker still outranks incompleteness.
assert.equal(
  reviewVerdict({
    debated: [], specialists: [{ severity: 'high', file: 'a.js', line: 1 }],
    failedSpecialists: ['security'],
  }).event,
  'REQUEST_CHANGES',
  'a blocking finding outranks an incomplete run',
);
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node skill/scripts/tests/verdict.test.mjs`
Expected: PASS if Task 1 implemented `failedSpecialists` fully. If it FAILS with an assertion on `COMMENT`, fix `reviewVerdict` before continuing.

- [ ] **Step 3: Collect the failed specialists**

In `skill/scripts/review-pr.mjs`, in the specialist result loop, add a `failed` array alongside `ran` and record both failure paths:

```javascript
      const found = [];
      const ran = [];
      const failed = [];
      for (const r of results) {
        const name = r.role.replace('specialist-', '');
        if (r.error) {
          log(`WARNING specialist ${name} failed: ${r.error.message}`);
          failed.push(name);
          continue;
        }
        try {
          found.push(...validateSpecialist(r.text, name).findings);
          ran.push(name);
        } catch (error) {
          log(`WARNING specialist ${name} unusable: ${error.message}`);
          failed.push(name);
        }
      }
```

- [ ] **Step 4: Say it in the posted body**

In the verdict body construction (currently around line 434), after the existing
`**Specialist pass**` line, add the incompleteness disclosure. Replace:

```javascript
    vBody += specialistBlocking.length > 0
      ? `${specialistBlocking.length} blocking finding(s) drive **${verdictEvent}**.`
      : `No blocking findings from the specialist pass — **${verdictEvent}**.`;
```

with:

```javascript
    const blockerCount = debatedBlocking.length + specialistBlocking.length;
    if (blockerCount > 0) {
      const parts = [];
      if (debatedBlocking.length) parts.push(`${debatedBlocking.length} agreed`);
      if (specialistBlocking.length) parts.push(`${specialistBlocking.length} specialist`);
      vBody += `${blockerCount} blocking finding(s) (${parts.join(', ')}) drive **${verdictEvent}**.`;
    } else if (incomplete.length > 0) {
      vBody += `No blocking findings, but **${incomplete.join(', ')}** did not complete. `
        + `That axis was not examined, so this run does not approve — **${verdictEvent}**.`;
    } else {
      vBody += `No blocking findings from any pass — **${verdictEvent}**.`;
    }
```

- [ ] **Step 5: Run the tests**

Run: `node skill/scripts/tests/verdict.test.mjs && node --check skill/scripts/review-pr.mjs`
Expected: test passes, syntax check clean.

- [ ] **Step 6: Verify the marker line still carries the counts**

Confirm the `debate-review-specialists` marker still renders. Run:

```bash
grep -n 'debate-review-specialists head=' skill/scripts/review-pr.mjs
```

Expected: one match, still containing `verdict=${verdictEvent}` and `blocking=`. Update its `blocking=` value to `${debatedBlocking.length + specialistBlocking.length}` so the marker matches the body.

---

### Task 3: Authorize who may trigger a review

Implements R5.

**Files:**
- Modify: `bin/pr-mention-scan.mjs`
- Modify: `bin/pr-debate-watcher.sh` (pass the allowlist path)
- Create: `config/allowed-triggers.example`
- Test: `skill/scripts/tests/mention-scan.test.mjs` (create)

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `isAuthorized(login, { owner, allowed })` exported from `bin/pr-mention-scan.mjs`, returning boolean.

- [ ] **Step 1: Write the failing test**

Create `skill/scripts/tests/mention-scan.test.mjs`:

```javascript
import assert from 'node:assert/strict';
import { isAuthorized } from '../../../bin/pr-mention-scan.mjs';

// The owner never needs to be listed.
assert.equal(isAuthorized('Ksawyoux', { owner: 'Ksawyoux', allowed: new Set() }), true,
  'the owner is always authorized');

// Comparison is case-insensitive: GitHub logins are not case-sensitive.
assert.equal(isAuthorized('ksawyoux', { owner: 'Ksawyoux', allowed: new Set() }), true,
  'owner match must be case-insensitive');

// A listed collaborator is authorized.
assert.equal(isAuthorized('teammate', { owner: 'Ksawyoux', allowed: new Set(['teammate']) }), true,
  'an allowlisted login is authorized');

// Anyone else is not. This is the defect: any commenter could spend the budget.
assert.equal(isAuthorized('drive-by', { owner: 'Ksawyoux', allowed: new Set(['teammate']) }), false,
  'an unlisted login must not trigger a review');

// A missing login is never authorized.
assert.equal(isAuthorized('', { owner: 'Ksawyoux', allowed: new Set() }), false,
  'an empty login must not be authorized');

console.log('mention-scan.test.mjs: all assertions passed');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node skill/scripts/tests/mention-scan.test.mjs`
Expected: FAIL — no export named `isAuthorized`.

- [ ] **Step 3: Add the authorization check**

In `bin/pr-mention-scan.mjs`, add near the top after the option parsing:

```javascript
/**
 * Who may spend the operator's model budget. The repository owner always may; everyone
 * else must be listed. Logins are compared lowercased because GitHub logins are not
 * case-sensitive.
 */
export function isAuthorized(login, { owner, allowed }) {
  const who = String(login || '').toLowerCase();
  if (!who) return false;
  if (who === String(owner || '').toLowerCase()) return true;
  return allowed.has(who);
}

function loadAllowlist(filePath) {
  if (!filePath) return new Set();
  try {
    return new Set(
      fs.readFileSync(filePath, 'utf8')
        .split('\n')
        .map(line => line.replace(/#.*$/, '').trim().toLowerCase())
        .filter(Boolean),
    );
  } catch {
    return new Set();   // no allowlist file: owner-only, which is the safe default
  }
}
```

Read the new option alongside the existing ones:

```javascript
const allowFile = opt('allow-file') || '';
const allowed = loadAllowlist(allowFile);
```

- [ ] **Step 4: Enforce it in the comment loop**

In the comment loop, after the existing `if (author === bot) continue;` line, add:

```javascript
      if (!body.includes(trigger)) continue;
      if (!isAuthorized(comment.user?.login, { owner, allowed })) {
        process.stderr.write(
          `pr-mention-scan: ignoring trigger from unauthorized login ${comment.user?.login}\n`);
        fresh.push(id);   // record it so the same comment is not re-examined every cycle
        continue;
      }
```

Note the ordering: the trigger test must come before the authorization test, so unrelated comments are not logged as unauthorized.

- [ ] **Step 5: Guard the module against import side effects**

The test imports this file. Wrap the top-level scan so importing it does not execute a network scan. Immediately after the imports, capture whether this module is the entry point:

```javascript
const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
```

and wrap the existing top-level scan body (from the `const search = await api(...)` line to the final output loop) in:

```javascript
if (isMain) {
  // ... existing scan body, indented one level ...
}
```

Keep the `usage` guard that exits when required options are missing inside that block too, or importing the module will exit the test process.

- [ ] **Step 6: Run test to verify it passes**

Run: `node skill/scripts/tests/mention-scan.test.mjs`
Expected: PASS.

- [ ] **Step 7: Create the example allowlist and wire the watcher**

Create `config/allowed-triggers.example`:

```
# One GitHub login per line. The repository owner is always authorized and does not
# need to be listed. Lines starting with # are ignored.
# teammate-login
```

In `bin/pr-debate-watcher.sh`, add next to the other state paths:

```bash
ALLOW_FILE="${STATE_DIR}/allowed-triggers"
```

and add `--allow-file "${ALLOW_FILE}"` to both `pr-mention-scan.mjs` invocations.

- [ ] **Step 8: Verify the watcher still parses**

Run: `bash -n bin/pr-debate-watcher.sh && node --check bin/pr-mention-scan.mjs`
Expected: both clean.

---

### Task 4: A failed review keeps its trigger

Implements R6. State ownership moves from the scanner to the watcher.

**Files:**
- Modify: `bin/pr-mention-scan.mjs` (stop writing handled state unless asked)
- Modify: `bin/pr-debate-watcher.sh` (mark handled after success; bounded retry)
- Test: `skill/scripts/tests/watcher-retry.test.sh` (create)

**Interfaces:**
- Consumes: `bin/pr-mention-scan.mjs` from Task 3.
- Produces: `--mark-handled` flag on `pr-mention-scan.mjs`; `${STATE_DIR}/attempts` file, lines of `<comment-id> <count>`.

- [ ] **Step 1: Write the failing test**

Create `skill/scripts/tests/watcher-retry.test.sh`:

```bash
#!/bin/bash
# The trigger must survive a failed review, and must not retry forever.
set -uo pipefail
fail=0
TD="$(mktemp -d)"
trap 'rm -rf "${TD}"' EXIT

STATE="${TD}/handled-mentions"
ATTEMPTS="${TD}/attempts"
touch "${STATE}" "${ATTEMPTS}"

# Source only the helper functions from the watcher.
# shellcheck disable=SC1090
MENTION_STATE="${STATE}" ATTEMPT_STATE="${ATTEMPTS}" MAX_ATTEMPTS=3 \
  source "$(dirname "$0")/../../../bin/lib/mention-state.sh"

# A failed review increments the attempt count and does NOT mark the mention handled.
record_failure 12345
if grep -q '^12345$' "${STATE}"; then
  echo "FAIL: a failed review must not mark the mention handled"; fail=1
fi
if ! grep -q '^12345 1$' "${ATTEMPTS}"; then
  echo "FAIL: the first failure must record attempt 1"; fail=1
fi

# Further failures keep counting.
record_failure 12345
record_failure 12345
if ! grep -q '^12345 3$' "${ATTEMPTS}"; then
  echo "FAIL: attempts must accumulate"; fail=1
fi

# At the cap the mention is given up on and marked handled, so it cannot loop forever.
if ! attempts_exhausted 12345; then
  echo "FAIL: 3 attempts must exhaust the retry budget"; fail=1
fi

# A successful review marks it handled and clears the attempt record.
record_success 67890
if ! grep -q '^67890$' "${STATE}"; then
  echo "FAIL: a successful review must mark the mention handled"; fail=1
fi

if [ "${fail}" -eq 0 ]; then
  echo "watcher-retry.test.sh: all assertions passed"
fi
exit "${fail}"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash skill/scripts/tests/watcher-retry.test.sh`
Expected: FAIL — `bin/lib/mention-state.sh` does not exist.

- [ ] **Step 3: Create the state helper**

Create `bin/lib/mention-state.sh`:

```bash
#!/bin/bash
# Trigger state, owned by the watcher rather than the scanner.
#
# The scanner used to append a comment id to the handled file as soon as it saw it, which
# consumed the trigger before the review had been attempted. Any failure then discarded
# the request permanently and the user saw silence. Here a mention is marked handled only
# on success, or once it has burned its retry budget.
#
# Expects MENTION_STATE, ATTEMPT_STATE and MAX_ATTEMPTS in the environment.

attempt_count() {
  local id="$1"
  local line
  line="$(grep "^${id} " "${ATTEMPT_STATE}" 2>/dev/null | tail -1)"
  if [ -z "${line}" ]; then echo 0; else echo "${line##* }"; fi
}

record_failure() {
  local id="$1"
  local next
  next=$(( $(attempt_count "${id}") + 1 ))
  grep -v "^${id} " "${ATTEMPT_STATE}" > "${ATTEMPT_STATE}.tmp" 2>/dev/null || true
  mv "${ATTEMPT_STATE}.tmp" "${ATTEMPT_STATE}"
  printf '%s %s\n' "${id}" "${next}" >> "${ATTEMPT_STATE}"
}

attempts_exhausted() {
  local id="$1"
  [ "$(attempt_count "${id}")" -ge "${MAX_ATTEMPTS}" ]
}

record_success() {
  local id="$1"
  printf '%s\n' "${id}" >> "${MENTION_STATE}"
  grep -v "^${id} " "${ATTEMPT_STATE}" > "${ATTEMPT_STATE}.tmp" 2>/dev/null || true
  mv "${ATTEMPT_STATE}.tmp" "${ATTEMPT_STATE}"
}

give_up() {
  local id="$1"
  printf '%s\n' "${id}" >> "${MENTION_STATE}"
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bash skill/scripts/tests/watcher-retry.test.sh`
Expected: PASS, printing `watcher-retry.test.sh: all assertions passed`

- [ ] **Step 5: Stop the scanner writing handled state**

In `bin/pr-mention-scan.mjs`, gate the state write behind a new flag so the seeding path
still works. Replace:

```javascript
if (fresh.length) {
  fs.appendFileSync(statePath, `${fresh.join('\n')}\n`);
}
```

with:

```javascript
  // Only the seeding run records what it saw. In normal operation the watcher marks a
  // mention handled after the review attempt, so a failed review keeps its trigger.
  if (markHandled && fresh.length) {
    fs.appendFileSync(statePath, `${fresh.join('\n')}\n`);
  }
```

and read the flag with the other options:

```javascript
const markHandled = process.argv.includes('--mark-handled');
```

Unauthorized ids from Task 3 must still be recorded even without the flag, or an
unauthorized comment is re-examined every five minutes. Change the Task 3 `fresh.push(id)`
line to write directly instead:

```javascript
        fs.appendFileSync(statePath, `${id}\n`);
```

- [ ] **Step 6: Rewire the watcher**

In `bin/pr-debate-watcher.sh`:

Add next to the other state paths, and source the helper after them:

```bash
ATTEMPT_STATE="${STATE_DIR}/attempts"
MAX_ATTEMPTS=3
touch "${MENTION_STATE}" "${ATTEMPT_STATE}" 2>/dev/null || true
# shellcheck disable=SC1091
source "${HOME}/.claude/scripts/lib/mention-state.sh"
```

Add `--mark-handled` to the seeding invocation only (the one inside the
`if [ ! -f "${MENTION_STATE}" ]` block).

Replace the review result `case` block with:

```bash
  case "${code}" in
    0) record_success "${comment_id}"; log "posted (on demand) ${url}" ;;
    3) record_success "${comment_id}"; log "already reviewed at this head ${url}" ;;
    *)
      record_failure "${comment_id}"
      if attempts_exhausted "${comment_id}"; then
        give_up "${comment_id}"
        log "GIVING UP on ${url} after ${MAX_ATTEMPTS} attempts (exit ${code})"
      else
        log "FAILED ${url} exit ${code}, will retry next cycle"
      fi
      printf '%s\n' "${out}" | tail -20 >> "${LOG}"
      ;;
  esac
```

- [ ] **Step 7: Update the installer to carry the new library**

In `install.sh`, the `bin/` copy loop lists three files by name. Add the library directory
before that loop:

```bash
run mkdir -p "${BIN_DEST}/lib"
run cp "${REPO_DIR}/bin/lib/mention-state.sh" "${BIN_DEST}/lib/mention-state.sh"
```

- [ ] **Step 8: Verify everything parses**

Run: `bash -n bin/pr-debate-watcher.sh && bash -n bin/lib/mention-state.sh && bash -n install.sh && node --check bin/pr-mention-scan.mjs`
Expected: all clean.

---

### Task 5: Read every page

Implements R7.

**Files:**
- Modify: `bin/pr-mention-scan.mjs`
- Test: `skill/scripts/tests/pagination.test.mjs` (create)

**Interfaces:**
- Consumes: `bin/pr-mention-scan.mjs` module shape from Task 3 (the `isMain` guard makes it importable).
- Produces: `paginate(fetchPage, { maxPages })` exported from `bin/pr-mention-scan.mjs`, returning a flat array.

- [ ] **Step 1: Write the failing test**

Create `skill/scripts/tests/pagination.test.mjs`:

```javascript
import assert from 'node:assert/strict';
import { paginate } from '../../../bin/pr-mention-scan.mjs';

// Three full pages then a short one: everything must come back.
const pages = [
  Array.from({ length: 100 }, (_, i) => ({ id: i })),
  Array.from({ length: 100 }, (_, i) => ({ id: 100 + i })),
  [{ id: 200 }],
];
const seen = [];
const all = await paginate(async (page) => {
  seen.push(page);
  return pages[page - 1] || [];
}, { maxPages: 10 });

assert.equal(all.length, 201, 'every item across every page must be returned');
assert.deepEqual(seen, [1, 2, 3], 'it must stop at the first short page');

// A single short page needs exactly one request.
const oneSeen = [];
const one = await paginate(async (page) => { oneSeen.push(page); return [{ id: 1 }]; },
  { maxPages: 10 });
assert.equal(one.length, 1);
assert.deepEqual(oneSeen, [1], 'a short first page must not trigger a second request');

// The cap stops a runaway.
let calls = 0;
const capped = await paginate(async () => {
  calls += 1;
  return Array.from({ length: 100 }, (_, i) => ({ id: i }));
}, { maxPages: 3 });
assert.equal(calls, 3, 'maxPages must cap the request count');
assert.equal(capped.length, 300);

console.log('pagination.test.mjs: all assertions passed');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node skill/scripts/tests/pagination.test.mjs`
Expected: FAIL — no export named `paginate`.

- [ ] **Step 3: Implement pagination**

In `bin/pr-mention-scan.mjs`, add:

```javascript
const PER_PAGE = 100;

/**
 * Read every page of a paged endpoint. A page shorter than PER_PAGE is the last one.
 * maxPages is a runaway guard, not a limit anyone should hit in normal use.
 */
export async function paginate(fetchPage, { maxPages = 10 } = {}) {
  const all = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const batch = await fetchPage(page);
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < PER_PAGE) break;
  }
  return all;
}
```

- [ ] **Step 4: Use it for the search**

Replace the single search call:

```javascript
const search = await api(`/search/issues?q=${query}&per_page=100`);
```

with:

```javascript
  const searchItems = await paginate(
    page => api(`/search/issues?q=${query}&per_page=${PER_PAGE}&page=${page}`)
      .then(r => r.items || []));
```

and change the loop header from `for (const item of search.items || [])` to
`for (const item of searchItems)`.

- [ ] **Step 5: Use it for both comment streams**

Replace the `streams` array and its loop body so each stream paginates. The stream entries
become path prefixes rather than complete URLs:

```javascript
  const streams = [
    `/repos/${repoOwner}/${repo}/issues/${number}/comments`,
    `/repos/${repoOwner}/${repo}/pulls/${number}/comments`,
  ];

  for (const stream of streams) {
    let comments;
    try {
      comments = await paginate(page =>
        api(`${stream}?per_page=${PER_PAGE}&page=${page}${sinceParam}`));
    } catch (error) {
      process.stderr.write(`pr-mention-scan: ${error.message}\n`);
      continue;
    }
```

Leave the rest of the comment loop unchanged.

- [ ] **Step 6: Run test to verify it passes**

Run: `node skill/scripts/tests/pagination.test.mjs && node --check bin/pr-mention-scan.mjs`
Expected: PASS and clean syntax.

---

### Task 6: `--force` bypasses the stage cache

Implements R8.

**Files:**
- Modify: `skill/scripts/review-pr.mjs:245`
- Test: `skill/scripts/tests/cache.test.mjs` (create)

**Interfaces:**
- Consumes: nothing.
- Produces: `loadCachedStages(outDir, head, { force })` — third parameter added, returns `{}` when `force` is true.

- [ ] **Step 1: Write the failing test**

Create `skill/scripts/tests/cache.test.mjs`:

```javascript
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCachedStages } from '../review-pr.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debate-review-cache-'));
fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
  pr: { head: 'abc123' },
  stages: { main: { doc: { schema: 'debate-review.findings.v1', findings: [] } } },
}));

// Without --force a resumed run reuses completed stages.
assert.ok(loadCachedStages(dir, 'abc123', { force: false }).main,
  'a normal run must resume from the cache');

// With --force nothing is reused: a mention is an explicit ask for a fresh pass, which is
// what the function docstring has always claimed.
assert.deepEqual(loadCachedStages(dir, 'abc123', { force: true }), {},
  '--force must ignore the cache entirely');

// A different head never resumes.
assert.deepEqual(loadCachedStages(dir, 'different', { force: false }), {},
  'a cache for another head must not be used');

fs.rmSync(dir, { recursive: true, force: true });
console.log('cache.test.mjs: all assertions passed');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node skill/scripts/tests/cache.test.mjs`
Expected: FAIL — `loadCachedStages` is not exported, and once exported the `--force` assertion fails.

- [ ] **Step 3: Export the function and honour force**

In `skill/scripts/review-pr.mjs`, change the declaration from `function loadCachedStages(outDir, head) {` to:

```javascript
export function loadCachedStages(outDir, head, { force = false } = {}) {
  if (force) return {};
```

keeping the rest of the body unchanged.

- [ ] **Step 4: Pass force at the call site**

Change line 245 from:

```javascript
  const cached = loadCachedStages(outDir, pr.head);
```

to:

```javascript
  const cached = loadCachedStages(outDir, pr.head, { force: opts.force });
```

- [ ] **Step 5: Confirm the module is still runnable as a script**

`review-pr.mjs` is executed directly by the watcher. Adding an `export` makes it a module,
which it already is. Verify the entry point still runs:

Run: `node skill/scripts/review-pr.mjs --help`
Expected: the usage text prints and the process exits without error.

- [ ] **Step 6: Run test to verify it passes**

Run: `node skill/scripts/tests/cache.test.mjs`
Expected: PASS.

---

### Task 7: Retry a transient token failure

Implements R9.

**Files:**
- Modify: `bin/pr-debate-watcher.sh`
- Test: `skill/scripts/tests/token-retry.test.sh` (create)

**Interfaces:**
- Consumes: nothing.
- Produces: `mint_token <minter-path>` in `bin/lib/mention-state.sh`, echoing the token on success and returning non-zero after exhausting retries.

- [ ] **Step 1: Write the failing test**

Create `skill/scripts/tests/token-retry.test.sh`:

```bash
#!/bin/bash
# A transient network failure must be retried, not treated as fatal.
set -uo pipefail
fail=0
TD="$(mktemp -d)"
trap 'rm -rf "${TD}"' EXIT

COUNTER="${TD}/calls"
echo 0 > "${COUNTER}"

# A minter that fails twice, then succeeds.
cat > "${TD}/flaky-minter.sh" <<'MINTER'
#!/bin/bash
n=$(cat "${COUNTER}")
n=$((n + 1))
echo "${n}" > "${COUNTER}"
if [ "${n}" -lt 3 ]; then
  echo "fetch failed" >&2
  exit 1
fi
echo "test-token-value"
MINTER
chmod +x "${TD}/flaky-minter.sh"

export COUNTER
TOKEN_RETRIES=3 TOKEN_BACKOFF=0 \
  source "$(dirname "$0")/../../../bin/lib/mention-state.sh"

token="$(mint_token "${TD}/flaky-minter.sh")"
if [ "${token}" != "test-token-value" ]; then
  echo "FAIL: a transient failure must be retried until it succeeds (got '${token}')"; fail=1
fi
if [ "$(cat "${COUNTER}")" != "3" ]; then
  echo "FAIL: expected 3 attempts, got $(cat "${COUNTER}")"; fail=1
fi

# A minter that always fails must give up rather than hang.
echo 0 > "${COUNTER}"
cat > "${TD}/dead-minter.sh" <<'MINTER'
#!/bin/bash
echo "fetch failed" >&2
exit 1
MINTER
chmod +x "${TD}/dead-minter.sh"

if mint_token "${TD}/dead-minter.sh" >/dev/null 2>&1; then
  echo "FAIL: a permanently failing minter must return non-zero"; fail=1
fi
if [ "$(cat "${COUNTER}")" != "3" ]; then
  echo "FAIL: expected exactly 3 attempts before giving up"; fail=1
fi

if [ "${fail}" -eq 0 ]; then
  echo "token-retry.test.sh: all assertions passed"
fi
exit "${fail}"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash skill/scripts/tests/token-retry.test.sh`
Expected: FAIL — `mint_token` is not defined.

- [ ] **Step 3: Implement the retry**

Append to `bin/lib/mention-state.sh`:

```bash
# Mint an installation token, retrying transient failures.
#
# The machine sleeps, wifi drops, GitHub has a bad minute. Those all surface as "fetch
# failed" and used to kill the whole run, which — before the state fix above — also
# destroyed the pending trigger. Retry with backoff, and keep the last error so the log can
# distinguish a network problem from a credential problem.
mint_token() {
  local minter="$1"
  local attempt=1
  local retries="${TOKEN_RETRIES:-3}"
  local backoff="${TOKEN_BACKOFF:-5}"
  local token=""
  local err=""

  while [ "${attempt}" -le "${retries}" ]; do
    err="$(mktemp)"
    if token="$(node "${minter}" --any 2>"${err}")" && [ -n "${token}" ]; then
      rm -f "${err}"
      printf '%s\n' "${token}"
      return 0
    fi
    MINT_ERROR="$(cat "${err}")"
    rm -f "${err}"
    attempt=$(( attempt + 1 ))
    [ "${attempt}" -le "${retries}" ] && [ "${backoff}" -gt 0 ] && sleep "${backoff}"
  done
  return 1
}
```

Note: the test invokes the minter directly as an executable, not through `node`. Make
`mint_token` work for both by detecting the extension:

```bash
    if [ "${minter##*.}" = "sh" ]; then
      token="$("${minter}" 2>"${err}")"
    else
      token="$(node "${minter}" --any 2>"${err}")"
    fi
```

Use that in place of the single `node` invocation inside the `if`, keeping the
`[ -n "${token}" ]` check.

- [ ] **Step 4: Run test to verify it passes**

Run: `bash skill/scripts/tests/token-retry.test.sh`
Expected: PASS.

- [ ] **Step 5: Use it in the watcher**

In `bin/pr-debate-watcher.sh`, replace:

```bash
if ! TOKEN="$(node "${TOKEN_MINTER}" --any 2>>"${LOG}")"; then
  log "ERROR could not mint an installation token"
  exit 1
fi
```

with:

```bash
if ! TOKEN="$(mint_token "${TOKEN_MINTER}")"; then
  if printf '%s' "${MINT_ERROR:-}" | grep -qi 'fetch failed\|ENOTFOUND\|ETIMEDOUT\|ECONNRESET'; then
    log "network unavailable, could not mint a token after ${TOKEN_RETRIES:-3} attempts; will retry next cycle"
  else
    log "ERROR could not mint an installation token: ${MINT_ERROR:-unknown}"
  fi
  exit 1
fi
```

- [ ] **Step 6: Verify the watcher parses**

Run: `bash -n bin/pr-debate-watcher.sh && bash -n bin/lib/mention-state.sh`
Expected: clean.

---

### Task 8: Documentation matches behaviour

Implements R10.

**Files:**
- Modify: `README.md` (security model section, operations section, setup section)
- Modify: `docs/ARCHITECTURE.md` (failure modes table)
- Modify: `skill/SKILL.md` (if it describes the verdict)

**Interfaces:**
- Consumes: the behaviour established in Tasks 1-7.
- Produces: nothing consumed by later tasks.

- [ ] **Step 1: Correct the approval claim**

In `README.md`, the security model section currently contains the sentence:

> The bot posts reviews and comments, and does nothing else to a pull request — it does not merge, close, label, or approve.

Replace it with:

```markdown
The bot posts reviews and comments. It never merges, closes, or labels a pull request. It
does post a GitHub `APPROVE` or `REQUEST_CHANGES` verdict on its specialist review, so
treat it as a signal rather than a merge gate: `APPROVE` means no blocking finding survived
the debate and every selected specialist completed, and nothing more.
```

- [ ] **Step 2: Document the verdict rules**

In `README.md`, immediately after the pipeline table, add:

```markdown
### What the verdict means

The specialist review carries a GitHub verdict, computed from every source of evidence:

| Verdict | When |
| --- | --- |
| `REQUEST_CHANGES` | Any blocking finding survived — an agreed blocking finding from the debate, or a `critical`/`high`/`medium` specialist finding. |
| `COMMENT` | No blocking finding, but a specialist failed to complete. An unexamined axis is not a clean one, so the run does not approve. |
| `APPROVE` | No blocking findings and every selected specialist completed. |

A finding that duplicates a position already raised by the debate is suppressed as a
comment but still counts toward the verdict.
```

- [ ] **Step 3: Document trigger authorization**

In `README.md`, in the setup section after the App credentials step, add:

```markdown
### Authorize who can trigger reviews

Every review spends model budget, so triggers are allowlisted. The repository owner is
always authorized. To let collaborators trigger reviews:

```bash
cp config/allowed-triggers.example ~/.claude/state/pr-debate-watcher/allowed-triggers
```

Add one GitHub login per line. A mention from anyone else is recorded and ignored, and the
reason is written to the log.
```

- [ ] **Step 4: Document the retry behaviour**

In `README.md`, in the operations section, replace the `pr-mention-scan: fetch failed`
bullet with:

```markdown
- `network unavailable, could not mint a token after 3 attempts` means the machine could
  not reach GitHub — usually asleep or offline. The token mint retries with backoff, the
  pending trigger is preserved, and the next cycle picks it up. Credentials are not
  involved; an authentication failure logs `ERROR could not mint an installation token`
  with the underlying message instead.
- A review that fails is retried on the next cycle, up to 3 attempts, after which the
  watcher logs `GIVING UP` and marks the trigger handled so it cannot loop forever.
```

- [ ] **Step 5: Update the architecture failure table**

In `docs/ARCHITECTURE.md`, in the "Failure modes worth knowing" table, replace the
`pr-mention-scan: fetch failed` row with:

```markdown
| `network unavailable, could not mint a token` | The machine could not reach GitHub, usually asleep or offline. Retried with backoff; the trigger survives. |
| `GIVING UP on <url> after 3 attempts` | A review failed three times. The trigger is marked handled to stop the loop; re-comment to try again. |
```

- [ ] **Step 6: Check SKILL.md for stale verdict claims**

Run: `grep -n -i "approve\|verdict" skill/SKILL.md`

If any line claims the verdict comes from the specialist pass alone, correct it to say the
verdict considers agreed debated findings and specialist findings together, and that an
incomplete specialist pass downgrades the run to `COMMENT`. If no such line exists, make no
change.

- [ ] **Step 7: Verify no contradiction remains**

Run: `grep -rn "does not.*approve\|not approve" README.md docs/ skill/SKILL.md`
Expected: no match claiming the bot does not approve.

---

### Task 9: Full suite green

**Files:**
- Modify: none expected.
- Test: every file under `skill/scripts/tests/`

**Interfaces:**
- Consumes: all previous tasks.
- Produces: a single command that runs everything.

- [ ] **Step 1: Run every Node test**

Run: `for t in skill/scripts/tests/*.mjs; do echo "--- $t"; node "$t" || exit 1; done`
Expected: each prints its pass line; exit 0.

- [ ] **Step 2: Run every shell test**

Run: `for t in skill/scripts/tests/*.sh; do echo "--- $t"; bash "$t" || exit 1; done`
Expected: each prints its pass line; exit 0.

- [ ] **Step 3: Syntax-check everything**

Run: `for f in $(find . -name '*.mjs' -not -path './.git/*'); do node --check "$f" || exit 1; done && for f in $(find . -name '*.sh' -not -path './.git/*'); do bash -n "$f" || exit 1; done && echo "all clean"`
Expected: `all clean`

- [ ] **Step 4: Confirm the installer still renders**

Run: `./install.sh --dry-run`
Expected: prints the actions it would take, including the new `bin/lib/mention-state.sh`
copy, and exits 0 without touching anything.

- [ ] **Step 5: Report**

Report to the orchestrator: which tasks completed, the real output of the test runs, and
anything in the plan that turned out to be wrong about the code. Do not commit.
