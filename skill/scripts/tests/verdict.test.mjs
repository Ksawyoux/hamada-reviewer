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

console.log('verdict.test.mjs: all assertions passed');
