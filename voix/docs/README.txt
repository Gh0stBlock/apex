VOIX: FULLY LOCAL VOICE DICTATION FOR MAC
=========================================

Press a shortcut, speak, and the text is typed wherever your cursor is, in
any app (mail, Slack, browser, notes...). Speech recognition runs entirely on
your Mac: nothing goes to the internet, no account, no subscription.

The speech model is included in the installer and selected by default:
Parakeet Ultra (about 600 MB), a post-trained NVIDIA Parakeet TDT 0.6B v3
that understands 25 European languages, including English and French, with
automatic language detection.


REQUIREMENTS
------------
- A Mac with Apple silicon (M1 or later). Intel Macs are not supported.
- macOS 15 Sequoia or later.
- About 1.5 GB of free space.


INSTALL
-------
1. Double-click "Install Voix.pkg".

2. macOS will probably say it cannot verify that "Install Voix.pkg" is free
   of malware. This is expected: the app is shared directly, not through the
   App Store, and is not notarized. Click Done, then open
     System Settings > Privacy & Security
   scroll down to the message about "Install Voix.pkg" and click
   "Open Anyway", then enter your password.

3. The installer opens: Continue, Install, Mac password.

4. At the end Voix opens by itself with its setup assistant:
   - Microphone and Accessibility: allow both. Accessibility is used to
     paste the text at the cursor.
   - Microphone: pick the Mac's own mic (or your headset).
   - Model: Parakeet Ultra is already installed, nothing to download.
   - API key: optional, click "Skip API Setup".
   - Shortcut: press the Left Option key.


USE
---
Left Option: starts recording.
Left Option again: stops, and the text appears where your cursor is.

Everything else is set in Voix (menu bar icon or Dock): shortcut,
push-to-talk, language, microphone, personal dictionary.


UNINSTALL
---------
Move to the Trash:
  /Applications/Voix.app
  ~/Library/Application Support/FluidAudio/Models/parakeet-ultra
  ~/Library/Application Support/FluidAudio/Models/silero-vad
(In Finder: Go > Go to Folder..., then paste the path.)


TROUBLESHOOTING
---------------
- Nothing happens when I press Option: System Settings > Privacy & Security
  > Accessibility, check that Voix is enabled. If it already is, turn it off
  and on again, then relaunch Voix.
- The text is not pasted: same thing, it is the Accessibility permission.
- No sound captured: System Settings > Privacy & Security > Microphone,
  enable Voix.


Voix is a build of the open-source app VoiceInk (GPL v3). License and source
code: see the "License and source" folder.
