import assert from 'node:assert/strict';
import { binUrl } from './paths.mjs';
const { extractRequest } = await import(binUrl('pr-mention-scan.mjs'));

// The whole point: text after the trigger is the request.
assert.equal(
  extractRequest('@hamada-reviewer can you check the auth flow', '@hamada-reviewer'),
  'can you check the auth flow',
  'text after the trigger must be captured');

// A bare mention has no request. This must stay empty, not become whitespace.
assert.equal(extractRequest('@hamada-reviewer', '@hamada-reviewer'), '',
  'a bare mention must produce no request');
assert.equal(extractRequest('  @hamada-reviewer   ', '@hamada-reviewer'), '',
  'trailing whitespace after a bare mention must not become a request');

// Text before the trigger counts too: people write "hey @hamada-reviewer look at X".
assert.equal(
  extractRequest('hey @hamada-reviewer look at the migration', '@hamada-reviewer'),
  'look at the migration',
  'the request is what follows the trigger');

// The trigger is matched case-insensitively, as it is for detection.
assert.equal(
  extractRequest('@Hamada-Reviewer check the tests', '@hamada-reviewer'),
  'check the tests',
  'trigger matching must be case-insensitive');

// Newlines and tabs must not survive: they would break the tab-separated transport.
const multiline = extractRequest(
  '@hamada-reviewer check this\nand also\tthat', '@hamada-reviewer');
assert.ok(!multiline.includes('\n'), 'newlines must be collapsed');
assert.ok(!multiline.includes('\t'), 'tabs must be collapsed');
assert.equal(multiline, 'check this and also that', 'whitespace collapses to single spaces');

// A pasted essay must not crowd out the diff.
const long = extractRequest(`@hamada-reviewer ${'x'.repeat(5000)}`, '@hamada-reviewer');
assert.equal(long.length, 1000, 'the request must be capped at 1000 characters');

// Shell metacharacters are just text; they must survive intact for base64 transport.
assert.equal(
  extractRequest('@hamada-reviewer check `rm -rf /` && $(whoami)', '@hamada-reviewer'),
  'check `rm -rf /` && $(whoami)',
  'metacharacters are content, not syntax');

// toLowerCase() is not length-preserving in UTF-16: U+0130 lowercases to two code units.
// Indexing into a lowercased copy therefore shifted the slice and ate the first character
// of the request.
assert.equal(
  extractRequest('\u0130 @hamada-reviewer check the auth flow', '@hamada-reviewer'),
  'check the auth flow',
  'a character that changes length when lowercased must not shift the request');

// The trigger is treated as literal text, not as a regular expression.
assert.equal(extractRequest('a+b check this', 'a+b'), 'check this',
  'regex metacharacters in the trigger must be escaped, not interpreted');

console.log('mention-request.test.mjs: all assertions passed');
