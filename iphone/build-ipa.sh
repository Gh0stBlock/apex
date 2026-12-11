#!/bin/bash
# Builds a distributable Apex iPhone .ipa:
#   - Default (--unsigned): builds unsigned ApexShare.ipa + .sha256 for GitHub Releases
#     and sideloading with SideStore, AltStore, or Sideloadly (no Apple Developer account required).
#   - TestFlight (--testflight --team <TEAMID>): archives and exports an App Store Connect
#     .ipa (and optionally uploads with --upload).
#
# Usage:
#   ./iphone/build-ipa.sh                                      # unsigned ApexShare IPA
#   ./iphone/build-ipa.sh --unsigned --out ./dist              # custom output folder
#   ./iphone/build-ipa.sh --testflight --team ABCDE12345 --bundle-id com.yourorg.apex
#   ./iphone/build-ipa.sh --testflight --team ABCDE12345 --bundle-id com.yourorg.apex --upload
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PROJECT="$REPO_ROOT/iphone/ios/Apex.xcodeproj"
OUT_DIR="$REPO_ROOT/iphone/ios/build/dist"

MODE="unsigned"
SCHEME="ApexShare"
TEAM_ID="${APEX_APPLE_TEAM_ID:-}"
BUNDLE_ID="${APEX_IOS_BUNDLE_ID:-com.apex.mobile}"
TAILNET_SUFFIX=""
UPLOAD=0
APP_VERSION="$(/usr/bin/python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$REPO_ROOT/package.json" 2>/dev/null || echo "dev")"

usage() {
  cat <<'EOF'
Usage: ./iphone/build-ipa.sh [options]

Modes:
  --unsigned                Build unsigned ApexShare-<version>-unsigned.ipa for SideStore/AltStore/Sideloadly (default)
  --testflight              Archive and export signed App Store Connect / TestFlight .ipa (requires --team)

Options:
  --scheme <name>           Xcode scheme: ApexShare (default) or Apex
  --team <TEAMID>           10-character Apple Developer Team ID (required for --testflight)
  --bundle-id <id>          Bundle identifier (default: com.apex.mobile)
  --tailnet <.xxx.ts.net>   Optional MagicDNS suffix pin
  --out <dir>               Output directory (default: iphone/ios/build/dist)
  --upload                  With --testflight, upload directly to App Store Connect instead of local export only
  -h, --help                Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --unsigned) MODE="unsigned"; shift ;;
    --testflight) MODE="testflight"; shift ;;
    --scheme) SCHEME="${2:-}"; shift 2 ;;
    --team) TEAM_ID="${2:-}"; shift 2 ;;
    --bundle-id) BUNDLE_ID="${2:-}"; shift 2 ;;
    --tailnet) TAILNET_SUFFIX="${2:-}"; shift 2 ;;
    --out) OUT_DIR="${2:-}"; shift 2 ;;
    --upload) UPLOAD=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
info() { printf '==> %s\n' "$*"; }

[ "$(uname -s)" = "Darwin" ] || fail "This script must run on macOS."
[ -d "$PROJECT" ] || fail "Xcode project not found at $PROJECT."
command -v xcodebuild >/dev/null 2>&1 || fail "xcodebuild not found. Install Xcode."
if [ "$SCHEME" != "ApexShare" ] && [ "$SCHEME" != "Apex" ]; then
  fail "Unsupported scheme '$SCHEME'. Use ApexShare or Apex."
fi

if [ -n "$BUNDLE_ID" ]; then
  if ! printf '%s' "$BUNDLE_ID" | grep -Eq '^[A-Za-z0-9]+(\.[A-Za-z0-9-]+)+$'; then
    fail "Invalid --bundle-id '$BUNDLE_ID'. Expected reverse-DNS format like com.yourname.apex"
  fi
fi

if [ -n "$TAILNET_SUFFIX" ]; then
  if ! printf '%s' "$TAILNET_SUFFIX" | grep -Eq '^\.[a-z0-9]([a-z0-9-]*[a-z0-9])?\.ts\.net$'; then
    fail "Invalid --tailnet '$TAILNET_SUFFIX'. Expected format: .tail1a2b3c.ts.net"
  fi
fi

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/apex-ipa.XXXXXX")"
trap 'rm -rf "${WORK_DIR:?}"' EXIT

PRODUCT_NAME="ApexShare"
[ "$SCHEME" = "Apex" ] && PRODUCT_NAME="Apex"

if [ "$MODE" = "unsigned" ]; then
  info "Building unsigned $SCHEME ($APP_VERSION) for generic/platform=iOS"
  DERIVED="$WORK_DIR/derived"
  BUILD_LOG="$WORK_DIR/build.log"

  XCODE_ARGS=(
    -project "$PROJECT"
    -scheme "$SCHEME"
    -configuration Release
    -destination "generic/platform=iOS"
    -derivedDataPath "$DERIVED"
    CODE_SIGNING_ALLOWED=NO
    CODE_SIGNING_REQUIRED=NO
    CODE_SIGN_IDENTITY=""
    DEVELOPMENT_TEAM=""
    "APEX_BUNDLE_ID=$BUNDLE_ID"
  )
  if [ -n "$TAILNET_SUFFIX" ]; then
    XCODE_ARGS+=("APEX_TAILNET_SUFFIX=$TAILNET_SUFFIX")
  fi

  if ! xcodebuild "${XCODE_ARGS[@]}" build > "$BUILD_LOG" 2>&1; then
    tail -n 40 "$BUILD_LOG" >&2
    fail "xcodebuild failed."
  fi

  APP_PATH="$DERIVED/Build/Products/Release-iphoneos/${PRODUCT_NAME}.app"
  [ -d "$APP_PATH" ] || fail "Built app not found at $APP_PATH."
  [ -f "$APP_PATH/Info.plist" ] || fail "Info.plist missing inside $APP_PATH."

  STAGE="$WORK_DIR/stage"
  mkdir -p "$STAGE/Payload"
  ditto "$APP_PATH" "$STAGE/Payload/${PRODUCT_NAME}.app"
  # Strip any stray signature directory if present so re-signers start clean.
  rm -rf "$STAGE/Payload/${PRODUCT_NAME}.app/_CodeSignature"

  IPA_NAME="${PRODUCT_NAME}-${APP_VERSION}-unsigned.ipa"
  IPA_PATH="$OUT_DIR/$IPA_NAME"
  rm -f "$IPA_PATH" "$IPA_PATH.sha256"

  # Use zip (not ditto) to avoid macOS __MACOSX resource fork entries that confuse sideloaders.
  (cd "$STAGE" && /usr/bin/zip -qry "$IPA_PATH" Payload)
  (cd "$OUT_DIR" && shasum -a 256 "$IPA_NAME" > "${IPA_NAME}.sha256")

  # Verify payload structure (avoid piped grep -q under pipefail)
  /usr/bin/zipinfo -1 "$IPA_PATH" > "$WORK_DIR/ipa-entries.txt"
  grep -Fxq "Payload/${PRODUCT_NAME}.app/Info.plist" "$WORK_DIR/ipa-entries.txt" \
    || fail "IPA verification failed: Payload/${PRODUCT_NAME}.app/Info.plist missing."

  SIZE="$(du -h "$IPA_PATH" | awk '{print $1}')"
  info "Created $IPA_PATH ($SIZE)"
  info "Checksum: $(cat "$IPA_PATH.sha256")"
  echo
  echo "Sideload with SideStore (7-day Wi-Fi auto-refresh), AltStore, or Sideloadly."
  exit 0
fi

# ---------------------------------------------------------------------------
# TestFlight / App Store Connect mode
# ---------------------------------------------------------------------------
if ! printf '%s' "$TEAM_ID" | grep -Eq '^[A-Z0-9]{10}$'; then
  fail "--testflight requires a valid 10-character --team <TEAMID> (or APEX_APPLE_TEAM_ID)."
fi

info "Archiving $SCHEME ($APP_VERSION) for App Store Connect / TestFlight (team $TEAM_ID)"
ARCHIVE_PATH="$WORK_DIR/${PRODUCT_NAME}.xcarchive"
EXPORT_DIR="$WORK_DIR/export"
EXPORT_PLIST="$WORK_DIR/ExportOptions.plist"
BUILD_LOG="$WORK_DIR/archive.log"

XCODE_ARGS=(
  -project "$PROJECT"
  -scheme "$SCHEME"
  -configuration Release
  -destination "generic/platform=iOS"
  -archivePath "$ARCHIVE_PATH"
  -allowProvisioningUpdates
  "DEVELOPMENT_TEAM=$TEAM_ID"
  "APEX_BUNDLE_ID=$BUNDLE_ID"
)
if [ -n "$TAILNET_SUFFIX" ]; then
  XCODE_ARGS+=("APEX_TAILNET_SUFFIX=$TAILNET_SUFFIX")
fi

if ! xcodebuild "${XCODE_ARGS[@]}" archive > "$BUILD_LOG" 2>&1; then
  tail -n 40 "$BUILD_LOG" >&2
  fail "xcodebuild archive failed."
fi

DEST_MODE="export"
[ "$UPLOAD" -eq 1 ] && DEST_MODE="upload"

cat > "$EXPORT_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>destination</key>
  <string>${DEST_MODE}</string>
  <key>method</key>
  <string>app-store-connect</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>stripSwiftSymbols</key>
  <true/>
  <key>teamID</key>
  <string>${TEAM_ID}</string>
  <key>uploadSymbols</key>
  <true/>
</dict>
</plist>
EOF

info "Running xcodebuild -exportArchive (destination=$DEST_MODE)"
EXPORT_LOG="$WORK_DIR/export.log"
if ! xcodebuild -exportArchive \
  -archivePath "$ARCHIVE_PATH" \
  -exportOptionsPlist "$EXPORT_PLIST" \
  -exportPath "$EXPORT_DIR" \
  -allowProvisioningUpdates > "$EXPORT_LOG" 2>&1; then
  tail -n 40 "$EXPORT_LOG" >&2
  fail "xcodebuild -exportArchive failed."
fi

if [ "$UPLOAD" -eq 1 ]; then
  info "Uploaded build to App Store Connect."
  echo "Next: App Store Connect > TestFlight > External Testing > Enable Public Link."
else
  FOUND_IPA="$(find "$EXPORT_DIR" -maxdepth 2 -name '*.ipa' | sed -n '1p' || true)"
  [ -n "$FOUND_IPA" ] || fail "No .ipa produced in $EXPORT_DIR."
  IPA_NAME="${PRODUCT_NAME}-${APP_VERSION}-testflight.ipa"
  IPA_PATH="$OUT_DIR/$IPA_NAME"
  cp "$FOUND_IPA" "$IPA_PATH"
  (cd "$OUT_DIR" && shasum -a 256 "$IPA_NAME" > "${IPA_NAME}.sha256")
  info "Created $IPA_PATH"
  echo "Upload with: xcrun altool --upload-app -f \"$IPA_PATH\" -t ios --apiKey <KEY_ID> --apiIssuer <ISSUER_ID>"
  echo "Or re-run with --upload to let Xcode upload directly."
fi
