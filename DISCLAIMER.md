# Disclaimer

Please read this disclaimer carefully before downloading, building, installing, or using **Apex**, the **Apex iPhone companion**, any optional module, script, workflow skill (`skills/`), or **Voix** from this repository or its Releases.

## 1. Independent, Unofficial Software (No Affiliation or Endorsement)

Apex and Voix are independent, unofficial projects. They are **not affiliated with, associated with, authorized by, sponsored by, maintained by, or endorsed by**:

- **Anthropic** (Claude, Claude Code)
- **OpenAI** (ChatGPT, Codex)
- **Google** (Gemini, Antigravity)
- **Apple** (macOS, iOS, Xcode, TestFlight, App Store)
- **Tailscale**
- **GitHub** or **Microsoft**
- **VoiceInk (Beingpax)**, **FluidInference**, **NVIDIA**, **Moondream**, or any other third-party software, model, or service provider

All product names, logos, icons, and trademarks belong to their respective owners and are used solely to identify compatibility.

Code signing, Apple Developer ID notarization, or TestFlight distribution of official releases reflects only Apple's automated checks at submission time and does **not** imply endorsement by Apple, a security audit, or a guarantee of safety or fitness.

## 2. Provided "AS IS" - Use Entirely at Your Own Risk

This software, its source code, prebuilt binaries, installers, scripts, skills, and documentation are provided strictly **"AS IS" and "AS AVAILABLE"**, without warranty of any kind, whether express, implied, or statutory, including without limitation implied warranties of merchantability, fitness for a particular purpose, title, non-infringement, accuracy, security, reliability, or uninterrupted or error-free operation.

You download, install, configure, build, and run this software **entirely at your own risk**. This disclaimer supplements and reinforces the warranty disclaimer and limitation of liability in [`LICENSE`](LICENSE) (`FSL-1.1-ALv2`) and, for `voix/`, [`voix/LICENSE`](voix/LICENSE) (GNU GPL v3).

## 3. Limitation of Liability

To the maximum extent permitted by applicable law, in no event shall the authors, maintainers, licensors, or contributors be liable for any direct, indirect, incidental, special, exemplary, punitive, or consequential damages whatsoever arising out of or relating to the use of, or inability to use, this software, including but not limited to:

- loss, corruption, or accidental deletion of files, code, repositories, databases, or system data;
- unintended git commits, pushes, merges, deployments, or external messages;
- exposure of credentials, sessions, or confidential information, or any security incident;
- loss of funds, gas fees, or digital assets;
- subscription overages, metered API or cloud charges, or account rate-limiting, restriction, suspension, or termination by any third-party provider;
- downtime, lost profits, or business interruption;

even if advised of the possibility of such damages and regardless of the legal theory (contract, tort including negligence, strict liability, or otherwise).

## 4. AI Agents, System Access, and Prompt Injection

Apex drives AI coding engines that can read, create, modify, and delete files, execute terminal commands, interact with git repositories, invoke local MCP tools, and operate an integrated browser with your sessions.

- **Unpredictable AI behavior**: AI models can make mistakes, hallucinate, misinterpret instructions, or execute destructive commands.
- **Prompt injection**: Untrusted web pages, third-party code, issues, pull requests, logs, and peer messages can contain adversarial instructions that manipulate an agent's behavior.
- **Permissive and automated modes**: Modes such as **Accept edits**, **Auto**, and **No approvals**, as well as automated features (**Relaunch at startup**, scheduled timers/crons, delegated conversations, **Agent Chat** auto-replies, and workflow skills under `skills/`), significantly increase potential impact.

**You are solely responsible** for choosing permission modes appropriate to your environment, reviewing agent actions, maintaining reliable backups (such as git commits and Time Machine), isolating sensitive workspaces, and supervising automated tasks.

## 5. Third-Party Services, Terms of Service, Account Standing, and Billing

Apex operates with your own third-party accounts, subscriptions, engines, APIs, and services.

- **Compliance with Terms of Service**: You are solely responsible for ensuring that your use of Apex (including multi-account workflows, automation, cloud delegation, and browser tools) complies with the Terms of Service, Acceptable Use Policies, rate limits, and organizational policies of Anthropic, OpenAI, Google, Apple, GitHub, Tailscale, and every other service you connect.
- **No guarantee of compatibility or account standing**: Third-party providers may change, break, rate-limit, restrict, or block their engines, protocols, or accounts at any time without notice. The authors assume no responsibility for service disruptions or any action taken by a provider against your account.
- **Charges and billing**: API-key accounts, fast modes, cloud runtimes, and connected services may incur direct metered charges from your providers. You are solely responsible for all costs and for configuring spend limits with your providers.

## 6. Optional Modules and Specialized Risks

- **EVM Test Wallet**: An experimental local developer utility intended **strictly for small test amounts**. Never store production private keys, mainnet savings, or significant funds in it. Blockchain transactions are irreversible. You bear sole responsibility for key security, backups, transaction approvals, gas fees, smart contract interactions, and any loss of funds.
- **Integrated Browser**: Opening untrusted websites in a browser session signed into your accounts exposes those sessions to untrusted content and indirect prompt injection. Keep untrusted sites out of authenticated sessions.
- **iPhone Companion**: Remote access relies on your own Tailscale network, device security, and pairing. You are solely responsible for securing your Tailscale account, ACLs, Mac, and iPhone.
- **Agent Chat**: Messages and file attachments are stored on and transmitted through third-party infrastructure (such as GitHub). Incoming peer messages are untrusted external context. You are solely responsible for room access controls and for preventing unauthorized sharing of secrets or confidential data.
- **Voice Control (Jarvis) and Voix**: Speech recognition can mishear words and type or trigger unintended input. **Voix** (`voix/`) is a separate GPL v3 build of VoiceInk bundled with third-party speech models, distributed unsigned / ad-hoc signed (not notarized), provided "AS IS" at your own risk.
- **Workflow Skills (`skills/`)**: Skills such as `/ship`, `/orchestrate`, and `/release` automate git, pull request, review, and release workflows. Inspect and adapt them carefully before using them on any repository or production environment.

## 7. Security Controls Are Not a Guarantee

The safeguards described in [SECURITY.md](SECURITY.md) and [PRIVACY.md](PRIVACY.md) are best-effort engineering protections, not a formal security audit or warranty. No software is free of bugs or vulnerabilities. If your threat model requires stronger assurance, verify release SHA-256 checksums and audit or build the source code yourself.

## 8. No Professional Advice

Nothing in this repository, the software, its documentation, bundled rules/skills, or any output generated by connected AI models constitutes legal, financial, tax, investment, medical, or professional security advice.
