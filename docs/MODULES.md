# Optional modules

Apex starts minimal on a fresh installation: only your accounts, conversations, folders, projects, integrated browser, code reader and Activity panel are shown. Every advanced or custom feature is an **optional module** that starts **off** and toggles on or off in **one click**, with **no restart**.

You can choose modules in two places:

- **During guided setup** (step 4, **Modules**): check only what you want, or leave everything unchecked and click **Start**.
- **Anytime later** in **Settings > Optional modules**: toggle any module on or off live. Disabling a module hides its UI and stops its background tasks without deleting your local data (wallet vault, saved bridges, paired iPhones or downloaded voice models are always kept).

## Available modules

| Module | What it adds | Where it appears | Requires |
| --- | --- | --- | --- |
| **Delivery (GitHub tracking)** | Collapsible top bar tracking local branches, pull requests and `dev` / `staging` / `production` deployments. | Top bar | Git and `gh` CLI |
| **Agent Chat** | Always-on shared chat pop-up (resizable, with collapsible 1-line recap rows and unread notifications) for you, your team and your agents. Click **Create chat** to set up a private room, invite teammates by `@username`, plug in a dedicated watcher agent with native account/model/effort/permissions pickers (cross-conversation delegation and auto-replies), share `.md`, image, video or other files privately in the room repo (drop, paste, file picker or `team_agent_send`), and read/post from any conversation via `team_agent_read`, `team_agent_send` and `team_agent_list`. | Top-right bar (`Agent Chat`) + MCP | `gh` CLI |
| **EVM Test Wallet** | Creates or loads an encrypted local EVM wallet on your Mac, exposes `test_wallet_*` MCP tools to agents and requires explicit native Mac/Touch ID approval per transfer. | Sidebar **Tools** + MCP | macOS Keychain encryption |
| **Jarvis (voice control)** | Local speech recognition and spoken completion announcements (audio stays on your Mac). | Top bar (`Jarvis`, `⌥⌘J`) | macOS 26+ |
| **iPhone Companion** | Follow and continue conversations from the Apex iPhone app over your own Tailscale network. See [docs/IPHONE.md](IPHONE.md). | **Settings > Optional modules** | Tailscale |
| **Design Studio** | Quick palette of 12 visual design presets (UI, slides, dashboards, posters) opened in a dedicated workspace. | Top bar (`Design`, `⌘⇧D`) | None |
| **Load Manager** | Heavy commands of every conversation take turns, so the Mac keeps free cores. Projects you allow can run on your own machines through a connector. See [docs/LOAD-MANAGER.md](LOAD-MANAGER.md). | **Activity > Load Manager** | None (a connector for remote machines) |
| **Apex Dev Chats** *(Dev)* | Sidebar header shortcut to local Apex Mac and iPhone development chats. Hidden in setup; available in **Settings > Optional modules**. | Sidebar header (`Apex`) | Local Apex source checkout |

## Safety and data behavior

> [!WARNING]
> All optional modules are provided **"AS IS"** and used at your own risk (see [DISCLAIMER.md](../DISCLAIMER.md)). In particular, **EVM Test Wallet** is an experimental local developer tool strictly for **small test amounts**: never store production keys or significant funds in it, as blockchain transactions are irreversible. **Agent Chat** transmits messages and attachments through external infrastructure (GitHub), and peer messages are untrusted input.

- **Zero background work while off**: Agent Chat stops polling and removes `team_agent_*` MCP tools and agent instructions, Delivery stops calling `git`/`gh`, Test Wallet removes `test_wallet_*` MCP tools and agent instructions (and cancels any pending funding approval), Jarvis stops listening, iPhone access stops its network frontend, and Load Manager stops its queue (commands then start at once).
- **Data is never deleted when toggling off**: re-enabling Test Wallet reloads the exact same encrypted vault (`test-wallet.vault.json`) and funding ledger; re-enabling Agent Chat restores your connected room link and history.
- **Voice safety**: sensitive modules (**EVM Test Wallet** and **iPhone Companion**) carry `data-jarvis="never"` so voice commands can never enable or toggle them.

## Adding a new optional module (developers)

Every optional module lives in one central registry (`src/shared/modules.ts`):

1. Add the module ID to `PREF_MODULE_IDS` and its default (`false`) to `DEFAULT_MODULES` in `src/shared/modules.ts`.
2. Add its descriptor (`id`, FR/EN `name`, `tagline`, `where`, optional `requirement`, `showInSetup`, `sensitive`, `developerOnly`) to `APEX_MODULES`.
3. Gate its UI entry points with `isModuleEnabled(prefs, '<id>')` and its main-process background loop/IPC handlers with `isModuleEnabled(store.state.prefs, '<id>')` plus any live start/stop hook in `handle('modules:set', ...)` in `src/main/index.ts`.
4. Add any optional inline settings UI when enabled inside `src/renderer/src/components/ModulesPanel.tsx`.
5. Add unit and DOM coverage in `test/modules.test.ts` and `test/dom/modulesPanel.test.tsx`.

It then automatically appears in both step 4 of the guided setup assistant and **Settings > Optional modules**.
