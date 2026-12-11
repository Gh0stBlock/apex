#!/bin/zsh
# Builds Apex and installs it as /Applications/Apex.app (account and data paths remain unchanged).
# Refuses while Apex runs (quitting it would stop the conversations in progress).
set -euo pipefail
cd "$(dirname "$0")/.."
MODE=${1:-}
if [[ -n "$MODE" && "$MODE" != "--stage" ]]; then
  echo "Usage: $0 [--stage]" >&2
  exit 1
fi

if pgrep -xq Apex; then
  echo "Apex is open: quit it first (Cmd+Q), then run this script again." >&2
  exit 1
fi

npm run check
npm run build
npx electron-builder --mac dir --config electron-builder.yml

APP="dist/mac-$(uname -m)/Apex.app"
[[ -d "$APP" ]] || APP="dist/mac/Apex.app"
if [[ -f build/signing.local.json ]]; then
  node scripts/sign-app.cjs "$APP"
fi

BUNDLE_ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Contents/Info.plist")
DEST=/Applications/Apex.app
if [[ -d "$DEST" ]]; then
  id=$(defaults read "$DEST/Contents/Info.plist" CFBundleIdentifier 2>/dev/null || true)
  if [[ "$id" != "$BUNDLE_ID" ]]; then
    echo "$DEST exists with a different bundle identifier ($id): refusing to overwrite." >&2
    exit 1
  fi
  rm -rf "$DEST"
fi
ditto "$APP" "$DEST"
echo "Installed: $DEST"
