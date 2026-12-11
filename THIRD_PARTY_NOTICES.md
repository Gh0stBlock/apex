# Third-party notices

Apex itself is released under the Functional Source License, [`FSL-1.1-ALv2`](LICENSE). The following parts of this repository come from
other projects and keep their own licenses.

| Component | Where | License |
| --- | --- | --- |
| Voix (a build of VoiceInk with the Parakeet model) | `voix/` | GNU GPL v3, see [voix/LICENSE](voix/LICENSE). Voix is a separate app: the GPL applies to `voix/`, not to the rest of Apex. |
| Chart.js | `vendor/chartjs/` | MIT, see [vendor/chartjs/LICENSE.md](vendor/chartjs/LICENSE.md) |
| Provider icons from LobeHub Icons (Claude, OpenAI, Google) | `src/renderer/src/assets/providers/`, `iphone/ios/Sources/App/Assets.xcassets/Provider-*` | MIT, Copyright (c) 2023 LobeHub (notice kept in each file) |
| FluidAudio (Swift package used by the native voice helper) | fetched at build time by `native/voice/Package.swift` | See the project's repository |
| npm dependencies | `package.json` | Each package's own license |

Claude, Anthropic, OpenAI, ChatGPT, Codex, Google, Gemini and Antigravity are trademarks of their respective
owners. Their icons are shown only to identify each service. Apex is an independent project, not affiliated with
or endorsed by any of them.
