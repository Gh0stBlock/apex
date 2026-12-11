Infrastructure and static gates check in Google Antigravity Cloud on `{{REPO}}`, branch `{{BRANCH}}` (HEAD `{{HEAD}}`, base `{{BASE}}`).
Do not edit tracked files after the checkout or patch setup, do not commit, do not push, do not merge, do not read `.env*` or secrets. No em dash (U+2014). Reply in {{LANGUAGE}}, short, keeping the markers below exactly as written, then stop.

1. Run setup:
{{SETUP_COMMANDS}}
   Install dependencies with {{INSTALL_COMMAND}} when `node_modules` is missing or the diff changes the package manifest or the lockfile.
2. Report `node -v`, the package manager's version, `git rev-parse --short HEAD`, and `git cat-file -e {{BASE}}^{commit} && echo base-present || echo base-absent`.
3. Run {{GATES}}, except the full test command (the related tests below replace it, or the shard VMs run it). For each: pass or fail, exact counts (errors, warnings) and the first failing lines if red (compare with `/tmp/base` to mark `regression` or `pre-existing`).
{{INLINE_FULL_TEST_STEP}}
4. Put your final response between the standalone lines `FINAL_REPORT_START` and `FINAL_REPORT_END`, containing:
   - `ROUND REPORT`
   - `LEDGER grade={{GRADE_LETTER}} gates=<pass|fail> smoke=checks-only scope=checks verdict=<empty|non-empty> models={{MODELS_LABEL}}`
   - A short gate summary
   - `END OF REPORT`
   Set `gates=pass verdict=empty` only when every gate has zero regressions.
{{PAYLOAD_BLOCKS}}
