Infrastructure and static gates check of this cloud environment on {{REPO}}, branch {{BRANCH}}
(HEAD {{HEAD}}, base {{BASE}}). Do not edit tracked files, do not commit, do not push.
Reply in {{LANGUAGE}}, short, without the em dash character (U+2014), keeping the markers below exactly as written, then stop.

1. `bash .ship-cloud/install.sh` with a 10 minute timeout. Report its last 5 lines.
2. Report `node -v`, the package manager's version, `head -1 ~/.claude/CLAUDE.md` and
   `git status --short --untracked-files=no | head -5`.
3. Run {{GATES}}, each with a 10 minute timeout. For each one: pass or fail, the counts (errors,
   warnings, tests passed and failed) and the first failing lines when it fails. For every red gate, run
   the same gate on `/tmp/base` (`git worktree add /tmp/base {{BASE}}`, symlink `node_modules` unless
   the package manifest or the lockfile changed) and label each failure `regression` or `pre-existing`.
4. Report `git cat-file -e {{BASE}}^{commit} && echo base-present || echo base-absent` and
   `wc -l /tmp/ship-cloud/branch.diff`.
5. Your reply is ONE final message, in this order, each on its own line:
   `ROUND REPORT`
   `LEDGER grade=<letter of the risk grade below, C if unavailable> gates=<pass|fail> smoke=checks-only scope=checks verdict=<empty|non-empty> models=none`
   one short line per result of steps 1 to 4
   `END OF REPORT`
   Set `gates=pass verdict=empty` only when every gate of step 3 has zero regressions. Never write `ROUND REPORT` or `END OF REPORT` anywhere else.

Risk grade computed locally:
{{GRADE}}
