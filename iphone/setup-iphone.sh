#!/bin/bash
# Guided 1-command Mac-to-iPhone USB installer for Apex.
# Auto-detects Xcode, your plugged-in iPhone, and your Apple signing Team ID,
# generates a collision-free bundle ID (stable across 7-day refreshes), builds
# and installs Apex onto the iPhone without modifying tracked git files, and
# checks Tailscale readiness on this Mac.
#
# Usage:
#   ./iphone/setup-iphone.sh                    # interactive install (ApexShare)
#   ./iphone/setup-iphone.sh --check            # pre-flight check only (no build)
#   ./iphone/setup-iphone.sh --scheme Apex      # full app with push extension (paid team)
#   ./iphone/setup-iphone.sh --team ABCDE12345  # override Apple Team ID
#   ./iphone/setup-iphone.sh --bundle-id com.you.apex
#   ./iphone/setup-iphone.sh --tailnet .tail1a2b3c.ts.net
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PROJECT="$REPO_ROOT/iphone/ios/Apex.xcodeproj"
DERIVED_DATA="$REPO_ROOT/iphone/ios/build/usb-install"
TAILSCALE_BIN="/Applications/Tailscale.app/Contents/MacOS/Tailscale"

SCHEME="ApexShare"
TEAM_ID="${APEX_APPLE_TEAM_ID:-}"
BUNDLE_ID="${APEX_IOS_BUNDLE_ID:-}"
TAILNET_SUFFIX=""
DEVICE_FILTER=""
CHECK_ONLY=0
NO_LAUNCH=0
SKIP_TAILSCALE=0

usage() {
  cat <<'EOF'
Usage: ./iphone/setup-iphone.sh [options]

Options:
  --check, --dry-run       Run pre-flight checks only (Xcode, iPhone, Team ID, Tailscale)
  --scheme <name>          Xcode scheme: ApexShare (default, free Apple ID ok) or Apex (push, paid team)
  --team <TEAMID>          10-character Apple Developer Team ID (auto-detected if omitted)
  --bundle-id <id>         Bundle identifier (default: com.apex.<team>.mobile)
  --tailnet <.xxx.ts.net>  Optional MagicDNS suffix pin (must start with "." and end with ".ts.net")
  --device <udid|name>     Select a specific iPhone when more than one is connected
  --no-launch              Install on the iPhone without launching automatically
  --skip-tailscale         Skip checking Tailscale status on this Mac
  -h, --help               Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --check|--dry-run) CHECK_ONLY=1; shift ;;
    --scheme) SCHEME="${2:-}"; shift 2 ;;
    --team) TEAM_ID="${2:-}"; shift 2 ;;
    --bundle-id) BUNDLE_ID="${2:-}"; shift 2 ;;
    --tailnet) TAILNET_SUFFIX="${2:-}"; shift 2 ;;
    --device) DEVICE_FILTER="${2:-}"; shift 2 ;;
    --no-launch) NO_LAUNCH=1; shift ;;
    --skip-tailscale) SKIP_TAILSCALE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

info() { printf '==> %s\n' "$*"; }
ok()   { printf '  [ok] %s\n' "$*"; }
warn() { printf '  [!]  %s\n' "$*"; }
fail() { printf '  [x]  %s\n' "$*" >&2; exit 1; }

if [ "$SCHEME" != "ApexShare" ] && [ "$SCHEME" != "Apex" ]; then
  fail "Unsupported scheme '$SCHEME'. Use ApexShare (recommended) or Apex."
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

[ "$(uname -s)" = "Darwin" ] || fail "This installer must run on macOS."
[ -d "$PROJECT" ] || fail "Xcode project not found at $PROJECT."

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/apex-ios-setup.XXXXXX")"
trap 'rm -rf "${TMP_DIR:?}"' EXIT

# ---------------------------------------------------------------------------
# 1. Pre-flight: Xcode and iOS SDK
# ---------------------------------------------------------------------------
info "1/5 Checking Xcode and iOS SDK"
DEV_DIR="$(xcode-select -p 2>/dev/null || true)"
if [ -z "$DEV_DIR" ] || ! command -v xcodebuild >/dev/null 2>&1; then
  fail "Xcode is not installed. Install Xcode from the Mac App Store (macappstore://apps.apple.com/app/id497799835), open it once to accept the license, then re-run this script."
fi
case "$DEV_DIR" in
  */CommandLineTools*)
    if [ -d "/Applications/Xcode.app/Contents/Developer" ]; then
      fail "xcode-select points to CommandLineTools ($DEV_DIR), not Xcode.app. Run: sudo xcode-select --switch /Applications/Xcode.app/Contents/Developer"
    fi
    fail "Full Xcode is required (only CommandLineTools found at $DEV_DIR). Install Xcode from the Mac App Store."
    ;;
esac

XCODE_VER_ALL="$(xcodebuild -version 2>/dev/null || true)"
XCODE_VER="$(printf '%s\n' "$XCODE_VER_ALL" | sed -n '1p')"
[ -n "$XCODE_VER" ] || fail "xcodebuild failed. Open Xcode once to complete first-run setup and accept the license."
ok "$XCODE_VER ($DEV_DIR)"

SDKS_OUT="$(xcodebuild -showsdks 2>/dev/null || true)"
case "$SDKS_OUT" in
  *iphoneos*) ok "iOS SDK installed" ;;
  *) fail "The iOS platform SDK is not installed in Xcode. Open Xcode > Settings > Components and download the iOS SDK." ;;
esac

command -v python3 >/dev/null 2>&1 || fail "python3 is required (normally provided by Xcode)."

# ---------------------------------------------------------------------------
# 2. Auto-detect connected iPhone via CoreDevice (devicectl)
# ---------------------------------------------------------------------------
info "2/5 Detecting connected iPhone"
DEVICES_JSON="$TMP_DIR/devices.json"
if ! xcrun devicectl list devices --json-output "$DEVICES_JSON" >/dev/null 2>&1; then
  fail "xcrun devicectl failed. Make sure Xcode 15+ is selected and try again."
fi

IPHONES_TSV="$TMP_DIR/iphones.tsv"
python3 - "$DEVICES_JSON" "$DEVICE_FILTER" > "$IPHONES_TSV" <<'PY'
import json, sys

path, filt = sys.argv[1], sys.argv[2].strip().lower()
with open(path, 'r', encoding='utf-8') as f:
    data = json.load(f)

devices = data.get('result', {}).get('devices', [])
rows = []
for d in devices:
    props = d.get('properties') or {}
    hw = props.get('hardware') or d.get('hardwareProperties') or {}
    sw = props.get('software') or {}
    dp = d.get('deviceProperties') or {}
    st = props.get('state') or {}
    conn = props.get('connection') or d.get('connectionProperties') or {}

    def as_str(val, default=''):
        if isinstance(val, dict):
            return str(val.get('stringValue') or val.get('name') or val.get('identifier') or default)
        return str(val) if val is not None else default

    platform = as_str(hw.get('platform'))
    dev_type = as_str(hw.get('deviceType'))
    reality = as_str(hw.get('reality'))
    if platform != 'iOS' or dev_type != 'iPhone' or reality != 'physical':
        continue

    def clean_tsv(s):
        return ' '.join(str(s).replace('\t', ' ').replace('\r', ' ').replace('\n', ' ').split())

    core_id = clean_tsv(as_str(d.get('identifier')))
    udid = clean_tsv(as_str(hw.get('udid'), core_id))
    name = clean_tsv(as_str(st.get('name') or dp.get('name'), 'iPhone'))
    model = clean_tsv(as_str(hw.get('marketingName') or hw.get('productType'), 'iPhone'))
    raw_ver = sw.get('osVersionNumber') or dp.get('osVersionNumber')
    if isinstance(raw_ver, dict):
        ios_ver = str(raw_ver.get('stringValue') or '.'.join(str(c) for c in (raw_ver.get('components') or [])[:3]) or '?')
    else:
        ios_ver = as_str(raw_ver, '?')
    transport = as_str(conn.get('transportType'), 'unknown')
    pairing = as_str(conn.get('pairingState'), 'unknown')
    tunnel = as_str(conn.get('tunnelState') or conn.get('state'), 'unknown')
    dev_mode = as_str(dp.get('developerModeStatus') or st.get('preparednessState'), 'unknown')

    if filt and filt not in udid.lower() and filt not in core_id.lower() and filt not in name.lower():
        continue

    # Prefer wired & connected devices first.
    score = 0
    if transport == 'wired':
        score += 10
    if tunnel in ('connected', 'available'):
        score += 5
    if pairing == 'paired':
        score += 3
    rows.append((score, core_id, udid, name, model, ios_ver, transport, pairing, tunnel, dev_mode))

rows.sort(key=lambda r: r[0], reverse=True)
for r in rows:
    print('\t'.join(str(x) for x in r[1:]))
PY

DEVICE_COUNT="$(wc -l < "$IPHONES_TSV" | tr -d ' ')"
SELECTED_LINE=""

if [ "$DEVICE_COUNT" -eq 0 ]; then
  warn "No physical iPhone detected."
  echo "      Connect your iPhone with a USB cable, unlock it, and tap 'Trust' if prompted."
  echo "      First time? Turn on Developer Mode on the iPhone:"
  echo "        Settings > Privacy & Security > Developer Mode (then restart the iPhone)."
  if [ "$CHECK_ONLY" -eq 1 ]; then
    DEVICE_CORE_ID=""
    DEVICE_UDID=""
    DEVICE_NAME=""
  else
    exit 1
  fi
elif [ "$DEVICE_COUNT" -eq 1 ]; then
  SELECTED_LINE="$(head -n 1 "$IPHONES_TSV")"
else
  echo "  Found $DEVICE_COUNT iPhones:"
  idx=1
  while IFS=$'\t' read -r cid udid name model ios_ver transport pairing tunnel dev_mode; do
    printf '    %d) %s (%s, iOS %s, %s, %s)\n' "$idx" "$name" "$model" "$ios_ver" "$transport" "$tunnel"
    idx=$((idx + 1))
  done < "$IPHONES_TSV"
  if [ "$CHECK_ONLY" -eq 1 ] || [ ! -t 0 ]; then
    SELECTED_LINE="$(head -n 1 "$IPHONES_TSV")"
    warn "Multiple iPhones found; pre-selecting #1 (pass --device <udid|name> to choose another)."
  else
    printf '  Select iPhone [1-%d] (default 1): ' "$DEVICE_COUNT"
    read -r choice
    choice="${choice:-1}"
    case "$choice" in
      *[!0-9]*|'') fail "Invalid selection." ;;
    esac
    [ "$choice" -ge 1 ] && [ "$choice" -le "$DEVICE_COUNT" ] || fail "Selection out of range."
    SELECTED_LINE="$(sed -n "${choice}p" "$IPHONES_TSV")"
  fi
fi

if [ -n "$SELECTED_LINE" ]; then
  IFS=$'\t' read -r DEVICE_CORE_ID DEVICE_UDID DEVICE_NAME DEVICE_MODEL DEVICE_IOS DEVICE_TRANSPORT DEVICE_PAIRING DEVICE_TUNNEL DEVICE_DEVMODE <<< "$SELECTED_LINE"
  if ! printf '%s' "$DEVICE_CORE_ID" | grep -Eq '^[A-Za-z0-9-]+$' || ! printf '%s' "$DEVICE_UDID" | grep -Eq '^[A-Za-z0-9-]+$'; then
    fail "Unexpected device identifier format returned by devicectl."
  fi
  ok "$DEVICE_NAME ($DEVICE_MODEL, iOS $DEVICE_IOS, $DEVICE_TRANSPORT, $DEVICE_PAIRING)"
  IOS_MAJOR="${DEVICE_IOS%%.*}"
  if [ -n "$IOS_MAJOR" ] && [ "$IOS_MAJOR" -eq "$IOS_MAJOR" ] 2>/dev/null && [ "$IOS_MAJOR" -lt 26 ]; then
    warn "iOS $DEVICE_IOS detected; Apex currently targets iOS 26.0+. Build/install may fail on older iOS."
  fi
  if [ "$DEVICE_PAIRING" != "paired" ]; then
    warn "iPhone is not paired with this Mac yet. Unlock the iPhone and tap 'Trust This Computer'."
  fi
  if [ "$DEVICE_DEVMODE" = "disabled" ]; then
    warn "Developer Mode is OFF on $DEVICE_NAME. Turn it on in Settings > Privacy & Security > Developer Mode."
  fi
fi

# ---------------------------------------------------------------------------
# 3. Auto-detect Apple signing Team ID & deterministic Bundle ID
# ---------------------------------------------------------------------------
info "3/5 Detecting Apple signing Team ID"
TEAMS_TSV="$TMP_DIR/teams.tsv"
: > "$TEAMS_TSV"

if [ -n "$TEAM_ID" ]; then
  if ! printf '%s' "$TEAM_ID" | grep -Eq '^[A-Z0-9]{10}$'; then
    fail "Invalid Team ID '$TEAM_ID'. Expected 10 uppercase letters/digits (e.g. ABCDE12345)."
  fi
  printf '%s\t%s\n' "$TEAM_ID" "explicit" >> "$TEAMS_TSV"
else
  # Method A: Apple Development certificates in the login keychain
  CERT_PEM="$TMP_DIR/certs.pem"
  security find-certificate -a -c "Apple Development" -p > "$CERT_PEM" 2>/dev/null || true
  python3 - "$CERT_PEM" "$HOME/Library/Preferences/com.apple.dt.Xcode.plist" > "$TEAMS_TSV" <<'PY'
import json, os, re, subprocess, sys

cert_pem, xcode_plist = sys.argv[1], sys.argv[2]
teams = {}

# 1) Parse Apple Development certs via openssl x509
if os.path.exists(cert_pem) and os.path.getsize(cert_pem) > 0:
    with open(cert_pem, 'r', encoding='utf-8', errors='ignore') as f:
        raw = f.read()
    blocks = re.findall(r'-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----', raw, re.S)
    for b in blocks:
        try:
            out = subprocess.check_output(
                ['/usr/bin/openssl', 'x509', '-noout', '-subject', '-nameopt', 'RFC2253'],
                input=b.encode('utf-8'), stderr=subprocess.DEVNULL, timeout=5
            ).decode('utf-8', errors='ignore')
        except Exception:
            continue
        m_ou = re.search(r'(?:^|,)OU=([A-Z0-9]{10})(?:,|$)', out.strip())
        m_cn = re.search(r'(?:^|,)CN=([^,]+)', out.strip())
        if m_ou:
            tid = m_ou.group(1)
            label = m_cn.group(1) if m_cn else 'Apple Development'
            teams.setdefault(tid, label)

# 2) Parse Xcode provisioning teams (also discovers Personal Teams before first cert)
if os.path.exists(xcode_plist):
    try:
        raw_json = subprocess.check_output(
            ['/usr/bin/plutil', '-convert', 'json', '-o', '-', xcode_plist],
            stderr=subprocess.DEVNULL, timeout=5
        )
        prefs = json.loads(raw_json)
        prov = prefs.get('IDEProvisioningTeams') or {}
        if isinstance(prov, dict):
            for _acct, entries in prov.items():
                if not isinstance(entries, list):
                    continue
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    tid = str(entry.get('teamID') or '').strip()
                    if not re.fullmatch(r'[A-Z0-9]{10}', tid):
                        continue
                    tname = str(entry.get('teamName') or 'Xcode Team').strip()
                    free = entry.get('isFreeProvisioningTeam')
                    suffix = ' (Personal Team)' if free else ''
                    teams.setdefault(tid, f'{tname}{suffix}')
    except Exception:
        pass

for tid, label in teams.items():
    clean_label = ' '.join(str(label).replace('\t', ' ').replace('\r', ' ').replace('\n', ' ').split())
    print(f'{tid}\t{clean_label}')
PY
fi

TEAM_COUNT="$(wc -l < "$TEAMS_TSV" | tr -d ' ')"
if [ "$TEAM_COUNT" -eq 0 ]; then
  warn "No Apple signing Team ID found in Keychain or Xcode preferences."
  echo "      Sign in once with your Apple ID (free works for ApexShare):"
  echo "        1. Open Xcode > Settings > Accounts"
  echo "        2. Click '+' > Apple ID and sign in"
  echo "        3. Re-run ./iphone/setup-iphone.sh (or pass --team <10-char-ID>)"
  if [ "$CHECK_ONLY" -eq 1 ]; then
    TEAM_ID=""
  elif [ -t 0 ]; then
    printf '  Open Xcode now so you can add your Apple ID? [y/N]: '
    read -r open_xcode
    case "$open_xcode" in
      y|Y|yes|YES) open -a Xcode ;;
    esac
    exit 1
  else
    exit 1
  fi
elif [ "$TEAM_COUNT" -eq 1 ]; then
  IFS=$'\t' read -r TEAM_ID TEAM_LABEL < "$TEAMS_TSV"
  ok "Team ID: $TEAM_ID ($TEAM_LABEL)"
else
  echo "  Found $TEAM_COUNT Apple signing teams:"
  idx=1
  while IFS=$'\t' read -r tid label; do
    printf '    %d) %s (%s)\n' "$idx" "$tid" "$label"
    idx=$((idx + 1))
  done < "$TEAMS_TSV"
  if [ "$CHECK_ONLY" -eq 1 ] || [ ! -t 0 ]; then
    IFS=$'\t' read -r TEAM_ID TEAM_LABEL < <(head -n 1 "$TEAMS_TSV")
    warn "Multiple teams found; pre-selecting $TEAM_ID (pass --team <ID> to choose another)."
  else
    printf '  Select Team [1-%d] (default 1): ' "$TEAM_COUNT"
    read -r choice
    choice="${choice:-1}"
    case "$choice" in
      *[!0-9]*|'') fail "Invalid selection." ;;
    esac
    [ "$choice" -ge 1 ] && [ "$choice" -le "$TEAM_COUNT" ] || fail "Selection out of range."
    IFS=$'\t' read -r TEAM_ID TEAM_LABEL < <(sed -n "${choice}p" "$TEAMS_TSV")
    ok "Team ID: $TEAM_ID ($TEAM_LABEL)"
  fi
fi

if [ -z "$BUNDLE_ID" ]; then
  if [ -n "$TEAM_ID" ]; then
    TEAM_LOWER="$(printf '%s' "$TEAM_ID" | tr '[:upper:]' '[:lower:]')"
    BUNDLE_ID="com.apex.${TEAM_LOWER}.mobile"
  else
    BUNDLE_ID="com.apex.<yourteam>.mobile"
  fi
fi
ok "Bundle ID: $BUNDLE_ID (scheme: $SCHEME)"

# ---------------------------------------------------------------------------
# 4. Check Tailscale on this Mac
# ---------------------------------------------------------------------------
TS_HOST=""
if [ "$SKIP_TAILSCALE" -eq 0 ]; then
  info "4/5 Checking Tailscale on this Mac"
  if [ ! -x "$TAILSCALE_BIN" ]; then
    warn "Tailscale is not installed in /Applications."
    echo "      Install it from https://tailscale.com/download/mac (free account), sign in on Mac and iPhone."
  else
    TS_OUT="$(SHLVL=1 "$TAILSCALE_BIN" status --json --peers=false 2>/dev/null || true)"
    TS_SUMMARY="$(python3 - "$TS_OUT" <<'PY'
import json, sys
raw = sys.argv[1]
if not raw.strip():
    print('stopped\t')
    sys.exit(0)
try:
    d = json.loads(raw)
except Exception:
    print('stopped\t')
    sys.exit(0)
state = str(d.get('BackendState') or '')
if state in ('NeedsLogin', 'NoState', 'NeedsMachineAuth'):
    print('needs-login\t')
elif state != 'Running':
    print('stopped\t')
else:
    s = d.get('Self') or {}
    dns = str(s.get('DNSName') or '').rstrip('.')
    ips = [a for a in (s.get('TailscaleIPs') or []) if a.count('.') == 3]
    if ips and not dns:
        print('no-magic-dns\t')
    elif ips and dns:
        print(f'ready\t{dns}')
    else:
        print('stopped\t')
PY
)"
    IFS=$'\t' read -r TS_STATE TS_HOST <<< "$TS_SUMMARY"
    case "$TS_STATE" in
      ready) ok "Tailscale connected: $TS_HOST" ;;
      needs-login) warn "Tailscale is installed but signed out. Open Tailscale in the menu bar and sign in." ;;
      no-magic-dns) warn "Tailscale is running, but MagicDNS is off. Enable it at https://login.tailscale.com/admin/dns" ;;
      *) warn "Tailscale is installed but not running. Open /Applications/Tailscale.app and connect." ;;
    esac
  fi
else
  info "4/5 Tailscale check skipped (--skip-tailscale)"
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  info "5/5 Pre-flight check complete (--check)"
  if [ -n "$DEVICE_UDID" ] && [ -n "$TEAM_ID" ]; then
    echo "  Ready to build & install. Run without --check:"
    echo "    ./iphone/setup-iphone.sh --scheme $SCHEME --team $TEAM_ID --bundle-id $BUNDLE_ID"
  else
    echo "  Resolve the warning(s) above, then re-run ./iphone/setup-iphone.sh"
  fi
  exit 0
fi

# ---------------------------------------------------------------------------
# 5. Build, install, and launch on the iPhone
# ---------------------------------------------------------------------------
info "5/5 Building $SCHEME and installing onto $DEVICE_NAME"
BUILD_LOG="$TMP_DIR/xcodebuild.log"
mkdir -p "$DERIVED_DATA"

XCODE_ARGS=(
  -project "$PROJECT"
  -scheme "$SCHEME"
  -configuration Release
  -destination "id=$DEVICE_UDID"
  -derivedDataPath "$DERIVED_DATA"
  -allowProvisioningUpdates
  "DEVELOPMENT_TEAM=$TEAM_ID"
  "APEX_BUNDLE_ID=$BUNDLE_ID"
)
if [ -n "$TAILNET_SUFFIX" ]; then
  XCODE_ARGS+=("APEX_TAILNET_SUFFIX=$TAILNET_SUFFIX")
fi

echo "  Building (this may take 30-90s the first time, fast on refreshes)..."
if ! xcodebuild "${XCODE_ARGS[@]}" build > "$BUILD_LOG" 2>&1; then
  echo "  xcodebuild failed. Last 40 lines of log:" >&2
  tail -n 40 "$BUILD_LOG" >&2
  echo >&2
  echo "  Common fixes:" >&2
  echo "   - Open Xcode once, sign into Settings > Accounts, and accept any updated Apple Developer agreement." >&2
  echo "   - If your bundle ID is already taken, pass --bundle-id com.<yourname>.apex" >&2
  echo "   - With a free Apple ID, Apple limits you to 3 sideloaded apps and requires --scheme ApexShare." >&2
  exit 1
fi

PRODUCT_NAME="ApexShare"
[ "$SCHEME" = "Apex" ] && PRODUCT_NAME="Apex"
APP_PATH="$DERIVED_DATA/Build/Products/Release-iphoneos/${PRODUCT_NAME}.app"
[ -d "$APP_PATH" ] || fail "Built app not found at $APP_PATH."
ok "Built $APP_PATH"

echo "  Installing onto $DEVICE_NAME..."
if ! xcrun devicectl device install app --device "$DEVICE_CORE_ID" "$APP_PATH"; then
  fail "Install failed. Make sure the iPhone is unlocked, trusted, and Developer Mode is enabled."
fi
ok "Installed $BUNDLE_ID on $DEVICE_NAME"

if [ "$NO_LAUNCH" -eq 0 ]; then
  echo "  Launching Apex on $DEVICE_NAME..."
  if xcrun devicectl device process launch --device "$DEVICE_CORE_ID" -- "$BUNDLE_ID" >/dev/null 2>&1; then
    ok "Apex is open on $DEVICE_NAME"
  else
    warn "Installed, but iOS blocked auto-launch (normal on first install with a free Apple ID)."
    echo "      On your iPhone: Settings > General > VPN & Device Management > tap your Apple ID > Trust."
    echo "      Then open the Apex app on your iPhone."
  fi
fi

echo
echo "Done! Next steps to pair:"
echo "  1. Make sure Tailscale is connected on both this Mac and your iPhone (same account)."
echo "  2. In Apex on your Mac: Settings > Optional modules > iPhone Companion > Connect an iPhone."
echo "  3. In Apex on your iPhone: tap 'Scan the QR code', confirm Face ID, and verify the 6-digit code."
echo
echo "Tip: With a free Apple ID, re-run this exact command every 7 days to refresh without losing pairing."
