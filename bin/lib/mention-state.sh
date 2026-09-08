#!/bin/bash
# Trigger state, owned by the watcher rather than the scanner.
#
# The scanner used to append a comment id to the handled file as soon as it saw it, which
# consumed the trigger before the review had been attempted. Any failure then discarded
# the request permanently and the user saw silence. Here a mention is marked handled only
# on success, or once it has burned its retry budget.
#
# Expects MENTION_STATE, ATTEMPT_STATE and MAX_ATTEMPTS in the environment.

attempt_count() {
  local id="$1"
  local line
  line="$(grep "^${id} " "${ATTEMPT_STATE}" 2>/dev/null | tail -1)"
  if [ -z "${line}" ]; then echo 0; else echo "${line##* }"; fi
}

record_failure() {
  local id="$1"
  local next
  next=$(( $(attempt_count "${id}") + 1 ))
  grep -v "^${id} " "${ATTEMPT_STATE}" > "${ATTEMPT_STATE}.tmp" 2>/dev/null || true
  mv "${ATTEMPT_STATE}.tmp" "${ATTEMPT_STATE}"
  printf '%s %s\n' "${id}" "${next}" >> "${ATTEMPT_STATE}"
}

attempts_exhausted() {
  local id="$1"
  [ "$(attempt_count "${id}")" -ge "${MAX_ATTEMPTS}" ]
}

record_success() {
  local id="$1"
  printf '%s\n' "${id}" >> "${MENTION_STATE}"
  grep -v "^${id} " "${ATTEMPT_STATE}" > "${ATTEMPT_STATE}.tmp" 2>/dev/null || true
  mv "${ATTEMPT_STATE}.tmp" "${ATTEMPT_STATE}"
}

give_up() {
  local id="$1"
  printf '%s\n' "${id}" >> "${MENTION_STATE}"
}

# A review answers every trigger comment on its pull request at once, so every one of
# their ids must be recorded. Marking only the id the scanner emitted would leave its
# siblings unhandled and re-trigger the same review on the next cycle, forever.
record_success_all() {
  local id
  for id in ${1//,/ }; do
    [ -n "${id}" ] && record_success "${id}"
  done
}

# Each trigger gets its own retry budget. Charging a whole group against the first id let
# a comment that arrived late inherit an older comment's exhausted count and be discarded
# after a single failure.
record_failure_all() {
  local id
  for id in ${1//,/ }; do
    [ -n "${id}" ] && record_failure "${id}"
  done
}

# The group is retired only once every id in it has burned its own budget.
attempts_exhausted_all() {
  local id
  for id in ${1//,/ }; do
    [ -n "${id}" ] || continue
    attempts_exhausted "${id}" || return 1
  done
  return 0
}

give_up_all() {
  local id
  for id in ${1//,/ }; do
    [ -n "${id}" ] && give_up "${id}"
  done
}

# Mint an installation token, retrying transient failures.
#
# The machine sleeps, wifi drops, GitHub has a bad minute. Those all surface as "fetch
# failed" and used to kill the whole run, which — before the state fix above — also
# destroyed the pending trigger. Retry with backoff, and keep the last error so the log can
# distinguish a network problem from a credential problem.
mint_token() {
  local minter="$1"
  local attempt=1
  local retries="${TOKEN_RETRIES:-3}"
  local backoff="${TOKEN_BACKOFF:-5}"
  local token=""
  local err=""

  while [ "${attempt}" -le "${retries}" ]; do
    err="$(mktemp)"
    if [ "${minter##*.}" = "sh" ]; then
      token="$("${minter}" 2>"${err}")"
    else
      token="$(node "${minter}" --any 2>"${err}")"
    fi
    if [ $? -eq 0 ] && [ -n "${token}" ]; then
      rm -f "${err}"
      printf '%s\n' "${token}"
      return 0
    fi
    MINT_ERROR="$(cat "${err}")"
    rm -f "${err}"
    attempt=$(( attempt + 1 ))
    [ "${attempt}" -le "${retries}" ] && [ "${backoff}" -gt 0 ] && sleep "${backoff}"
  done
  return 1
}
