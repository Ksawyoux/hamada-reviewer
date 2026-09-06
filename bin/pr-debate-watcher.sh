#!/bin/bash
# Watch open pull requests authored by Ksawyoux and run the debate-review skill
# on each one, posting as the hamada-reviewer GitHub App.
#
# Dedupe is the skill's job: it exits 3 when the current head sha already carries
# a debate-review, so re-running is a no-op until new commits land.
#
# Usage: pr-debate-watcher.sh [--dry-run] [--author <login>]
#   --dry-run   print the review instead of posting it
#
# Reviews run on mention only: nothing is reviewed until someone comments
# "@hamada-reviewer" on the pull request.
set -uo pipefail

PATH="/usr/local/bin:/opt/homebrew/bin:/Users/MacBook/.local/bin:/Users/MacBook/.npm-global/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH

AUTHOR="Ksawyoux"
STATE_DIR="${HOME}/.claude/state/pr-debate-watcher"
LOCK_DIR="${STATE_DIR}/lock"
APP_CONFIG="${STATE_DIR}/app.json"
LOG="${HOME}/.claude/logs/pr-debate-watcher.log"
REVIEW_PR="${HOME}/.claude/skills/debate-review/scripts/review-pr.mjs"
TOKEN_MINTER="${HOME}/.claude/scripts/gh-app-token.mjs"
MENTION_SCAN="${HOME}/.claude/scripts/pr-mention-scan.mjs"
MENTION_STATE="${STATE_DIR}/handled-mentions"
BOT_LOGIN="hamada-reviewer[bot]"
TRIGGER="@hamada-reviewer"
DRY_RUN=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN="--dry-run" ;;
    --author) shift; AUTHOR="${1:-}" ;;
    *) echo "unknown option: ${1}" >&2; exit 2 ;;
  esac
  shift
done

mkdir -p "${STATE_DIR}" "$(dirname "${LOG}")"
log() { printf '%s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >> "${LOG}"; }

# One review at a time. A lock older than three hours belongs to a crashed run.
if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
  if [ -n "$(find "${LOCK_DIR}" -maxdepth 0 -mmin +180 2>/dev/null)" ]; then
    log "clearing stale lock"
    rm -rf "${LOCK_DIR}"
    mkdir "${LOCK_DIR}" 2>/dev/null || exit 0
  else
    exit 0
  fi
fi
trap 'rm -rf "${LOCK_DIR}"' EXIT

test -f "${REVIEW_PR}" || { log "ERROR review-pr.mjs missing at ${REVIEW_PR}"; exit 1; }
test -f "${APP_CONFIG}" || { log "ERROR ${APP_CONFIG} missing; the reviewer app is not configured"; exit 1; }
command -v gh >/dev/null || { log "ERROR gh not on PATH"; exit 1; }

# The app token covers discovery and posting alike, so the run never depends on
# the human keyring being unlocked.
if ! TOKEN="$(node "${TOKEN_MINTER}" --any 2>>"${LOG}")"; then
  log "ERROR could not mint an installation token"
  exit 1
fi
export GH_TOKEN="${TOKEN}" GITHUB_TOKEN="${TOKEN}"

# Reviews run on mention only. Nothing here scans for open pull requests or reviews
# automatically; the only trigger is an "@hamada-reviewer" comment.

# On-demand rounds: anyone writing "@hamada-reviewer" on an open pull request gets
# a fresh review, even on a head sha that was reviewed before. The first run only
# records what is already there, so historical comments do not all fire at once.
if [ ! -f "${MENTION_STATE}" ]; then
  touch "${MENTION_STATE}"
  node "${MENTION_SCAN}" --owner "${AUTHOR}" --trigger "${TRIGGER}" --bot "${BOT_LOGIN}" \
    --state "${MENTION_STATE}" >/dev/null 2>>"${LOG}"
  log "seeded mention state; mentions posted from now on will trigger a review"
fi

node "${MENTION_SCAN}" --owner "${AUTHOR}" --trigger "${TRIGGER}" --bot "${BOT_LOGIN}" \
  --state "${MENTION_STATE}" 2>>"${LOG}" | while IFS="$(printf '\t')" read -r url comment_id; do
  [ -n "${url}" ] || continue
  log "mention on ${url} (comment ${comment_id}) — reviewing with --force"
  # A mention is an explicit ask, so --force overrides the one-review-per-head rule;
  # the fresh pass also ignores cached stage results.
  # shellcheck disable=SC2086
  out="$(node "${REVIEW_PR}" "${url}" ${DRY_RUN} --force --timeout 20m 2>&1)"
  code=$?
  case "${code}" in
    0) log "posted (on demand) ${url}" ;;
    *) log "FAILED (on demand) ${url} exit ${code}"; printf '%s\n' "${out}" | tail -20 >> "${LOG}" ;;
  esac
done

exit 0
