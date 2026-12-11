Run test shard {{SHARD_INDEX}}/{{SHARD_TOTAL}} in Google Antigravity Cloud on `{{REPO}}`, branch `{{BRANCH}}` (HEAD `{{HEAD}}`, base `{{BASE}}`).
Do NOT edit source files, do NOT commit, do NOT push, do NOT merge, do NOT read `.env*` or secrets. NEVER run `rm` with unvalidated shell variables. No em dash (U+2014).

Step 1 (setup):
{{SETUP_COMMANDS}}
Install dependencies with {{INSTALL_COMMAND}} when `node_modules` is missing or the diff changes the package manifest or the lockfile.

Step 2 (test shard):
Run `{{TEST_COMMAND}}` restricted to shard {{SHARD_INDEX}} of {{SHARD_TOTAL}} with the test runner's own shard option (`--shard={{SHARD_INDEX}}/{{SHARD_TOTAL}}` for Vitest and Jest; put `--` before it when the package manager needs one to pass options through), synchronously to completion (with `NotificationTimeoutSeconds=900`). Record the exact exit code, test files passed and total, tests passed and total, and every failed test file.

Step 3 (base comparison, ONLY if a test file failed):
If the exit code is not 0, create `/tmp/base` (`git worktree add --detach /tmp/base {{BASE}}`, and link `node_modules` unless the package manifest or the lockfile changed), run `{{TEST_FILES_COMMAND}} <failed files>` in `/tmp/base`, and classify each failed file as `regression` (passes on the base, or is a new file) or `pre-existing` (also fails on the base).

Step 4 (output):
Put ONLY your short result between the standalone lines `FINAL_REPORT_START` and `FINAL_REPORT_END`:
- First line:
  `SHARD_RESULT shard={{SHARD_INDEX}}/{{SHARD_TOTAL}} exit=<int> files=<passed>/<total> tests=<passed>/<total> regressions=<comma-separated-files-or-none> preexisting=<comma-separated-files-or-none>`
- If a regression failed, add 3 to 8 lines of exact failure output (`file:line` and the assertion error).
{{PAYLOAD_BLOCKS}}
