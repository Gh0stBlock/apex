# Trademark and Branding Policy

Apex is distributed under the Functional Source License (`FSL-1.1-ALv2`, see [LICENSE](LICENSE)). While the license grants broad rights to read, audit, modify, and use the code internally (including at work), it does **not** grant rights to use the Apex name, icon, or official build identifiers to represent a modified build or fork.

## What You Can Do

- Refer accurately to Apex when describing compatibility, modules, or forks (for example, "Built on Apex" or "A fork of Apex").
- Build and run Apex from source for your own or your organization's internal use.
- Write and share optional modules under `src/modules/custom/` that plug into Apex's module registry.

## What Forks and Modified Builds Must Change

If you redistribute a modified version or fork of Apex (for any Permitted Purpose under `LICENSE`), you must:

1. Change the application display name (`productName` in `electron-builder.yml` and `appName` in `src/core/config.ts`).
2. Change the macOS and iOS bundle identifiers (`appId` in `electron-builder.yml` and `APEX_BUNDLE_ID` in `iphone/ios/project.yml`).
3. Replace the application icon (`build/icon.svg`, `build/icon.icns`, and iOS `AppIcon`).
4. Keep `OFFICIAL_BUILD` set to `false` (default in source) so your builds never report to Apex's official update or telemetry endpoints.

## Official Builds

Official signed macOS and iOS builds are published exclusively from this repository's Releases and official distribution channels.
