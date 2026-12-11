# Apex

Apex is a Mac app that puts **Claude Code**, **OpenAI Codex (ChatGPT)** and **Google Antigravity (Gemini)** in one window, using your own subscriptions. One conversation list, several accounts, automatic switching when an account hits its limit, an integrated browser, and an optional **iPhone app** to follow and continue your conversations from anywhere.

Everything runs on your own Mac with your own accounts. Your prompts, code and conversations only go to the AI provider you chose. In official packaged releases, Apex can send one anonymous daily update check (version and Mac type, zero identifiers, one-click off) and, only if you opt in, an anonymous daily usage summary. Source builds and forks send nothing. Exact payloads, source code and details: [PRIVACY.md](PRIVACY.md).

> [!IMPORTANT]
> **Independent, unofficial software. Use at your own risk.** Apex is an independent project and is **not** affiliated with, endorsed by, or officially connected to Anthropic, OpenAI, Google, Apple, Tailscale, GitHub, or any other provider. This software (and optional modules, scripts, skills, and Voix) is provided **"AS IS"** without warranty of any kind and with zero liability. AI agents can modify or delete files, run shell commands, and incur third-party charges; you are solely responsible for permissions, backups, billing, and compliance with each provider's Terms of Service. Read the full [DISCLAIMER.md](DISCLAIMER.md) before use.

| Guide | For |
| --- | --- |
| [Install on your Mac](#install-on-your-mac) (below) | Everyone. 1-command installer or manual ZIP download. |
| [Connect your accounts, clouds and tools](docs/ACCOUNTS.md) | Claude, ChatGPT / Codex, Google Antigravity, API keys, cloud environments, MCP & connectors. |
| [Optional modules](docs/MODULES.md) | One-click toggles for Agent Chat, iPhone Companion, Delivery, EVM Test Wallet and Jarvis voice. |
| [Agent workflow harness (`skills/`)](skills/README.md) | Optional. `/spec`, `/audit`, `/ship`, `/orchestrate` and `/release` skills. |
| [Apex on your iPhone](docs/IPHONE.md) | Optional. 1-command USB installer, sideloadable `.ipa`, guided Tailscale setup and QR pairing. |
| [Privacy and telemetry](PRIVACY.md) | Exact zero-ID payloads, `DO_NOT_TRACK`, and AI engine telemetry opt-out. |
| [Disclaimer and risk notice](DISCLAIMER.md) | Unofficial status, "AS IS" warranty disclaimer, AI agent risks, provider ToS and billing. |
| [Build & extend on top of Apex](CONTRIBUTING.md) | Fork-friendly Core + `src/modules/local.ts` extension architecture and local builds. |

## What you need

- A Mac with **Apple Silicon** (M1 or later) and **macOS 13 or later**.
- At least one paid plan among:
  - **Claude** Pro or Max (claude.ai),
  - **ChatGPT** Plus, Pro, Business or Enterprise (Codex is included),
  - **Google AI** Pro or Ultra (for Antigravity / Gemini).

## Install on your Mac

### Option A: 1-command installer (no Gatekeeper prompt)

From a clone of this repository (uses `curl` on public releases or signed-in `gh` on private releases, verifies SHA-256, installs to `/Applications/Apex.app` and opens Apex):

```bash
./scripts/install-apex.sh
```

### Option B: Manual download

1. **Download** `Apex-<version>-mac-arm64.zip` from the [latest release](../../releases/latest) (in the **Assets** list).
2. **Unzip** it (double-click), then **drag Apex into Applications**.
3. **Open it.** Open Apex from Applications. Official releases are signed with a Developer ID and notarized by Apple, so the first time macOS only confirms that Apex was downloaded from the internet: click **Open**.

### First-run setup (2 quick steps)

1. **Connect your account**: pick your language, sign in to Claude, ChatGPT or Google in your browser and come back. Apex downloads and verifies the official engine automatically, and lets you chain additional accounts right away.
2. **Workspace & Start**: keep the suggested working folder or pick your own, review optional privacy settings (off by default, with live JSON preview), and click **Start**.

You are done. Open **Settings** (5 tabs: **Accounts**, **General**, **Modules**, **Safety & Privacy**, **About**) anytime to add accounts, inspect connected tools per account, or toggle optional modules without restarting.

If macOS offers to install the command line developer tools, you can accept (useful for git) or choose **Not Now**. If macOS asks whether Apex may access a folder, click **Allow**.

### Everyday basics

- **Permissions.** Each conversation has a permission mode next to the message box: **Manual** (asks before edits and commands), **Accept edits**, **Plan** (explores and plans, changes nothing), **Auto** (Claude only: a classifier checks each action) or **No approvals**. Default permissions live in **Settings > General**.
- **Several accounts, clouds and tools.** Manage them in **Settings > Accounts**. Each account card shows live usage limits, connected tools (Slack, Notion, Gmail, local MCP servers) and quick links to configure its cloud and connectors. Switch account, model or effort mid-conversation and Apex hands over the context.
- **Usage limits.** Settings shows each account's usage and reset times. Apex can continue automatically on another account when one hits its limit (off by default, see [docs/ACCOUNTS.md](docs/ACCOUNTS.md#automatic-switching-when-a-limit-is-reached)).
- **Activity & Restart recovery.** The **Activity** button in the sidebar lists running, waiting, interrupted and recently finished threads. After a restart, the compact **Interrupted** pill lets you inspect, select, resume or dismiss interrupted agents individually.
- **Relaunch at startup.** Tell any conversation "relaunch these agents every time I open Apex" (or use **Relaunch every time Apex opens** in its **⋯** menu). Apex restarts them once per launch and flags in the thread any it had to skip.
- **Optional modules (all off by default).** Agent Chat, iPhone Companion, Delivery, EVM Test Wallet and Jarvis start completely off (zero UI, MCP tools or background timers) and toggle on or off in one click in **Settings > Modules**. See [docs/MODULES.md](docs/MODULES.md).
- **Fork-friendly modularity.** Core stays clean and isolated from optional modules; build custom modules under `src/modules/custom/` and register them in `src/modules/local.ts` to pull upstream updates cleanly. See [CONTRIBUTING.md](CONTRIBUTING.md).
- **Agent workflow harness (optional).** The [`skills/`](skills/README.md) directory ships the full `/spec`, `/audit`, `/ship`, `/orchestrate` and `/release` workflow skills used to build Apex.

### Updating

Download the new release, quit Apex, drag the new Apex into Applications and choose **Replace**, then repeat step 3 if macOS asks. Your accounts and conversations are kept.

### Uninstalling

Quit Apex and move it to the Trash. Apex also installs a small watchdog agent (it only acts while iPhone access is on); remove it in Terminal:

```bash
launchctl bootout gui/$(id -u)/com.apex.desktop.watchdog
rm ~/Library/LaunchAgents/com.apex.desktop.watchdog.plist
```

Your data stays in `~/Library/Application Support/Relais` and `~/Library/Application Support/Apex`; delete those folders to remove everything (sign-ins included). Your working folder is kept.

## Voix: voice dictation for any app (optional)

Voix is a separate, free app (a build of the open-source VoiceInk): press a key, speak, and the text is typed wherever your cursor is, in any app. Transcription runs entirely on your Mac with **Parakeet Ultra**, the best local speech model available for it (25 languages including English and French), included in the installer. Apple Silicon and macOS 15 or later.

**Install in one command** (from a clone of this repo, with the [GitHub CLI](https://cli.github.com) signed in):

```bash
./voix/install.sh
```

It downloads the latest Voix release, checks its SHA-256, runs the installer (your Mac password is asked once) and opens Voix.

**Or by hand**: download `Voix-<version>-mac-arm64.zip` from the [Voix release](../../releases?q=voix&expanded=true), unzip, double-click **Install Voix.pkg** (the first time, macOS asks you to click **Open Anyway** in **System Settings > Privacy & Security**).

Then, in Voix's assistant: allow **Microphone** and **Accessibility**, skip the API key, and press **Left Option** as the shortcut. Left Option starts dictation, Left Option again types the text. Details and build instructions: [voix/README.md](voix/README.md).

## Privacy, security and license

- Sign-ins use each provider's **official** login page and **official** engine (Claude Code, Codex, Antigravity). Apex never asks for a password.
- Credentials, OAuth tokens and API keys stay on your Mac (keys are encrypted with macOS `safeStorage` and blocked from all tool/upload paths by a unified sensitive-path filter).
- The iPhone app talks only to your own Mac over your own Tailscale network with TLS 1.3 leaf-key pinning, Secure Enclave keys and Face ID.
- Telemetry is strictly zero-ID and zero-IP, disabled in source builds/forks, and documented byte-for-byte in [PRIVACY.md](PRIVACY.md).
- **License**: Apex is licensed under the Functional Source License **`FSL-1.1-ALv2`** ([LICENSE](LICENSE)): free for personal and internal commercial use, converting to Apache 2.0 after two years per release. See [TRADEMARK.md](TRADEMARK.md) for fork branding rules. `voix/` is distributed separately under GPL-3.0.

## Build from source (developers)

Requirements: Apple Silicon Mac on **macOS 26** or later with **Xcode 26** (the native voice helper is built with the macOS 26 SDK), **Node.js 22**, optionally **XcodeGen** (`brew install xcodegen`) if you edit `iphone/ios/project.yml`. The built app itself runs on macOS 13 or later; only voice control needs macOS 26.

```bash
npm ci                # install dependencies
npm run dev           # run Apex in development mode
npm run check:all     # typecheck + Mac tests + iPhone bridge tests + iOS logic checks
npm run pack          # build dist/mac-arm64/Apex.app (unsigned)
./scripts/install-app.sh   # test, build and install into /Applications (quit Apex first)
```

- `npm run pack` produces an unsigned app (`identity: null` in `electron-builder.yml`). To run it from another location, ad-hoc sign it: `codesign --force --deep --sign - dist/mac-arm64/Apex.app`.
- To sign with your own Apple Development certificate, copy `build/signing.example.json` to `build/signing.local.json` (gitignored) and fill it in: `identity` = the SHA-1 shown by `security find-identity -v -p codesigning`, `teamId` = your Team ID, keep `bundleId` `com.apex.desktop` unless you change `appId` in `electron-builder.yml`, and `requirement` = the output of `codesign -d -r- dist/mac-arm64/Apex.app` once signed.

Optional environment variables:

| Variable | Purpose |
| --- | --- |
| `APEX_DATA_DIR` | Data directory (default `~/Library/Application Support/Apex`). |
| `APEX_RULES_PATH` | Shared agent instructions file (default: `~/Library/Application Support/Apex/RULES.md` if it exists, otherwise the bundled `RULES.md`). |
| `APEX_APPLE_TEAM_ID` | Your 10-character Apple Developer Team ID, only for iPhone push notifications. |
| `APEX_IOS_BUNDLE_ID` | Bundle identifier of your iPhone app, used as the push topic (default `com.apex.mobile`). |

### Repository layout

| Path | Contents |
| --- | --- |
| `src/main/` | Electron main process: Claude Code, Codex and Antigravity engines, accounts and quotas, integrated browser, local MCP tools, iPhone bridge, watchdog. |
| `src/preload/`, `src/renderer/` | Preload bridge and the React desktop UI. |
| `src/shared/` | Shared TypeScript models and logic. |
| `native/voice/` | Native Swift helper for local voice control. |
| `iphone/mac/` | Mac side of the iPhone link (Tailscale, TLS, pairing, projections, push). |
| `iphone/ios/` | Native SwiftUI iPhone app (XcodeGen `project.yml`). See [iphone/README.md](iphone/README.md). |
| `test/` | Vitest unit and DOM tests. |
| `scripts/`, `build/` | Packaging, signing, icons, bundled `RULES.md` (`build/portable-rules.md`). |
| `skills/` | Claude Code skills for the agent workflow used to build Apex: `/spec`, `/audit`, `/ship` (with its cloud review harness), `/orchestrate`, `/release`. See [skills/README.md](skills/README.md). |
| `voix/` | Voix, a separate GPL v3 app: local voice dictation (VoiceInk build) with the Parakeet Ultra model bundled. See [voix/README.md](voix/README.md). |

## Troubleshooting

- **"Apex is damaged and can't be opened"** or **"cannot verify the developer"**: the download is incomplete or is not an official notarized release (official releases from 0.5.145 on are notarized). Download the latest release again from this repository and replace Apex in Applications. For a build you made yourself, see [Build from source](#build-from-source-developers).
- **Sign-in seems stuck**: finish the sign-in in the browser tab Apex opened, then come back. In Settings, use **Reconnect** on the account if needed. A Claude sign-in may show a code: paste it in the **Claude is showing a sign-in code?** box.
- **An engine download failed**: check your connection, then click **Sign in** again.
- **iPhone cannot connect**: see [docs/IPHONE.md](docs/IPHONE.md#troubleshooting).

## Disclaimer

- **Unofficial and independent**: Apex and Voix are independent projects, not affiliated with, sponsored by, or endorsed by Anthropic (Claude / Claude Code), OpenAI (ChatGPT / Codex), Google (Gemini / Antigravity), Apple, Tailscale, GitHub, VoiceInk, or any other third party. All trademarks belong to their respective owners.
- **"AS IS", use at your own risk**: All software, binaries, scripts, skills, and documentation in this repository are provided strictly **"AS IS"** without warranties of any kind. Authors and contributors accept no liability for data loss, unintended edits or commands, account restrictions, third-party bills, security incidents, or loss of funds.
- **AI agents and third-party terms**: Agents can edit or delete files, execute commands, and interact with authenticated sessions (risk increases in permissive modes such as **Auto** or **No approvals**). You are solely responsible for permission modes, backups, provider Terms of Service compliance, and any metered API/cloud costs.
- **High-risk optional features**: The optional **EVM Test Wallet** is an experimental developer tool for small test amounts only (on-chain transactions are irreversible). **Voix** is a separate GPL v3 build of VoiceInk distributed unsigned / ad-hoc signed (not notarized).

See the full [DISCLAIMER.md](DISCLAIMER.md) and [LICENSE](LICENSE) for complete terms.

## License

Apex is released under the Functional Source License, [`FSL-1.1-ALv2`](LICENSE). `voix/` is a separate app under the GNU GPL v3, and a few
bundled third-party files keep their own licenses: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Contributions are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md); report security problems as described in
[SECURITY.md](SECURITY.md).
