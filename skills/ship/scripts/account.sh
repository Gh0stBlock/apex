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
  ACCOUNT_LINE="$(cloud_account_field label) ($(cloud_account_field email))"
  CONFIG_FILE=$(cloud_account_field configFile)
  ENV_ID=$(cloud_account_field envId)
  local settings=$(node -e 'process.stdout.write(JSON.stringify({remote:{defaultEnvironmentId:process.argv[1]}}))' "$ENV_ID")
  # A cloud session takes the account's default model unless told, which can be a small one: pin it.
  CLAUDE_CLOUD_FLAGS=(--settings "$settings" --model "${CLOUD_MODEL:-$(node "$HERE/ship-config.cjs" get claude.model)}")
}
