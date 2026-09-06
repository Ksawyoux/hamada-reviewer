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

const API = 'https://api.github.com';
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
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;

if (!owner || !trigger || !statePath) {
  process.stderr.write('usage: pr-mention-scan.mjs --owner <login> --trigger <@bot> --bot <login> --state <file> [--since <iso>]\n');
  process.exit(2);
}
if (!token) {
  process.stderr.write('pr-mention-scan: GH_TOKEN is not set\n');
  process.exit(1);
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

// Comment ids already acted on. Keeping ids, not just a timestamp, means a slow
// review cannot cause the same mention to fire twice on the next cycle.
const handled = new Set(
  fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8').split('\n').filter(Boolean) : [],
);

const query = encodeURIComponent(`is:pr is:open user:${owner}`);
const search = await api(`/search/issues?q=${query}&per_page=100`);

const sinceParam = since ? `&since=${encodeURIComponent(since)}` : '';
const wanted = new Map();
const fresh = [];

for (const item of search.items || []) {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(item.html_url);
  if (!match) continue;
  const [, repoOwner, repo, number] = match;

  const streams = [
    `/repos/${repoOwner}/${repo}/issues/${number}/comments?per_page=100${sinceParam}`,
    `/repos/${repoOwner}/${repo}/pulls/${number}/comments?per_page=100${sinceParam}`,
  ];

  for (const stream of streams) {
    let comments;
    try {
      comments = await api(stream);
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
      fresh.push(id);
      wanted.set(item.html_url, comment.id);
    }
  }
}

if (fresh.length) {
  fs.appendFileSync(statePath, `${fresh.join('\n')}\n`);
}
for (const [url, commentId] of wanted) {
  process.stdout.write(`${url}\t${commentId}\n`);
}
