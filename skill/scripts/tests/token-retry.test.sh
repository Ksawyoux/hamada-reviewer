#!/bin/bash
# A transient network failure must be retried, not treated as fatal.
set -uo pipefail
fail=0
# shellcheck disable=SC1091
source "$(dirname "$0")/paths.sh"

TD="$(mktemp -d)"
trap 'rm -rf "${TD}"' EXIT

COUNTER="${TD}/calls"
echo 0 > "${COUNTER}"

# A minter that fails twice, then succeeds.
cat > "${TD}/flaky-minter.sh" <<'MINTER'
#!/bin/bash
n=$(cat "${COUNTER}")
n=$((n + 1))
echo "${n}" > "${COUNTER}"
if [ "${n}" -lt 3 ]; then
  echo "fetch failed" >&2
  exit 1
fi
echo "test-token-value"
MINTER
chmod +x "${TD}/flaky-minter.sh"

export COUNTER
export TOKEN_RETRIES=3 TOKEN_BACKOFF=0
source "${BIN_DIR}/lib/mention-state.sh"

token="$(mint_token "${TD}/flaky-minter.sh")"
if [ "${token}" != "test-token-value" ]; then
  echo "FAIL: a transient failure must be retried until it succeeds (got '${token}')"; fail=1
fi
if [ "$(cat "${COUNTER}")" != "3" ]; then
  echo "FAIL: expected 3 attempts, got $(cat "${COUNTER}")"; fail=1
fi

# A minter that always fails must give up rather than hang.
echo 0 > "${COUNTER}"
cat > "${TD}/dead-minter.sh" <<'MINTER'
#!/bin/bash
n=$(cat "${COUNTER}")
n=$((n + 1))
echo "${n}" > "${COUNTER}"
echo "fetch failed" >&2
exit 1
MINTER
chmod +x "${TD}/dead-minter.sh"

if mint_token "${TD}/dead-minter.sh" >/dev/null 2>&1; then
  echo "FAIL: a permanently failing minter must return non-zero"; fail=1
fi
if [ "$(cat "${COUNTER}")" != "3" ]; then
  echo "FAIL: expected exactly 3 attempts before giving up"; fail=1
fi

if [ "${fail}" -eq 0 ]; then
  echo "token-retry.test.sh: all assertions passed"
fi
exit "${fail}"
