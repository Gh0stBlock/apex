# Seamless iPhone Companion Setup: Architecture & Distribution Comparison

This document compares the realistic options for making the Apex iPhone companion app as close to a **1-click experience** as possible for external open-source users, without weakening Apex's core security guarantees (end-to-end encrypted direct Mac link, TLS 1.3 leaf-key pinning, Secure Enclave keys, Face ID command leases, zero relay custody).

## 1. Distribution Paths (Solving "Not on the App Store")

| Path | End-user UX | User cost & requirements | Refresh / updates | Security & privacy | Push notifications | Maintainer effort |
| --- | --- | --- | --- | --- | --- | --- |
| **Public TestFlight link** (`ApexShare`) | **True 1-click** (`testflight.apple.com/join/...`, tap Install) | Free; no Mac dev tools, no cable, no Developer Mode | Automatic via TestFlight (up to 10,000 external users; builds expire after 90 days) | **Identical to Xcode build**: TLS key pinning + Secure Enclave + Face ID; publisher sees zero traffic or data | Off by default (`ApexShare`); optional later via blind E2EE relay | Paid Apple Developer account ($99/yr); initial Beta App Review; upload a new build every <= 90 days |
| **App Store listing** (`ApexShare`) | **True 1-click** (standard App Store install, no TestFlight app) | Free; zero expiry, unlimited users | Automatic App Store updates | **Identical** | Same as TestFlight | Paid Apple Developer account ($99/yr); stricter App Store Review (needs demo mode or clear companion review flow) |
| **Sideloading unsigned `.ipa`** (SideStore / AltStore / Sideloadly) | **2-3 steps** (install SideStore once, tap Apex `.ipa` or source feed) | Free Apple ID; no Xcode needed (SideStore auto-refreshes over Wi-Fi) | Every 7 days (automatic on Wi-Fi with SideStore, or via Mac with AltStore) | **Identical** once `Keychain.swift` handles re-signed `ApexShare` bundle IDs (implemented on this branch) | Off (`ApexShare`; free Apple IDs cannot use APNs) | Zero Apple cost; build unsigned `.ipa` via `./iphone/build-ipa.sh --unsigned` and attach to GitHub Releases + optional `altstore-source.json` |
| **1-command Mac USB installer** (`./iphone/setup-iphone.sh`) | **1 Terminal command** on the Mac with iPhone plugged in | Free Apple ID + Xcode on Mac (no Xcode GUI clicking) | Every 7 days (free Apple ID) or 1 year (paid); re-running keeps pairing | **Identical**; supports both `ApexShare` and full `Apex` (with user's own APNs `.p8`) | Optional (`--scheme Apex` with user's paid Apple team) | Maintained in-repo (`iphone/setup-iphone.sh`), zero hosting cost |

### Deep dive: Public TestFlight Link (Recommended #1 External Distribution)

Why Public TestFlight is the highest-leverage win for open-source users:
- **Zero friction**: Users tap a single URL or scan an App Store/TestFlight QR, install Apple's TestFlight app if needed, and tap **Install**. No Xcode (~10 GB), no USB cable, no Developer Mode reboot, no 7-day re-signing.
- **Zero privacy compromise**: With the `ApexShare` target (`APEX_SHARED_BUILD`), the publisher's Apple Developer account only signs the binary. The app still communicates exclusively with the user's own Mac over the user's own Tailscale network, pinned to the Mac's P-256 key, with Secure Enclave keys and Face ID.
- **What is required to launch it**:
  1. **Apple Developer Program membership ($99/year)** under an individual or organization account.
  2. **Bundle identifier & App Store Connect record**: Create an iOS app record (e.g. `com.<org>.apex.mobile`), archive `ApexShare` with `./iphone/build-ipa.sh --testflight --team <TEAMID> --bundle-id <ID> --upload` (or automate in GitHub Actions on `macos-latest` using an App Store Connect API key `.p8`).
  3. **Beta App Review (first build of each `CFBundleShortVersionString`)**: Usually completes in 24-48 hours. Include clear review notes explaining:
     - Apex is an open-source companion app that connects to the user's own Mac running Apex over Tailscale (`*.ts.net`).
     - The `ts.net` ATS exception (`NSExceptionAllowsInsecureHTTPLoads: true`, `NSExceptionMinimumTLSVersion: TLSv1.3`) exists specifically because iOS ATS otherwise rejects self-signed leaf-pinned TLS 1.3 certificates (`SECURITY.md` section 2); all traffic is HTTPS + TLS 1.3 + strict SPKI pin.
     - `ITSAppUsesNonExemptEncryption` is `false` (already set in `iphone/ios/project.yml`).
  4. **90-day cadence**: TestFlight builds expire 90 days after upload. Incrementing `CURRENT_PROJECT_VERSION` and uploading on each Apex Mac release (or via a scheduled workflow) keeps the link alive permanently.
  5. **Push notifications trade-off**:
     - Apple APNs requires the sender to sign JWTs with an APNs `.p8` key owned by the **same Apple Developer team** that signed the iOS app. You cannot embed the publisher's `.p8` inside the open-source Mac app.
     - **Recommended v1**: Ship `ApexShare` on TestFlight with push notifications disabled (zero servers, zero ongoing cost, zero trust surface).
     - **Optional v2 (blind E2EE push relay)**: Apex already encrypts notification payloads end-to-end with AES-256-GCM on the Mac and decrypts them inside `ApexNotif` (`SECURITY.md` section 11). A tiny stateless Cloudflare Worker holding the publisher's APNs `.p8` could forward already-encrypted envelopes to `https://api.push.apple.com` (production APNs, note `iphone/mac/src/push.ts` currently targets `api.sandbox.push.apple.com` for local dev builds). Even then, the relay never sees plaintext, though it adds operational surface (rate limiting, abuse control, APNs token routing). Keep this strictly opt-in and secondary to shipping `ApexShare` first.

### Deep dive: Sideloading Unsigned `.ipa` (Best Zero-Xcode / Zero-$99 Path)

If you want external users without Xcode to install Apex immediately (even before TestFlight is set up, or as a permanent Apple-review-independent fallback):
- **Build**: `./iphone/build-ipa.sh --unsigned` compiles `ApexShare` for `generic/platform=iOS` with `CODE_SIGNING_ALLOWED=NO` and packages `Payload/ApexShare.app` into `ApexShare-<version>-unsigned.ipa` + `.sha256` (no `__MACOSX` resource forks).
- **Critical Keychain fix included on this branch**:
  - Previously, `iphone/ios/Sources/App/Core/Keychain.swift` unconditionally passed `kSecAttrAccessGroup = ApexKeychainPrefix + ApexKeychainBase`. In an unsigned `.ipa`, `$(AppIdentifierPrefix)` expands to `""`, and sideloaders (SideStore / AltStore / Sideloadly) rewrite `CFBundleIdentifier` (e.g. `com.apex.mobile.<TEAMID>`) without rewriting custom `Info.plist` keys. On launch, every Keychain call failed with `-34018` (`errSecMissingEntitlement`).
  - `Keychain.swift` now detects re-signed `ApexShare` builds (`prefix.isEmpty || bundleId != base`) and omits `kSecAttrAccessGroup` (only for `APEX_SHARED_BUILD`, which has no `ApexNotif` extension), letting iOS store keys in the re-signed app's own private default access group (`<ActualTeamID>.<ActualBundleID>`). Signed `Apex` and Xcode/TestFlight `ApexShare` builds keep the exact explicit access groups as before.
- **SideStore vs AltStore vs Sideloadly**:
  - **SideStore** is the best UX for sideloaders: after initial setup, it refreshes apps on-device over Wi-Fi (no Mac needed) and supports subscribing to a static `altstore-source.json` hosted in GitHub Releases / Pages for 1-tap updates.
  - **Limits**: Free Apple IDs are capped at 3 active sideloaded apps (2 slots left after SideStore itself), require a 7-day refresh, and cannot use APNs push notifications.

### Deep dive: 1-Command Mac USB Installer (`./iphone/setup-iphone.sh`)

For developers and power users who already have Xcode on their Mac:
- Replaces 8 manual Xcode GUI steps (opening project, selecting scheme, editing `APEX_BUNDLE_ID`, picking Team, picking device, pressing Run) with a single command: `./iphone/setup-iphone.sh`.
- Auto-detects Xcode + iOS SDK, connected physical iPhones via `xcrun devicectl list devices --json-output`, and Apple signing Team IDs from both login Keychain certificates and Xcode's `IDEProvisioningTeams` preferences.
- Derives a deterministic, collision-free bundle ID (`com.apex.<lowercase-team-id>.mobile`) passed on the `xcodebuild` command line without dirtying tracked git files. Re-running every 7 days on a free Apple ID reuses the exact same bundle ID and preserves pairing + Keychain state.
- Supports `--check` (dry-run pre-flight) and `--scheme Apex` for paid Apple Developer teams who want self-hosted APNs push notifications.

---

## 2. Networking: Tailscale UX & Alternatives

### A. Making Tailscale Near-1-Click Inside Apex Mac (Implemented on This Branch)

Tailscale remains the **strongest transport filter** because it provides global access (cellular 5G, travel, café Wi-Fi) with zero port forwarding, zero relay custody of plaintext, and cryptographic peer identity (`tailscale whois`) checked before TLS handshakes (`SECURITY.md` section 3).

The main friction was opaque diagnostics: previously, `RemotePanel.tsx` showed a single generic "Waiting for Tailscale" string regardless of whether Tailscale was missing, quit, logged out, or missing MagicDNS.

Implemented in `iphone/mac/src/tailscale.ts`, `src/main/remote.ts`, and `src/renderer/src/components/RemotePanel.tsx`:
- Exact diagnosis of `not-installed`, `stopped`, `needs-login`, `no-magic-dns`, `mismatch`, and `ready` (preserving 100% fail-closed admission).
- Contextual 1-click Mac actions (`Install Tailscale`, `Open Tailscale`, `Enable MagicDNS`, `Check again`) using a strict hardcoded action allowlist in the main process (Mac UI only, never reachable remotely).
- Collapsible first-time iPhone setup guide inside `RemotePanel.tsx` (auto-hidden once a device is paired) with 1-click Tailscale iPhone App Store link and 1-click copy for `./iphone/setup-iphone.sh`.

### B. Evaluation: Local Wi-Fi / LAN Mode (Zero Tailscale on Home/Office Wi-Fi)

**Verdict: Technically viable as an opt-in v2 "Same Wi-Fi (Home Network)" mode, not a replacement for Tailscale.**

| Dimension | Tailscale mode (current) | Optional LAN / Wi-Fi mode (proposed v2) |
| --- | --- | --- |
| **Setup friction** | Install + sign into Tailscale on Mac and iPhone | Zero extra apps or accounts on same Wi-Fi |
| **Works away from home (5G / travel)** | Yes | **No** (same local subnet only) |
| **Transport security** | TLS 1.3 pinned to Mac P-256 SPKI + `K_use`/`K_sens` + Face ID + SAS | **Same cryptographic core** (TLS 1.3 pinned + `K_use`/`K_sens` + Face ID + SAS) |
| **Pre-TLS exposure filter** | `tailscale whois` verifies same user + untagged + paired node ID before TLS | **Weaker**: any host on the Wi-Fi can reach port 47390 and attempt TLS (no pre-TLS identity unless mTLS client certs are added) |
| **iOS ATS & permissions** | `NSExceptionDomains > ts.net` | Requires `NSAllowsLocalNetworking = true` + `NSLocalNetworkUsageDescription` (one-time iOS local network prompt) |
| **Address stability** | Stable MagicDNS `<mac>.tailxxx.ts.net` | DHCP IPs change; needs Bonjour/mDNS (`<mac>.local`), which some office/hotel Wi-Fi blocks |

**Exact changes required if approved for v2** (must update `iphone/SECURITY.md` section 2 & 3 first, since section 3 currently forbids LAN binding):
1. **iOS**: Add `NSAllowsLocalNetworking: true` (under `NSAppTransportSecurity`) and `NSLocalNetworkUsageDescription` to `project.yml`. Allow `.local` hosts in `PairingCode` only when explicitly paired in LAN mode (never arbitrary public domains).
2. **Mac**: Add an opt-in **"Also allow on current Wi-Fi (no Tailscale)"** toggle (off by default, warns not to use on public Wi-Fi). Bind strictly to the active local interface IPv4 (never `0.0.0.0`), issue the TLS cert with SAN `DNS:<hostname>.local`, and tighten pre-auth connection rate limits / TLS handshake caps (or require a client TLS cert issued during pairing for pre-HTTP admission).
3. **Why not ship LAN mode silently in this PR**: `iphone/SECURITY.md` is normative ("Never `0.0.0.0`, `::`, loopback or LAN") and changing that boundary deserves explicit sign-off.

### C. Evaluation: PWA / Safari Web Companion (Zero App Store & Zero Sideloading)

**Verdict: Not recommended for command authority on the Mac.**

A Safari Web App / PWA looks tempting because it skips Apple distribution completely, but it breaks both goals in practice:
1. **Does not remove Tailscale (and adds Let's Encrypt CT exposure)**: Safari refuses self-signed pinned TLS certificates for `fetch`, `EventSource`, and Service Workers (browsers do not expose SPKI pinning like `PinDelegate` in `ApexClient.swift`). Making Safari trust the Mac requires either:
   - Installing and manually trusting a custom Root CA profile on iOS (worse UX than TestFlight and dangerous if misused), or
   - Running `tailscale cert <mac>.ts.net` (which requires Tailscale anyway, needs HTTPS enabled in Tailscale DNS admin, and publishes the Mac's MagicDNS name to public Certificate Transparency logs).
2. **Weaker key custody and lock semantics**:
   - No native `SecureEnclave` non-exportable `K_use` + `K_sens` pair with 15-minute monotonic app lock and immediate app-switcher privacy cover (Safari snapshots visible web tabs in the iOS app switcher, risking leakage of code/secrets).
   - WebAuthn / Passkeys can invoke Face ID on a real HTTPS domain, but add per-action WebAuthn prompts and cannot enforce native foreground/background lease hygiene.
3. **Browser attack surface**: `SECURITY.md` section 3 explicitly rejects `Origin`, `Sec-Fetch-*`, and cookies so no browser context can ever call the Mac bridge. Hosting a web UI on the bridge introduces DOM/XSS risk directly in front of shell-execution authority.
4. **Native UX loss**: Loses iOS 26 on-device Speech dictation, native SwiftUI haptics/gestures, PhotoKit export, and reliable background resync.
5. **The one real upside**: iOS 16.4+ Home Screen PWAs support standard Web Push (VAPID) without an Apple Developer account. Still, that does not justify weakening the security model for an agent controller with shell access.

---

## 3. Recommended Rollout Plan

1. **Now (implemented on this branch, zero external accounts needed)**:
   - Ship `./iphone/setup-iphone.sh` (1-command USB install with auto Team ID + deterministic bundle ID) and `./iphone/build-ipa.sh --unsigned` (sideloadable `ApexShare` `.ipa` with the `Keychain.swift` re-signing fix).
   - Ship guided 1-click Tailscale diagnostics & actions in `RemotePanel.tsx` (`tailscale.ts` + `src/main/remote.ts`).
   - Attach `ApexShare-<version>-unsigned.ipa` + `.sha256` to each GitHub Release so non-Xcode users can sideload immediately with SideStore (7-day Wi-Fi auto-refresh).
2. **Next (highest impact for external users: true 1-click install)**:
   - Publish `ApexShare` via a **Public TestFlight link** using a paid Apple Developer account ($99/yr) and `./iphone/build-ipa.sh --testflight --upload`, then put that link (and QR code) directly inside `RemotePanel.tsx` and `docs/IPHONE.md`.
   - Graduate to the **App Store** once the companion flow is battle-tested to eliminate the 90-day TestFlight build expiry.
3. **Optional later (after security sign-off)**:
   - Add an opt-in **Home Wi-Fi (LAN `.local`)** mode for users who only want home/office access without installing Tailscale.
   - Add an optional blind E2EE APNs push relay if TestFlight/App Store users want push notifications without running their own Apple Developer team.
