<div align="center">

<img src="build/icon.iconset/icon_128x128@2x.png" width="88" height="88" alt="Apex icon" />

# Apex

**Claude Code, OpenAI Codex, Google Antigravity and xAI Grok in one native Mac &amp; iPhone app.**<br/>
One workspace, multi-account failover, built-in agent browser, and private iPhone companion.

<p>
  <a href="https://github.com/Gh0stBlock/apex/releases/latest"><img src="https://img.shields.io/github/v/release/Gh0stBlock/apex?label=macOS&color=D97736" alt="Latest macOS release" /></a>
  <a href="https://github.com/Gh0stBlock/apex/releases/latest"><img src="https://img.shields.io/badge/Apple_Silicon-Signed_%26_Notarized-2EA043" alt="Apple Silicon Signed and Notarized" /></a>
  <a href="https://testflight.apple.com/join/bC5wg7WY"><img src="https://img.shields.io/badge/iPhone-TestFlight-2563EB" alt="iPhone TestFlight" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-FSL--1.1--ALv2-555555" alt="License FSL-1.1-ALv2" /></a>
</p>

<p>
  <a href="#download">Download</a> &middot;
  <a href="#features">Features</a> &middot;
  <a href="#quick-start">Quick Start</a> &middot;
  <a href="#voix-voice-dictation">Voix</a> &middot;
  <a href="#documentation">Docs</a> &middot;
  <a href="#disclaimer--license">Disclaimer</a>
</p>

</div>

---

## Download

<table>
  <tr>
    <td width="460" align="center" valign="top">
      <h3>Apex for Mac</h3>
      <p>
        <a href="https://github.com/Gh0stBlock/apex/releases/latest">
          <img src="docs/assets/btn-download-mac.svg" width="232" height="44" alt="Download Apex for Mac" />
        </a>
      </p>
      <p><sub>Apple Silicon (M1+) &middot; macOS 13+ &middot; Signed &amp; Notarized</sub></p>
      <div align="left">
        <ol>
          <li>Download <code>Apex-*-mac-arm64.zip</code> from <a href="https://github.com/Gh0stBlock/apex/releases/latest">Latest Release</a>.</li>
          <li>Unzip and drag <strong>Apex</strong> into <strong>Applications</strong>.</li>
          <li>Open it and sign in to Claude, ChatGPT, Google, or Grok.</li>
        </ol>
      </div>
      <p><sub>Terminal install (from a clone): <code>./scripts/install-apex.sh</code></sub></p>
    </td>
    <td width="440" align="center" valign="top">
      <h3>Apex for iPhone</h3>
      <p>
        <a href="https://testflight.apple.com/join/bC5wg7WY">
          <img src="docs/assets/testflight-qr.png" width="148" height="148" alt="Scan QR code to install Apex on iPhone via TestFlight" />
        </a>
      </p>
      <p><sub><strong>Scan with your iPhone camera</strong></sub></p>
      <p>
        <a href="https://testflight.apple.com/join/bC5wg7WY">
          <img src="docs/assets/btn-testflight.svg" width="212" height="40" alt="Install via TestFlight" />
        </a>
      </p>
      <p><sub>iOS 26+ &middot; Free via TestFlight &middot; No Xcode needed</sub></p>
    </td>
  </tr>
</table>

**What you need:** an Apple Silicon Mac (macOS 13+) and at least one paid subscription: **Claude** Pro/Max, **ChatGPT** Plus/Pro/Business/Enterprise (Codex), or **Google AI** Pro/Ultra (Antigravity). The optional iPhone companion also uses a free **Tailscale** account.

> [!IMPORTANT]
> **Independent, unofficial software. Use at your own risk.** Apex is not affiliated with, endorsed by, or officially connected to Anthropic, OpenAI, Google, Apple, Tailscale, GitHub, or any other provider. Everything in this repository is provided **"AS IS"** without warranty and with zero liability. AI agents can edit or delete files, run shell commands, and incur third-party charges; you are solely responsible for permissions, backups, billing, and compliance with each provider's Terms of Service. Read [DISCLAIMER.md](DISCLAIMER.md) before use.

---

## Features

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      <strong>3 AI engines, 1 native window</strong><br/>
      Run <strong>Claude Code</strong>, <strong>OpenAI Codex (ChatGPT)</strong>, and <strong>Google Antigravity (Gemini)</strong> side by side using your own subscriptions. Switch account, model, or reasoning effort mid-thread with automatic context handoff.
    </td>
    <td width="50%" valign="top">
      <strong>Multi-account &amp; automatic failover</strong><br/>
      Connect multiple accounts per provider with live usage gauges and reset timers. Automatically continue on another account or provider when one hits its rate limit (opt-in).
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Private iPhone companion</strong><br/>
      Follow running agents, reply, approve commands, switch models, and dictate from anywhere. Direct encrypted link to your own Mac over Tailscale with TLS 1.3 key pinning, Secure Enclave keys, and Face ID.
    </td>
    <td width="50%" valign="top">
      <strong>Built-in agent browser</strong><br/>
      Integrated desktop browser controlled by your agents (real clicks, typing, screenshots, DOM reads, console and network logs) without stealing focus from your main browser.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Granular permissions &amp; crash recovery</strong><br/>
      Per-thread permission modes (<strong>Manual</strong>, <strong>Accept edits</strong>, <strong>Plan</strong>, <strong>Auto</strong>, <strong>No approvals</strong>), unified <strong>Activity</strong> view, <strong>Interrupted</strong> recovery after restarts, and <strong>Relaunch at startup</strong> for standing tasks.
    </td>
    <td width="50%" valign="top">
      <strong>Local-first &amp; zero lock-in</strong><br/>
      Runs entirely on your Mac with official provider logins and engines. Prompts, code, and credentials never pass through an Apex server. Zero-ID optional update check, one-click off. See <a href="PRIVACY.md">PRIVACY.md</a>.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Optional modules, all off by default</strong><br/>
      Toggle <strong>Agent Chat</strong>, <strong>iPhone Companion</strong>, <strong>Delivery</strong>, <strong>EVM Test Wallet</strong>, <strong>Load Manager</strong>, and <strong>Jarvis</strong> voice in one click under <strong>Settings &gt; Modules</strong>. Zero UI, tools, or background timers while off.
    </td>
    <td width="50%" valign="top">
      <strong>Workflow skills &amp; local dictation</strong><br/>
      Ships the optional <code>/spec</code>, <code>/audit</code>, <code>/ship</code>, <code>/orchestrate</code>, and <code>/release</code> skills (<a href="skills/README.md"><code>skills/</code></a>), plus optional <strong>Voix</strong> system-wide offline dictation with Parakeet Ultra.
    </td>
  </tr>
</table>

---

## Quick Start

### 1. Mac setup (2 minutes)

1. **Connect an account:** open Apex, pick your language, and sign in to Claude, ChatGPT, or Google in your browser. Apex downloads and verifies the official engine automatically.
2. **Choose a workspace:** keep the suggested folder or select your own, review optional privacy toggles (all off by default with live JSON preview), and click **Start**.

Open **Settings** anytime (**Accounts**, **General**, **Modules**, **Safety & Privacy**, **About**) to add more accounts, inspect connected MCP tools, or enable optional modules without restarting.

### 2. Pair your iPhone (optional)

1. **Install Tailscale** (free) on both your Mac and your iPhone using the same account, and make sure it is connected.
2. **Install Apex on iPhone** by scanning the **TestFlight QR code** above (or via [USB / SideStore](docs/IPHONE.md#2-install-the-iphone-app)).
3. **Pair once:** on the Mac, open **Settings > Modules > iPhone Companion**, turn it on, and click **Connect an iPhone**. Scan the QR code from the iPhone app, verify the 6-digit code matches, and click **Allow**.

Full iPhone guide, remote availability tips, and sideloading instructions: **[docs/IPHONE.md](docs/IPHONE.md)**.

---

## Voix: Voice Dictation

**Voix** is a separate, optional free Mac app (a GPL v3 build of VoiceInk): press a key, speak, and text is typed wherever your cursor is, in any app. Transcription runs 100% locally on Apple Silicon (macOS 15+) using **Parakeet Ultra** (25 languages including English and French), bundled in the installer.

```bash
# One-command install from a clone (downloads release, verifies SHA-256, runs installer)
./voix/install.sh
```

Or download `Voix-*-mac-arm64.zip` from the [Voix release](https://github.com/Gh0stBlock/apex/releases?q=voix&expanded=true), unzip, and run **Install Voix.pkg** (Voix is unsigned/ad-hoc signed, so macOS asks for **Open Anyway** in **System Settings > Privacy & Security** on first launch). Details and source build steps: [voix/README.md](voix/README.md).

---

## Documentation

| Guide | What it covers |
| --- | --- |
| [Accounts, Clouds & Tools](docs/ACCOUNTS.md) | Multi-account setup, automatic rate-limit failover, API keys, MCP servers & connectors |
| [iPhone Companion](docs/IPHONE.md) | TestFlight, Tailscale setup, QR pairing, sideloading, background keep-alive & push notifications |
| [Optional Modules](docs/MODULES.md) | Agent Chat, iPhone Companion, Delivery, EVM Test Wallet, Load Manager, Jarvis voice & custom extensions |
| [Agent Workflow Skills](skills/README.md) | `/spec`, `/audit`, `/ship`, `/orchestrate` and `/release` workflow harness |
| [Privacy & Telemetry](PRIVACY.md) | Exact zero-ID update check payload, `DO_NOT_TRACK`, and engine telemetry controls |
| [Disclaimer & Risk Notice](DISCLAIMER.md) | Unofficial status, "AS IS" terms, agent permissions, provider ToS & billing responsibility |
| [Contributing & Architecture](CONTRIBUTING.md) | Core vs optional module isolation (`src/modules/local.ts`) and local development |
| [Security Policy](SECURITY.md) | Credential storage, sensitive-path protections, and vulnerability reporting |

---

## Updating, Building & Troubleshooting

<details>
<summary><strong>Updating and uninstalling Apex</strong></summary>

### Updating
Apex checks for updates automatically (optional) or you can download the newest `Apex-*-mac-arm64.zip` from [Latest Release](https://github.com/Gh0stBlock/apex/releases/latest), quit Apex, drag the new app into **Applications** and choose **Replace**. Your accounts and conversations are kept.

### Uninstalling
Quit Apex and move it to the Trash. To remove the optional iPhone watchdog launch agent:

```bash
launchctl bootout gui/$(id -u)/com.apex.desktop.watchdog
rm ~/Library/LaunchAgents/com.apex.desktop.watchdog.plist
```

App data lives in `~/Library/Application Support/Relais` and `~/Library/Application Support/Apex`; delete both folders to wipe all local data and sign-ins. Your project folders are untouched.

</details>

<details>
<summary><strong>Build from source, environment variables &amp; repository layout</strong></summary>

**Requirements:** Apple Silicon Mac on **macOS 26+** with **Xcode 26** (for the native voice helper), **Node.js 22**, and optionally **XcodeGen** (`brew install xcodegen`) if editing `iphone/ios/project.yml`. Built apps run on **macOS 13+** (only native voice control requires macOS 26).

```bash
npm ci                     # install dependencies
npm run dev                # launch Apex in development mode
npm run check:all          # typecheck + Mac tests + iPhone bridge tests + iOS logic checks
npm run pack               # build dist/mac-arm64/Apex.app (unsigned)
./scripts/install-app.sh   # test, build, and install into /Applications (quit Apex first)
```

- `npm run pack` produces an unsigned app (`identity: null` in `electron-builder.yml`). Ad-hoc sign it to run from another path: `codesign --force --deep --sign - dist/mac-arm64/Apex.app`.
- To sign with your own Apple Development certificate, copy `build/signing.example.json` to `build/signing.local.json` (gitignored) and fill in `identity`, `teamId`, `bundleId`, and `requirement`.

**Optional environment variables:**

| Variable | Purpose |
| --- | --- |
| `APEX_DATA_DIR` | Data directory (default `~/Library/Application Support/Apex`). |
| `APEX_RULES_PATH` | Shared agent instructions file (default: `~/Library/Application Support/Apex/RULES.md` if present, otherwise bundled `RULES.md`). |
| `APEX_APPLE_TEAM_ID` | Your 10-character Apple Developer Team ID (iPhone push notifications only). |
| `APEX_IOS_BUNDLE_ID` | Bundle ID of your iPhone app, used as push topic (default `com.apex.mobile`). |

**Repository layout:**

| Path | Contents |
| --- | --- |
| `src/main/` | Electron main process: Claude Code, Codex & Antigravity engines, accounts, quotas, browser, MCP tools, iPhone bridge |
| `src/preload/`, `src/renderer/` | Preload bridge and React desktop UI |
| `src/shared/` | Shared TypeScript models and engine runtime metadata |
| `native/voice/` | Native Swift helper for local voice control |
| `iphone/mac/` | Mac-side iPhone bridge (Tailscale, TLS pinning, pairing, projections, push) |
| `iphone/ios/` | Native SwiftUI iPhone app (XcodeGen `project.yml`, see [iphone/README.md](iphone/README.md)) |
| `test/` | Vitest unit and DOM test suites |
| `scripts/`, `build/` | Packaging, signing, icons, and bundled rules |
| `skills/` | Optional agent workflow skills (`/spec`, `/audit`, `/ship`, `/orchestrate`, `/release`) |
| `voix/` | Separate GPL v3 local voice dictation app (VoiceInk + Parakeet Ultra) |

</details>

<details>
<summary><strong>Troubleshooting</strong></summary>

- **"Apex is damaged and can't be opened"** or **"cannot verify the developer"**: incomplete download or non-official build (official releases from 0.5.145+ are Apple notarized). Re-download the latest release and replace Apex in Applications.
- **Sign-in seems stuck**: complete sign-in in the browser tab Apex opened and return to Apex. If Claude displays a manual auth code, paste it in the **Claude is showing a sign-in code?** field. Use **Reconnect** on the account card in Settings if a session expired.
- **Engine download failed**: check your internet connection and click **Sign in** again.
- **iPhone cannot connect**: verify Tailscale is connected on both devices with the same account and **Settings > Modules > iPhone Companion** shows **On at ...**. See [docs/IPHONE.md](docs/IPHONE.md#troubleshooting).

</details>

---

## Disclaimer & License

- **Official sign-ins & local storage:** Apex uses each provider's official login flow and official engine. Credentials stay on your Mac (encrypted with macOS `safeStorage` and blocked from agent tool/upload paths).
- **Disclaimer:** Apex and Voix are independent, unofficial projects not affiliated with Anthropic, OpenAI, Google, Apple, Tailscale, GitHub, or VoiceInk. All software, scripts, skills, and binaries are provided **"AS IS"** at your own risk with zero warranty or liability. Optional experimental features such as **EVM Test Wallet** (small test amounts only; on-chain transactions are irreversible) and unsigned **Voix** binaries carry additional risks. See [DISCLAIMER.md](DISCLAIMER.md).
- **License:** Apex is licensed under the Functional Source License **[`FSL-1.1-ALv2`](LICENSE)** (free for personal and internal commercial use; converts to Apache 2.0 two years after each release). Fork branding guidelines: [TRADEMARK.md](TRADEMARK.md). `voix/` is licensed separately under GNU GPL v3. Third-party attributions: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
