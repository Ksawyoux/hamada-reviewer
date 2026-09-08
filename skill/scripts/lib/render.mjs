// What gets posted: the round body and each inline comment, as Markdown both forges render.
// Severity on the PR is shown as a P-level inside a forge alert (CAUTION / WARNING / NOTE), so the
// reader sees a colour before a word. The JSON contract stays blocking / non-blocking; the level is
// computed here.

/** P0: blocking on the security axis. P1: any other blocking. P2: non-blocking. */
export function levelOf(finding) {
  if (finding.severity === 'blocking') return finding.axis === 'security' ? 'P0' : 'P1';
  return 'P2';
}

const ALERT = { P0: 'CAUTION', P1: 'WARNING', P2: 'NOTE' };

function statusPhrase(f) {
  if (f.status === 'contested') return 'contested. The second reviewer disagreed; the main reviewer holds it, reasons below.';
  return 'agreed by both reviewers.';
}

const RISK_BADGE = {
  Minimal: '⚪ Minimal',
  Low: '🟢 Low',
  Moderate: '🟡 Moderate',
  High: '🟠 High',
  Critical: '🔴 Critical',
};

function tableCell(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
}

/** One inline comment. The HTML marker stays first so babysit-pr and the re-run check find it.
 *  allowSuggestion=false when the anchor snapped: a ```suggestion block replaces exactly the
 *  anchored lines, so after a snap it would edit the wrong ones — prose only, no Apply button. */
export function renderInline(f, { allowSuggestion = true } = {}) {
  const level = levelOf(f);
  const quote = (text) => text.split('\n').map(l => `> ${l}`.trimEnd()).join('\n');
  let body = `<!-- debate-review:${f.id} status=${f.status} severity=${f.severity} level=${level} -->\n`;
  body += `> [!${ALERT[level]}]\n`;
  body += quote(`**${level}, ${statusPhrase(f)}** ${f.claim}`) + '\n\n';
  if (f.evidence) body += `${f.evidence}\n\n`;
  if (f.recommendation) body += `Suggested: ${f.recommendation}\n\n`;
  if (f.suggestion && allowSuggestion) {
    if (f.suggestion_note) body += `Why this works: ${f.suggestion_note}\n\n`;
    body += `\`\`\`suggestion\n${f.suggestion.replace(/\n+$/, '')}\n\`\`\`\n\n`;
  }
  if (f.debate_note) body += `_${f.debate_note}_\n`;
  return body;
}

/**
 * The one review body per head sha. The marker line stays byte-compatible with earlier
 * reviews: alreadyReviewed matches on `<!-- debate-review head=<sha>` and babysit-pr reads
 * the counts from it. Below it, a walkthrough of what the PR adds, then the review read.
 *
 * The walkthrough fields come from the main reviewer; when a document predates them
 * (cached runs), the section falls back to the summary and the changes table is skipped.
 */
export function renderBody({ who, finalDoc, posted, unanchored, fallbacks = [] }) {
  const counts = { P0: 0, P1: 0, P2: 0 };
  let contested = 0;
  for (const f of posted) { counts[levelOf(f)] += 1; if (f.status === 'contested') contested += 1; }
  const agreed = posted.length - contested;

  let body = `<!-- debate-review head=${finalDoc.head} main=${who.main.implementer} debate=${who.debate.implementer} agreed=${agreed} contested=${contested} p0=${counts.P0} p1=${counts.P1} p2=${counts.P2} -->\n`;

  body += `## Walkthrough\n\n${(finalDoc.walkthrough || finalDoc.summary || 'No walkthrough provided.').trim()}\n`;

  if (Array.isArray(finalDoc.changes) && finalDoc.changes.length > 0) {
    // Table, with longer file lists collapsed into <details> cells: a full file list in a
    // table column starves the Summary column, while a collapsed list keeps long rows tight
    // and still puts every path one click away.
    body += `\n## Changes\n\n`;
    body += `| Layer | Summary | Files |\n| --- | --- | --- |\n`;
    for (const c of finalDoc.changes) {
      const files = c.files.map(f => `\`${tableCell(f)}\``).join(' · ');
      const filesCell = c.files.length <= 4 ? files : `<details><summary>${c.files.length} files</summary>${c.files.map(f => `\`${tableCell(f)}\``).join('<br>')}</details>`;
      body += `| **${tableCell(c.group)}** | ${tableCell(c.summary)} | ${filesCell} |\n`;
    }
  }

  const reviewMetadata = [];
  if (finalDoc.effort) {
    reviewMetadata.push(`Estimated review effort: ${finalDoc.effort.score} (${finalDoc.effort.label}) · ~${finalDoc.effort.minutes} minutes`);
  }
  if (finalDoc.merge_risk) {
    const note = finalDoc.merge_risk.note ? ` — ${finalDoc.merge_risk.note}` : '';
    reviewMetadata.push(`**Merge risk:** ${RISK_BADGE[finalDoc.merge_risk.level] || finalDoc.merge_risk.level}${note}`);
  }
  // The blank line is load-bearing: GFM breaks a table only at a blank line or a new block, so
  // text placed directly under the last row is parsed as one more row.
  if (reviewMetadata.length > 0) body += `\n${reviewMetadata.join(' · ')}\n`;

  body += `\n---\n\n`;
  body += `**Review** on \`${finalDoc.head.slice(0, 7)}\`, main \`${who.main.implementer}\`, second \`${who.debate.implementer}\`.`;
  if (posted.length > 0) {
    const parts = [];
    if (counts.P0) parts.push(`${counts.P0} P0`);
    if (counts.P1) parts.push(`${counts.P1} P1`);
    if (counts.P2) parts.push(`${counts.P2} P2`);
    if (contested) parts.push(`${contested} contested`);
    body += ` ${parts.join(' · ')}`;
  }

  // The debate's value is that the second model does not share the first one's blind spots.
  // If falling back collapsed both roles onto one vendor, the reader has to know: the review
  // looks the same either way, and it is worth materially less.
  if (fallbacks.length > 0) {
    // Why it switched matters to the reader. A validation failure is not an outage, and
    // saying "unavailable" about a schema bug that would fail on every vendor is a false
    // statement published on someone's pull request.
    const outage = [...new Set(fallbacks.filter(f => f.reason !== 'unusable response').map(f => f.from))];
    const unusable = [...new Set(fallbacks.filter(f => f.reason === 'unusable response').map(f => f.from))];
    const causes = [];
    if (outage.length) causes.push(`\`${outage.join('`, `')}\` could not be reached`);
    if (unusable.length) causes.push(`\`${unusable.join('`, `')}\` returned a review that failed validation`);

    body += `\n\n> [!NOTE]\n`;
    body += `> ${causes.join(', and ')}, so `;
    body += fallbacks.map(f => `the ${f.role} stage ran on \`${f.to}\``).join(' and ');
    body += `.`;

    // The arbiter counts as a reviewer. A rebuttal-only fallback onto the main reviewer's
    // vendor collapses the debate just as thoroughly as a debate-stage one.
    const second = who.rebuttal || who.debate;
    if (who.main.implementer === who.debate.implementer
      || who.main.implementer === second.implementer) {
      body += ` Both reviewers were therefore the same model, so the debate could not `
        + `challenge the first pass from a different vendor's blind spots. Treat this `
        + `review as a single-model pass.`;
    }
    body += '\n';
  }
  body += '\n\n';

  if (finalDoc.summary && finalDoc.walkthrough) body += `${finalDoc.summary.trim()}\n`;

  if (unanchored.length > 0) {
    body += `\nFindings outside the diff (could not be anchored inline):\n`;
    for (const f of unanchored) {
      body += `\n- **${levelOf(f)}, ${f.status}.** \`${f.file}:${f.line_start}\` ${f.claim}`;
    }
    body += '\n';
  }
  return body;
}
