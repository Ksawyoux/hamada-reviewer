#!/bin/bash
# Install the hamada-reviewer bot into ~/.claude and register its launchd job.
#
# This copies the repository's files into the locations the watcher expects. It does
# not create the GitHub App, and it does not write the App private key: both of those
# are manual steps described in the README.
#
# Usage: ./install.sh [--dry-run]
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DEST="${HOME}/.claude/skills/debate-review"
BIN_DEST="${HOME}/.claude/scripts"
STATE_DIR="${HOME}/.claude/state/pr-debate-watcher"
LOG_DIR="${HOME}/.claude/logs"
PLIST_LABEL="com.ksawyoux.pr-debate-watcher"
PLIST_DEST="${HOME}/Library/LaunchAgents/${PLIST_LABEL}.plist"
TEMPLATE="${REPO_DIR}/launchd/${PLIST_LABEL}.plist.template"

DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

run() {
  if [ "${DRY_RUN}" -eq 1 ]; then
    printf 'would run: %s\n' "$*"
  else
    "$@"
  fi
}

command -v node >/dev/null || { echo "node is required and was not found on PATH" >&2; exit 1; }
command -v gh   >/dev/null || { echo "the GitHub CLI (gh) is required and was not found on PATH" >&2; exit 1; }
test -f "${TEMPLATE}" || { echo "missing launchd template at ${TEMPLATE}" >&2; exit 1; }

echo "Installing the debate-review skill into ${SKILL_DEST}"
run mkdir -p "${SKILL_DEST}" "${BIN_DEST}" "${STATE_DIR}" "${LOG_DIR}"
run rsync -a --delete "${REPO_DIR}/skill/" "${SKILL_DEST}/"

echo "Installing the watcher scripts into ${BIN_DEST}"
run mkdir -p "${BIN_DEST}/lib"
run cp "${REPO_DIR}/bin/lib/mention-state.sh" "${BIN_DEST}/lib/mention-state.sh"
for f in pr-debate-watcher.sh gh-app-token.mjs pr-mention-scan.mjs; do
  run cp "${REPO_DIR}/bin/${f}" "${BIN_DEST}/${f}"
  run chmod +x "${BIN_DEST}/${f}"
done

# app.json carries the App id and the path to the private key. It is deliberately not
# tracked in the repository, so an existing one is never overwritten.
if [ ! -f "${STATE_DIR}/app.json" ]; then
  echo "No ${STATE_DIR}/app.json found."
  echo "Copy config/app.json.example there and fill in your App id and key path before the first run."
else
  echo "Found an existing ${STATE_DIR}/app.json; leaving it untouched."
fi

echo "Writing the launchd job to ${PLIST_DEST}"
if [ "${DRY_RUN}" -eq 1 ]; then
  echo "would render ${TEMPLATE} with __HOME__=${HOME}"
else
  sed "s|__HOME__|${HOME}|g" "${TEMPLATE}" > "${PLIST_DEST}"
fi

echo "Loading the launchd job"
run launchctl unload "${PLIST_DEST}" 2>/dev/null || true
run launchctl load "${PLIST_DEST}"

echo
echo "Installed. The watcher runs every 300 seconds and reviews nothing until someone"
echo "comments the trigger phrase on one of your open pull requests."
echo "Verify with: launchctl list | grep ${PLIST_LABEL}"
echo "Watch it work with: tail -f ${LOG_DIR}/pr-debate-watcher.log"
