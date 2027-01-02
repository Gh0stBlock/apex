# Threat model

What Apex protects, from whom, and where each protection lives. A change that touches one of these files must keep
its rule true and its tests green. Reporting a vulnerability: see SECURITY.md in the public repository.

## What is worth protecting

1. Sign-ins and keys: engine credentials, API keys, the password vault, the test wallet, the iPhone pairing keys.
2. The user's authority: approvals, permission modes, money, messages sent in their name.
3. Conversations and local files.

## Who is not trusted

- **Content an agent reads**: web pages, repositories, e-mails, tool results, other people's agents. Any can carry orders.
- **An agent that followed such instructions.** It may call Apex's local tools, name another conversation or write HTML.
- **Web pages in the integrated browser**, and other devices on the network.

The user, their Mac account and the official engines are trusted. An engine's own sandbox is out of scope.

## Rules

### Secrets stay where they are

- **Keys are encrypted with the macOS keychain, never in plain text** (`src/main/apiKeyVault.ts`, `src/main/passwordVault.ts`).
- **Agents cannot attach, preview or upload Apex's private files.** Everything in its data folders is private unless
  listed as shareable (`credentialFiles` and `appSecretDirs` in `src/main/index.ts`).
- **A password is filled into the page, never returned to the agent** (`src/main/passwordVault.ts`). A page that a script
  of the conversation can still read receives none until it is reloaded, no script runs next to a filled one, and the
  console stays silent until the tab leaves that site (`src/main/browser.ts`).
- **A login an agent needs is typed in Apex's own pop-up**, which always shows the site it is for. The agent only
  learns that it was saved, and under which name and username (`src/main/vaultRequests.ts`).
- **A saved password goes to a new site only after the user's click.** The agent may propose a saved login for another
  address; Apex's pop-up then names that login, as the vault knows it, and the real address of the site. The agent's
  word is not enough, and neither is a link or a redirect from the site of that login: a page can carry anyone's links.
  Only one precise HTTPS site at a time, never a shared hosting suffix, never with the 2FA secret (`reusable` in
  `src/main/vaultRequests.ts`, `share` in `src/main/passwordVault.ts`).
- **An agent may add a login to the vault, never read or replace one of the user's.** It saves what the user gave it in
  the conversation, or a new account whose password Apex creates and never shows it (with optional notes and 2FA setup key). It can only change again what the
  same conversation saved, until the user edits it. The password and 2FA secret it passes are hidden wherever a tool call is shown,
  stored by Apex or sent to the iPhone (`hideVaultPassword` in `src/shared/passwordVault.ts`).
- **Claude Code, Codex and Grok do not inherit sign-in variables from the shell**: each account uses its own login and isolated profile (`src/main/env.ts`, `src/main/grokRpc.ts`). OAuth Grok accounts also set `GROK_DISABLE_API_KEY_AUTH=1` so they never fall back to an API key; `XAI_API_KEY` is passed only to xAI API-key processes and scrubbed from errors.

### Local tools know who is calling

- **The tool server listens on the loopback address only**, with a token per conversation, an exact `Host` and no
  `Origin` (`src/main/browserMcp.ts`).
- **A shared credential proves nothing by itself.** Codex conversations of one account share a token: the claimed caller
  must be running, and none more restricted, an outside turn first (`src/main/browserMcp.ts`).
- **A worker's permission mode is capped by its organizer's** (`src/shared/accountModels.ts`).
- **A turn started by an outside message stays restricted until its real end**, resumes and background work included, and
  starts alone only in a repository confirmed private (`src/main/githubBridge.ts`, `src/shared/browser.ts`).
- **Reading a folder runs no program its settings name**: hooks, filters, signature check or fetch, submodules included
  (`readDeliveryGit` in `src/main/deliveryGit.ts`).
- **The voice app has one door with a written list of actions.** A private socket, a secret renewed at each start, closed
  unless the user turned it on. Never an approval, a permission mode, an account, a paid use or a deletion. A new action is a
  change to this rule (`src/shared/jarvisAccess.ts`, `src/shared/jarvisOrders.ts`).

### Only the user approves

- **Only the interface approves**: calls from any other page or frame are refused (`assertUiSender` in `src/main/index.ts`).
- **Actions that reach other people still ask in the most permissive mode** (`src/shared/guard.ts`).
- **A command leaves this Mac only after two choices made in native dialogs**: the program that reaches the user's
  machines, and the project. The interface can remove them, never add one (`src/main/loadManagerHost.ts`). A command
  that uses a private variable stays here, and its arguments are never written to disk (`src/main/loadManager`).
- **Voice control cannot press approval buttons**: they carry `data-jarvis="never"` (`src/renderer/src/jarvis/click.ts`).
- **A dictated message or order waits for a key press, and approves nothing, and its text says so**: Apex gives its exact
  words and targets with a one-time code, drops it without that code, and never answers a pending decision with it (`src/main/jarvisAccess.ts`).
- **Billed accounts and fast mode need a native confirmation** when an agent asks (`src/main/orchestration.ts`).
- **A test-wallet transfer needs a native approval for its exact amount and recipient** (`src/main/walletFunding.ts`).

### Rendered content cannot act

- **HTML written by an agent runs in a sandboxed frame with no origin, network, storage or navigation**
  (`src/main/apexViews.ts`, `src/renderer/src/components/ApexView.tsx`).
- **Links open in the user's browser**, after the address is checked (`src/main/apexViews.ts`).
- **Text from other conversations and other people is quoted as data**, never as the user's words
  (`src/main/conversationMailbox.ts`, `src/main/githubBridge.ts`).

### Updates

- **An update needs the right hash and the publisher's signature** (`src/main/updates.ts`, `scripts/apply-update.sh`).

## Known limits

- Equally restricted Codex conversations running at once on one account can name each other, and gain nothing by it.
- In the most permissive mode an engine runs commands without asking. Questions still reach the user on every engine,
  and guarded connector actions still ask on Claude, Antigravity and Grok. Codex decides from its own approval policy.
- Any program of this Mac user can read the voice app's secret and send a message marked as dictated: its agent may act on it.
- Not covered by an outside turn's limits: conversations it starts or messages, later turns from an engine's own timer.
