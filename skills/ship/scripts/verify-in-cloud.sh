#!/bin/zsh
# Run one /ship review round (gates + review agents) of a branch in a Claude Code cloud session instead of
# on the local machine.
#
#   verify-in-cloud.sh [--account id] [--models default|opus-only] [--scope full|fixes]
#                      [--fixed-since commit] [--base ref] [--skip-preflight] [--continue reason]
#                      [--dry-run] [--render-prompt-only] [--prompt file] [--protocol file] <worktree> [round-file]
#
# --models: default (the protocol's routing, Opus only since 2026-12-22) or opus-only (kept for old callers, same thing).
# --scope: full (default) or fixes (needs --fixed-since; gates + proofs + focused review of fixes.diff and its siblings).
# --fixed-since: the commit sent to the previous round; uploads fix.diff (for ship-proof.mjs) and fixes.diff (Fix-Diff review).
# --base: the ref the branch is reviewed against (default: <remote>/<baseBranch> of the settings); a branch stacked
#   on another one passes the parent branch.
# Runs the local pre-ship-check.mjs (static checks + local ship-proof.mjs gate on listed tests) before uploading,
#   unless --skip-preflight or the smoke prompt.
# --render-prompt-only: print the prompt and exit, with no fetch, no pre-flight and no account (tests, proofs).
# --continue: required from review round <roundCap>+1 on (round from the round file's name, round-<N>.md, or its
#   "Round N" line); prints LEDGER_CONTINUE=continue=<reason>, the column the ledger row carries before the commit.
# --prompt / --protocol: another prompt template or protocol text (for example a candidate text replayed on a
#   benchmark before it replaces the live one).
# The known-issues file travels whole in .ship-cloud/ (cloud-install.sh puts it in /tmp/ship-triage/): the triage
#   greps it by the file and symbol of each finding, it costs no prompt tokens.
# Settings: ship-config.cjs (SHIP_CONFIG or ~/.ship/config.json).
set -euo pipefail

HERE=${0:A:h}
SKILL_DIR=${HERE:h}
source "$HERE/account.sh"

CFG_SH=$(node -e '
const c = require(process.argv[1]).loadConfig();
const q = (s) => "'"'"'" + String(s).replace(/'"'"'/g, "'"'"'\\'"'"''"'"'") + "'"'"'";
const v = {
  CFG_BASE_REF: c.baseRef, CFG_REMOTE: c.remote, CFG_BASE_BRANCH: c.baseBranch, CFG_KNOWN: c.knownIssuesFile,
  CFG_LANG: c.language, CFG_CAP: c.roundCap, CFG_REPO: c.githubRepo, CFG_SRC: c.sourceDir,
  CFG_GATES: [...c.gates.static, c.gates.test].filter(Boolean).map((g) => "`" + g + "`").join(", "),
  CFG_TEST: c.gates.test, CFG_RELATED: c.gates.relatedTests, CFG_TESTFILES: c.gates.testFiles,
  CFG_RUNNER: c.proof.runner, CFG_INSTALL: c.install.command, CFG_POST: c.install.postCommand,
  CFG_PROTECTED: c.protectedBranches.join(" "),
};
for (const [k, val] of Object.entries(v)) console.log(k + "=" + q(val));
' "$HERE/ship-config.cjs") || exit 1
eval "$CFG_SH"

PROMPT_FILE=$SKILL_DIR/prompts/claude/verify.md
PROTOCOL_FILE=$SKILL_DIR/protocol.md
DRY=0 RENDER=0 ACCOUNT_SELECTOR= FIXED_SINCE= SCOPE=full MODELS_MODE=default BASE_REF=$CFG_BASE_REF SKIP_PREFLIGHT=0 CONTINUE=

while [[ ${1:-} == --* ]]; do
  case $1 in
    --dry-run) DRY=1; shift ;;
    --render-prompt-only) RENDER=1; SKIP_PREFLIGHT=1; shift ;;
    --skip-preflight) SKIP_PREFLIGHT=1; shift ;;
    --account) ACCOUNT_SELECTOR=${2:?missing account}; shift 2 ;;
    --models) MODELS_MODE=${2:?missing models mode}; shift 2 ;;
    --prompt) PROMPT_FILE=${2:A}; shift 2 ;;
    --protocol) PROTOCOL_FILE=${2:A}; shift 2 ;;
    --scope) SCOPE=${2:?missing scope}; shift 2 ;;
    --fixed-since) FIXED_SINCE=${2:?missing commit}; shift 2 ;;
    --base) BASE_REF=${2:?missing ref}; shift 2 ;;
    --continue) CONTINUE=${2:?missing reason}; shift 2 ;;
    *) print -u2 "unknown option $1"; exit 1 ;;
  esac
done

DIR=${1:?usage: verify-in-cloud.sh [--account account] [--models default|opus-only] [--scope full|fixes] [--fixed-since commit] [--base ref] [--dry-run] <worktree> [round-file]}
INTENT_FILE=${2:-}
if [[ -n $INTENT_FILE ]]; then
  INTENT_FILE=${INTENT_FILE:A}
  [[ -f $INTENT_FILE ]] || { print -u2 -r -- "round file not found: $INTENT_FILE"; exit 1; }
fi
[[ -f $PROMPT_FILE ]] || { print -u2 -r -- "prompt not found: $PROMPT_FILE"; exit 1; }
[[ -f $PROTOCOL_FILE ]] || { print -u2 -r -- "protocol not found: $PROTOCOL_FILE"; exit 1; }
[[ $SCOPE == (full|fixes) ]] || { print -u2 -r -- "--scope: full or fixes"; exit 1; }
[[ $MODELS_MODE == (default|opus-only) ]] || { print -u2 -r -- "--models: default or opus-only"; exit 1; }
[[ $SCOPE == full || -n $FIXED_SINCE ]] || { print -u2 -r -- "--scope fixes needs --fixed-since"; exit 1; }
IS_SMOKE=0
[[ ${PROMPT_FILE:t} == smoke.md ]] && IS_SMOKE=1

# Keep background git maintenance and auto-gc from changing .git in the middle of the upload of a shared worktree.
export GIT_CONFIG_COUNT=2
export GIT_CONFIG_KEY_0=maintenance.auto
export GIT_CONFIG_VALUE_0=false
export GIT_CONFIG_KEY_1=gc.auto
export GIT_CONFIG_VALUE_1=0

cd "$DIR"
git rev-parse --is-inside-work-tree >/dev/null

# Rounds past the cap need a written reason. Smoke rounds are checks only.
ROUND=
if [[ -n $INTENT_FILE ]]; then
  [[ ${INTENT_FILE:t} =~ '^round-([0-9]+)' ]] && ROUND=$match[1]
  [[ -n $ROUND ]] || ROUND=$(grep -m1 -oiE '^#{0,3} *round +[0-9]+' "$INTENT_FILE" | grep -oE '[0-9]+$' || true)
fi
CONTINUE_COL=
if [[ -n $CONTINUE ]]; then
  CONTINUE=$(print -r -- "$CONTINUE" | tr '\t\r\n=' '   :' | sed -E 's/ +/ /g; s/^ //; s/ $//')
  [[ -n $CONTINUE ]] || { print -u2 -r -- "--continue needs a reason"; exit 1; }
  CONTINUE_COL="continue=${CONTINUE[1,200]}"
fi
if (( ! IS_SMOKE )) && [[ -z $ROUND ]]; then
  print -u2 -r -- "NOTE: round unknown (no round-<N>.md file name and no \"Round N\" line): the $CFG_CAP-round cap is not checked."
fi
if (( ! IS_SMOKE )) && [[ -n $ROUND ]] && (( ROUND > CFG_CAP )) && [[ -z $CONTINUE_COL ]]; then
  print -u2 -r -- "Round $ROUND is past the $CFG_CAP-round cap. Stop and report the churn to the owner, or relaunch with --continue \"<reason>\" (written to the ledger row)."
  exit 1
fi
if [[ -n $FIXED_SINCE ]]; then
  FIXED_SINCE=$(git rev-parse --verify -q "$FIXED_SINCE^{commit}") || { print -u2 -r -- "--fixed-since: unknown commit"; exit 1; }
fi

BRANCH=$(git branch --show-current)
if (( ! IS_SMOKE )) && [[ -n $BRANCH ]] && (( ${${(s: :)CFG_PROTECTED}[(Ie)$BRANCH]} )); then
  print -u2 -r -- "Refusing to run /ship directly on the protected branch $BRANCH: work on a feature branch."
  exit 1
fi

UNTRACKED=$(git ls-files --others --exclude-standard)
if [[ -n $UNTRACKED ]]; then
  print -u2 "Untracked files would not be uploaded. git add or commit them first:"
  print -u2 -- "${UNTRACKED//$'\n'/$'\n'  }"
  exit 1
fi

(( RENDER )) || git fetch -q "$CFG_REMOTE" "$CFG_BASE_BRANCH" 2>/dev/null || print -u2 "git fetch failed, using the local $CFG_BASE_REF"
HEAD_SHA=$(git rev-parse --short HEAD)
git rev-parse --verify -q "$BASE_REF^{commit}" >/dev/null || { print -u2 -r -- "--base: unknown ref $BASE_REF"; exit 1; }
BASE=$(git merge-base HEAD "$BASE_REF")
SHORTSTAT=$(git diff --shortstat "$BASE")
SLUG=$CFG_REPO
if [[ -z $SLUG ]]; then
  # owner/repo only: the remote URL itself may carry a token and is never printed.
  SLUG=$(git remote get-url "$CFG_REMOTE" 2>/dev/null | sed -E 's#\.git$##; s#^.*[:/]([^/]+/[^/]+)$#\1#' || true)
fi
SLUG=${SLUG:-$(basename "$(git rev-parse --show-toplevel)")}

# Local pre-flight (static checks + local ship-proof.mjs gate) before spending a cloud session.
if (( ! SKIP_PREFLIGHT && ! IS_SMOKE )); then
  PREFLIGHT_ARGS=(--repo "$DIR" --base "$BASE")
  [[ -n $INTENT_FILE ]] && PREFLIGHT_ARGS+=(--intention "$INTENT_FILE")
  [[ -n $FIXED_SINCE ]] && PREFLIGHT_ARGS+=(--fixed-since "$FIXED_SINCE")
  node "$HERE/pre-ship-check.mjs" "${PREFLIGHT_ARGS[@]}"
fi

if [[ -n $INTENT_FILE ]]; then
  INTENTION=$(<"$INTENT_FILE")
else
  INTENTION="(none given: infer it from the commit messages and say so in the report)"
fi

PROTOCOL_TEXT=$(<"$PROTOCOL_FILE")
if [[ $MODELS_MODE == opus-only ]]; then
  PROTOCOL_TEXT=${PROTOCOL_TEXT//Fable 5.2 high/Opus xhigh}
fi

PROMPT=$(<"$PROMPT_FILE")
if [[ $BASE_REF != "$CFG_BASE_REF" ]]; then
  PROMPT="This PR is stacked on $BASE_REF: wherever the protocol says the base branch, read the base ${BASE:0:9} and git diff ${BASE:0:9}. What the base already holds is pre-existing, out of this review.

$PROMPT"
fi
KNOWN="(none: no known-issues file is uploaded with this round)"
if [[ -s $CFG_KNOWN ]]; then
  KNOWN="the whole file ($(grep -c '^- ' "$CFG_KNOWN" || true) entries, oldest first, newest at the bottom) is at \`/tmp/ship-triage/known-issues.md\`"
fi
GRADE=$(node "$HERE/risk-grade.mjs" --repo "$DIR" --base "$BASE" 2>&1) || GRADE="(risk grade unavailable: $GRADE)"
PROMPT=${PROMPT//\{\{REPO\}\}/$SLUG}
PROMPT=${PROMPT//\{\{BRANCH\}\}/${BRANCH:-detached HEAD}}
PROMPT=${PROMPT//\{\{HEAD\}\}/$HEAD_SHA}
PROMPT=${PROMPT//\{\{BASE\}\}/${BASE:0:9}}
PROMPT=${PROMPT//\{\{BASE_REF\}\}/$BASE_REF}
PROMPT=${PROMPT//\{\{SHORTSTAT\}\}/${SHORTSTAT# }}
PROMPT=${PROMPT//\{\{SCOPE\}\}/$SCOPE}
PROMPT=${PROMPT//\{\{MODELS_MODE\}\}/$MODELS_MODE}
PROMPT=${PROMPT//\{\{LANGUAGE\}\}/$CFG_LANG}
PROMPT=${PROMPT//\{\{GATES\}\}/$CFG_GATES}
PROMPT=${PROMPT//\{\{TEST_COMMAND\}\}/$CFG_TEST}
PROMPT=${PROMPT//\{\{RELATED_TESTS_COMMAND\}\}/$CFG_RELATED}
PROMPT=${PROMPT//\{\{TEST_FILES_COMMAND\}\}/$CFG_TESTFILES}
PROMPT=${PROMPT//\{\{SOURCE_DIR\}\}/$CFG_SRC}
PROMPT=${PROMPT//\{\{PROOF_RUNNER\}\}/$CFG_RUNNER}
PROMPT=${PROMPT//\{\{INTENTION\}\}/$INTENTION}
PROMPT=${PROMPT//\{\{KNOWN_ISSUES\}\}/$KNOWN}
PROMPT=${PROMPT//\{\{GRADE\}\}/$GRADE}
PROMPT=${PROMPT//\{\{PROTOCOL\}\}/$PROTOCOL_TEXT}

# Fail fast if any template placeholder remained unexpanded.
UNEXPANDED=$(print -r -- "$PROMPT" | grep -oE '\{\{[A-Z0-9_]+\}\}' | sort -u || true)
if [[ -n $UNEXPANDED ]]; then
  print -u2 "Unexpanded template placeholder(s) in prompt: ${UNEXPANDED//$'\n'/, }"
  exit 1
fi

if (( RENDER )); then
  print -r -- "ROUND=${ROUND:-unknown}"
  [[ -n $CONTINUE_COL ]] && print -r -- "LEDGER_CONTINUE=$CONTINUE_COL"
  print -r -- "$PROMPT"
  exit 0
fi

load_cloud_account "$ACCOUNT_SELECTOR" || exit 1
if (( DRY )); then
  print -r -- "Claude account: $ACCOUNT_LINE; environment: $ENV_ID; models: $MODELS_MODE; scope: $SCOPE; round: ${ROUND:-unknown}"
  [[ -n $CONTINUE_COL ]] && print -r -- "LEDGER_CONTINUE=$CONTINUE_COL"
  print -r -- "$PROMPT"
  exit 0
fi

ORG=$(claude auth status 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).orgId||"")}catch{}})')
if [[ -n $EXPECTED_ORG && $ORG != "$EXPECTED_ORG" ]]; then
  print -u2 "The selected profile is signed in to org ${ORG:-none}, expected $EXPECTED_ORG. Sign it in again with the official CLI."
  exit 1
fi
[[ -n $EXPECTED_ORG ]] || print -u2 "NOTE: no organization configured for this account (claude.orgId): the sign-in organization is not checked."
# `claude --cloud` asks "Do you trust this folder?" for a repository Claude Code does not trust yet, and nobody is
# there to answer. It judges a worktree by its main repository's entry in the profile's .claude.json.
MAIN=$(git rev-parse --path-format=absolute --git-common-dir)
MAIN=${MAIN:h}
TRUSTED=$(node -e 'try{const p=require(process.argv[1]).projects||{};console.log(process.argv.slice(2).some((k)=>p[k]?.hasTrustDialogAccepted===true)?"yes":"no")}catch{console.log("no")}' "$CONFIG_FILE" "$MAIN" "${MAIN:A}")
if [[ $TRUSTED != yes ]]; then
  print -u2 "Trust $MAIN once with the selected Claude profile ($CONFIG_FILE): run claude in it, answer \"Yes, I trust this folder\", then /exit."
  exit 1
fi

TMP=$(mktemp -d "${TMPDIR:-/tmp}/ship-cloud.XXXXXX")
cleanup() { git -C "$DIR" worktree remove --force "$TMP/tw" 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT
git -c core.hooksPath=/dev/null worktree add -q --detach "$TMP/tw" HEAD
if [[ -n $(git diff HEAD --name-only) ]]; then
  git diff HEAD --binary | git -C "$TMP/tw" apply --index
fi
mkdir -p "$TMP/tw/.ship-cloud"
git diff "$BASE" --binary > "$TMP/tw/.ship-cloud/branch.diff"
# Tests stay, and so does their data: a fixture reverted with the fix turns a test red for nothing (a false "proven").
# Same list in pre-ship-check.mjs, google/verify-in-google-cloud.py and prompts/google/verify.md (checked by a test).
NO_TESTS=(-- . ':(exclude)*.test.*' ':(exclude)*.spec.*' ':(exclude)**/__tests__/**' ':(exclude)**/__snapshots__/**' ':(exclude)*.fixtures.*' ':(exclude)**/__fixtures__/**' ':(exclude)**/fixtures/**')
git -C "$TMP/tw" diff --binary "$BASE" "${NO_TESTS[@]}" > "$TMP/tw/.ship-cloud/bug.diff"
cp "$HERE/ship-proof.mjs" "$TMP/tw/.ship-cloud/"
[[ -s $CFG_KNOWN ]] && cp "$CFG_KNOWN" "$TMP/tw/.ship-cloud/known-issues.md"
if [[ -n $FIXED_SINCE ]]; then
  git -C "$TMP/tw" diff --binary "$FIXED_SINCE" "${NO_TESTS[@]}" > "$TMP/tw/.ship-cloud/fix.diff"
  [[ -s $TMP/tw/.ship-cloud/fix.diff ]] || { rm "$TMP/tw/.ship-cloud/fix.diff"; print -u2 -r -- "--fixed-since: no change outside test files since ${FIXED_SINCE:0:9}"; }
  FIX_FILES=(${(fu)"$(git -C "$TMP/tw" log --first-parent --no-merges --name-only --format= "$FIXED_SINCE..HEAD"; git -C "$TMP/tw" diff HEAD --name-only)"})
  if (( ${#FIX_FILES} )); then
    git -C "$TMP/tw" diff --binary "$FIXED_SINCE" -- "${FIX_FILES[@]}" > "$TMP/tw/.ship-cloud/fixes.diff"
    [[ -s $TMP/tw/.ship-cloud/fixes.diff ]] || rm "$TMP/tw/.ship-cloud/fixes.diff"
  fi
  if [[ $SCOPE == fixes && ! -s $TMP/tw/.ship-cloud/fixes.diff ]]; then
    print -u2 -r -- "--scope fixes: fixes.diff is empty since ${FIXED_SINCE:0:9}; use the smoke prompt if only non-behaviour files changed."
    exit 1
  fi
fi
cp "$HERE/cloud-install.sh" "$TMP/tw/.ship-cloud/install.sh"
{
  print -r -- "INSTALL_CMD=${(qq)CFG_INSTALL}"
  print -r -- "POST_INSTALL_CMD=${(qq)CFG_POST}"
} > "$TMP/tw/.ship-cloud/ship.env"

# Always run the base's own checker (.claude/agents, hooks, settings) so a branch cannot weaken its own reviewer.
CHECKER=(.claude/agents .claude/hooks .claude/settings.json)
CHANGED_CHECKER=$(git -C "$TMP/tw" diff --name-only "$BASE" -- "${CHECKER[@]}")
if [[ -n $CHANGED_CHECKER ]]; then
  git -C "$TMP/tw" restore --source="$BASE" --staged --worktree -- "${CHECKER[@]}"
  print -u2 -r -- "The branch changes the round's own checker; the cloud runs the base's copy of: ${CHANGED_CHECKER//$'\n'/, }"
  PROMPT="The launcher put back the base's .claude/agents, .claude/hooks and .claude/settings.json in this copy: the branch changes ${CHANGED_CHECKER//$'\n'/, }, which you review from /tmp/ship-cloud/branch.diff, not run.

$PROMPT"
fi
git -C "$TMP/tw" add -f .ship-cloud
cd "$TMP/tw"

# The throwaway copy goes up as a git bundle (CCR_FORCE_BUNDLE=1): nothing is pushed to GitHub, and the round's
# files in .ship-cloud/ travel with the code. `claude --cloud` needs a terminal: ptyrun.py gives it one.
if [[ -t 0 && -t 1 ]]; then
  [[ -n $CONTINUE_COL ]] && print -r -- "LEDGER_CONTINUE=$CONTINUE_COL"
  CCR_FORCE_BUNDLE=1 claude "${CLAUDE_CLOUD_FLAGS[@]}" --cloud "$PROMPT"
else
  # Claude Code 2.1.354 asks "Upload this repository to Anthropic?" before a bundle session and defaults to No,
  # which left every launch waiting until the timeout. This launcher uploads a clean temporary worktree on
  # purpose (CCR_FORCE_BUNDLE=1), so it selects "Yes, upload it".
  OUT=$(CCR_FORCE_BUNDLE=1 python3 "$HERE/ptyrun.py" --until 'claude --teleport [A-Za-z0-9_]+|Nothing was uploaded' --timeout 900 \
    --respond 'Upload this repository to Anthropic\?' '\x1b[B\r' \
    -- claude "${CLAUDE_CLOUD_FLAGS[@]}" --cloud "$PROMPT") || true
  print -r -- "$OUT"
  ID=$(print -r -- "$OUT" | grep -o 'claude --teleport session_[A-Za-z0-9]*' | head -1 | sed 's/.*session_//')
  [[ -n $ID ]] || { print -u2 "No cloud session was created."; exit 1; }
  FIRST_WAIT_FLAG=
  if [[ $SCOPE == fixes ]] || (( IS_SMOKE )); then
    FIRST_WAIT_FLAG=" --first-wait 240"
  fi
  print "CLOUD_SESSION=cse_$ID"
  [[ -n $CONTINUE_COL ]] && print -r -- "LEDGER_CONTINUE=$CONTINUE_COL"
  print "CLOUD_URL=https://claude.ai/code/session_$ID"
  print "WAIT_CMD=python3 $HERE/wait-cloud-report.py --account $ACCOUNT_ID$FIRST_WAIT_FLAG cse_$ID"
  print "WAIT_HOW=run WAIT_CMD once with Bash run_in_background; no sleep timer, no RemoteTrigger get_run_log"
fi
