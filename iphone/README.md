# Apex Mobile (iPhone Companion)

Native SwiftUI iOS app (`iphone/ios/`) and Mac-side remote bridge (`iphone/mac/`) for viewing, organizing, approving, and continuing your Apex conversations from an iPhone over your private Tailscale network.

## Architecture and security model

- **Tailscale-only direct link**: Your iPhone connects directly to your Mac over Tailscale (`*.ts.net`). No relay server is required.
- **QR pairing with key pinning and SAS confirmation**: Pairing embeds the Mac's TLS key pin and one-time secret in a QR code and verifies a 6-digit code shown on both screens before the Mac authorizes the device.
- **Hardware-backed keys and Face ID leases**: Device keys stay in the iPhone Secure Enclave; prompts, configuration changes, and sensitive tool approvals require Face ID leases or fresh sensitive signatures.
- **Allowlisted projections**: `iphone/mac/src/project.ts` projects only allowlisted conversation and account metadata to the phone, redacting emails, local user paths, and tokens from system notices.
- **Optional encrypted push notifications**: When an APNs `.p8` key, `APEX_APPLE_TEAM_ID` and `APEX_IOS_BUNDLE_ID` are configured on the Mac, alerts are encrypted end-to-end (AES-256-GCM) and decrypted on-device by `ApexNotif`.

## Layout

- `iphone/setup-iphone.sh` : Guided 1-command Mac-to-iPhone USB installer (auto-detects Xcode, iPhone, Team ID, Tailscale; builds & installs without modifying tracked files).
- `iphone/build-ipa.sh` : Builds unsigned `ApexShare` `.ipa` + `.sha256` for SideStore/AltStore/Sideloadly, or archives/exports for TestFlight / App Store Connect.
- `iphone/mac/src/` : Tailscale monitor & setup diagnostics, TLS frontend, pairing state machine, allowlist projections, approval enforcement, optional Whisper STT, and APNs sender.
- `iphone/mac/test/` : Vitest security, pairing, protocol, projection, media, and TLS server tests.
- `iphone/ios/Sources/App/` : SwiftUI iOS application.
- `iphone/ios/Sources/Notif/` : Notification Service Extension for decrypting push previews.
- `iphone/ios/Tests/` : Shared-vector Swift logic tests (`Checks.swift` + `run.sh`) and isolated simulator UI tests (`LayoutProbe.swift`, `DrawerUITests.swift`).
- `iphone/ios/project.yml` : XcodeGen specification generating `Apex.xcodeproj`.

## Targets

| Target | Purpose |
| --- | --- |
| `Apex` | Full iOS app with optional APNs notification extension (`ApexNotif`). |
| `ApexShare` | Shared build (`APEX_SHARED_BUILD`): no push extension, neutral defaults, pairs with any Mac over Tailscale (or a pinned suffix via `APEX_TAILNET_SUFFIX`), compatible with both Xcode/TestFlight signing and re-signed unsigned `.ipa` sideloading. |
| `ApexTest` | Development-only build with software keys (`APEX_TEST_KEYS`) for simulator / local dev server testing. |
| `ApexLayoutProbe` | Isolated simulator-only UI harness used by `ApexDrawerUITests`. |

## Quick install & packaging

End-user guide: [docs/IPHONE.md](../docs/IPHONE.md). Distribution & networking design comparison: [docs/IPHONE-SETUP-DESIGN.md](../docs/IPHONE-SETUP-DESIGN.md).

```bash
# 1-command USB install onto a connected iPhone (auto-detects Team ID and device)
./iphone/setup-iphone.sh --check          # dry-run pre-flight check
./iphone/setup-iphone.sh                  # build, install and launch ApexShare

# Build an unsigned .ipa (+ .sha256) for SideStore / AltStore / Sideloadly
./iphone/build-ipa.sh --unsigned

# Archive and export a signed .ipa for TestFlight / App Store Connect
./iphone/build-ipa.sh --testflight --team ABCDE12345 --bundle-id com.yourorg.apex
```

Manual Xcode workflow (if you prefer the IDE):

1. Open `iphone/ios/Apex.xcodeproj` in Xcode. After editing `project.yml`, regenerate it first with `cd iphone/ios && xcodegen generate`.
2. Set `APEX_BUNDLE_ID` (project build setting, or `project.yml`) to an identifier you own, e.g. `com.yourname.apex`. Every target, the notification extension and the Keychain groups derive from it.
3. Select your team in **Signing & Capabilities** (automatic signing), or set `DEVELOPMENT_TEAM` in `project.yml`.
4. Build the `ApexShare` scheme to pair with any Mac on your tailnet without push notifications, or the `Apex` scheme for push (paid Apple Developer team, APNs key). Optional: set `APEX_TAILNET_SUFFIX` to `.yourtailnet.ts.net` to accept pairing QR codes only from your own tailnet; key pinning and the 6-digit confirmation always apply.
5. Run on an iPhone (iOS 26+) signed into the same Tailscale network as the Mac, then in Apex on the Mac open **Settings > Optional modules > iPhone Companion**, enable it, click **Connect an iPhone** and scan the QR code.

## Running tests

From the repository root:

```bash
# Typecheck and test the Mac-side remote bridge
npm run typecheck:iphone
npm run test:iphone

# Compile and run the native iOS Swift logic checks on macOS (no simulator needed)
npm run test:ios
```
