#!/usr/bin/env python3
"""Report reader for `mission-in-cloud.sh collect` (MISSION_WAITER) when the task ran in Codex Cloud: prints the report saved by codex-cloud.cjs."""
import os
import re
import sys

session = sys.argv[-1]
file = os.path.join(os.environ.get("CODEX_CLOUD_TASKS", ""), session + ".report.md")
if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", session) or not os.path.isfile(file):
    sys.exit(2)
print(open(file, encoding="utf8").read())
