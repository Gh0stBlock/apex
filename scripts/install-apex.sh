#!/usr/bin/env bash
set -euo pipefail

# 1-command macOS installer for Apex (Apple Silicon, macOS 13+).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Gh0stBlock/apex/main/scripts/install-apex.sh | bash
# Optional env vars:
#   APEX_REPO="Gh0stBlock/apex"   APEX_VERSION="latest"   APEX_INSTALL_DIR="/Applications"

REPO="${APEX_REPO:-Gh0stBlock/apex}"
VERSION="${APEX_VERSION:-latest}"
INSTALL_DIR="${APEX_INSTALL_DIR:-/Applications}"
OPEN_APP=1

for arg in "$@"; do
  case "$arg" in
    --no-open) OPEN_APP=0 ;;
    --version=*) VERSION="${arg#*=}" ;;
    --repo=*) REPO="${arg#*=}" ;;
    --dir=*) INSTALL_DIR="${arg#*=}" ;;
    -h|--help)
      echo "Usage: install-apex.sh [--version=X.Y.Z|latest] [--repo=owner/repo] [--dir=/Applications] [--no-open]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

fail() {
  echo "error: $*" >&2
  exit 1
}

# 1. Verify platform requirements (macOS >= 13 on arm64)
[[ "$(uname -s)" == "Darwin" ]] || fail "Apex requires macOS."
[[ "$(uname -m)" == "arm64" ]] || fail "Apex currently requires an Apple Silicon Mac (arm64)."

MACOS_VER="$(sw_vers -productVersion)"
MACOS_MAJOR="${MACOS_VER%%.*}"
if [[ ! "$MACOS_MAJOR" =~ ^[0-9]+$ ]] || (( MACOS_MAJOR < 13 )); then
  fail "Apex requires macOS 13 (Ventura) or newer (detected macOS ${MACOS_VER})."
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/apex-install.XXXXXX")"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

ZIP_PATH="${TMP_DIR}/apex-mac-arm64.zip"
SHA_PATH="${TMP_DIR}/apex-mac-arm64.zip.sha256"

resolve_public_assets() {
  local api_url
  if [[ "$VERSION" == "latest" ]]; then
    api_url="https://api.github.com/repos/${REPO}/releases/latest"
  else
    local tag="v${VERSION#v}"
    api_url="https://api.github.com/repos/${REPO}/releases/tags/${tag}"
  fi

  local release_json
  release_json="$(curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: Apex-Installer" "$api_url" 2>/dev/null || true)"
  [[ -n "$release_json" ]] || return 1

  ZIP_URL="$(printf '%s' "$release_json" | /usr/bin/python3 -c '
import json, sys
data = json.load(sys.stdin)
for a in data.get("assets", []):
    name = a.get("name", "")
    if name.endswith(".zip") and ("arm64" in name or "mac" in name or "Apex" in name):
        print(a.get("browser_download_url", ""))
        break
' 2>/dev/null || true)"

  SHA_URL="$(printf '%s' "$release_json" | /usr/bin/python3 -c '
import json, sys
data = json.load(sys.stdin)
for a in data.get("assets", []):
    name = a.get("name", "")
    if name.endswith(".sha256"):
        print(a.get("browser_download_url", ""))
        break
' 2>/dev/null || true)"

  [[ -n "${ZIP_URL:-}" && -n "${SHA_URL:-}" ]] || return 1
  echo "Downloading Apex from ${REPO} (${VERSION})..."
  curl -fsSL --retry 2 -o "$ZIP_PATH" "$ZIP_URL"
  curl -fsSL --retry 2 -o "$SHA_PATH" "$SHA_URL"
  return 0
}

download_via_gh() {
  command -v gh >/dev/null 2>&1 || return 1
  echo "Public release unavailable; falling back to authenticated GitHub CLI (gh)..."
  local dl_args=(release download --repo "$REPO" --dir "$TMP_DIR" --pattern '*.zip' --pattern '*.sha256')
  if [[ "$VERSION" != "latest" ]]; then
    dl_args=(release download "v${VERSION#v}" --repo "$REPO" --dir "$TMP_DIR" --pattern '*.zip' --pattern '*.sha256')
  fi
  gh "${dl_args[@]}"
  local found_zip found_sha
  found_zip="$(find "$TMP_DIR" -maxdepth 1 -name '*.zip' -print -quit)"
  found_sha="$(find "$TMP_DIR" -maxdepth 1 -name '*.sha256' -print -quit)"
  [[ -n "$found_zip" && -n "$found_sha" ]] || return 1
  mv "$found_zip" "$ZIP_PATH"
  mv "$found_sha" "$SHA_PATH"
  return 0
}

# 2. Download release zip and checksum (public curl first, gh fallback for private repos)
if ! resolve_public_assets; then
  download_via_gh || fail "Could not download Apex release from ${REPO} (${VERSION}). Ensure the release exists or authenticate with 'gh auth login'."
fi

# 3. Verify SHA-256 checksum
EXPECTED_SHA="$(awk '{print $1}' "$SHA_PATH" | tr '[:upper:]' '[:lower:]' | head -n 1)"
[[ "$EXPECTED_SHA" =~ ^[0-9a-f]{64}$ ]] || fail "Invalid SHA-256 checksum file."
ACTUAL_SHA="$(shasum -a 256 "$ZIP_PATH" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
[[ "$EXPECTED_SHA" == "$ACTUAL_SHA" ]] || fail "SHA-256 verification failed (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA})."
echo "Checksum verified (${ACTUAL_SHA:0:12}...)."

# 4. Extract cleanly and replace destination app bundle
EXTRACT_DIR="${TMP_DIR}/extracted"
mkdir -p "$EXTRACT_DIR"
ditto -xk "$ZIP_PATH" "$EXTRACT_DIR"

SOURCE_APP="$(find "$EXTRACT_DIR" -maxdepth 2 -name 'Apex.app' -type d -print -quit)"
[[ -n "$SOURCE_APP" && -d "$SOURCE_APP" ]] || fail "Apex.app was not found inside the downloaded archive."

mkdir -p "$INSTALL_DIR"
TARGET_APP="${INSTALL_DIR}/Apex.app"
STAGED_APP="${INSTALL_DIR}/.Apex.app.staging.$$"
rm -rf "$STAGED_APP"
ditto "$SOURCE_APP" "$STAGED_APP"
xattr -dr com.apple.quarantine "$STAGED_APP" 2>/dev/null || true

if [[ -d "$TARGET_APP" ]]; then
  BACKUP_APP="${INSTALL_DIR}/.Apex.app.backup.$$"
  rm -rf "$BACKUP_APP"
  mv "$TARGET_APP" "$BACKUP_APP"
  if mv "$STAGED_APP" "$TARGET_APP"; then
    rm -rf "$BACKUP_APP"
  else
    mv "$BACKUP_APP" "$TARGET_APP"
    fail "Failed to replace ${TARGET_APP}."
  fi
else
  mv "$STAGED_APP" "$TARGET_APP"
fi

echo "Installed Apex to ${TARGET_APP}."
if (( OPEN_APP == 1 )); then
  open "$TARGET_APP"
fi
