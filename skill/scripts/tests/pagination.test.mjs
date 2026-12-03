import assert from 'node:assert/strict';
import { binUrl } from './paths.mjs';
const { paginate } = await import(binUrl('pr-mention-scan.mjs'));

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

// Hitting the cap must be audible. A silent truncation is how a trigger goes missing
// with nothing in the log to explain it.
const warnings = [];
const originalWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk) => { warnings.push(String(chunk)); return true; };
await paginate(async () => Array.from({ length: 100 }, (_, i) => ({ id: i })),
  { maxPages: 2, label: 'the test stream' });
process.stderr.write = originalWrite;
assert.equal(warnings.length, 1, 'hitting the page cap must emit exactly one warning');
assert.match(warnings[0], /hit the 2-page cap reading the test stream/,
  'the warning must name the stream and the cap');

// Not hitting the cap must stay quiet.
const quiet = [];
process.stderr.write = (chunk) => { quiet.push(String(chunk)); return true; };
await paginate(async () => [{ id: 1 }], { maxPages: 5, label: 'short stream' });
process.stderr.write = originalWrite;
assert.equal(quiet.length, 0, 'a stream that ends before the cap must not warn');

console.log('pagination.test.mjs: all assertions passed');
