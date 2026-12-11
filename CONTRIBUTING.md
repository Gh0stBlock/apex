# Contributing and Building on Top of Apex

Apex is architected as a **minimal, stable Core** plus **self-contained, opt-in Modules** so you can build your own features or company-internal workflows on top of Apex and still pull upstream Core updates cleanly without merge conflicts.

## Building Custom Modules (Fork-Friendly Pattern)

Do **not** wire custom features directly into `src/main/index.ts`, `src/main/browserMcp.ts`, `src/preload/index.ts`, `Conversation.tsx`, or `Sidebar.tsx`.

Instead:

1. Create your module folder under `src/modules/custom/<your-module>/`:
   - `manifest.ts`: module metadata (`defaultEnabled: false`, localized name/tagline, declared UI slots).
   - `main.ts`: optional lazy-loaded main-process lifecycle (`activate(ctx)` / `deactivate()`) using scoped IPC (`ctx.ipc.handle`), dynamic MCP tools (`ctx.mcp.registerTools`), prompt instructions (`ctx.instructions.contribute`), and events (`ctx.events.subscribe`).
   - `renderer.tsx`: optional lazy-loaded UI slot components (rendered inside `<ModuleSlot />` with automatic `ErrorBoundary` isolation).
2. Register your module (and optional branding/category overrides via `LOCAL_CONFIG`) in **`src/modules/local.ts`**.
   - Upstream keeps `src/modules/local.ts` empty and **never modifies it**, so `git pull upstream main` stays conflict-free.
   - Any new upstream optional module defaults to `defaultEnabled: false` (zero UI, zero MCP tools, zero IPC handlers, zero timers when OFF), so upstream updates never break your custom product.

## Local Verification

Requirements: Apple Silicon Mac, Node.js 22, Xcode 26 (for native voice helper and iOS app).

```bash
npm ci
npm run check:all          # typecheck + Mac tests + iPhone bridge tests + iOS logic checks
npm run build              # Vite build for main, preload and renderer
```

## Pull Requests and Contribution License

By submitting a pull request to this repository, you agree that your contribution is licensed under the repository's [LICENSE](LICENSE) (`FSL-1.1-ALv2`, converting to `Apache-2.0` after two years) and may be included in official builds and future releases under the same or a more permissive open-source license.

Please keep PRs focused, include unit/DOM tests for behavioral changes, and avoid introducing any new telemetry keys without updating [PRIVACY.md](PRIVACY.md) and `test/telemetry.test.ts`.
