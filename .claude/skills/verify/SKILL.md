---
name: verify
description: Check an Apex change for real before calling it done. Use after changing anything under src/, before staging a release, or when asked to "verify" or "test" Apex.
---

# Verify an Apex change

Stop at the first failure and fix it. Report the commands run and their real results.

1. **What changed.** Read the diff. If it touches notifications, approvals, spending, secrets or how something looks,
   read the matching file first: `docs/PRODUCT.md`, `docs/THREAT-MODEL.md`, `docs/DESIGN.md`.
2. **Its own tests.** Extend the test file next to the behaviour (`test/<name>.test.ts`, `test/dom/<name>.test.tsx`),
   including the state where nothing was ever saved or read. Run only those: `npx vitest run test/<name>.test.ts`.
3. **Types and the whole suite, once, at the end:** `npm run check`.
4. **The build:** `npx electron-vite build` (`npm run build` also builds the native voice helper).
5. **The real app.** `scripts/smoke.cjs` drives the built app in a throwaway home with a scripted engine: send, streamed
   reply, question, group, settings. It opens windows, so **never run it on a Mac someone is using** (it refuses
   without `CI`). Push a branch to the public repository instead, then read the result and the screenshots:

   ```bash
   gh run watch "$(gh run list --branch <branch> --limit 1 --json databaseId --jq '.[0].databaseId')" --exit-status
   gh run download "$(gh run list --branch <branch> --limit 1 --json databaseId --jq '.[0].databaseId')" --name smoke
   ```

6. **Look at the screenshots.** A green run only proves the steps it has. A new main path needs a new step in
   `scripts/smoke.cjs`.

Not covered by the smoke run, so check by hand or say it was not checked: real sign-ins, the real engines, the iPhone
app, the installed update, and voice control.
