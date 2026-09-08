#!/usr/bin/env node
/**
 * Find pull requests where someone asked the reviewer bot for a review.
 *
 * Scans open pull requests in one account for comments that mention the bot,
 * skips comments already handled, and prints one PR url per line for the caller
 * to review. Needs GH_TOKEN (a GitHub App installation token works).
 *
 * Usage: node pr-mention-scan.mjs --owner <login> --trigger @hamada-reviewer \
 *          --bot hamada-reviewer[bot] --state <file> [--since <iso>]
 */
import fs from 'node:fs';

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
const API = 'https://api.github.com';
const PER_PAGE = 100;
const args = process.argv.slice(2);
const opt = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};

const owner = opt('owner');
const trigger = (opt('trigger') || '').toLowerCase();
const bot = (opt('bot') || '').toLowerCase();
const statePath = opt('state');
const since = opt('since');
const markHandled = process.argv.includes('--mark-handled');
const allowFile = opt('allow-file') || '';
const allowed = loadAllowlist(allowFile);
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;

/**
 * Who may spend the operator's model budget. The repository owner always may; everyone
 * else must be listed. Logins are compared lowercased because GitHub logins are not
 * case-sensitive.
 */
export function isAuthorized(login, { owner: repositoryOwner, allowed: allowlist }) {
  const who = String(login || '').toLowerCase();
  if (!who) return false;
  if (who === String(repositoryOwner || '').toLowerCase()) return true;
  return allowlist.has(who);
}

const MAX_REQUEST = 1000;

/**
 * The text a person wrote alongside the trigger, which is what they actually want looked
 * at. Collapsed to one line because the scanner's output is tab-separated, and capped
 * because the diff is the thing the reviewer is supposed to be reading.
 */
export function extractRequest(body, triggerPhrase) {
  const source = String(body || '');
  const phrase = String(triggerPhrase || '');
  if (!phrase) return '';
  // Match case-insensitively on the original string rather than indexing into a lowercased
  // copy: toLowerCase() is not length-preserving in UTF-16 (U+0130 lowercases to two code
  // units), so a body containing one shifted the slice and ate the first character of the
  // request.
  const found = new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').exec(source);
  if (!found) return '';
  const after = source.slice(found.index + found[0].length);
  return after.replace(/\s+/g, ' ').trim().slice(0, MAX_REQUEST);
}

function loadAllowlist(filePath) {
  if (!filePath) return new Set();
  try {
    return new Set(
      fs.readFileSync(filePath, 'utf8')
        .split('\n')
        .map(line => line.replace(/#.*$/, '').trim().toLowerCase())
        .filter(Boolean),
    );
  } catch {
    return new Set();   // no allowlist file: owner-only, which is the safe default
  }
}

/**
 * Read every page of a paged endpoint. A page shorter than PER_PAGE is the last one.
 * maxPages is a runaway guard, not a limit anyone should hit in normal use.
 */
export async function paginate(fetchPage, { maxPages = 10, label = 'results' } = {}) {
  const all = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const batch = await fetchPage(page);
    if (!Array.isArray(batch) || batch.length === 0) return all;
    all.push(...batch);
    if (batch.length < PER_PAGE) return all;
  }
  // Reaching the cap means there may be more that was never read. Silently truncating is
  // how a trigger goes missing with no trace, so say it out loud.
  process.stderr.write(
    `pr-mention-scan: hit the ${maxPages}-page cap reading ${label}; `
    + `there may be triggers beyond ${maxPages * PER_PAGE} items that were not seen\n`);
  return all;
}

async function api(pathname) {
  const response = await fetch(`${API}${pathname}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'pr-mention-scan',
    },
  });
  if (!response.ok) {
    throw new Error(`GET ${pathname} → ${response.status} ${(await response.text()).slice(0, 200)}`);
  }
  return response.json();
}

if (isMain) {
  if (!owner || !trigger || !statePath) {
    process.stderr.write('usage: pr-mention-scan.mjs --owner <login> --trigger <@bot> --bot <login> --state <file> [--since <iso>]\n');
    process.exit(2);
  }
  if (!token) {
    process.stderr.write('pr-mention-scan: GH_TOKEN is not set\n');
    process.exit(1);
  }

  // Comment ids already acted on. Keeping ids, not just a timestamp, means a slow
  // review cannot cause the same mention to fire twice on the next cycle.
  const handled = new Set(
    fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8').split('\n').filter(Boolean) : [],
  );

  const query = encodeURIComponent(`is:pr is:open user:${owner}`);
  const searchItems = await paginate(
    page => api(`/search/issues?q=${query}&per_page=${PER_PAGE}&page=${page}`)
      .then(r => r.items || []),
    { label: 'the open pull request search' });

  const sinceParam = since ? `&since=${encodeURIComponent(since)}` : '';
  const wanted = new Map();
  const fresh = [];

  for (const item of searchItems) {
    const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(item.html_url);
    if (!match) continue;
    const [, repoOwner, repo, number] = match;

    const streams = [
      `/repos/${repoOwner}/${repo}/issues/${number}/comments`,
      `/repos/${repoOwner}/${repo}/pulls/${number}/comments`,
    ];

    for (const stream of streams) {
      let comments;
      try {
        comments = await paginate(
          page => api(`${stream}?per_page=${PER_PAGE}&page=${page}${sinceParam}`),
          { maxPages: 30, label: `${stream}` });
      } catch (error) {
        process.stderr.write(`pr-mention-scan: ${error.message}\n`);
        continue;
      }
      for (const comment of comments) {
        const id = String(comment.id);
        const author = String(comment.user?.login || '').toLowerCase();
        const body = String(comment.body || '').toLowerCase();
        if (handled.has(id)) continue;
        if (author === bot) continue;           // never answer our own review
        if (!body.includes(trigger)) continue;
        if (!isAuthorized(comment.user?.login, { owner, allowed })) {
          process.stderr.write(
            `pr-mention-scan: ignoring trigger from unauthorized login ${comment.user?.login}\n`);
          fs.appendFileSync(statePath, `${id}\n`);
          continue;
        }
        fresh.push(id);
        // One pull request can carry several trigger comments in a single cycle. Keep all
        // of their ids: one review answers all of them, and the watcher must be able to
        // mark every one handled. Emitting only the last would leave the others unhandled
        // and re-trigger the same review every cycle.
        const entry = wanted.get(item.html_url) || { ids: [], request: '' };
        entry.ids.push(comment.id);
        // Several comments can trigger one review. The first one that actually asked for
        // something is the request; a later bare mention must not blank it.
        if (!entry.request) entry.request = extractRequest(comment.body, trigger);
        wanted.set(item.html_url, entry);
      }
    }
  }

  // Only the seeding run records what it saw. In normal operation the watcher marks a
  // mention handled after the review attempt, so a failed review keeps its trigger.
  if (markHandled && fresh.length) {
    fs.appendFileSync(statePath, `${fresh.join('\n')}\n`);
  }
  for (const [url, entry] of wanted) {
    // base64 so the request cannot contain a tab, a newline, or anything a shell would
    // interpret on its way to the reviewer.
    const encoded = entry.request ? Buffer.from(entry.request, 'utf8').toString('base64') : '';
    process.stdout.write(`${url}\t${entry.ids.join(',')}\t${encoded}\n`);
  }
}
