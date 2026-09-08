/**
 * The unit tests exercise exported helpers. That leaves a gap: every helper can be correct
 * while the production code stops calling it, and the suite stays green. These assertions
 * pin the call sites themselves.
 *
 * They are structural, and structural tests are blunt — they check that the wiring is
 * present, not that it behaves. They exist because the alternative for these paths is a
 * live GitHub pull request. Where behaviour can be tested directly it is tested directly,
 * in the other files in this directory.
 */
import assert from 'node:assert/strict';
import { readBin, readSkill } from './paths.mjs';

const reviewPr = readSkill('scripts/review-pr.mjs');
const watcher = readBin('pr-debate-watcher.sh');
const scanner = readBin('pr-mention-scan.mjs');

// --- the verdict must be fed every source of evidence ------------------------------
assert.match(reviewPr, /reviewVerdict\(\{/,
  'review-pr.mjs must compute its verdict through reviewVerdict');
assert.match(reviewPr, /debated:\s*finalDoc\.findings/,
  'debated findings must reach the verdict, or an agreed blocker can ship with APPROVE');
assert.match(reviewPr, /specialists\.suppressed/,
  'suppressed specialist findings must reach the verdict as evidence');
assert.match(reviewPr, /failedSpecialists:\s*specialists\.failed/,
  'failed specialists must reach the verdict, or an unexamined axis reads as clean');
assert.doesNotMatch(reviewPr, /specialistVerdict\(/,
  'the specialist-only verdict function must not come back');

// --- an all-failed specialist pass must still post its verdict ---------------------
const gate = /specialists\.ran\.length > 0 \|\| \(specialists\.failed \|\| \[\]\)\.length > 0/g;
assert.equal((reviewPr.match(gate) || []).length, 2,
  'both the dry-run and the posting path must post a verdict when every specialist failed');
assert.doesNotMatch(reviewPr, /if \(specialists\.ran\.length > 0\) \{/,
  'gating the verdict on ran alone silently swallows an all-failed pass');

// --- a stale specialist cache must not be trusted ----------------------------------
assert.match(reviewPr, /Array\.isArray\(cachedSpecialists\.failed\)/,
  'a specialists cache without a failed field must be discarded, not defaulted');

// --- force must reach the cache ----------------------------------------------------
assert.match(reviewPr, /loadCachedStages\(outDir, pr\.head, \{ force: opts\.force \}\)/,
  '--force must be passed through to the stage cache');

// --- the watcher must own trigger state --------------------------------------------
assert.match(watcher, /mint_token "\$\{TOKEN_MINTER\}"/,
  'the watcher must mint through the retrying helper');
assert.match(watcher, /record_success_all "\$\{comment_id\}"/,
  'a successful review must mark every trigger id handled');
assert.match(watcher, /record_failure_all "\$\{comment_id\}"/,
  'a failed review must charge every trigger id its own attempt');
assert.match(watcher, /attempts_exhausted_all "\$\{comment_id\}"/,
  'a group is retired only when every id in it is exhausted');
assert.doesNotMatch(watcher, /^\s*0\) log "posted/m,
  'the success path must record state, not only log');

// --- the scanner must authorize and paginate ---------------------------------------
assert.match(scanner, /if \(!isAuthorized\(comment\.user\?\.login/,
  'every trigger must pass the authorization check');
assert.match(scanner, /await paginate\(/,
  'the scanner must paginate rather than reading one page');
assert.doesNotMatch(scanner, /per_page=100`\);/,
  'no call site may keep the old single-page read');
assert.match(scanner, /entry\.ids\.join\(','\)/,
  'every trigger id on a pull request must be emitted, not just the last');

// --- the mention request must actually reach the prompts -------------------------
assert.match(scanner, /extractRequest\(comment\.body, trigger\)/,
  'the scanner must extract the request from the original comment body, not the lowercased copy');
assert.match(scanner, /Buffer\.from\(entry\.request, 'utf8'\)\.toString\('base64'\)/,
  'the request must leave the scanner base64-encoded');
assert.match(watcher, /--request-b64/,
  'the watcher must forward the request to the reviewer');
assert.match(watcher, /read -r url comment_id request_b64/,
  'the watcher must read the request field');
assert.doesNotMatch(watcher, /base64\s+(--decode|-d)/,
  'the watcher must never decode the request in a shell');
assert.match(reviewPr, /REQUEST: requestBlock\(/,
  'the decoded request must be substituted into the prompts');
assert.match(reviewPr, /--request-b64/,
  'review-pr.mjs must accept the request flag');
for (const name of ['review-main.md', 'review-debate.md', 'review-rebuttal.md']) {
  assert.ok(readSkill(`assets/prompts/${name}`).includes('{{REQUEST}}'),
    `${name} must carry the {{REQUEST}} placeholder`);
}

// Substitution must stay single-pass. A key-by-key loop lets an untrusted value name a
// later placeholder and have it expanded.
assert.doesNotMatch(reviewPr, /body = body\.split\(`\{\{\$\{key\}\}\}`\)/,
  'prompt substitution must not loop key by key over the rewritten body');
assert.match(reviewPr, /body\.replace\(\/\\\{\\\{\(\\w\+\)\\\}\\\}\/g/,
  'prompt substitution must be a single regex pass');

// --- a vendor outage must not take the whole review down --------------------------
assert.match(reviewPr, /runStage\(\{/,
  'stages must run through runStage so a failed implementer can fall back');
assert.match(reviewPr, /debateActual/,
  'the implementer that actually ran the debate must be tracked');
assert.match(reviewPr, /session: resumable/,
  'the final say must resume only a thread its own implementer owns');
assert.match(reviewPr, /debateThread\.implementer === who\.debateActual\.implementer/,
  'the thread id must be checked against the implementer that will receive it');
assert.doesNotMatch(reviewPr, /debateRun\.threadId \|\| debateThread/,
  'a new debate must never inherit a discarded run\'s thread id');
assert.match(reviewPr, /who\.rebuttalActual = rebuttalStage\.who/,
  'the implementer that actually ruled must be tracked, or a rebuttal-only fallback is invisible');
assert.match(reviewPr, /invalid\.unusableResponse = true/,
  'a validation failure must be distinguishable from an outage in the posted note');
assert.doesNotMatch(reviewPr, /send\('rebuttal', who\.debate,/,
  'the final say must not assume the lane implementer ran the debate');
assert.match(reviewPr, /runLog\.fallbacks/,
  'every fallback must be recorded in the run log');

// A main-stage fallback can land on the debate lane's vendor too. Reporting the lane pair
// there would name an implementer that never ran and hide a same-vendor debate.
assert.match(reviewPr, /mainActual/,
  'the implementer that actually ran the main pass must be tracked');
assert.match(reviewPr, /who: \{ main: who\.mainActual, debate: who\.debateActual, rebuttal: who\.rebuttalActual \}/,
  'the posted review must name the implementers that actually ran, the arbiter included');

// A stage is only successful when its document validates. Falling back on relay errors
// alone would leave an unusable answer standing as if the reviewer had reviewed.
assert.match(reviewPr, /doc: validateFindings\(extractJson\(/,
  'the main stage must validate inside runStage so an unusable document falls back');
assert.match(reviewPr, /doc: validateDebate\(extractJson\(/,
  'the debate stage must validate inside runStage so an unusable document falls back');
assert.match(reviewPr, /doc: validateFinal\(extractJson\(/,
  'the final-say stage must validate inside runStage so an unusable document falls back');

// A resumed run must not hand one vendor's thread id to another.
assert.match(reviewPr, /cached\.debateActual/,
  'a resumed run must restore the implementer that actually ran the debate');

console.log('wiring.test.mjs: all assertions passed');
