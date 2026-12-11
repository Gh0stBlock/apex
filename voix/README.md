# Voix: local voice dictation for macOS

Voix is [VoiceInk](https://github.com/Beingpax/VoiceInk) (GPL v3), built from source, renamed, and shipped as a one-click installer with the best local speech model bundled: **Parakeet Ultra** (Moondream's post-training of NVIDIA Parakeet TDT 0.6B v3, Core ML build by FluidInference). It is the same speech engine Apex uses for voice control.

Press a shortcut, speak, and the text is typed wherever the cursor is, in any app. Transcription runs entirely on the Mac.

## Why Parakeet Ultra

Same architecture, tokenizer and 25 languages as Parakeet v3, retrained weights. Published FluidAudio benchmarks (corpus-level WER, same build and scorer):

| Set | Parakeet v3 | Parakeet Ultra |
|---|---:|---:|
| LibriSpeech test-clean | 2.27 % | **2.13 %** |
| LibriSpeech test-other | 4.12 % | **3.81 %** |
| FLEURS, 24 languages, mean | 14.81 % | **11.67 %** |

Speed is about the same (roughly 110x to 127x real time on the Apple Neural Engine). It is better than v3 on every FLEURS language, including English and French. Source: `Documentation/ASR/ParakeetUltra.md` in [FluidAudio](https://github.com/FluidInference/FluidAudio).

## Install

Apple silicon, macOS 15 or later.

**One command** (from a clone of this repository, GitHub CLI signed in):

```bash
./voix/install.sh            # latest voix-v* release
./voix/install.sh voix-v2.21 # or a specific one
```

It downloads the release zip with `gh`, checks the SHA-256, runs `Install Voix.pkg` with `sudo installer` (your Mac password, once) and opens Voix. Files downloaded by `gh` are not quarantined, so there is no Gatekeeper step.

**By hand**: download `Voix-<version>-mac-arm64.zip` from this repository's Releases, unzip, and follow `README.txt` inside. The installer is unsigned and the app ad-hoc signed (not notarized), so macOS asks for "Open Anyway" once in System Settings > Privacy & Security.

The installer:

- copies `Voix.app` to `/Applications`;
- puts Parakeet Ultra and the Silero VAD in `~/Library/Application Support/FluidAudio/Models` (hash-checked, nothing to download);
- selects Parakeet Ultra if no model was chosen yet, turns off update checks (no update feed), sets the shortcut to toggle mode, and opens Voix for its permission assistant.

## Build it yourself

Requirements: Apple silicon Mac, Xcode with the Metal Toolchain (`xcodebuild -downloadComponent MetalToolchain`), CMake (`brew install cmake`, for whisper.cpp), git, Python 3, and the models in the FluidAudio cache (or network access with `--download`). whisper.cpp is built once in `/tmp/voix-deps` (override with `VOIX_DEPS_DIR`), and the app under `/tmp`, so no home folder path is compiled into the binaries; the script fails if one is.

```bash
cd voix
./build.sh             # models from ~/Library/Application Support/FluidAudio/Models
./build.sh --download  # or fetch the pinned model revisions from Hugging Face
```

Output: `voix/dist/Voix-<version>-mac-arm64.zip` and its `.sha256`.

| File | Role |
|---|---|
| `install.sh` | One-command install of the latest Voix release (download with `gh`, SHA-256 check, `installer`). |
| `build.sh` | Clones VoiceInk at the pinned commit, applies `voix.patch`, builds Release with the upstream `LOCAL_BUILD` config (ad-hoc signed), stages the models and packages the installer with license and full source. |
| `voix.patch` | The only source change: app name, bundle id `com.apex.voix`, user-visible strings, update feed URL. |
| `models.py` | Pinned Hugging Face revisions and SHA-256 manifest of every model file; `verify`, `copy`, `download`. |
| `pkg/` | Installer pre/post-install scripts and pages. |
| `docs/` | `README.txt` and `SOURCES.txt` shipped in the zip. |
| `LICENSE` | GPL v3, which covers everything in this folder. |

Pinned inputs: VoiceInk `5628765e92f7630ecdeb9a09f798fbd80b76b243`, whisper.cpp `0c7be696371069e0baa2515ed7aa08d5a5473aa6`, `FluidInference/parakeet-ultra-coreml` revision `95eaa59a39d4394f047a4dc5cce480388a60d1b6`, `FluidInference/silero-vad-coreml` revision `b419383c55c110e2c9271fa6ee0ea83d03c70d96`.

## Disclaimer

Voix is an independent, unofficial build of VoiceInk (GPL v3) bundled with third-party speech models. It is **not** affiliated with, endorsed by, or maintained by VoiceInk (Beingpax), FluidInference, NVIDIA, Moondream, or Apple. Official releases are unsigned / ad-hoc signed (not notarized) and require Microphone and Accessibility permissions to type dictated text. Voix is provided **"AS IS"** without warranty of any kind, at your own risk. See [../DISCLAIMER.md](../DISCLAIMER.md) and [`LICENSE`](LICENSE).

## Licenses

- Voix and VoiceInk: GPL v3 (`LICENSE`). The release zip includes the complete corresponding source.
- Parakeet Ultra and Parakeet TDT 0.6B v3: CC BY 4.0. FluidAudio: Apache 2.0. Silero VAD: MIT.
- This folder is a separate program shipped alongside Apex; the GPL applies to Voix only.
