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

// A specialists document written before the `failed` field existed cannot report a
// skipped axis, and the deduplication of that era discarded colliding findings outright.
// Resuming from one is how a run with a failed specialist reaches APPROVE.
const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debate-review-legacy-'));
fs.writeFileSync(path.join(legacyDir, 'run.json'), JSON.stringify({
  pr: { head: 'abc123' },
  stages: {
    main: { doc: { schema: 'debate-review.findings.v1', findings: [] } },
    specialists: { doc: { ran: ['logic'], findings: [] } },   // no `failed`, no `suppressed`
  },
}));
const legacy = loadCachedStages(legacyDir, 'abc123', { force: false });
assert.ok(legacy.main, 'the other stages of a legacy run may still be resumed');
assert.equal(legacy.specialists, undefined,
  'a specialists cache with no failed field must be discarded, not defaulted to clean');

// A current-shape document is still reused.
fs.writeFileSync(path.join(legacyDir, 'run.json'), JSON.stringify({
  pr: { head: 'abc123' },
  stages: {
    specialists: { doc: { ran: ['logic'], failed: [], findings: [], suppressed: [] } },
  },
}));
assert.ok(loadCachedStages(legacyDir, 'abc123', { force: false }).specialists,
  'a specialists cache written by the current code must still be reused');
fs.rmSync(legacyDir, { recursive: true, force: true });

fs.rmSync(dir, { recursive: true, force: true });
console.log('cache.test.mjs: all assertions passed');
