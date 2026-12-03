#!/bin/bash
# Locate the watcher scripts from either layout: the repository checkout (bin/ beside
# skill/) or the installed tree (~/.claude/scripts beside ~/.claude/skills).
_tests_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${_tests_dir}/../../../bin/lib/mention-state.sh" ]; then
  BIN_DIR="$(cd "${_tests_dir}/../../../bin" && pwd)"
elif [ -f "${_tests_dir}/../../../../scripts/lib/mention-state.sh" ]; then
  BIN_DIR="$(cd "${_tests_dir}/../../../../scripts" && pwd)"
else
  echo "cannot locate mention-state.sh from ${_tests_dir}" >&2
  exit 1
fi
export BIN_DIR
