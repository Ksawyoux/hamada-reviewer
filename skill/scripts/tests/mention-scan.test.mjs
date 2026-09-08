import assert from 'node:assert/strict';
import { binUrl } from './paths.mjs';
const { isAuthorized } = await import(binUrl('pr-mention-scan.mjs'));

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
