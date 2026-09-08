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
ATTEMPT_STATE="${STATE_DIR}/attempts"
MAX_ATTEMPTS=3
ALLOW_FILE="${STATE_DIR}/allowed-triggers"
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

# Whether this is a first run has to be decided before the state files are created just
# below, or the seeding branch can never fire and a fresh install answers every historical
# mention at once.
SEED_RUN=0
[ -f "${MENTION_STATE}" ] || SEED_RUN=1

mkdir -p "${STATE_DIR}" "$(dirname "${LOG}")"
touch "${MENTION_STATE}" "${ATTEMPT_STATE}" 2>/dev/null || true
# shellcheck disable=SC1091
source "${HOME}/.claude/scripts/lib/mention-state.sh"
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
TOKEN_FILE="$(mktemp)"
if ! mint_token "${TOKEN_MINTER}" > "${TOKEN_FILE}"; then
  rm -f "${TOKEN_FILE}"
  if printf '%s' "${MINT_ERROR:-}" | grep -qi 'fetch failed\|ENOTFOUND\|ETIMEDOUT\|ECONNRESET'; then
    log "network unavailable, could not mint a token after ${TOKEN_RETRIES:-3} attempts; will retry next cycle"
  else
    log "ERROR could not mint an installation token: ${MINT_ERROR:-unknown}"
  fi
  exit 1
fi
TOKEN="$(cat "${TOKEN_FILE}")"
rm -f "${TOKEN_FILE}"
export GH_TOKEN="${TOKEN}" GITHUB_TOKEN="${TOKEN}"

# Reviews run on mention only. Nothing here scans for open pull requests or reviews
# automatically; the only trigger is an "@hamada-reviewer" comment.

# On-demand rounds: an authorized account writing "@hamada-reviewer" on an open pull
# request gets a fresh review, even on a head sha that was reviewed before. The first run
# only records what is already there, so historical comments do not all fire at once.
if [ "${SEED_RUN}" -eq 1 ]; then
  node "${MENTION_SCAN}" --owner "${AUTHOR}" --trigger "${TRIGGER}" --bot "${BOT_LOGIN}" \
    --state "${MENTION_STATE}" --allow-file "${ALLOW_FILE}" --mark-handled >/dev/null 2>>"${LOG}"
  log "seeded mention state; mentions posted from now on will trigger a review"
fi

node "${MENTION_SCAN}" --owner "${AUTHOR}" --trigger "${TRIGGER}" --bot "${BOT_LOGIN}" \
  --state "${MENTION_STATE}" --allow-file "${ALLOW_FILE}" 2>>"${LOG}" | while IFS="$(printf '\t')" read -r url comment_id request_b64; do
  [ -n "${url}" ] || continue
  log "mention on ${url} (comment ${comment_id}) — reviewing with --force"
  # A mention is an explicit ask, so --force overrides the one-review-per-head rule;
  # the fresh pass also ignores cached stage results.
  # The request stays base64 all the way into node: it is text a person wrote on a pull
  # request, and it must never reach a shell in a form the shell could interpret.
  REQUEST_ARGS=()
  if [ -n "${request_b64}" ]; then
    REQUEST_ARGS=(--request-b64 "${request_b64}")
    log "  with request from the mention"
  fi
  # shellcheck disable=SC2086
  out="$(node "${REVIEW_PR}" "${url}" ${DRY_RUN} --force --timeout 20m ${REQUEST_ARGS[@]+"${REQUEST_ARGS[@]}"} 2>&1)"
  code=$?
  case "${code}" in
    0) record_success_all "${comment_id}"; log "posted (on demand) ${url}" ;;
    3) record_success_all "${comment_id}"; log "already reviewed at this head ${url}" ;;
    *)
      # Every trigger in the group carries its own budget, so a late arrival cannot
      # inherit an older comment's exhausted count.
      record_failure_all "${comment_id}"
      if attempts_exhausted_all "${comment_id}"; then
        give_up_all "${comment_id}"
        log "GIVING UP on ${url} after ${MAX_ATTEMPTS} attempts (exit ${code})"
      else
        log "FAILED ${url} exit ${code}, will retry next cycle"
      fi
      printf '%s\n' "${out}" | tail -20 >> "${LOG}"
      ;;
  esac
done

exit 0
