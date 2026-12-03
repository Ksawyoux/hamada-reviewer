// The specialist pass, orchestrated by the script rather than by a model. Deterministic
// selection from the diff shape, self-contained briefs (the implementer needs no
// auto-loaded skills), one relay call per specialist, run in parallel.
import { extractJson } from './dispatch.mjs';

const SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
// CRITICAL → BLOCKED, HIGH/MEDIUM → NEEDS_REVISION, LOW → advisory. Same mapping the old
// pr-parallel-orchestrator used, kept so verdicts stay consistent across both eras.
const BLOCKING = new Set(['critical', 'high', 'medium']);

export const SPECIALISTS = {
  security: {
    when: files => files.some(f => /(auth|token|secret|password|session|cookie|crypto|api|webhook|migration|database|db\/|input|upload|permission|admin)/i.test(f)),
    brief: `Security specialist. Hunt OWASP-style defects the diff introduces: injection, broken
authentication or authorization, sensitive data exposure, insecure defaults, missing validation on
trust boundaries, secrets in code, unsafe deserialization, SSRF, path traversal. Only report what
this diff created or re-enabled.`,
  },
  logic: {
    when: () => true,
    brief: `Logic and correctness specialist. Verify algorithms and state handling in the changed
code: off-by-one and boundary errors, wrong operators or swapped arguments, unhandled null/empty
paths, race conditions and ordering assumptions, incorrect cache or invalidation behavior, error
paths that corrupt state. Trace the actual trigger through to the wrong result before reporting.`,
  },
  quality: {
    when: () => true,
    brief: `Code quality specialist. Report only defects, not taste: unhandled promise rejections
and swallowed errors, resource leaks (unclosed handles, listeners, connections), duplicated logic
that has already drifted between copies, dead code the diff adds, migrations or config that will
break on deploy. Do not report naming, style, or "consider extracting".`,
  },
  codebase_fit: {
    minDiffLines: 500,
    when: (files, diffLines) => diffLines >= 500,
    brief: `Codebase consistency specialist. The diff is large; check it against the existing
repository: reinvented utilities that already exist elsewhere, a second pattern where the codebase
establishes one, new modules that bypass the established data-access or config layers, public
interfaces inconsistent with their neighbors. Cite the existing code each finding collides with.`,
  },
};

/** Deterministic specialist selection from the changed files and diff size. */
export function selectSpecialists(changedFiles, diffLineCount) {
  return Object.entries(SPECIALISTS)
    .filter(([, s]) => s.when(changedFiles, diffLineCount))
    .map(([name]) => name);
}

const SCOPE = `## Scope
- Issues in changed code, impact on unchanged code ("changed X, caller Y breaks"), missing related
  changes, breaking changes.
- Never pre-existing issues in untouched code, never unrelated improvements, never what CI already
  catches (types, lint, formatting, failing tests).
- Merge conflicts, if you can see any, are always reportable.`;

const BAR = `## Bar
- One discrete, actionable defect per finding, anchored to one location on the new side of the diff.
- \`evidence\` names the trigger (input, state, timing, config) and the wrong result. Where a grep or
  a read settles it, run it and quote what you saw.
- \`confidence\` 0 to 1; anything you would score below 0.5, do not emit.
- Zero findings is the correct answer for a clean diff. Do not pad.
- When a finding has a concrete fix that fits entirely inside the anchored lines, add \`suggestion\`:
  the complete replacement for \`line\`..\`line_end\` — every line verbatim except the fix, original
  indentation, whole lines, no line numbers, matching the head sha byte-for-byte outside the fix —
  plus \`suggestion_note\`: one or two sentences on why the replacement works. Omit both when the fix
  spans outside the range or is not a pure line replacement; a wrong Apply button is worse than none.`;

export function specialistBrief(name, { baseRef, headSha }) {
  return `You are the ${name} reviewer in a multi-specialist pass over one pull request. You
review; you never edit. Another pass already covers general correctness debate, so stay in your
lane and go deep.

## Input
- Repository checked out at the PR head. Base ref: \`${baseRef}\`. Head: \`${headSha}\`.
- Diff to review: \`git diff ${baseRef}...${headSha}\`. Commits: \`git log ${baseRef}..${headSha} --oneline\`.

${SPECIALISTS[name].brief}

${SCOPE}

${BAR}

## Output
Return exactly one fenced \`\`\`json block and nothing after it:

\`\`\`json
{
  "schema": "debate-review.specialist.v1",
  "specialty": "${name}",
  "findings": [
    {
      "file": "src/foo.py",
      "line": 42,
      "line_end": 48,
      "severity": "critical | high | medium | low",
      "claim": "what is wrong, one sentence",
      "evidence": "the trigger and the wrong result",
      "recommendation": "concrete change",
      "confidence": 0.0
    }
  ]
}
\`\`\``;
}

/** Fail-closed on shape, lenient on content: drop bad findings, keep good ones. */
export function validateSpecialist(text, name, minConfidence = 0.5) {
  const doc = extractJson(text);
  if (!doc || doc.schema !== 'debate-review.specialist.v1') {
    throw new Error(`specialist ${name}: expected schema debate-review.specialist.v1`);
  }
  if (!Array.isArray(doc.findings)) throw new Error(`specialist ${name}: findings must be an array`);
  const kept = [];
  for (const f of doc.findings) {
    if (!f || typeof f.file !== 'string' || !f.file) continue;
    if (!Number.isInteger(f.line) || f.line < 1) continue;
    if (!SEVERITIES.has(String(f.severity).toLowerCase())) continue;
    if (typeof f.claim !== 'string' || !f.claim.trim()) continue;
    if ((f.confidence ?? 1) < minConfidence) continue;
    const clean = { ...f, severity: String(f.severity).toLowerCase(), specialty: name };
    // A malformed suggestion block renders a broken Apply button; drop the block, keep the
    // finding as prose.
    if (clean.suggestion !== undefined) {
      if (typeof clean.suggestion !== 'string' || !clean.suggestion.trim() || clean.suggestion.includes('```')) {
        delete clean.suggestion;
        delete clean.suggestion_note;
      } else if (clean.suggestion_note !== undefined && typeof clean.suggestion_note !== 'string') {
        delete clean.suggestion_note;
      }
    } else {
      delete clean.suggestion_note;
    }
    kept.push(clean);
  }
  return { specialty: name, findings: kept };
}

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
