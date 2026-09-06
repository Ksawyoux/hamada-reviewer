#!/usr/bin/env node
/**
 * Mint a GitHub App installation access token for one repository.
 *
 * Reads app credentials from ~/.claude/state/pr-debate-watcher/app.json:
 *   { "appId": "123456", "privateKeyPath": "~/.claude/secrets/ksawyouxxx.pem" }
 *
 * Usage: node gh-app-token.mjs <owner>/<repo> | --any
 *   --any mints for the app's single installation, which covers every repo in it.
 * Prints the token on stdout. Tokens live one hour; this caches them per repo
 * and reuses a cached one until two minutes before it expires.
 */
import { createSign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STATE = path.join(os.homedir(), '.claude', 'state', 'pr-debate-watcher');
const CONFIG = path.join(STATE, 'app.json');
const CACHE_DIR = path.join(STATE, 'tokens');
const API = 'https://api.github.com';

function die(message) {
  process.stderr.write(`gh-app-token: ${message}\n`);
  process.exit(1);
}

const slug = process.argv[2];
if (!slug || (slug !== '--any' && !/^[^/]+\/[^/]+$/.test(slug))) die('usage: gh-app-token.mjs <owner>/<repo> | --any');

if (!fs.existsSync(CONFIG)) die(`missing ${CONFIG}. Write { "appId": "...", "privateKeyPath": "..." } first.`);
const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const appId = String(config.appId || '').trim();
const keyPath = String(config.privateKeyPath || '').replace(/^~(?=$|\/)/, os.homedir());
if (!appId) die('app.json has no appId');
if (!keyPath || !fs.existsSync(keyPath)) die(`private key not found at ${keyPath || '(unset)'}`);

const cachePath = path.join(CACHE_DIR, `${slug === '--any' ? 'installation' : slug.replace('/', '__')}.json`);
const cached = fs.existsSync(cachePath) ? JSON.parse(fs.readFileSync(cachePath, 'utf8')) : null;
if (cached && Date.parse(cached.expires_at) - Date.now() > 120_000) {
  process.stdout.write(cached.token);
  process.exit(0);
}

const b64url = buf => Buffer.from(buf).toString('base64url');

function appJwt() {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  // iat backdated 60s to tolerate clock skew; GitHub rejects exp beyond 10 minutes.
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(fs.readFileSync(keyPath, 'utf8')).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

async function api(url, { method = 'GET', token, accept = 'application/vnd.github+json' } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'pr-debate-watcher',
    },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${url} → ${response.status} ${body.slice(0, 300)}`);
  }
  return JSON.parse(body);
}

try {
  const jwt = appJwt();
  let installation;
  if (slug === '--any') {
    const installations = await api(`${API}/app/installations`, { token: jwt });
    if (!installations.length) die('the app has no installations yet');
    installation = installations[0];
  } else {
    installation = await api(`${API}/repos/${slug}/installation`, { token: jwt });
  }
  const minted = await api(`${API}/app/installations/${installation.id}/access_tokens`, { method: 'POST', token: jwt });
  fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(cachePath, JSON.stringify({ token: minted.token, expires_at: minted.expires_at }), { mode: 0o600 });
  process.stdout.write(minted.token);
} catch (error) {
  const message = String(error.message || error);
  if (message.includes('→ 404')) {
    die(`the app is not installed on ${slug} (or cannot see it). Install it on that repo, then retry.`);
  }
  die(message);
}
