#!/bin/zsh
# Shared Claude account selection for verify-in-cloud.sh (sourced, never run). No login state is edited:
# the official CLI keeps its own credentials, this only chooses the profile directory and the environment.
load_cloud_account() {
  local selector=${1:-}
  ACCOUNT_META=$(node "$HERE/account-config.cjs" "$selector") || return 1
  cloud_account_field() { node -e 'process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]]??""))' "$ACCOUNT_META" "$1"; }
  local profile=$(cloud_account_field configDir)
  if [[ -n $profile ]]; then
    export CLAUDE_CONFIG_DIR=$profile
  else
    unset CLAUDE_CONFIG_DIR
  fi
  ACCOUNT_ID=$(cloud_account_field id)
  EXPECTED_ORG=$(cloud_account_field orgId)
  ACCOUNT_LINE="$(cloud_account_field label) [$ACCOUNT_ID] ($(cloud_account_field email))"
  CONFIG_FILE=$(cloud_account_field configFile)
  ENV_ID=$(cloud_account_field envId)
  local settings=$(node -e 'process.stdout.write(JSON.stringify({remote:{defaultEnvironmentId:process.argv[1]}}))' "$ENV_ID")
  # A cloud session takes the account's default model unless told, which can be a small one: pin it.
  CLAUDE_CLOUD_FLAGS=(--settings "$settings" --model "${CLOUD_MODEL:-$(node "$HERE/ship-config.cjs" get claude.model)}")
}

# What to do with a repository the chosen account does not trust: another account that trusts it already needs no click;
# with none, the user answers the CLI's own question once. The answer is never written in the user's place.
trust_route() {
  local ids=(${(f)"$(node "$HERE/account-config.cjs" --trusting "$1" "${1:A}")"})
  if (( ${#ids} )); then
    print -r -- "Accounts that trust it already: ${(j:, :)${(@)ids/#/--account }}."
  else
    local profile_env="env -u CLAUDE_CONFIG_DIR"
    [[ -z ${CLAUDE_CONFIG_DIR:-} ]] || profile_env="env CLAUDE_CONFIG_DIR=${(q)CLAUDE_CONFIG_DIR}"
    print -r -- "Once, in a terminal:
  cd ${(q)1} && $profile_env claude    (answer \"Yes, I trust this folder\", then /exit)"
  fi
}
