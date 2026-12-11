#!/bin/bash
# First command of a /ship cloud session (verify-in-cloud.sh uploads it as .ship-cloud/install.sh).
#
# Moves the round's files out of the repository (/tmp/ship-cloud: the diffs and ship-proof.mjs; the known-issues
# file apart in /tmp/ship-triage, for the triage only, never for the review agents), takes .ship-cloud/ out of the
# tracked tree, then installs the dependencies with the command of the /ship settings (install.command, then
# install.postCommand when set), shipped in .ship-cloud/ship.env. The tracked tree ends exactly as uploaded.
set -euo pipefail
[ -d /opt/node22/bin ] && export PATH=/opt/node22/bin:$PATH

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
WORK=${TMPDIR:-/tmp}/ship-cloud

rm -rf "${WORK:?}"
mkdir -p "$WORK"
cp -R .ship-cloud/. "$WORK/"
git rm -r -q --cached .ship-cloud
rm -rf .ship-cloud
if [ -f "$WORK/known-issues.md" ]; then
  TRIAGE=${TMPDIR:-/tmp}/ship-triage
  rm -rf "${TRIAGE:?}" && mkdir -p "$TRIAGE" && mv "$WORK/known-issues.md" "$TRIAGE/"
fi

INSTALL_CMD="pnpm install --frozen-lockfile"
POST_INSTALL_CMD=""
# shellcheck disable=SC1091
[ -f "$WORK/ship.env" ] && . "$WORK/ship.env"

bash -c "$INSTALL_CMD"
if [ -n "$POST_INSTALL_CMD" ]; then
  bash -c "$POST_INSTALL_CMD"
fi

echo "Tracked changes left after install (should only be the uploaded work):"
git status --short --untracked-files=no
