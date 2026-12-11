# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private reporting instead:
**Security** tab of this repository, then **Report a vulnerability**. Include the Apex version (Settings, bottom
of the sidebar), what an attacker needs, and the steps to reproduce. You will get an answer as soon as the report
has been read, and a fix is released as a normal Apex update.

## Supported versions

Only the latest release receives fixes. Apex updates itself from Settings, so please check that you run it
before reporting.

## How Apex is built to stay safe

- **Local only.** Apex runs on your Mac with your own accounts. It drives the official engines (Claude Code,
  Codex, Antigravity) and never sends your conversations or credentials to a server of its own.
- **Official sign-ins.** Accounts sign in through each provider's own login page and engine. Apex never asks for a
  password. API keys are stored encrypted with the macOS keychain-backed `safeStorage`.
- **Local tools for agents** (`src/main/browserMcp.ts`) listen on `127.0.0.1` only, require a bearer token issued
  per conversation, check the exact `Host` header and refuse any request that carries an `Origin` header, so web
  pages cannot reach them.
- **Untrusted content.** Web pages opened in the integrated browser, and anything an agent reads from them, are
  treated as untrusted input.
- **iPhone link.** The iPhone app talks only to your own Mac over your own Tailscale network, with an encrypted
  connection pinned to your Mac's key (see [docs/IPHONE.md](docs/IPHONE.md)).

## Out of scope

- What an engine itself does once you approve an action (that is the engine's own permission model).
- Attacks that need an already compromised Mac or user account.

For warranty disclaimers, limitation of liability, and user responsibilities, see [DISCLAIMER.md](DISCLAIMER.md) and [LICENSE](LICENSE).
