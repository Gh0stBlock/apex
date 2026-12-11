#!/bin/bash
# One-command Voix install: downloads the latest Voix release of this
# repository with the GitHub CLI, checks its SHA-256, and runs the installer.
#
# Usage (from a clone of this repository):
#   ./voix/install.sh            latest voix-v* release
#   ./voix/install.sh <tag>      a specific release, e.g. voix-v2.21
#
# Needs: Apple silicon Mac, macOS 15 or later, the GitHub CLI signed in with
# access to this repository (brew install gh && gh auth login), and your Mac
# password for the installer (it writes to /Applications).
# Files downloaded by gh are not quarantined, so there is no Gatekeeper
# "Open Anyway" step.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"

[ "$(uname -m)" = "arm64" ] || { echo "Voix needs an Apple silicon Mac."; exit 1; }
major=$(sw_vers -productVersion | cut -d. -f1)
[ "$major" -ge 15 ] || { echo "Voix needs macOS 15 or later."; exit 1; }
command -v gh >/dev/null || { echo "Install the GitHub CLI first: brew install gh && gh auth login"; exit 1; }

REPO=$(cd "$HERE" && gh repo view --json nameWithOwner --jq .nameWithOwner)
TAG="${1:-}"
if [ -z "$TAG" ]; then
  TAG=$(gh release list -R "$REPO" --limit 100 --json tagName,publishedAt \
    --jq '[.[] | select(.tagName | startswith("voix-v"))] | sort_by(.publishedAt) | last | .tagName // empty')
fi
[ -n "$TAG" ] || { echo "No voix-v* release found in $REPO."; exit 1; }
echo "==> Voix $TAG from $REPO"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/voix-install.XXXXXX")"
trap 'rm -rf "${WORK:?}"' EXIT

gh release download "$TAG" -R "$REPO" -D "$WORK" -p 'Voix-*-mac-arm64.zip' -p 'Voix-*-mac-arm64.zip.sha256'
(cd "$WORK" && shasum -a 256 -c Voix-*-mac-arm64.zip.sha256)
ditto -x -k "$WORK"/Voix-*-mac-arm64.zip "$WORK"

echo "==> Installing (macOS asks for your password)"
sudo /usr/sbin/installer -pkg "$WORK/Voix/Install Voix.pkg" -target /

echo
echo "Voix is installed and opening. In its assistant: allow Microphone and"
echo "Accessibility, skip the API key, and press Left Option as the shortcut."
echo "Then Left Option starts dictation, Left Option again types the text."
