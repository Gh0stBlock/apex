#!/usr/bin/env python3
"""Compact view of a saved Apex get_conversation_options result.

Usage: quotas.py <file>
Save the tool's JSON result to a file first, then run this to see, per account,
the status, the remaining share of each quota window with its reset time (UTC),
and the first models offered. API-billed accounts are flagged and should not be
used for orchestration work (they are charged per token).
"""
import json
import sys

if len(sys.argv) != 2:
    sys.exit("usage: quotas.py <saved get_conversation_options result>")

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)

print("as of", data.get("asOf"), "(resets in UTC)")
for account in data.get("accounts", []):
    if account.get("apiBilled"):
        print(f"{account['id']}: API-billed, do not use")
        continue
    quota = account.get("quota") or {}
    status = (quota.get("accountStatus") or {}).get("status")
    windows = []
    for window in quota.get("windows") or []:
        left = window.get("remainingPercent")
        left = "unknown" if left is None else f"{left:.0f}% left"
        windows.append(f"{window.get('label')} {left}, reset {(window.get('resetsAt') or '?')[:16]}")
    models = [m.get("value") or m.get("id") for m in account.get("models") or []]
    print(f"{account['id']} ({account.get('label')}, {account.get('provider')}): {status} | {' | '.join(windows) or 'quota unknown'}")
    print("   models:", ", ".join(str(m) for m in models[:5]))
