#!/bin/bash
# The request must reach review-pr.mjs intact, and must never be interpreted by the shell.
set -uo pipefail
fail=0
# shellcheck disable=SC1091
source "$(dirname "$0")/paths.sh"

TD="$(mktemp -d)"
trap 'rm -rf "${TD}"' EXIT

# Simulate the watcher's read loop over a scanner line whose request contains characters
# that would be catastrophic if the shell ever expanded them.
REQUEST='check `rm -rf /tmp/pwned` && $(touch /tmp/pwned)'
ENCODED="$(printf '%s' "${REQUEST}" | base64)"
LINE="$(printf 'https://github.com/o/r/pull/1\t123\t%s' "${ENCODED}")"

CAPTURED="${TD}/captured"
printf '%s\n' "${LINE}" | while IFS="$(printf '\t')" read -r url comment_id request_b64; do
  if [ -n "${request_b64}" ]; then
    printf '%s' "${request_b64}" | base64 --decode > "${CAPTURED}"
  fi
done

if [ ! -f "${CAPTURED}" ]; then
  echo "FAIL: the request was not decoded"; fail=1
elif [ "$(cat "${CAPTURED}")" != "${REQUEST}" ]; then
  echo "FAIL: the request did not survive transport"
  echo "  wanted: ${REQUEST}"
  echo "  got:    $(cat "${CAPTURED}")"
  fail=1
fi
if [ -e /tmp/pwned ]; then
  echo "FAIL: the request was executed by the shell"; rm -f /tmp/pwned; fail=1
fi

# The watcher must actually pass the flag on.
WATCHER="${BIN_DIR}/pr-debate-watcher.sh"
if ! grep -q -- '--request-b64' "${WATCHER}"; then
  echo "FAIL: the watcher must pass --request-b64 to the reviewer"; fail=1
fi
if ! grep -q 'read -r url comment_id request_b64' "${WATCHER}"; then
  echo "FAIL: the watcher must read the request field from the scanner"; fail=1
fi

# macOS ships bash 3.2 at /bin/bash, where "${arr[@]}" on an empty array is an unbound
# variable error under `set -u`. The watcher's shebang is #!/bin/bash, so the guarded
# expansion form has to be exercised, not just grepped for.
EMPTY_TEST="${TD}/empty-array.sh"
cat > "${EMPTY_TEST}" <<'INNER'
set -uo pipefail
count_args() { printf '%s\n' "$#"; }
REQUEST_ARGS=()
count_args ${REQUEST_ARGS[@]+"${REQUEST_ARGS[@]}"}
REQUEST_ARGS=(--request-b64 abc123)
count_args ${REQUEST_ARGS[@]+"${REQUEST_ARGS[@]}"}
INNER
if ! out="$(/bin/bash "${EMPTY_TEST}" 2>&1)"; then
  echo "FAIL: the guarded array expansion errored under set -u: ${out}"; fail=1
elif [ "$(printf '%s' "${out}" | head -1)" != "0" ]; then
  echo "FAIL: an empty request must expand to zero arguments, got: $(printf '%s' "${out}" | head -1)"
  fail=1
elif [ "$(printf '%s' "${out}" | tail -1)" != "2" ]; then
  echo "FAIL: a present request must expand to two arguments, got: $(printf '%s' "${out}" | tail -1)"
  fail=1
fi

# The unguarded form must not be what the watcher uses.
if grep -q 'timeout 20m "\${REQUEST_ARGS\[@\]}"' "${WATCHER}"; then
  echo "FAIL: the watcher uses the unguarded array expansion, which breaks on bash 3.2"; fail=1
fi

if [ "${fail}" -eq 0 ]; then
  echo "watcher-request.test.sh: all assertions passed"
fi
exit "${fail}"
