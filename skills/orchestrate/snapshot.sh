#!/bin/bash
# Read-only snapshot for /orchestrate: integration branch head, open and recent PRs,
# cloud review rounds running on this machine, last /ship ledger lines, free disk.
#
# Usage: snapshot.sh [owner/repo ...]
#   Repos: the arguments, else $ORCHESTRATE_REPOS (space separated), else the /ship setting
#   githubRepo, else the current directory's GitHub repo.
# Settings come from the /ship settings file through ../ship/scripts/ship-config.cjs when the
# ship skill is installed next to this one; the environment overrides them:
#   INTEGRATION_BRANCH  branch work merges into (else setting baseBranch, else dev)
#   SHIP_LEDGER         /ship round ledger (else <runsDir>/ledger.tsv from the settings)
set -u
here="$(cd "$(dirname "$0")" && pwd)"
ship_config="$here/../ship/scripts/ship-config.cjs"
# Run a command with a timeout in seconds, without needing GNU coreutils.
t() { perl -e 'alarm shift; exec @ARGV or exit 127' "$@"; }
setting() { [ -f "$ship_config" ] && command -v node >/dev/null 2>&1 && t 10 node "$ship_config" get "$1" 2>/dev/null; }

branch="${INTEGRATION_BRANCH:-$(setting baseBranch || true)}"
branch="${branch:-dev}"
ledger="${SHIP_LEDGER:-}"
if [ -z "$ledger" ]; then
  runs_dir="$(setting runsDir || true)"
  [ -n "$runs_dir" ] && ledger="$runs_dir/ledger.tsv"
fi

if [ $# -eq 0 ]; then
  if [ -n "${ORCHESTRATE_REPOS:-}" ]; then
    # shellcheck disable=SC2086
    set -- $ORCHESTRATE_REPOS
  else
    current="$(setting githubRepo || true)"
    [ -n "$current" ] || current="$(t 20 gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null || true)"
    [ -n "$current" ] || { echo "No repo given: pass owner/repo, set ORCHESTRATE_REPOS, or run inside a GitHub checkout." >&2; exit 2; }
    set -- "$current"
  fi
fi

echo "== $(date '+%Y-%m-%d %H:%M %Z'), disk free $(df -h "$HOME" | awk 'END{print $4}')"
for repo in "$@"; do
  echo "== $repo, $branch $(t 25 gh api "repos/$repo/commits/$branch" --jq '.sha[0:9] + " " + (.commit.message | split("\n")[0])' 2>/dev/null || echo 'UNREADABLE')"
  echo "-- open PRs (CI: ok/failed/pending)"
  t 40 gh pr list --repo "$repo" --state open --limit 40 \
    --json number,title,headRefName,headRefOid,baseRefName,isDraft,mergeable,reviewDecision,author,statusCheckRollup --jq '
    .[] | (.statusCheckRollup | map(.state // .conclusion // "")) as $s
    | ($s | map(select(. == "SUCCESS" or . == "NEUTRAL" or . == "SKIPPED")) | length) as $ok
    | ($s | map(select(. == "FAILURE" or . == "ERROR" or . == "CANCELLED" or . == "TIMED_OUT" or . == "ACTION_REQUIRED" or . == "STARTUP_FAILURE")) | length) as $ko
    | "#\(.number) -> \(.baseRefName) \(.headRefName) \(.headRefOid[0:9]) \(if .isDraft then "draft " else "" end)\(.mergeable) ci=\($ok)/\($ko)/\(($s | length) - $ok - $ko) review=\(if (.reviewDecision // "") == "" then "none" else .reviewDecision end) by=\(.author.login)"' \
    || echo "UNREADABLE (gh failed or timed out)"
  echo "-- last merges into $branch"
  t 30 gh pr list --repo "$repo" --base "$branch" --state merged --limit 5 --json number,title,mergedAt,mergeCommit \
    --jq '.[] | "#\(.number) \(.mergeCommit.oid[0:9]) \(.mergedAt) \(.title)"' || echo "UNREADABLE"
done

echo "== cloud review rounds running on this machine (pid, age)"
ps -axo pid=,etime=,command= | grep -E '^ *[0-9]+ +[0-9:-]+ +[^ ]*([Pp]ython[0-9.]*|bash|zsh|sh|node) +[^ ]*/(verify-in-cloud|verify-in-google-cloud|wait-cloud-report|run-in-cloud|run-in-google-cloud)\.' \
  | sed -E 's# [^ ]*([Pp]ython[0-9.]*|bash|zsh|sh|node) +[^ ]*/# #' | cut -c1-260 | grep . || echo "none"

echo "== last /ship ledger lines"
if [ -n "$ledger" ] && [ -f "$ledger" ]; then
  tail -n 8 "$ledger" | awk -F'\t' '{v="";for(i=1;i<=NF;i++) if($i ~ /^(grade|gates|bm|s|verdict)=/) v=v" "$i; print $1, $2, "R"$4, $3 v, $NF}'
else
  echo "none (set SHIP_LEDGER to the /ship ledger.tsv to show it)"
fi
