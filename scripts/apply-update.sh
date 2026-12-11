#!/bin/zsh
# Launched only after an explicit Upgrade and accepted app shutdown. Never builds or mounts a disk image.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
PARENT=$1
SOURCE=$2
ROOT=$3
VERSION=$4
SHA256=${5:-}
TEAM=${6:-}
TARGET=/Applications/Apex.app
[[ "$PARENT" == <-> && "$SOURCE" == /*/releases/*/Apex.app && "$ROOT" == /* && -d "$ROOT" ]] || exit 2
[[ "$VERSION" =~ '^[0-9]+\.[0-9]+\.[0-9]+$' && "$SHA256" =~ '^[a-f0-9]{64}$' ]] || exit 2
[[ -z "$TEAM" || "$TEAM" =~ '^[A-Z0-9]{10}$' ]] || exit 2
[[ "$SOURCE" == "$ROOT/releases/$VERSION/Apex.app" ]] || exit 2
# No symlink anywhere on the staged path: what was verified is what gets copied.
for entry in "$ROOT" "$ROOT/releases" "$ROOT/releases/$VERSION" "$SOURCE"; do
  [[ -d "$entry" && ! -L "$entry" ]] || exit 2
done
REQUIREMENT="=identifier \"com.apex.desktop\" and anchor apple generic"
[[ -z "$TEAM" ]] || REQUIREMENT="$REQUIREMENT and certificate leaf[subject.OU] = \"$TEAM\""
# codesign --verify alone accepts ad-hoc signatures: also require the publisher's designated requirement.
verify_bundle() {
  local details
  codesign --verify --deep --strict "$1"
  codesign --verify --deep --strict -R "$REQUIREMENT" "$1"
  details=$(codesign -d --verbose=4 "$1" 2>&1)
  [[ "$details" != *Signature=adhoc* && "$details" != *"TeamIdentifier=not set"* ]] || return 6
  [[ -z "$TEAM" || "$details" == *"TeamIdentifier=$TEAM"* ]] || return 6
}
for ((i=0;i<120;i++)); do
  kill -0 "$PARENT" 2>/dev/null || break
  sleep 1
done
if kill -0 "$PARENT" 2>/dev/null; then exit 3; fi
# Refuse a replacement if another Apex instance has been opened since shutdown.
if pgrep -xq Apex; then exit 4; fi
ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$SOURCE/Contents/Info.plist")
ACTUAL=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$SOURCE/Contents/Info.plist")
[[ "$ID" == com.apex.desktop && "$ACTUAL" == "$VERSION" ]] || exit 5
[[ "$TARGET" != "$SOURCE" && -d "$TARGET" && ! -L "$TARGET" ]] || exit 5
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$TARGET/Contents/Info.plist")" == "$ID" ]] || exit 5
verify_bundle "$SOURCE"
STAGE=$(mktemp -d /Applications/.apex-upgrade.XXXXXX)
BACKUP="$STAGE/previous.app"
restore() {
  local code=$?
  trap - EXIT
  if (( code != 0 )) && [[ -d "$BACKUP" ]]; then
    [[ ! -d "$TARGET" ]] || mv "$TARGET" "$STAGE/failed.app"
    mv "$BACKUP" "$TARGET"
    open "$TARGET" || true
  fi
  exit "$code"
}
trap restore EXIT
ditto "$SOURCE" "$STAGE/Apex.app"
verify_bundle "$STAGE/Apex.app"
[[ ! -L "$STAGE/Apex.app/Contents/Resources/app.asar" ]] || exit 7
[[ "$(shasum -a 256 "$STAGE/Apex.app/Contents/Resources/app.asar" | cut -d' ' -f1)" == "$SHA256" ]] || exit 7
mv "$TARGET" "$BACKUP"
mv "$STAGE/Apex.app" "$TARGET"
open "$TARGET"
# Keep the former bundle for recovery. Runtime data and pairing keys never move.
mkdir -p "$ROOT/previous"
mv "$BACKUP" "$ROOT/previous/Apex-$(date +%Y%m%d-%H%M%S).app"
rmdir "$STAGE"
trap - EXIT
