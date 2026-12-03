#!/bin/bash
# The trigger must survive a failed review, and must not retry forever.
set -uo pipefail
fail=0
# shellcheck disable=SC1091
source "$(dirname "$0")/paths.sh"

TD="$(mktemp -d)"
trap 'rm -rf "${TD}"' EXIT

STATE="${TD}/handled-mentions"
ATTEMPTS="${TD}/attempts"
touch "${STATE}" "${ATTEMPTS}"

# Source only the helper functions from the watcher.
# shellcheck disable=SC1090
export MENTION_STATE="${STATE}" ATTEMPT_STATE="${ATTEMPTS}" MAX_ATTEMPTS=3
source "${BIN_DIR}/lib/mention-state.sh"

# A failed review increments the attempt count and does NOT mark the mention handled.
record_failure 12345
if grep -q '^12345$' "${STATE}"; then
  echo "FAIL: a failed review must not mark the mention handled"; fail=1
fi
if ! grep -q '^12345 1$' "${ATTEMPTS}"; then
  echo "FAIL: the first failure must record attempt 1"; fail=1
fi

# Further failures keep counting.
record_failure 12345
record_failure 12345
if ! grep -q '^12345 3$' "${ATTEMPTS}"; then
  echo "FAIL: attempts must accumulate"; fail=1
fi

# At the cap the mention is given up on and marked handled, so it cannot loop forever.
if ! attempts_exhausted 12345; then
  echo "FAIL: 3 attempts must exhaust the retry budget"; fail=1
fi

# A successful review marks it handled and clears the attempt record.
record_success 67890
if ! grep -q '^67890$' "${STATE}"; then
  echo "FAIL: a successful review must mark the mention handled"; fail=1
fi

# One review answers every trigger comment on its pull request, so every id must be
# recorded. Marking only the emitted one leaves its siblings unhandled and re-triggers the
# same review every cycle, forever.
record_success_all "11,22,33"
for id in 11 22 33; do
  if ! grep -q "^${id}$" "${STATE}"; then
    echo "FAIL: record_success_all must mark every id handled (missing ${id})"; fail=1
  fi
done

give_up_all "44,55"
for id in 44 55; do
  if ! grep -q "^${id}$" "${STATE}"; then
    echo "FAIL: give_up_all must retire every id (missing ${id})"; fail=1
  fi
done

# A single id with no comma must still work.
record_success_all "66"
if ! grep -q '^66$' "${STATE}"; then
  echo "FAIL: record_success_all must handle a single id"; fail=1
fi

# The seeding decision has to be read before the state file is created, or the seed branch
# can never fire and a fresh install answers every historical mention at once.
WATCHER="${BIN_DIR}/pr-debate-watcher.sh"
seed_line="$(grep -n 'SEED_RUN=1' "${WATCHER}" | head -1 | cut -d: -f1)"
touch_line="$(grep -n 'touch "${MENTION_STATE}"' "${WATCHER}" | head -1 | cut -d: -f1)"
if [ -z "${seed_line}" ] || [ -z "${touch_line}" ]; then
  echo "FAIL: could not find the seed decision or the state touch in the watcher"; fail=1
elif [ "${seed_line}" -ge "${touch_line}" ]; then
  echo "FAIL: SEED_RUN must be decided before MENTION_STATE is created"; fail=1
fi
if grep -q 'if \[ ! -f "${MENTION_STATE}" \]' "${WATCHER}"; then
  echo "FAIL: the seed branch must not test a file the script already created"; fail=1
fi

# Each trigger carries its own budget. A comment that arrives after an older one has
# already failed twice must still get its full retry allowance, not inherit the older
# comment's exhausted count.
record_failure 100
record_failure 100
record_failure_all "100,200"
if attempts_exhausted_all "100,200"; then
  echo "FAIL: a group is exhausted only when every id in it is"; fail=1
fi
if ! attempts_exhausted 100; then
  echo "FAIL: the older id should have burned its budget"; fail=1
fi
if attempts_exhausted 200; then
  echo "FAIL: the newly arrived id must not inherit the older id's count"; fail=1
fi

# Once both are spent the group retires together.
record_failure_all "100,200"
record_failure_all "100,200"
if ! attempts_exhausted_all "100,200"; then
  echo "FAIL: the group must retire once every id is exhausted"; fail=1
fi

if [ "${fail}" -eq 0 ]; then
  echo "watcher-retry.test.sh: all assertions passed"
fi
exit "${fail}"
