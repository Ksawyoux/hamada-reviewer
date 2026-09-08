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

// The happy path must still hand the session through, or the final say silently loses its
// warm context forever while every fallback assertion stays green.
let happySession = 'unset';
await runStage({
  role: 'rebuttal', who: roles.debate, brief: 'b', session: 'thread-abc', roles,
  send: (role, who, brief, session) => { happySession = session; return { text: 'ok' }; },
});
assert.equal(happySession, 'thread-abc',
  'a stage that succeeds first time must receive the session it was given');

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

// The retry writes to the same <outDir>/<role>/ as the attempt that failed. Without moving
// the failed attempt aside, the vendor that worked overwrites the evidence of why the first
// one did not — which is exactly what you go looking for after an outage.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fallback-artifacts-'));

const failingCodex = (writeStatus) => (role, who) => {
  if (who.implementer === 'codex') throw new Error('usage limit');
  fs.mkdirSync(path.join(artifactDir, 'main'), { recursive: true });
  fs.writeFileSync(path.join(artifactDir, 'main', 'result.json'),
    JSON.stringify({ status: writeStatus }));
  return { text: 'ok' };
};

const preservedDirs = () => fs.readdirSync(artifactDir).filter(d => d.startsWith('main.'));

// Attempt 1: the failed attempt is moved aside, the winner takes the canonical directory.
fs.mkdirSync(path.join(artifactDir, 'main'));
fs.writeFileSync(path.join(artifactDir, 'main', 'result.json'),
  JSON.stringify({ status: 'failed', error: 'usage limit' }));
await runStage({
  role: 'main', who: roles.main, brief: 'b', roles, outDir: artifactDir,
  send: failingCodex('completed'),
});

let kept = preservedDirs();
assert.equal(kept.length, 1, "the failed attempt's artifacts must be kept");
assert.match(kept[0], /^main\.failed-codex-/,
  'the preserved directory must name the outcome and the implementer');
assert.equal(
  JSON.parse(fs.readFileSync(path.join(artifactDir, kept[0], 'result.json'), 'utf8')).error,
  'usage limit',
  'the preserved artifacts must be the failed attempt, with its reason intact');
assert.equal(
  JSON.parse(fs.readFileSync(path.join(artifactDir, 'main', 'result.json'), 'utf8')).status,
  'completed',
  'the canonical directory must hold the successful attempt, since the resume path reads it');

// Attempt 2 on the same outDir. A fixed name would collide here: POSIX rename onto a
// non-empty directory fails, the error is swallowed, and the newer evidence is lost.
await runStage({
  role: 'main', who: roles.main, brief: 'b', roles, outDir: artifactDir,
  send: failingCodex('completed'),
});
kept = preservedDirs();
assert.equal(kept.length, 2,
  'a second failure of the same role by the same implementer must not overwrite the first');

// A directory holding a completed run is labelled for what it is, not called a failure.
// --force reuses the head-keyed outDir, so this is the ordinary re-run case.
fs.rmSync(path.join(artifactDir, 'main'), { recursive: true, force: true });
fs.mkdirSync(path.join(artifactDir, 'main'));
fs.writeFileSync(path.join(artifactDir, 'main', 'result.json'),
  JSON.stringify({ status: 'completed' }));
await runStage({
  role: 'main', who: roles.main, brief: 'b', roles, outDir: artifactDir,
  send: failingCodex('completed'),
});
assert.ok(preservedDirs().some(d => d.startsWith('main.previous-')),
  'a completed earlier attempt must not be mislabelled as the failed one');

fs.rmSync(artifactDir, { recursive: true, force: true });

console.log('fallback.test.mjs: all assertions passed');
