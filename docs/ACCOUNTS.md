# Connect your accounts and clouds

Apex works with your own subscriptions. Each account signs in through the provider's **official** page and runs the provider's **official** engine on your Mac. You never type a password into Apex.

> [!IMPORTANT]
> Apex is an independent, unofficial client and is not affiliated with or endorsed by Anthropic, OpenAI, Google, xAI, GitHub, or any API/cloud provider. You are solely responsible for ensuring your usage complies with each provider's Terms of Service and rate limits, and for any metered charges incurred through API keys, fast modes, or cloud runtimes. See [DISCLAIMER.md](../DISCLAIMER.md).

- [Where to manage accounts](#where-to-manage-accounts)
- [Claude (Anthropic)](#claude-anthropic)
- [ChatGPT and Codex (OpenAI)](#chatgpt-and-codex-openai)
- [Google Antigravity (Gemini)](#google-antigravity-gemini)
- [xAI Grok](#xai-grok)
- [API keys (Abliteration, Experiential, xAI Grok API)](#api-keys-abliteration-experiential-xai-grok-api)
- [Clouds: cloud environments, GitHub and connectors](#clouds-cloud-environments-github-and-connectors)
- [Automatic switching when a limit is reached](#automatic-switching-when-a-limit-is-reached)
- [Permissions and shared instructions](#permissions-and-shared-instructions)

## Where to manage accounts

Open **Settings** (gear at the bottom of the sidebar). The top of Settings lists your accounts, their usage and their reset times.

To add an account, go to the **Add account** section of Settings:

1. Choose the provider in the list: **Anthropic · Claude**, **OpenAI · ChatGPT**, **Google · Antigravity**, **xAI · Grok**, **Abliteration · API**, **Experiential · API** or **xAI · Grok API**.
2. Give it a name you will recognize (for example "Work" or "Personal").
3. Click **Add and sign in** (or **Sign in with ChatGPT** / **Sign in with Google** / **Sign in with Grok**; for API providers, paste the key and click **Connect API key**). Your browser opens on the provider's official sign-in page. Sign in, then come back to Apex: the account turns green with its verified email.

The first time you use a provider, Apex downloads and verifies its official engine automatically (a progress bar is shown). Nothing to install by hand.

Each account has an **Options** menu: rename it, change its letter and color, **Reconnect** it, or remove it. You can choose which account new conversations use by default.

The guided setup is always available again from **Settings > Guided setup > Open setup assistant**.

## Claude (Anthropic)

You need a Claude **Pro** or **Max** plan (Team and Enterprise seats with Claude Code also work).

- Choose **Anthropic · Claude**, click **Add and sign in**, and sign in with the account you want in the browser. Apex verifies the email automatically.
- If Claude shows a **sign-in code** instead of returning to Apex, open **Claude is showing a sign-in code?** under the account and paste the code there.
- **Several Claude accounts**: add one account per Claude login. Each one keeps its own sign-in and its own usage limits.
- If you already use the `claude` command in Terminal, the first Claude account can be **shared with the claude command on this Mac**: reconnecting it in Apex reconnects the terminal too. Additional accounts are isolated profiles that do not touch your terminal.

## ChatGPT and Codex (OpenAI)

You need a ChatGPT **Plus**, **Pro**, **Business** or **Enterprise** plan. No API key is needed: Codex uses your ChatGPT subscription.

- Choose **OpenAI · ChatGPT** and click **Sign in with ChatGPT**. Apex prepares the Codex engine if needed, then opens the official OpenAI sign-in page.
- If you already use Codex on this Mac, the first account can use the official ChatGPT sign-in already present.
- **Several ChatGPT accounts**: add one account per login; each keeps its own sign-in and limits.

## Google Antigravity (Gemini)

You need a **Google AI Pro** or **Ultra** plan.

- Choose **Google · Antigravity** and click **Sign in with Google**. The official Antigravity engine opens Google sign-in and then uses your subscription quota for conversations in Apex.
- **Several Google accounts**: add another Antigravity account. In the browser, pick a **different** Google account from those already connected. Each Google account has its own sign-in and quota, usable at the same time.
- The account card shows the Gemini quota used and when it resets.

## xAI Grok

You need a **SuperGrok**, **SuperGrok Heavy** or **X Premium+** subscription (or an xAI API key under **xAI · Grok API**).

- Choose **xAI · Grok** and click **Sign in with Grok**. Apex prepares the official pinned Grok engine if needed, opens the official xAI device-code sign-in page in your browser, and displays the verification code in the account card while waiting.
- **Several Grok accounts**: add another Grok account; each gets its own isolated `GROK_HOME` profile under Apex's data folder and never touches ambient `XAI_API_KEY` variables.

## API keys (Abliteration, Experiential, xAI Grok API)

For providers billed by API key:

- **Abliteration**: create an `ak_…` project key in the Abliteration console (button **Create my key in Abliteration**), then paste it.
- **Experiential**: paste your `xpl_…` key (button **My Experiential keys** opens the console).
- **xAI Grok API**: paste your `xai-…` key from `console.x.ai`. Apex verifies the key via `GET /v1/api-key` and loads your models via `GET /v1/models` without any billable generation.

Click **Connect API key**. Apex checks the models, credits and limits without a billable generation, then stores the key **encrypted on your Mac** (macOS Keychain). The provider hosts the model; tools (files, commands) still run on your Mac. API-key accounts are never selected by automatic failover, routines, or post-update resume, and require explicit confirmation before another conversation sends to them.

## Clouds: cloud environments, GitHub and connectors

Conversations in Apex run on **your Mac**. Each provider also offers its own cloud environments and external tool connectors (Slack, Gmail, Notion, GitHub, local MCP servers). Every signed-in account card in **Settings** shows a **Tools & Cloud** bar listing its detected connectors and local MCP servers, plus a **Configure** drawer with direct links to each provider's setup pages. You can also configure them right inside step 3 (**Workspace & Cloud**) of the setup assistant.

| Provider | Cloud & GitHub | Connectors & local MCP tools |
| --- | --- | --- |
| **Claude** | `claude.ai/code` onboarding (or **Choose cloud env** to save an `env_…` ID) | `claude.ai/settings/connectors` (Slack, Gmail, Notion, Drive…) + local `.claude.json` MCP servers. Click **Scan tools** to verify cloud access and load connector names. |
| **ChatGPT · Codex** | `chatgpt.com/codex/settings/environments` | `chatgpt.com/#settings/Connectors` + local MCP servers in `config.toml` (`[mcp_servers.<name>]`). |
| **Google Antigravity** | `antigravity.google.com` (Remote Agents projects + GitHub repo/specs) | Local MCP servers in `mcp_config.json` (openable directly from **Settings > Tools & Cloud > Configure**). |

Apex only reads server and connector names to display what each account is linked to: it never exposes credentials, env vars or tokens, and never launches a cloud task to check access.

The **Activity** panel (sidebar) shows the cloud sessions Apex knows about, separately from local work. A cloud session is shown as running only once it was actually launched, with its account and link.

## Automatic switching when a limit is reached

In **Settings**, under the account list:

- **When a Claude account hits its usage limit, continue automatically on another connected Claude account.**
- **If every connected Claude account is at its limit, continue on an available ChatGPT/Codex account.**

The first is off by default. The second is on by default but only applies once the first is turned on.

You can also switch a conversation by hand at any time from its account and model menus (account, provider, model, effort): Apex hands the context over to the new engine.

## Permissions and shared instructions

- **Default permissions** for new conversations are set in **Settings > Guided setup > Open setup assistant > Your workspace > Task permissions**: **Manual** (asks before edits and commands), **Accept edits**, **Plan** (explores and plans, changes nothing), **Auto** (Claude only, a classifier checks each action) or **No approvals**. Each conversation can change its own mode next to the message box. A Google account has its own **Permissions for new conversations** setting in Settings.
- **Claude connector safety**: an option asks before connector actions that send, pay, share or delete, even in No approvals mode.
- **Shared instructions**: Claude and Codex load a shared rules file (`RULES.md`) along with your own instructions. To customize it, copy the bundled file (**Settings > Shared instructions > Show in Finder**) to `~/Library/Application Support/Apex/RULES.md` and edit the copy: Apex then uses it instead (never edit the file inside Apex.app, an update replaces it). Changes apply when an engine session starts.
