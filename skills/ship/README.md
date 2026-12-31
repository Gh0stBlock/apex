# ship: a review loop that gets a pull request ready to merge, heavy checks in the cloud

`/ship` is a Claude Code skill (also usable from Google Antigravity) that takes the current feature branch to a
merged pull request on the integration branch with a fixed protocol:

- a written intention before any review (what the branch does, who is affected, who is not, what is out of scope,
  which UX choices are settled);
- a risk grade (A, B or C) computed by code from the diff, never chosen by an agent, which decides how many review
  agents run and on which models;
- review rounds in a cloud session: the project's gates, a code proof that every bug and fix test fails without the
  change and passes with it, fresh read-only review agents, and an independent verifier for every finding;
- triage against a registry of pre-existing issues, fixes made as a class (every sibling copy, not only the cited
  line), a churn breaker, and a consultation of two models (Opus and Gemini 4 Carbon) until they write `AGREED`
  when the loop stalls;
- deterministic guards before the push and the merge: the exact commit the last empty round reviewed, CI green on the
  exact head SHA, then the exact squash-merge command.

The local machine only does light work (pre-flight, triage, commits, the final build and visual check). Each review
round runs in a Claude Code cloud session (from a Claude conversation) or on Google Antigravity remote agents (from a
Gemini conversation, with no Claude dependency at all).

`SKILL.md` is the workflow the agent follows, `protocol.md` the review protocol the cloud session receives, and
`prompts/` the round prompts the launchers fill in.

## Layout

| Path | Role |
| --- | --- |
| `SKILL.md` | The skill: when and how to run rounds, triage, merge. |
| `protocol.md` | The review protocol, sent whole to every round. |
| `prompts/claude/verify.md`, `smoke.md` | Round prompt and checks-only prompt of the Claude path. |
| `prompts/google/` | Round, smoke, test shard and transport check prompts of the Google path. |
| `ship.config.example.json` | Every setting, with its default and a one-line comment. |
| `scripts/ship-config.cjs`, `ship_config.py` | Settings loader (`node scripts/ship-config.cjs get <key>`). |
| `scripts/verify-in-cloud.sh` | Claude path launcher: pre-flight, prompt, throwaway worktree uploaded as a bundle, `claude --cloud`. |
| `scripts/cloud-install.sh` | First command of a cloud round: moves the round's files out of the tree and installs dependencies. |
| `scripts/wait-cloud-report.py` | Waits for a cloud session outside the conversation and prints only its report. |
| `scripts/mission-in-cloud.sh` | A whole development task in a cloud session, its commits brought back and checked (not used by `/ship`). |
| `scripts/codex-cloud.cjs`, `codex-thread-model.py`, `codex-saved-report.py` | A task in the OpenAI cloud: launch, wait, report or commits back, with the real model read in the thread (not used by `/ship`). |
| `scripts/account-config.cjs`, `account.sh` | Which Claude profile and cloud environment a round uses. |
| `scripts/ptyrun.py` | Gives `claude --cloud` a terminal when it runs in the background. |
| `scripts/google/verify-in-google-cloud.py`, `run-in-google-cloud.py`, `vt_screen.py` | Google path launcher, Antigravity CLI driver and terminal screen reader. |
| `scripts/pre-ship-check.mjs` | Local pre-flight run by both launchers. |
| `scripts/ship-proof.mjs` | Proves that a test fails without a change and passes with it. |
| `scripts/risk-grade.mjs` | The risk grade. |
| `scripts/ship-reviewed.mjs` | Is the commit about to be pushed the one a round reviewed? |
| `scripts/ship-merge-guard.mjs` | CI and status gate on the exact head SHA, prints the merge command. |
| `scripts/known-issues-filter.mjs` | Selects the known-issues entries that cite given files (Google prompt). |
| `scripts/*.test.*` | Tests, all offline. |

## Prerequisites

- Git, the GitHub CLI (`gh`, signed in to the repository's host), Node 22, Python 3.9 or later, `zsh` (the Claude
  launcher is a zsh script; macOS ships it, Linux needs the package).
- The project's own toolchain locally (the pre-flight runs eslint, prettier and the listed tests on changed files).
- **Claude path**: the Claude Code CLI, signed in, and a Claude Code cloud environment for the repository (created at
  claude.ai/code). See "Claude Code cloud" below.
- **Google path**: the Google Antigravity CLI with remote agents enabled, a Google account whose Antigravity project
  is connected to the repository, and an accounts registry (see "Google Antigravity" below).
- **OpenAI tasks** (optional): the Codex CLI 0.175.0 or later, signed in with a ChatGPT plan (see "OpenAI (Codex Cloud)").
- A GitHub repository with CI on pull requests: the merge guard reads its check runs and commit statuses.

## Install

Copy or symlink the folder into your personal skills:

```bash
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/ship" ~/.claude/skills/ship      # or: cp -R skills/ship ~/.claude/skills/ship
```

The sibling skills (`spec`, `audit`, `orchestrate`, `release`) expect `ship` next to them and read the same settings.
In Google Antigravity, install the folder wherever your setup loads skills from, or point the agent at `SKILL.md`.

## Configuration

Settings are read from the JSON file named by `SHIP_CONFIG`, else `~/.ship/config.json`, else the built-in defaults.
`ship.config.example.json` lists every key with its default and a comment; copy it and keep only what differs (a
missing key keeps its default, objects merge key by key, arrays replace, keys starting with `_` are comments):

```bash
mkdir -p ~/.ship && cp ship.config.example.json ~/.ship/config.json
node ~/.claude/skills/ship/scripts/ship-config.cjs get gates.static     # check one value
```

The keys most projects change:

| Key | Default | Set it to |
| --- | --- | --- |
| `baseBranch`, `releaseBranch`, `remote` | `dev`, `main`, `origin` | Your integration and production branches. |
| `githubRepo` | from the remote URL | `owner/repo`. |
| `install.command` | `pnpm install --frozen-lockfile` | The install command of the cloud session. |
| `gates.static`, `gates.test`, `gates.build` | `pnpm type-check`, `pnpm lint`; `pnpm test`; `pnpm build` | Your check, test and build commands. |
| `gates.relatedTests`, `gates.testFiles`, `proof.runner` | Vitest commands | The Jest or other equivalents if you do not use Vitest. |
| `riskGrade.zones` | payments and money paths are C; api, server, auth, db are B | The paths of your irreversible actions and sensitive areas. |
| `merge.requiredChecks`, `merge.requiredStatuses` | none (every check present must pass) | Your required CI check names and deployment statuses. |
| `merge.authorEmail` | none | An author email for squash merges, if your host requires one. |
| `claude.environmentId` | the CLI's `remote.defaultEnvironmentId` | Your cloud environment id (`env_...`). |
| `google.accountsFile`, `google.project` | `<stateDir>/google-accounts.json`, the only project | Your Antigravity registry. |
| `openai.cliPath`, `openai.codexHome` | `codex` on the `PATH`, `~/.codex` | Your Codex CLI and profile, for `codex-cloud.cjs`. |

State (round files, reports, the ledger, consultations, the known-issues file) lives in `stateDir` (`~/.ship`), never
in the repository. The branch under review never supplies its own settings, so it cannot loosen the checks that
judge it.

## Claude Code cloud

1. At claude.ai/code, create an environment for the repository. Note its id (`env_...`) and put it in
   `claude.environmentId` (or select it once as the CLI's default remote environment).
2. Give it a setup script. It runs before each session; it needs no secret. For example:

   ```bash
   #!/bin/bash
   [ -d /opt/node22/bin ] && export PATH=/opt/node22/bin:$PATH
   corepack enable >/dev/null 2>&1 || true
   git config --global user.name "Your Name"
   git config --global user.email "you@example.com"
   mkdir -p ~/.claude
   cat > ~/.claude/CLAUDE.md <<'EOF'
   # Cloud session rules
   - Never push to the base or release branch, never merge, never force-push.
   - Never read or print .env files or any secret value.
   - Node 22 is required: if `node -v` is not v22, prepend /opt/node22/bin to PATH in every command.
   EOF
   ```

   The smoke round prints the first line of that `CLAUDE.md`, to show the setup script ran.
3. Environment variables (no secrets): `BASH_DEFAULT_TIMEOUT_MS=600000` and `BASH_MAX_TIMEOUT_MS=1800000` (the round
   runs gates with 10 minute timeouts), and `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`,
   `GIT_COMMITTER_EMAIL` if the session may replace the global git config.
4. Trust the repository once with the Claude profile you use (run `claude` in it and accept the trust dialog): the
   launcher refuses to start otherwise, because nobody is there to answer the dialog in the cloud upload. With several
   profiles, the refusal names those that trust the repository already: pick one with `--account` instead.

Several Claude profiles: list them in `claude.accounts` (id, label, email, `configDir`, `orgId`, `environmentId`),
or let `account-config.cjs` read Apex's account list (`claude.apexStateFile` or `APEX_STATE_FILE`) with
`claude.environments`. With neither, the CLI's own login is used. `claude.orgId`, when set, is checked against the
signed-in organization before every launch.

How a round travels: the launcher makes a throwaway worktree of `HEAD` (plus uncommitted changes), adds the round's
diffs, `ship-proof.mjs`, the known-issues file and `cloud-install.sh` under `.ship-cloud/`, and starts
`claude --cloud` with `CCR_FORCE_BUNDLE=1`, so the copy goes up as a git bundle: nothing is pushed. The base's
`.claude/agents`, `.claude/hooks` and `.claude/settings.json` replace the branch's copy, so a branch cannot weaken its
own reviewer. `wait-cloud-report.py` then reads the session's log through a throwaway `claude -p` call on a small
model, outside the conversation.

## A task whose commits come back

A review round goes up as a bundle, and a bundle session cannot push. To hand a whole task to a cloud session and get
its commits, use `mission-in-cloud.sh`:

```bash
mission-in-cloud.sh launch  [--account <id>] [--permission-mode <mode>] [--dry-run] <repo-or-worktree> <base-ref> <branch> <prompt-file>
mission-in-cloud.sh collect [--into <worktree>] [--keep-remote] <mission-file>
```

- **How**: `launch` starts a session that clones the repository from GitHub at `<base-ref>` and pushes once, to its own
  throwaway branch `claude/mission-<branch>-<time>`. `collect` checks that branch, creates `<branch>` in a new local
  worktree (or fast-forwards the one given with `--into`), then deletes the throwaway branch. The push of `<branch>`,
  the pull request and `/ship` stay local.
- **From a Claude session**: `launch`, then the `WAIT_CMD` it prints once in the background, then its `COLLECT_CMD`.
- **Refused by `collect`** (exit 1, nothing created, throwaway branch kept): no final report, blocked mission, no commit,
  a head on GitHub other than the reported one, another base, a merge commit, an env file, an author or committer other
  than the repository's `user.name` and `user.email` at launch, or a message against `commits.subjectMaxLength`,
  `commits.forbidTrailers` or `forbidEmDash`.
- **Needs**: a github.com repository that the GitHub connection of the Claude account can see (checked by `launch`;
  `--dry-run` does every check without a session), trusted once as above, and a base commit already on GitHub:
  uncommitted work is not sent. If the environment sets `GIT_AUTHOR_*` and `GIT_COMMITTER_*`, they must be that same
  identity.
- **Limits**: only the prompt, your branch protection and the repository's own deny rules keep the session off your
  other branches, so protect the base and release branches. A push may start a preview build.

## Google Antigravity

1. Copy `scripts/google/google-accounts.example.json` to `google.accountsFile` (`~/.ship/google-accounts.json` by
   default) and fill in your account (label, email, plan, GitHub account) and its project (`projectId`, `repo`).
2. The Antigravity CLI is found through `ANTIGRAVITY_BIN`, then `google.cliPath`, then `antigravity` on the `PATH`.
3. The active account is detected from `ANTIGRAVITY_APP_DATA_DIR` when the conversation runs inside Antigravity,
   else `defaultAccount`, else the only account; with several and no default, pass `--account`. It never switches
   silently to another account.
4. When the reviewed commit is not on the remote yet, the launcher pushes it to a temporary review ref
   (`refs/ship-review/...`, never a branch or a tag) and deletes it on exit. The push URL is `SHIP_REVIEW_PUSH_URL`,
   else `google.pushUrl`, else `https://github.com/<githubRepo>.git`.

## OpenAI (Codex Cloud)

`codex-cloud.cjs` hands a task to the OpenAI cloud on a ChatGPT plan and brings back its report or its commits. `/ship`
rounds do not run there: it is for research, calculations, reviews and tasks that commit.

```bash
codex-cloud.cjs check
codex-cloud.cjs launch --no-repo --prompt-file <file>                                        # no code: research, public data
codex-cloud.cjs launch --repo <dir> --ref origin/dev [--branch <name>] --prompt-file <file>  # read-only, or commits with --branch
codex-cloud.cjs wait --request-id <id>
codex-cloud.cjs collect --request-id <id> [--into <worktree>]
```

1. Sign in with the official CLI (`codex login`). An API key login is refused, because it bills per token.
2. In the profile's `config.toml`, set `model` and `model_reasoning_effort`. `codex exec --cloud` has no effort option, and with
   `--model` it was seen to run at low (CLI 0.178.0): the launcher takes both from there, reads the real pair in the
   thread, and exits 5 with `STATUS=WRONG_MODEL` when they differ.
3. For a task on a repository: give the ChatGPT GitHub app access to it (an organization owner may have to approve it),
   create and publish an environment in the Codex Cloud settings, with your git identity and no secret, then
   `configure --repo <dir> --env <id>`. Run one read-only task, read its report, then `configure` again with `--verified`:
   tasks that commit need it. `--no-repo` needs none of this.

- **How**: the prompt leaves only once the cloud has opened a thread, so `NOT_STARTED`, `NO_ACCESS` and `LIMIT` mean that
  nothing was sent; `UNKNOWN` means a thread may be running, so read it before any new launch. The same `--request-id` never
  sends twice. Receipts, prompts and reports are in `<stateDir>/tasks/codex/`.
- **The machine may sleep**: the task goes on at OpenAI. `LOST` means that only the local client is gone; `wait` finds the
  thread and its report again.
- **Commits** come back like those of `mission-in-cloud.sh`, through a throwaway branch and the same `collect` checks: the
  identity set in the environment must be the repository's `user.name` and `user.email`.
- **No cap on how many run at once**: the quota of the account decides, and no task starts from `openai.quotaStop` percent.
- Reading the real model opens the thread in a hidden terminal without sending anything. The CLI may save its own
  first-run interface settings in `config.toml` at that moment.

## Tests

All offline (fixture repositories in temporary folders, no network, no cloud):

```bash
cd skills/ship/scripts
node --test *.test.mjs *.test.cjs      # codex-cloud included
python3 -I wait-cloud-report.test.py
python3 -I verify-in-cloud.test.py
python3 -I mission-in-cloud.test.py
python3 -I google/verify-in-google-cloud.test.py
```

`ship-reviewed.mjs` needs a `typescript` package to recognise comment-only edits (the repository's, `typescriptPath`,
or one Node can resolve); without one it fails closed.

## What this version leaves out

- Private account files, environment ids, organization ids and project ids: they come from your settings and
  registry, never from the skill.
- A vendored private SDK and its install script: `cloud-install.sh` runs your `install.command` instead.
- One-click helper files to select or trust a profile, inspect an environment or connect tools: the steps are above.
- A generic task launcher (`run-in-cloud`) for sessions that only report; `mission-in-cloud.sh` covers tasks that commit.
- Metrics over past runs and benchmark replays of candidate protocols (they read private run history). The launchers
  keep `--prompt` and `--protocol` so you can replay a candidate text on your own branches.
- Project-specific pre-flight rules (design-token, wording and SDK-usage checks): use `preflight.addedLineRules` and
  `preflight.packageScripts` for your own.
