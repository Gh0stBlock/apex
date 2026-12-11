#!/bin/bash
# Builds Voix.zip: a double-click installer for Voix (VoiceInk, renamed) with the
# Parakeet Ultra speech model and the Silero VAD included, so nothing is
# downloaded after install.
#
# Steps:
#   1. Clone upstream VoiceInk at the pinned commit and apply voix.patch.
#   2. Build whisper.xcframework at the pinned whisper.cpp commit if missing,
#      in a neutral folder ($VOIX_DEPS_DIR, default /tmp/voix-deps) so no home
#      path ends up in the binaries, and point the build at it. Needs cmake.
#   3. Build the app in Release with the upstream LOCAL_BUILD configuration,
#      ad-hoc signed (no Apple Developer account needed).
#   4. Copy the models from the FluidAudio cache and check every file against
#      the SHA-256 manifest of the pinned Hugging Face revisions.
#   5. Package an installer (.pkg) plus licence, notices and the complete source.
#
# Models come from ~/Library/Application Support/FluidAudio/Models (written by
# Voix, VoiceInk, Apex voice control or any FluidAudio app). To fetch them
# first, run Voix once and pick Parakeet Ultra in AI Models, or pass
# --download to fetch the pinned revisions from Hugging Face.
#
# Usage: ./build.sh [--download] [--out <dir>]
# Nothing personal is read or copied: no history, recordings, dictionary,
# API keys or preferences.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
UPSTREAM="https://github.com/Beingpax/VoiceInk.git"
UPSTREAM_COMMIT="5628765e92f7630ecdeb9a09f798fbd80b76b243"
WHISPER_URL="https://github.com/ggerganov/whisper.cpp.git"
WHISPER_COMMIT="0c7be696371069e0baa2515ed7aa08d5a5473aa6"
DEPS_DIR="${VOIX_DEPS_DIR:-/tmp/voix-deps}"
FRAMEWORK="$DEPS_DIR/whisper.cpp/build-apple/whisper.xcframework"
UPSTREAM_FRAMEWORK_REF='$(HOME)/VoiceInk-Dependencies/whisper.cpp/build-apple/whisper.xcframework'
MODELS="$HOME/Library/Application Support/FluidAudio/Models"
PKG_ID="com.apex.voix.pkg"

DOWNLOAD=0
OUT="$HERE/dist"
while [ $# -gt 0 ]; do
  case "$1" in
    --download) DOWNLOAD=1 ;;
    --out) OUT="$2"; shift ;;
    *) echo "unknown argument $1"; exit 2 ;;
  esac
  shift
done

# Build under /tmp (not the per-user $TMPDIR) so compiled-in source paths stay neutral.
WORK="$(mktemp -d /tmp/voix-build.XXXXXX)"
trap 'rm -rf "${WORK:?}"' EXIT
mkdir -p "$OUT"

echo "==> Source (VoiceInk $UPSTREAM_COMMIT + voix.patch)"
git clone --quiet "$UPSTREAM" "$WORK/src"
git -C "$WORK/src" checkout --quiet "$UPSTREAM_COMMIT"
git -C "$WORK/src" apply "$HERE/voix.patch"
# Complete corresponding source, taken before the build-only tweak below.
# Owner 0:0 and no user or group names, so the archive never records the builder's account.
(cd "$WORK/src" && git ls-files -z | COPYFILE_DISABLE=1 tar --null -T - --uid 0 --gid 0 --numeric-owner -czf "$WORK/voix-source.tar.gz" -s ',^,voix-source/,')

echo "==> whisper.xcframework ($DEPS_DIR)"
if [ ! -d "$FRAMEWORK" ] || [ "$(git -C "$DEPS_DIR/whisper.cpp" rev-parse HEAD 2>/dev/null)" != "$WHISPER_COMMIT" ]; then
  command -v cmake >/dev/null || { echo "cmake is required to build whisper.cpp (brew install cmake)"; exit 1; }
  mkdir -p "$DEPS_DIR"
  [ -d "$DEPS_DIR/whisper.cpp" ] || git clone --quiet "$WHISPER_URL" "$DEPS_DIR/whisper.cpp"
  git -C "$DEPS_DIR/whisper.cpp" checkout --quiet "$WHISPER_COMMIT"
  rm -rf "${DEPS_DIR:?}/whisper.cpp/build-apple"
  (cd "$DEPS_DIR/whisper.cpp" && ./build-xcframework.sh)
fi
# Build-only tweak: the upstream project expects the framework in ~/VoiceInk-Dependencies.
python3 -I -c 'import sys; p, old, new = sys.argv[1:]; s = open(p).read(); assert old in s, "framework reference not found"; open(p, "w").write(s.replace(old, new))' \
  "$WORK/src/VoiceInk.xcodeproj/project.pbxproj" "$UPSTREAM_FRAMEWORK_REF" "$FRAMEWORK"
grep -q "$FRAMEWORK" "$WORK/src/VoiceInk.xcodeproj/project.pbxproj" || { echo "could not point the project at $FRAMEWORK"; exit 1; }

echo "==> App (Release, LOCAL_BUILD, ad-hoc signature)"
(cd "$WORK/src" && xcodebuild -project VoiceInk.xcodeproj -scheme VoiceInk -configuration Release \
  -derivedDataPath "$WORK/derived" \
  -xcconfig LocalBuild.xcconfig \
  CODE_SIGN_IDENTITY="-" CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=YES DEVELOPMENT_TEAM="" \
  CODE_SIGN_ENTITLEMENTS="$WORK/src/VoiceInk/VoiceInk.local.entitlements" \
  SWIFT_ACTIVE_COMPILATION_CONDITIONS='$(inherited) LOCAL_BUILD' \
  -skipPackagePluginValidation -skipMacroValidation \
  -quiet build)
APP="$WORK/derived/Build/Products/Release/Voix.app"
codesign --verify --deep --strict "$APP"
VERSION=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$APP/Contents/Info.plist")
BUNDLE_ID=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$APP/Contents/Info.plist")
[ "$BUNDLE_ID" = "com.apex.voix" ] || { echo "unexpected bundle id $BUNDLE_ID"; exit 1; }
echo "    Voix $VERSION ($BUNDLE_ID)"

echo "==> Models (Parakeet Ultra + Silero VAD)"
if [ "$DOWNLOAD" = 1 ]; then
  python3 -I "$HERE/models.py" download --dest "$WORK/models"
  SRC_MODELS="$WORK/models"
else
  SRC_MODELS="$MODELS"
fi
python3 -I "$HERE/models.py" verify --dir "$SRC_MODELS"

STAGE="$WORK/root/Library/Application Support/Voix/Models"
mkdir -p "$WORK/root/Applications" "$STAGE"
ditto --norsrc --noextattr --noacl "$APP" "$WORK/root/Applications/Voix.app"
python3 -I "$HERE/models.py" copy --dir "$SRC_MODELS" --dest "$STAGE"
chmod -R u+rwX,go+rX,go-w "$WORK/root"

echo "==> Component package"
mkdir -p "$WORK/scripts" "$WORK/resources"
cp "$HERE/pkg/preinstall" "$HERE/pkg/postinstall" "$WORK/scripts/"
chmod 755 "$WORK/scripts/"*
cp "$HERE/pkg/welcome.html" "$HERE/pkg/conclusion.html" "$WORK/resources/"
pkgbuild --analyze --root "$WORK/root" "$WORK/component.plist" >/dev/null
i=0
while /usr/libexec/PlistBuddy -c "Print :$i" "$WORK/component.plist" >/dev/null 2>&1; do
  # Always install to /Applications, even if another Voix.app exists elsewhere.
  /usr/libexec/PlistBuddy -c "Set :$i:BundleIsRelocatable false" \
    -c "Set :$i:BundleIsVersionChecked false" "$WORK/component.plist"
  i=$((i + 1))
done
pkgbuild --root "$WORK/root" --component-plist "$WORK/component.plist" \
  --scripts "$WORK/scripts" --identifier "$PKG_ID" --version "$VERSION" \
  --install-location / --min-os-version 15.0 --compression latest \
  "$WORK/Voix-component.pkg"

echo "==> Installer"
DIST="$WORK/Voix"
mkdir -p "$DIST/License and source"
sed "s/__VERSION__/$VERSION/" "$HERE/pkg/distribution.xml" > "$WORK/distribution.xml"
productbuild --distribution "$WORK/distribution.xml" --resources "$WORK/resources" \
  --package-path "$WORK" "$DIST/Install Voix.pkg"

echo "==> Docs, license, source"
cp "$HERE/docs/README.txt" "$DIST/README.txt"
cp "$HERE/docs/SOURCES.txt" "$DIST/License and source/SOURCES.txt"
cp "$HERE/LICENSE" "$DIST/License and source/LICENSE-GPLv3.txt"
cp "$HERE/voix.patch" "$HERE/build.sh" "$HERE/models.py" "$DIST/License and source/"
cp "$WORK/voix-source.tar.gz" "$DIST/License and source/voix-source.tar.gz"

echo "==> Privacy check of the payload"
# Compiled-in paths must not reveal the build machine's user (third-party
# prebuilt frameworks keep their own CI paths, which is fine).
if strings -a $(find "$WORK/root/Applications/Voix.app" -type f -perm -u+x) 2>/dev/null \
  | grep -F -e "/Users/$(id -un)/" -e "$(dirname "${TMPDIR:-/nonexistent/T}")/" | grep -q .; then
  echo "build paths of $(id -un) found in the binaries"; exit 1
fi

echo "==> Zip"
ZIP="$OUT/Voix-$VERSION-mac-arm64.zip"
rm -f "$ZIP" "$ZIP.sha256"
(cd "$WORK" && ditto -c -k --norsrc --noextattr --keepParent Voix "$ZIP")
(cd "$OUT" && shasum -a 256 "$(basename "$ZIP")" > "$(basename "$ZIP").sha256")
ls -lh "$ZIP"
cat "$ZIP.sha256"
