Transport check for a Google `/ship` round: no review, no gates, no subagents. It proves that the VM
holds the reviewed commit and makes the round's diffs itself. Repository `{{REPO}}`, branch `{{BRANCH}}` at `{{HEAD}}`, base `{{BASE}}`.
Use it with `verify-in-google-cloud.py --prompt <this file>` after a change to the transport code, and never with
`--round`: its LEDGER line is a fixed placeholder that must never reach the ledger.

1. In the repository checkout, run exactly these setup commands, in order. Stop at the first one that fails:
{{SETUP_COMMANDS}}
2. Then run each of these and keep its output (a file that does not exist is `absent`):
   - `git rev-parse HEAD`
   - `sha256sum /tmp/ship-review/branch.diff` and `wc -c < /tmp/ship-review/branch.diff`
   - `sha256sum /tmp/ship-review/fixes.diff`
   - `sha256sum /tmp/ship-review/fix.diff`
   - `git for-each-ref --format='%(refname) %(objectname)' refs/remotes/ship-review`

Do not review the code, do not install anything, do not launch subagents.

Put your complete final response between the exact standalone lines `FINAL_REPORT_START` and `FINAL_REPORT_END` (never write those two markers anywhere else). Inside them, exactly these lines, in this order:
POINTS : none
REJECTIONS : none
HEAD=<git rev-parse HEAD>
BRANCH_DIFF_SHA256=<sha256 or absent>
BRANCH_DIFF_BYTES=<bytes or absent>
FIXES_DIFF_SHA256=<sha256 or absent>
FIX_DIFF_SHA256=<sha256 or absent>
FETCHED_REF=<the for-each-ref output, or none>
FAILED_STEP=<none, or the command that failed with its error>
ROUND REPORT
LEDGER grade={{GRADE_LETTER}} gates=pass bugproof=0/0 fixproof=0/0 important=0 bm=0 s=0 nits=0 rejected=0 preexisting=0 scope={{SCOPE}} verdict=empty models={{MODELS_LABEL}}
END OF REPORT
{{PAYLOAD_BLOCKS}}
