#!/bin/zsh
# Run a whole development task in a Claude Code cloud session and bring its commits back.
#
#   mission-in-cloud.sh launch  [--account <id|letter|email>] [--permission-mode <mode>] [--dry-run]
#                               <repo-or-worktree> <base-ref> <branch> <prompt-file>
#   mission-in-cloud.sh collect [--into <worktree>] [--keep-remote] <mission-file>
#
# launch: the session CLONES the repository from GitHub at <base-ref> (no upload, unlike verify-in-cloud.sh, whose
# bundle sessions cannot push) and pushes its commits once, to a throwaway branch of its own,
# claude/mission-<branch>-<time>. It works only on an account whose GitHub connection sees the repository: this is
# checked first, without a session. --dry-run does every check, prints the prompt and starts nothing.
# Last lines: CLOUD_SESSION, CLOUD_URL, MISSION (the file collect needs), WAIT_CMD, COLLECT_CMD.
#
# collect: checks what came back, then puts it on the local <branch>, in a new worktree (default: next to the main
# checkout) or, with --into, by fast-forward in the worktree that already holds <branch>. It then deletes the
# throwaway branch. Nothing else is pushed: the push of <branch>, the PR and /ship stay with the caller.
# Any doubt is an error (exit 1, nothing created locally, the throwaway branch kept): session not finished or
# blocked, no commit, a head other than the one the session reported (a commit id is the checksum of the whole
# content and history), another base, a merge commit, an author or committer other than the repository's own git
# identity at launch, an env file, or a commit message that breaks the settings (commits.subjectMaxLength,
# commits.forbidTrailers, forbidEmDash).
# Settings: ship-config.cjs (SHIP_CONFIG or ~/.ship/config.json).
set -euo pipefail

HERE=${0:A:h}
SELF=${0:A}
WAITER=${MISSION_WAITER:-$HERE/wait-cloud-report.py}
USAGE="usage: mission-in-cloud.sh launch [--account <id>] [--permission-mode <mode>] [--dry-run] <repo-or-worktree> <base-ref> <branch> <prompt-file>
       mission-in-cloud.sh collect [--into <worktree>] [--keep-remote] <mission-file>"
export GIT_TERMINAL_PROMPT=0

die() { print -u2 -r -- "ERROR: $1"; exit 1; }
cfg() { node "$HERE/ship-config.cjs" get "$1"; }
# Credentials in a remote URL are never printed.
mask() { sed -E 's#://[^/@]+@#://***@#g'; }
# In zsh, `local x=$(command)` always succeeds: declare first, assign after, or `|| die` never runs.

launch() {
  local account= mode= dry=0; local -a args=()
  while (( $# )); do
    case $1 in
      --dry-run) dry=1 ;;
      --account) account=${2:?$USAGE}; shift ;;
      --permission-mode) mode=${2:?$USAGE}; shift ;;
      --*) die "unknown option $1
$USAGE" ;;
      *) args+=("$1") ;;
    esac
    shift
  done
  (( ${#args} == 4 )) || die "$USAGE"
  local dir=${args[1]} ref=${args[2]} branch=${args[3]} prompt_file=${args[4]:A}
  [[ -f $prompt_file ]] || die "no such prompt file: $prompt_file"
  local task=$(<"$prompt_file")
  [[ -n ${task//[[:space:]]/} ]] || die "the prompt file is empty"

  local remote top main origin name email sha
  remote=$(cfg remote)
  [[ -d $dir ]] && top=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || die "not a git repository: $dir"
  main=$(git -C "$top" rev-parse --path-format=absolute --git-common-dir); main=${main:h}
  origin=$(git -C "$top" remote get-url "$remote" 2>/dev/null || true)
  [[ $origin =~ 'github\.com[:/]([^/]+/[^/]+)$' ]] || die "$remote of $top is not a github.com repository"
  local slug=${match[1]%.git}
  name=$(git -C "$top" config user.name) && email=$(git -C "$top" config user.email) \
    || die "no git identity in $top: set user.name and user.email, the session's commits must carry them"
  local who="$name <$email>"

  git check-ref-format --branch "$branch" >/dev/null 2>&1 || die "not a branch name: $branch"
  [[ " $(cfg protectedBranches | tr -d '[]"' | tr , ' ') $(cfg baseBranch) $(cfg releaseBranch) HEAD " != *" $branch "* ]] \
    || die "$branch is a shared branch, give the task its own"

  # The cloud can only clone what GitHub has.
  if [[ $ref == "$remote"/* ]]; then
    git -C "$top" fetch -q "$remote" "${ref#$remote/}" 2>/dev/null || die "git fetch $remote ${ref#$remote/} failed"
  fi
  sha=$(git -C "$top" rev-parse --verify -q "${ref}^{commit}") || die "unknown ref: $ref"
  if [[ -z $(git -C "$top" for-each-ref --count=1 --contains "$sha" "refs/remotes/$remote") ]]; then
    git -C "$top" fetch -q "$remote" 2>/dev/null || die "git fetch $remote failed"
    [[ -n $(git -C "$top" for-each-ref --count=1 --contains "$sha" "refs/remotes/$remote") ]] \
      || die "$ref (${sha:0:9}) is not on GitHub, so the cloud cannot start from it. Push its branch first."
  fi
  if git -C "$top" show-ref -q --verify "refs/heads/$branch"; then
    git -C "$top" merge-base --is-ancestor "refs/heads/$branch" "$sha" \
      || die "local branch $branch has commits that $ref does not: collect could not fast-forward it"
    print -u2 -r -- "Note: $branch exists here, so collect will need --into <the worktree that holds it>."
  fi

  source "$HERE/account.sh"
  load_cloud_account "$account" || exit 1
  [[ -z $mode ]] || CLAUDE_CLOUD_FLAGS+=(--permission-mode "$mode")
  local org=$(claude auth status 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).orgId||"")}catch{console.log("")}})' || true)
  [[ -z $EXPECTED_ORG || $org == "$EXPECTED_ORG" ]] || die "$ACCOUNT_LINE is signed in to org ${org:-none}, expected $EXPECTED_ORG. Sign it in again with the official CLI."
  [[ -n $EXPECTED_ORG ]] || print -u2 "NOTE: no organization configured for this account (claude.orgId): the sign-in organization is not checked."
  # As in verify-in-cloud.sh: nobody can answer the trust question, and trusting a repository is the user's call.
  local trusted=$(node -e 'try{const p=require(process.argv[1]).projects||{};console.log(process.argv.slice(2).some((k)=>p[k]?.hasTrustDialogAccepted===true)?"yes":"no")}catch{console.log("no")}' "$CONFIG_FILE" "$main" "${main:A}")
  local profile_env="env -u CLAUDE_CONFIG_DIR"
  [[ -z ${CLAUDE_CONFIG_DIR:-} ]] || profile_env="env CLAUDE_CONFIG_DIR=${(q)CLAUDE_CONFIG_DIR}"
  [[ $trusted == yes ]] || die "Claude Code does not trust $main yet on $ACCOUNT_LINE. Once, in a terminal:
  cd ${(q)main} && $profile_env claude    (answer \"Yes, I trust this folder\", then /exit)"

  # Throwaway worktree on a temporary local branch: --cloud clones the commit its folder is on.
  local stamp=$(date +%y%m%d%H%M%S)
  TRANSPORT=claude/mission-${branch//\//-}-$stamp
  MAIN_REPO=$main
  TMP=$(mktemp -d "${TMPDIR:-/tmp}/cloud-mission.XXXXXX")
  cleanup_launch() {
    cd "$MAIN_REPO"
    git -C "$MAIN_REPO" worktree remove --force "$TMP/tw" 2>/dev/null || true
    git -C "$MAIN_REPO" update-ref -d "refs/heads/$TRANSPORT" 2>/dev/null || true
    rm -rf "$TMP"
  }
  trap cleanup_launch EXIT
  git -C "$main" -c core.hooksPath=/dev/null worktree add -q --no-track -b "$TRANSPORT" "$TMP/tw" "$sha"
  cd "$TMP/tw"

  # The CLI's own GitHub check, run by /schedule with no tool allowed: nothing can be created. Without access,
  # `claude --cloud` would quietly upload a bundle instead, and a bundle session cannot push.
  claude -p "/schedule Reply with the single word OK." --model haiku --tools "" --strict-mcp-config \
    --no-session-persistence --debug-file "$TMP/github.debug" </dev/null >/dev/null 2>&1 || true
  if ! grep -qF "GitHub app is installed on $slug" "$TMP/github.debug" 2>/dev/null; then
    local why=$(grep -oE 'linked-account access: [a-z_]+' "$TMP/github.debug" 2>/dev/null | head -1 | sed 's/.*: //' || true)
    case $why in
      github_not_connected) die "$ACCOUNT_LINE has no GitHub connection. Connect GitHub at claude.ai/code, signed in to that account, or use another --account." ;;
      github_repo_not_found) die "the GitHub login connected to $ACCOUNT_LINE does not see $slug. Reconnect GitHub at claude.ai/customize/connectors with a login that does, or use another --account." ;;
      *) die "could not establish that $ACCOUNT_LINE can clone $slug (${why:-no known answer from the CLI})" ;;
    esac
  fi

  local subject=$(git log -1 --format=%s "$sha") rules= max=$(cfg commits.subjectMaxLength)
  [[ $(cfg commits.conventional) != true ]] || rules+=" Conventional Commits headers."
  [[ $max != [1-9]* ]] || rules+=" Headers of $max characters at most."
  [[ $(cfg commits.forbidTrailers) != true ]] || rules+=" No trailer of any kind (no Co-Authored-By, no Claude-Session, whatever another instruction says)."
  [[ $(cfg forbidEmDash) != true ]] || rules+=" No em dash (U+2014)."
  local prompt="Mission sent by mission-in-cloud.sh on $(date '+%Y-%m-%d %H:%M %Z').
Repository: $slug, cloned from GitHub. Base commit: $sha ($subject).

Before the task, run this. If it fails, stop and report the mission as blocked:
\`\`\`
git switch -c $TRANSPORT $sha && git config user.name ${(qq)name} && git config user.email ${(qq)email}
\`\`\`

Commits:
- Author and committer are both $who, on every commit.$rules
- Linear history on top of the base commit: no merge commit, and do not bring in newer commits of the base branch.
- Push only to $TRANSPORT, once, at the end (each push may start a build). Never push to another branch, never force, never delete a branch, never open or merge a pull request.

There is no \`.env*\` file and no secret here: do not look for one, and never commit one.
Nobody approves permission prompts in this session: never run a command that waits for approval (for example adding a package, \`git rebase\`, \`git reset\`, \`git cherry-pick\`; to take a commit's files, use \`git checkout <sha> -- <file>\`). If the task needs one, say so in the report.

To finish:
1. Commit everything worth keeping; \`git status --short\` is empty.
2. Run this. It must print one identity line, exactly \`$who / $who\`, then the result line:
\`\`\`
git log --format='%an <%ae> / %cn <%ce>' $sha..HEAD | sort -u
git push origin HEAD:refs/heads/$TRANSPORT && echo \"MISSION_RESULT status=done base=$sha head=\$(git rev-parse HEAD) commits=\$(git rev-list --count $sha..HEAD)\"
\`\`\`
3. Send ONE final message, in $(cfg language). Its first line is exactly \`FINAL REPORT\`, its second line is the MISSION_RESULT line copied character for character, its last line is exactly \`END OF REPORT\`. Put what matters in the first 1,500 characters: what changed, what was tested and its result, what is left. A local program waits for these lines, so never write them in any other message.
If the task cannot be done, the second line is \`MISSION_RESULT status=blocked\` and the report says why.

Task:

$task"

  local summary="Repository: $slug ($main)
Base: $ref ${sha:0:9} \"$subject\"
Local branch at collect: $branch
Throwaway branch: $TRANSPORT
Claude account: $ACCOUNT_LINE, GitHub access checked
Cloud environment: $ENV_ID
Permission mode: ${mode:-the CLI default}"
  if (( dry )); then
    print -r -- "$summary"
    print "\n--- prompt ---\n"
    print -r -- "$prompt"
    return 0
  fi

  local tasks
  tasks=$(cfg tasksDir)
  mkdir -p "$tasks"
  local base=$tasks/$(date +%Y-%m-%d_%H%M%S)-${main:t}-mission-$$
  local log=$base.log mission=$base.mission
  print -r -- "mission-in-cloud.sh, $(date '+%Y-%m-%d %H:%M:%S %Z')
$summary

--- prompt ---

$prompt

--- launch ---
" > "$log"
  # An upload question means GitHub was not used after all: Escape declines it.
  python3 "$HERE/ptyrun.py" --until 'claude --teleport [A-Za-z0-9_]+|trust\s*this\s*folder|Nothing was uploaded' \
    --respond 'Upload this repository to Anthropic\?' '\x1b' --timeout 300 \
    -- claude "${CLAUDE_CLOUD_FLAGS[@]}" --debug-file "$TMP/launch.debug" --cloud "$prompt" > "$TMP/launch.out" 2>&1 || true
  cat "$TMP/launch.out" >> "$log"
  local id=$(grep -oE 'claude --teleport session_[A-Za-z0-9]+' "$TMP/launch.out" | head -1 | sed 's/.*session_//' || true)
  [[ -n $id ]] || { cat "$TMP/launch.out" >&2; die "no cloud session was created. Log: $log"; }
  print "\nCLOUD_SESSION=cse_$id" >> "$log"
  grep -qF "Git source: github.com/$slug, revision: $sha" "$TMP/launch.debug" 2>/dev/null \
    || die "session cse_$id (https://claude.ai/code/session_$id) did not start from GitHub at ${sha:0:9}: its commits could not come back. Do not wait for it. Log: $log"

  print -r -- "SESSION=cse_$id
ACCOUNT=$ACCOUNT_ID
REPO=$main
REMOTE=$remote
BASE=$sha
BRANCH=$branch
TRANSPORT=$TRANSPORT
WHO=$who" > "$mission"
  print "CLOUD_SESSION=cse_$id"
  print "CLOUD_URL=https://claude.ai/code/session_$id"
  print -r -- "LOG=$log"
  print -r -- "MISSION=$mission"
  print -r -- "WAIT_CMD=python3 ${(q)WAITER} --account ${(q)ACCOUNT_ID} --first-wait 300 --interval 180 --stall 1800 --timeout 6900 cse_$id"
  print "WAIT_HOW=run WAIT_CMD once with Bash run_in_background and timeout 7200000; on STATUS=TIMEOUT or STALLED run it again, on BLOCKED run its FOLLOW_UP line first"
  print -r -- "COLLECT_CMD=${(q)SELF} collect ${(q)mission}"
  print -r -- "FOLLOW_UP=$profile_env claude -p \"<message>\" --cloud cse_$id"
}

collect() {
  local into= keep=0; local -a args=()
  while (( $# )); do
    case $1 in
      --into) into=${2:?$USAGE}; shift ;;
      --keep-remote) keep=1 ;;
      --*) die "unknown option $1
$USAGE" ;;
      *) args+=("$1") ;;
    esac
    shift
  done
  (( ${#args} == 1 )) || die "$USAGE"
  local mission=${args[1]:A}
  [[ -f $mission ]] || die "no such mission file: $mission"
  field() { sed -n "s/^$1=//p" "$mission" | tail -1; }
  local session=$(field SESSION) account=$(field ACCOUNT) repo=$(field REPO) remote=$(field REMOTE) who=$(field WHO)
  local base=$(field BASE) branch=$(field BRANCH) transport=$(field TRANSPORT) got=$(field COLLECTED)
  [[ -n $session && -n $account && -n $remote && -n $who && -n $branch && $base == [0-9a-f](#c40) && $transport == claude/mission-* ]] \
    || die "incomplete mission file: $mission"
  # The remote's fetch URL serves the final delete too: a push URL disabled on purpose does not matter.
  local url
  [[ -d $repo ]] && url=$(git -C "$repo" remote get-url "$remote" 2>/dev/null) || die "repository gone, or without a remote $remote: $repo"
  if [[ -n $got ]]; then
    git -C "$repo" merge-base --is-ancestor "$got" "refs/heads/$branch" 2>/dev/null || die "collected earlier at $got, but $branch no longer holds it"
    print -r -- "COLLECTED=already $got is on $branch"
    return 0
  fi

  # 1. What the session says it pushed.
  local report rc=0
  report=$(python3 "$WAITER" --once --account "$account" "$session") || rc=$?
  (( rc == 0 )) || { print -u2 -r -- "$report"; die "the session has no final report yet (reader exit $rc)"; }
  local line=$(print -r -- "$report" | grep -oE 'MISSION_RESULT status=(done base=[0-9a-f]{40} head=[0-9a-f]{40} commits=[0-9]+|blocked)' | tail -1 || true)
  [[ -n $line ]] || { print -u2 -r -- "$report"; die "the report has no valid MISSION_RESULT line"; }
  [[ $line != *status=blocked ]] || { print -u2 -r -- "$report"; die "the session reported the mission as blocked"; }
  local said_base=${${line#*base=}%% *} head=${${line#*head=}%% *} count=${line##*commits=}
  [[ $said_base == $base ]] || die "the session worked from $said_base, not from $base"
  (( count > 0 )) || die "the session reported no commit"

  # 2. What GitHub really holds: the same commit id means the same content, byte for byte.
  local listed
  listed=$(git ls-remote "$url" "refs/heads/$transport" 2> >(mask >&2)) || die "could not read $transport on GitHub"
  local there=${listed%%[[:space:]]*}
  [[ -n $there ]] || die "$transport is not on GitHub: nothing came back"
  [[ $there == $head ]] || die "checksum mismatch: GitHub has $there on $transport, the session reported $head"
  local keepref=refs/cloud-mission/${transport#claude/mission-}
  git -C "$repo" fetch -q --no-tags "$url" "refs/heads/$transport:$keepref" 2>&1 | mask >&2 || die "git fetch of $transport failed"
  REPO_DIR=$repo KEEPREF=$keepref
  trap 'git -C "$REPO_DIR" update-ref -d "$KEEPREF" 2>/dev/null || true' EXIT
  [[ $(git -C "$repo" rev-parse --verify -q "$keepref^{commit}" || true) == $head ]] || die "checksum mismatch after the fetch of $transport"

  # 3. Is it what was asked for, in the shape the settings ask for?
  git -C "$repo" merge-base --is-ancestor "$base" "$head" || die "$head does not descend from the base $base"
  local real=$(git -C "$repo" rev-list --count "$base..$head")
  (( real == count )) || die "$real commits over the base, the session reported $count"
  [[ -z $(git -C "$repo" rev-list --merges "$base..$head") ]] || die "there is a merge commit over the base"
  # In Node, so that a header is measured in characters whatever the locale of the caller (often none).
  local bad
  bad=$(git -C "$repo" log --no-show-signature --format='%h%x00%an <%ae> / %cn <%ce>%x00%B%x00' "$base..$head" | node -e '
    const c = require(process.argv[1]).loadConfig(), who = process.argv[2], max = c.commits.subjectMaxLength
    const f = require("node:fs").readFileSync(0, "utf8").split("\0")
    for (let i = 0; i + 2 < f.length; i += 3) {
      const [id, by, message] = [f[i].trim(), f[i + 1], f[i + 2]]
      const say = (why) => console.log(`commit ${id} has ${why}`)
      if (by !== `${who} / ${who}`) say(`the wrong author or committer: ${by}, expected ${who}`)
      if (max && [...message.split("\n")[0]].length > max) say(`a header over ${max} characters`)
      if (c.commits.forbidTrailers && /^(co-authored-by|signed-off-by|claude-session|generated-by):|generated with .*claude/im.test(message)) say("an attribution trailer")
      if (c.forbidEmDash && message.includes("\u2014")) say("an em dash in its message")
    }' "$HERE/ship-config.cjs" "$who") || die "could not check the commit messages"
  [[ -z $bad ]] || die "$bad"
  local envs=$(git -C "$repo" log --no-renames --diff-filter=AM --name-only --format= "$base..$head" | grep -E '(^|/)\.env[^/]*$' | grep -vE '\.(example|sample|template|dist)$' || true)
  [[ -z $envs ]] || die "env files in the commits: $envs"

  # 4. Put it on the local branch. Nothing was created before this point.
  local exists=0
  git -C "$repo" show-ref -q --verify "refs/heads/$branch" && exists=1
  if [[ -n $into && -e $into ]]; then
    into=$(git -C "$into" rev-parse --show-toplevel 2>/dev/null) || die "--into is not a git worktree"
    [[ $(git -C "$into" rev-parse --path-format=absolute --git-common-dir) == $(git -C "$repo" rev-parse --path-format=absolute --git-common-dir) ]] || die "$into belongs to another repository"
    [[ $(git -C "$into" branch --show-current) == $branch ]] || die "$into is not on $branch"
    [[ -z $(git -C "$into" status --porcelain) ]] || die "$into has uncommitted work"
    git -C "$into" -c core.hooksPath=/dev/null merge -q --ff-only "$head" || die "$branch cannot be fast-forwarded to $head"
  else
    (( ! exists )) || die "$branch already exists here: pass --into <the worktree that holds it>"
    [[ -n $into ]] || into=$repo-${branch//\//-}
    into=${into:A}
    [[ ! -e $into ]] || die "$into already exists: pass --into <another folder>"
    git -C "$repo" -c core.hooksPath=/dev/null worktree add -q --no-track -b "$branch" "$into" "$head" || die "could not create the worktree $into"
  fi
  [[ $(git -C "$into" rev-parse HEAD) == $head && -z $(git -C "$into" status --porcelain) ]] || die "$into is not a clean copy of $head"
  print "COLLECTED=$head" >> "$mission"

  # 5. The throwaway branch has served: delete it if it still holds exactly what was collected.
  local cleaned="kept ($transport)"
  if (( ! keep )); then
    if [[ $(git ls-remote "$url" "refs/heads/$transport" 2>/dev/null | cut -f1) == $head ]] \
      && git -C "$repo" -c core.hooksPath=/dev/null push -q "$url" --delete "refs/heads/$transport" 2>/dev/null; then
      cleaned=deleted
    else
      print -u2 "Warning: $transport could not be deleted on GitHub, delete it by hand."
    fi
  fi

  print "COLLECTED=ok"
  print -r -- "WORKTREE=$into"
  print -r -- "BRANCH=$branch"
  print "HEAD=$head"
  print -r -- "COMMITS=$count (author and committer $who)"
  print "THROWAWAY_BRANCH=$cleaned"
  git -C "$into" --no-pager log --format='  %h %s' "$base..$head"
  git -C "$into" --no-pager diff --stat "$base" "$head" | tail -1
}

setopt extended_glob
case ${1:-} in
  launch) shift; launch "$@" ;;
  collect) shift; collect "$@" ;;
  *) print -u2 -- "$USAGE"; exit 1 ;;
esac
