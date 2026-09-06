import assert from 'node:assert/strict';
import { renderBody } from '../lib/render.mjs';

const who = {
  main: { implementer: 'main-reviewer' },
  debate: { implementer: 'debate-reviewer' },
};

function change(group, files, summary = `${group} summary`) {
  return { group, files, summary };
}

function document({ changes, effort, merge_risk } = {}) {
  return {
    head: '1234567890abcdef',
    summary: 'The implementation is ready for review.',
    walkthrough: 'The pull request updates the review renderer.',
    changes: changes || [],
    ...(effort ? { effort } : {}),
    ...(merge_risk ? { merge_risk } : {}),
  };
}

function render(finalDoc) {
  return renderBody({ who, finalDoc, posted: [], unanchored: [] });
}

function changesTableLines(body) {
  const lines = body.split('\n');
  const start = lines.indexOf('| Layer | Summary | Files |');
  assert.notEqual(start, -1, 'Changes table header was not rendered');

  const table = [];
  for (let index = start; index < lines.length && lines[index].startsWith('|'); index += 1) {
    table.push(lines[index]);
  }
  return { lines, start, table };
}

const threeGroups = [
  change('Configuration', ['core/config.py']),
  change('Scheduling', ['services/scheduler.py', 'services/queue.py']),
  change('Tests', ['tests/test_scheduler.py']),
];
const threeGroupBody = render(document({ changes: threeGroups }));
const threeGroupTable = changesTableLines(threeGroupBody);

assert.equal(threeGroupTable.table.length, threeGroups.length + 2,
  'the Changes table must contain one line per group plus two header lines');
for (const line of threeGroupTable.table) {
  assert.ok(line.startsWith('|') && line.endsWith('|'), `invalid table row: ${line}`);
}
assert.ok(!threeGroupBody.split('\n').some(line => line.startsWith('| |')),
  'the body must not contain the broken raw pipe-row signature');

const escapedSummaryBody = render(document({
  changes: [change('API', ['src/api.js'], 'Returns success | failure explicitly')],
}));
const escapedSummaryTable = changesTableLines(escapedSummaryBody);
assert.equal(escapedSummaryTable.table.length, 3, 'a summary containing a pipe must stay in one row');
assert.match(escapedSummaryTable.table[2], /success \\| failure/,
  'a pipe in a summary must be escaped');

const sixFiles = [
  'a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js',
];
const detailsBody = render(document({ changes: [change('Large layer', sixFiles)] }));
const detailsTable = changesTableLines(detailsBody);
assert.equal(detailsTable.table.length, 3, 'six files must still render as one table row');
assert.match(detailsTable.table[2], /<details><summary>6 files<\/summary>.*<br>.*<\/details>/,
  'six files must use a one-line details cell with <br> separators');
assert.ok(!detailsTable.table[2].includes('\n'), 'the details cell must not contain a newline');

const effortOnlyBody = render(document({
  changes: [change('Core', ['core.js'])],
  effort: { score: 3, label: 'Moderate', minutes: 35 },
}));
assert.match(effortOnlyBody, /Estimated review effort: 3 \(Moderate\) · ~35 minutes\n/,
  'effort must render with the requested label');
assert.ok(!effortOnlyBody.includes('minutes ·'), 'effort-only output must not have a trailing separator');

const noMetadataBody = render(document({ changes: [change('Core', ['core.js'])] }));
const noMetadataTable = changesTableLines(noMetadataBody);
const separatorIndex = noMetadataTable.lines.indexOf('---');
assert.notEqual(separatorIndex, -1, 'the review separator was not rendered');
const betweenTableAndSeparator = noMetadataTable.lines.slice(
  noMetadataTable.start + noMetadataTable.table.length,
  separatorIndex,
);
assert.ok(betweenTableAndSeparator.every(line => line === ''),
  'no effort or merge-risk orphan line may appear before the separator');

// A metadata line touching the last table row is parsed by GFM as one more row, which is the
// same failure class as the multi-line cell this table used to emit.
const metadataBody = render(document({
  changes: [change('Core', ['core.js'])],
  effort: { score: 3, label: 'Moderate', minutes: 35 },
  merge_risk: { level: 'High', note: 'Defaults to localhost.' },
}));
const metadataLines = metadataBody.split('\n');
const metadataIndex = metadataLines.findIndex(line => line.startsWith('Estimated review effort:'));
assert.notEqual(metadataIndex, -1, 'the metadata line was not rendered');
assert.equal(metadataLines[metadataIndex - 1], '',
  'the metadata line must be separated from the table by a blank line');
assert.match(metadataLines[metadataIndex], /minutes · \*\*Merge risk:\*\* 🟠 High — Defaults to localhost\./,
  'effort and merge risk must render on one line');

console.log('render.test.mjs: all assertions passed');
