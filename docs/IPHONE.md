# Apex on your iPhone (optional)

The iPhone app shows your Apex conversations from your Mac and lets you continue them, start new ones, switch account or model, answer approvals and dictate, from anywhere. It talks **only to your own Mac**, over your own private **Tailscale** network, with an encrypted connection pinned to your Mac's key. Accounts, files and settings stay on the Mac.

> [!IMPORTANT]
> Apex for iPhone is independent, unofficial software, not affiliated with or endorsed by Apple or Tailscale, and is provided **"AS IS"** at your own risk. You are solely responsible for securing your devices, Apple ID, Tailscale account, and tailnet access controls. See [DISCLAIMER.md](../DISCLAIMER.md).

Setup takes a few minutes, once:

1. [Tailscale on the Mac and the iPhone](#1-tailscale-on-the-mac-and-the-iphone)
2. [Install the iPhone app](#2-install-the-iphone-app) (1-tap TestFlight, USB installer, sideloadable `.ipa`, or manual Xcode)
3. [Turn on iPhone access on the Mac](#3-turn-on-iphone-access-on-the-mac)
4. [Pair the iPhone](#4-pair-the-iphone)

Then: [Daily use](#daily-use), [Keep it reachable while you are away](#keep-it-reachable-while-you-are-away), [Troubleshooting](#troubleshooting), [Push notifications (advanced)](#push-notifications-advanced).

For maintainers and contributors comparing distribution paths (Public TestFlight, SideStore/AltStore `.ipa`, USB installer, LAN mode and PWA trade-offs), see [docs/IPHONE-SETUP-DESIGN.md](IPHONE-SETUP-DESIGN.md).

## What you need

- Apex installed and working on your Mac ([README](../README.md#download)).
- An iPhone with **iOS 26** or later, with Face ID (or Touch ID).
- A free **Tailscale** account (tailscale.com).
- To install the iPhone app:
  - **TestFlight (easiest, recommended)**: install Apple's free **TestFlight** app and open [testflight.apple.com/join/bC5wg7WY](https://testflight.apple.com/join/bC5wg7WY). No Xcode, cable, or 7-day refresh needed.
  - **Self-build / sideload alternatives**: **1-command USB install** with Xcode 26 (`./iphone/setup-iphone.sh`), or sideloading `ApexShare-*-unsigned.ipa` with **SideStore** / **AltStore** / **Sideloadly**. A free Apple ID works with a 7-day refresh; a paid Apple Developer membership (99 USD/year) lasts a year and enables push notifications.

## 1. Tailscale on the Mac and the iPhone

Tailscale creates a private network between your devices. Apex only accepts connections through it.

1. **On the Mac**: download Tailscale from [tailscale.com/download/mac](https://tailscale.com/download/mac) (or the Mac App Store). It must be installed in **Applications**. Open it and sign in (Google, Apple, Microsoft or GitHub account).
   - Tip: when you enable iPhone access in Apex (**Settings > Modules > iPhone Companion**), Apex detects whether Tailscale is missing, stopped, signed out, or has MagicDNS off, and shows a 1-click button to fix it.
2. **On the iPhone**: install **Tailscale** from the [App Store](https://apps.apple.com/app/tailscale/id1470499037) and sign in with the **same** account. Allow the VPN configuration when asked.
3. Check that both devices appear as **Connected** in the Tailscale app (or at login.tailscale.com/admin/machines).
4. In the Tailscale admin console, open **DNS** and make sure **MagicDNS** is enabled (it is by default on new networks). Apex uses the Mac's MagicDNS name, like `my-mac.tail1a2b3c.ts.net`.

Recommended so it keeps working without you:

- Mac: in the Tailscale menu bar icon, open **Settings** and turn on starting Tailscale at login.
- iPhone: in the Tailscale app settings, turn on **VPN On Demand** so it reconnects by itself.
- Admin console > **Machines**: on the Mac and on the iPhone, open the **...** menu and choose **Disable key expiry** (otherwise Tailscale asks you to sign in again after a few months, which cuts the link while you are away).

## 2. Install the iPhone app

### Option A: TestFlight (recommended, 1 tap, no Xcode)

Scan this QR code with your iPhone camera or open **[testflight.apple.com/join/bC5wg7WY](https://testflight.apple.com/join/bC5wg7WY)** on your iPhone:

<p>
  <a href="https://testflight.apple.com/join/bC5wg7WY">
    <img src="assets/testflight-qr.png" width="160" height="160" alt="Scan QR code to install Apex on iPhone via TestFlight" />
  </a>
</p>

1. If Apple's free **TestFlight** app is not installed yet, tap the prompt to install it from the App Store.
2. Tap **Accept**, then **Install**. Updates arrive automatically through TestFlight with no 7-day refresh.

### Option B: 1-command USB installer on your Mac (with Xcode)

No Xcode GUI configuration needed. The installer auto-detects your plugged-in iPhone, finds your Apple signing Team ID, generates a collision-free bundle identifier (stable across 7-day refreshes so your pairing is kept), builds `ApexShare`, installs it, and checks Tailscale.

1. **Sign into Xcode once** (skip if already done): open Xcode > **Settings > Accounts > + > Apple ID** (a free Apple ID works).
2. **Connect your iPhone** with a USB cable, unlock it, and tap **Trust** if prompted. The first time, enable **Developer Mode** on the iPhone: **Settings > Privacy & Security > Developer Mode**, restart and confirm.
3. **Run the installer** from a clone of this repository:
   ```bash
   ./iphone/setup-iphone.sh
   ```
   Use `./iphone/setup-iphone.sh --check` to run a dry-run pre-flight check first.
4. With a free Apple ID, iOS may ask you to trust your developer profile the first time: **Settings > General > VPN & Device Management**, tap your Apple ID under Developer App, then **Trust**.

To refresh after 7 days (free Apple ID), plug in your iPhone and run `./iphone/setup-iphone.sh` again; your pairing and keys are preserved.

### Option C: Sideload an unsigned `.ipa` (no Xcode needed)

If you do not want to install Xcode (~10 GB), use **SideStore** (recommended: refreshes automatically every 7 days over Wi-Fi without a Mac), **AltStore**, or **Sideloadly** with a prebuilt `ApexShare-<version>-unsigned.ipa` (from GitHub Releases when published, or built on any Mac with `./iphone/build-ipa.sh --unsigned`):

1. Download `ApexShare-<version>-unsigned.ipa` (and verify its `.sha256` checksum).
2. Import it into SideStore, AltStore, or Sideloadly and sign it with your free Apple ID.
3. On the iPhone, trust the developer profile once under **Settings > General > VPN & Device Management**.

### Option D: Manual build in Xcode (fallback)

<details>
<summary>Manual Xcode steps</summary>

1. **Get the code.** On GitHub, click **Code > Download ZIP** and unzip it, or `git clone` the repository.
2. **Open the project.** Double-click `iphone/ios/Apex.xcodeproj`. Xcode opens.
3. **Add your Apple ID** if Xcode does not know it yet: **Xcode > Settings > Accounts > + > Apple ID**.
4. **Choose the app variant.** In the toolbar at the top, click the scheme menu and choose **ApexShare**. It pairs with any Mac on your Tailscale network and needs no push setup.
5. **Choose a unique app identifier.** In the left sidebar click the blue **Apex** project icon, select the **Apex** project (not a target), open **Build Settings**, search `APEX_BUNDLE_ID` and replace `com.apex.mobile` with an identifier of your own, for example `com.yourname.apex`.
6. **Sign it.** Select the **ApexShare** target, open **Signing & Capabilities**, keep **Automatically manage signing** checked and choose your **Team** ("Personal Team" for a free Apple ID).
7. **Connect the iPhone** with a cable, unlock it and tap **Trust**. Enable **Developer Mode** under **Settings > Privacy & Security > Developer Mode** if asked.
8. **Run.** Choose your iPhone as the destination and click **Run** (Cmd+R). Trust your developer profile under **Settings > General > VPN & Device Management** if asked.

</details>

## 3. Turn on iPhone access on the Mac

1. In Apex on the Mac, open **Settings > Modules** and turn on **iPhone Companion**.
2. Check the status line:
   - **On at `<mac>.ts.net`**: ready to pair.
   - **Waiting for Tailscale**: follow the 1-click button shown in Apex (**Install Tailscale**, **Open Tailscale**, **Sign in to Tailscale**, or **Enable MagicDNS**), then click **Check again**.
3. The line **Watchdog on** should appear. If you see **Watchdog inactive** in red, open **System Settings > General > Login Items & Extensions** and allow **Apex** under background items. The watchdog restarts Apex automatically if it ever freezes while you are away.

## 4. Pair the iPhone

1. On the Mac, in **Settings > Modules > iPhone Companion**, click **Connect an iPhone**. A QR code appears (single use, valid a few minutes).
2. On the iPhone, open **Apex**, tap **Scan the QR code** and allow the camera.
3. Confirm with **Face ID**. A **6-digit code** appears on the iPhone and on the Mac.
4. On the Mac, click **Allow** only if the two codes are identical.

The iPhone now shows your conversations. Paired devices are listed in Settings > Modules > iPhone Companion, each with **Revoke**.

## Daily use

- The Mac must be **on**, with **Apex open** and **Tailscale connected**. While iPhone access is on, Apex keeps the Mac from going to idle sleep (the screen can still turn off). Closing the lid on battery still puts the Mac to sleep: keep it open, or plugged in with an external display.
- **Face ID** is asked when Apex opens or after 15 minutes away from it; that covers sending. It is asked again for each sensitive approval (connector actions, plans, looser permission modes).
- **Dictation** is transcribed on the iPhone, at once. When a local engine is installed on the Mac, the Mac then corrects the text (**Settings > Dictation** on the iPhone turns this off, and **Use this text** ends the wait). The recording only goes to your own Mac and is erased there. The engine is whisper.cpp in `~/Library/Application Support/Apex/whisper` (`bin/whisper-cli` and `models/ggml-large-v3-turbo-q8_0.bin`), or your own command in `~/Library/Application Support/Apex/dictation/bin/transcribe` (called with `--lang fr|en|auto file.wav`, prints the text). An optional `dictation/dictionary.json` next to it holds your words, in the VoiceInk export format. Without an engine, Settings on the Mac says the whisper engine is missing, which is fine: the iPhone transcribes alone.
- The app follows the language chosen in Apex on the Mac, or **Settings > App language** on the iPhone.
- The **Activity** screen (top of the side menu) lists what is running, what needs you and what finished in the last hour.

## Keep it reachable while you are away

- Tailscale: start at login on the Mac, VPN On Demand on the iPhone, key expiry disabled for both (see step 1).
- Login Items: Apex allowed in the background, so its watchdog can restart a frozen Apex within a few minutes.
- macOS updates: avoid automatic restarts while away. After a restart with FileVault on, the Mac waits at the unlock screen with no network until you log in.

## Troubleshooting

- **"Mac unreachable"**: check that Tailscale is connected on both devices with the same account, that Apex is open on the Mac and that **Settings > Modules > iPhone Companion** says **On at ...**. On the iPhone, **Settings > Reconnect**.
- **"This is not Apex's QR code, or the Mac is not on your Tailscale network"**: the iPhone is not on the same Tailscale network, or MagicDNS is off.
- **QR code expired or pairing refused**: click **Connect an iPhone** again for a new code.
- **The app stopped opening after a week**: free Apple ID installs expire after 7 days. Re-run `./iphone/setup-iphone.sh` (or refresh in SideStore/AltStore); your pairing is kept.
- **Start over**: on the iPhone, **Settings > Unpair this iPhone**; on the Mac, **Revoke** the device. **Reset access** on the Mac creates a new Mac key and requires pairing every iPhone again.

## Push notifications (advanced)

Push notifications need a paid Apple Developer membership and the full **Apex** scheme (it includes the `ApexNotif` extension that decrypts notifications on the iPhone).

1. Install the full **Apex** scheme with your paid team:
   ```bash
   ./iphone/setup-iphone.sh --scheme Apex --bundle-id com.yourname.apex
   ```
   Optional: add `--tailnet .yourtailnet.ts.net` (keep the leading dot) to accept pairing only from your own tailnet.
2. In your Apple Developer account, create an **APNs key** under **Certificates, Identifiers & Profiles > Keys** and download it. Keep Apple's file name `AuthKey_<KEYID>.p8`: Apex reads the key ID from it.
3. Quit Apex, then give it your Team ID and app identifier in Terminal, and reopen Apex:
   ```bash
   launchctl setenv APEX_APPLE_TEAM_ID ABCDE12345
   launchctl setenv APEX_IOS_BUNDLE_ID com.yourname.apex
   ```
   These values are forgotten when the Mac restarts: run the two lines again before opening Apex after a restart, otherwise notifications silently stop.
4. In **Settings > Modules > iPhone Companion**, click **Choose the .p8 file...** and select the key.
5. On the iPhone, open **Settings > Notifications** in Apex and tap **Turn on notifications**; **Sending from the Mac** should say **Ready**.

Notification contents are encrypted end to end between your Mac and your iPhone.
