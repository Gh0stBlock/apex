---
name: release
description: Production release. Cut the integration branch with every check (gates and review in the cloud, hosting environment variables, local production build), open the integration -> production PR on a frozen release/<run> head for a maintainer with merge rights, and announce it. "/release after" once the maintainer has merged: smoke of the staged build, promote (by the maintainer, or by the agent when release.promote is agent), production smoke, error monitor. Use only when the owner asks, by typing /release or in words ("cut a release", "prepare the release", "ship dev to production", "open the production PR"), including for later ("after the merges, run /release"). Never on your own initiative.
argument-hint: "[check | after | status | #PR | <sha>]"
---

# /release: integration branch -> production branch (staged build) -> promote (a maintainer, or the agent)

Open release run, if any:
!`find "$HOME/.ship/releases" -maxdepth 2 -name LOCK.json -exec cat {} + 2>/dev/null | grep . || echo "No open release run in the default folder."`

## The flow this skill assumes

- **Preview**: feature branches and the integration branch (`baseBranch`, default `dev`) get preview deployments.
- **Staging**: a merge into the production branch (`releaseBranch`, default `main`) makes the host build a **staged** production deployment: built with the production environment variables, but the production domains are not assigned to it automatically (on Vercel: turn off automatic assignment of custom production domains).
- **Production**: that exact build is promoted on the host, by a maintainer with merge rights (the default) or, when `release.promote` is `agent`, by the agent itself once the maintainer has merged and the staged build's smoke is clean. A promote is instant and does not rebuild.

Consequences: production is the host's live deployment, not the head of the production branch. The build you smoke after the merge is exactly the one people will get. An environment variable must exist in Production **before** the merge. The PR's head is `release/<run>`, a ref set on the cut (no commit of ours): a merge into the integration branch after the checks cannot slip into the release.

If your host deploys the production branch straight to production, the staged step does not exist: treat the merge as the go-live, and in "After the merge" skip A and run B right after the merge (nothing to promote, whatever `release.promote` says).

## Settings

Settings live in the settings file shared with `/ship` (`$SHIP_CONFIG`, else `~/.ship/config.json`). Read one with `node <ship skill>/scripts/ship-config.cjs get <key>`, where `<ship skill>` is the folder of the installed `ship` skill (usually `../ship`). A key that is not set takes the default below.

| Key | Default | Meaning |
| --- | --- | --- |
| `baseBranch` | `dev` | Integration branch that is cut. |
| `releaseBranch` | `main` | Production branch the release PR targets. |
| `remote` | `origin` | Git remote. |
| `githubRepo` | the current repo | `owner/repo` for `gh`. |
| `packageManager` | `pnpm` | For the local production build. |
| `knownIssuesFile` | `<stateDir>/known-issues.md` | Pre-existing issues (shared with `/ship`). |
| `releasesDir` | `<stateDir>/releases` (`~/.ship/releases`) | One folder per repo (`<owner>-<repo>/`) holding `LOCK.json`, `releases.tsv` and one folder per run. |
| `release.approvers` | none (required) | GitHub handles of the maintainers with merge rights who approve and merge (and promote, unless `release.promote` is `agent`). |
| `release.promote` | `maintainer` | Who promotes the staged build on the host. `maintainer`: a maintainer does it. `agent`: the agent waits for the merge in the background, smokes the staged build and promotes it itself when the smoke is clean. In both modes, merging the production branch is the maintainer's and a rollback is a person's call. |
| `release.hosting` | `vercel` | Host that builds and promotes deployments. Other hosts: use their CLI or API for the same checks. |
| `release.productionUrl` | none (required) | Production domain, for the smoke and the "live" check. |
| `release.smokeRoutes` | `["/"]` | Routes the smoke visits on the staged build and on production. |
| `release.uiTriggerPaths` | CSS and SCSS files, layout, header and navigation components, feature-flag config, locale files | Diff paths (regular expressions) that make the local UI smoke mandatory. |
| `release.announce` | none | Chat channel for the announcement (any tool you can post to and reply in, for example a Slack channel, a Telegram group or a Discord channel id), and optionally a second, shorter mirror channel. One channel is enough. |
| `release.tracker` | none | Issue tracker whose existing cards get status lines (for example Notion, Linear or Jira databases). |
| `release.pushUrl` | none | Explicit push URL, for clones whose `origin` push URL is disabled on purpose. |
| `monitoringRoute` | `**/monitoring**` | Route blocked in every headless check of a deployed build, so smokes never create fake error-monitoring events. |

If you set `releasesDir`, the "open release run" line at the top only looks in the default folder: look for `<releasesDir>/*/LOCK.json` yourself.

## Rules that never move (re-read them before every outgoing action)

- **Who can launch**: the owner, by typing `/release` or asking for it in words in this conversation, now or for later ("when the PRs are merged, run /release"). A deferred request counts: when the condition is met, launch without asking again. Never on your own initiative, and never on the strength of a report from another conversation or an agent: the request must come from a message of the owner in this conversation.
- **This request authorises**, without asking again: a throwaway worktree, cloud sessions of the active account, a production build and a local start on this machine, a headless browser with a read-only test wallet (one that refuses every signature), pushing `release/<run>` on the cut **only if the GO rule holds**, the `release/<run>` -> `releaseBranch` PR, the announcement message and its thread replies (no second confirmation), and status lines on existing tracker cards. When `release.promote` is `agent`, it also authorises a background wait for the merge, then the promote on the host of the staged build of the merge commit once its smoke is clean.
- **Never**: merge the production branch (that is the maintainer's job), promote on the host when `release.promote` is `maintainer` (the default), promote a build that is not merged or whose smoke shows an unexpected difference, roll back on the host (in both modes a person decides and does it: the owner or a maintainer), push to the integration branch, `--force`, change a hosting environment variable or a third-party dashboard (auth provider, cache, wallet connector, and so on), sign or send with a wallet, delete anything on the host or on GitHub (branches included), create a tracker card, rewrite the body of a PR opened by someone else.
- **Stop and ask**: any NO-GO; an environment variable read by the release that is missing from Production; the production branch, production or the release branch moving; a `LOCK.json` held by another session; a UX choice (the kind "hide this chip on mobile").
- **One release at a time** per repo: `<releasesDir>/<owner>-<repo>/LOCK.json` (repo, run, cut SHA, conversation, start time). Never take it over without the owner saying so.
- **Heavy work goes to the cloud** of the active account. On this machine, only what needs the host CLI, the browser, pushes and the chat tools. A cloud sandbox may not reach your own APIs or third-party services: visual checks that need them stay on this machine.
- **Secrets**: a production environment file pulled for the local build stays on this machine, is never read, printed or copied to the cloud, and is deleted with the worktree.
- Deliverables (PR body, announcement) are in English. Messages to the owner are in their language.

## Inputs

| Typed | Does |
| --- | --- |
| `/release` | everything, on `origin/<baseBranch>` now: P0 to P6 (then "After the merge" by itself when `release.promote` is `agent`); stops only on a NO-GO |
| `/release #262` / `/release <sha>` | waits until that PR is merged into the integration branch (check every 10 minutes), or cuts at that commit |
| `/release check` | P0 to P3 and the report: no push, no PR, no announcement, no tracker update |
| `/release status` | re-reads the open run and says what comes next |
| `/release after` | after the maintainer's merge: staged build, smoke, thread, promote (the maintainer's, or yours when `release.promote` is `agent`), then production, error monitor, close: section "After the merge" |

An open run resumes at its first unfinished phase. Every step checks the real state before acting: nothing is pushed or posted twice.

**Run state**: `<releasesDir>/<owner>-<repo>/<run>/state.json`, where `<run>` is `<YYYY-MM-DD>-<short cut SHA>`. It records the cut, the production deployment and its commit, each phase with its status, verdict and session links, the PR, every message id, and `staged` / `live`. Write it after every step, before answering.

## P0. Preflight (1 minute)

1. One line to the owner: "Release started, heavy checks in the cloud of account <label>."
2. Use the cloud of the active account only, never another account's.
3. Take the lock (refuse if it is held by another run). `git fetch <remote> <baseBranch> <releaseBranch>`. The cut is `origin/<baseBranch>` (or the given SHA, or the given PR's merge commit). Find the live production deployment and its commit SHA on the host (on Vercel: the current production deployment's git commit SHA, from the CLI or the API).
4. Look for these anomalies, and act as stated:
   - **A PR to the production branch is already open** (`gh pr list --base <releaseBranch> --state open`): edit it if it is ours (same run); otherwise do not touch its body and report to the owner.
   - **The production branch already carries the cut tree** (`git diff --quiet origin/<releaseBranch> <cut>`): nothing to ship, tell the owner.
   - **The production branch has commits that the integration branch lacks** (`git cherry <cut> origin/<releaseBranch>` shows `+` lines), or **merging the cut would not give the cut tree** (`git merge-tree --write-tree origin/<releaseBranch> <cut>` differs from `<cut>^{tree}`): a hotfix or a squash went into the production branch outside the integration branch. STOP and explain: a back-merge production -> integration is needed first.
   - **The production branch is ahead of production** (staged and not promoted): a merged release is waiting for its promote. Tell the owner: promoting this release will carry it too (or the first one is promoted before: by the maintainer, or through `/release after` when `release.promote` is `agent`).
   - **The host assigns production domains automatically again**: the merge would go live without a staged smoke. STOP and tell the owner.
   - **`release/<run>` already exists** (`git ls-remote <remote> refs/heads/release/<run>`): STOP, someone uses that name.
   - **An open run exists**: resume it, or tell the owner who holds it.
5. **Environment variables**: list every variable the code reads at the cut (for example `process.env.X`, `import.meta.env.X`, public prefixes like `NEXT_PUBLIC_`), marking the ones new since the production commit (leave out test files such as `*.test.*`, `*.spec.*`, `__tests__/` and `e2e/`, which set variables themselves, and runtime or host-reserved names such as `NODE_ENV` and `TZ`: none of them is a read by the deployed app), and compare their **names** with the host's Production environment (on Vercel: `vercel env ls production`; never pull or print values here). A variable read by the release and missing from Production is a `BLOCKER`: NO-GO until the owner or a maintainer adds it (never you). Variables set in Production that nothing reads any more go on a `CLEANUP` list, reported at the end and never removed by you.

## P1. Cloud prompts (2 minutes)

1. **Gates prompt** (`<run>/cloud-gates.md`), on the exact cut SHA: frozen-lockfile install, type-check, lint (new errors versus the production commit only), the full test suite (every shard; rerun each failing file 3 times, and run it on the production commit in a throwaway worktree, up to 3 times and with a known-passing canary file that must pass every time: a test that also fails there is pre-existing and reported, not blocking, because one baseline run often misses a test that is flaky on both sides; a test that fails only on the cut blocks, flaky or not), the production build, and the new network hosts in the diff (each one explained by a PR). A formatting check is reported but blocks only if CI runs it. First line of the report: `GATES verdict=PASS` or `GATES verdict=FAIL`, then the counts.
2. **Review input** (`<run>/review-input.md`): list the PRs between the production commit and the cut, and read each body. Write one line per PR (what it does, its risk), the UX choices already validated, and, for each touched area, the questions specific to this release (files shared by two PRs, signatures, orders, cached data).
3. **Review prompt** (`<run>/cloud-review.md`): fresh review agents on the combined diff `<production commit>..<cut>`, with that input, following the labels and rules of `<ship skill>/protocol.md` (Important, Nit, Pre-existing; each Important point sent to its own verifier, which marks it CONFIRMED or REFUTED). Instruct the cloud orchestrator to emit **one single final assistant message strictly `<= 1,850` characters** (never split across two messages, since cloud log readers truncate individual messages at 2,000 characters and can hide the end marker): compact `CONFIRMED_POINTS :` block (`< 700` chars), then `FINAL REPORT`, `REVIEW verdict=GO` or `REVIEW verdict=NO-GO`, and `cut=<short SHA>`, then at most one short line per reviewer, ending with `END OF REPORT`.

## P2. In parallel (25 to 35 minutes)

- **Cloud**: two sessions on the exact cut SHA, one per prompt (for example Claude Code cloud sessions; `<ship skill>/scripts/verify-in-cloud.sh` shows how the `/ship` rounds start one on an exact commit). Record each session id and link in the state and give both links to the owner in one line.
- **Waiting, outside the conversation**: for each session, one background call to `python3 <ship skill>/scripts/wait-cloud-report.py [--account <id>] <session>`. It waits and prints only the final report. Never read the session log directly in this conversation: each read leaves tens of thousands of characters in your context. If the report says it was cut, read the rest with `grep` in the raw log it names. Copy each report verbatim (verdict line included) to `<run>/gates.md` and `<run>/review.md`, and the verdicts to the state.
- **This machine, local UI smoke**: decide from the diff, never by judgment. Run it if the diff touches any of `release.uiTriggerPaths`; otherwise record `SKIPPED-by-diff` (the production build already runs in the gates). When it runs, in the background: check the machine's load first (`uptime`) and wait if it is saturated; build with the production configuration (on Vercel: `vercel pull --environment=production` then `vercel build --prod`, local only), start it, then a headless smoke of `release.smokeRoutes` at 1440x900 and 390x844 against production, with `monitoringRoute` blocked: pages that render, the header with the read-only test wallet connected, and the differences from production.
- If the release touches screens behind a gate (waitlist, feature flag, sign-in), rebuild with the gate off and replay each PR's own test plan in a script `<run>/flows.mjs`. The test wallet refuses every signature: never confirm anything and never work around that refusal.

## P3. Verdict (5 minutes)

The cloud's triage is only a proposal: you decide. Try to refute every CONFIRMED point by reading the code. A pre-existing point you keep goes into `knownIssuesFile`.

**GO** if all of these hold:
- gates `verdict=PASS` (tests green on every shard, 0 new lint error, build OK, no new unexplained network host);
- review: 0 CONFIRMED Important point on money, signatures or sign-in, and no other one the owner has not accepted;
- the environment check has no `BLOCKER`;
- local UI (if it ran): no unexpected difference (a difference a PR intends is justified by that PR), 0 page regression, 0 header regression with the wallet connected;
- recheck: the production branch, production and the release branch have not moved.

**NO-GO**: stop, and give the owner each point in one line (who sees it, when, what it costs) with the usual three options: (a) a fix PR into the integration branch through `/ship`, then re-cut (a new run on the new integration head) and rerun only what changed; (b) ship with the point under "Known issues" (their choice); (c) cut before the faulty PR if it is among the last ones, otherwise a revert PR into the integration branch.

`/release check` stops here with the report.

## P4. Release branch (1 minute)

1. Recheck: if the integration branch moved, that is for the next release; if the production branch, production or the release branch moved: STOP.
2. Refuse to push if `gates.md` or `review.md` is missing, does not name the cut, has no `PASS` / `GO` line, or if the state has no gates or review phase. Never rewrite a report by hand to pass: a deviation the owner accepts goes through an explicit override with its reason, written in the state and in `releases.tsv`.
3. Push `release/<run>` on the cut, with no commit of ours: `git push <remote or release.pushUrl> <cut SHA>:refs/heads/release/<run>` (a no-op if it is already there at the same SHA). There is no separate staging merge or staging smoke before the PR: staging is the build of the merge ("After the merge", A).

## P5. PR, announcement, tracker (5 minutes)

1. **PR body** in `<run>/PR.md`: a table of the PRs shipped, the verdicts with the numbers from the reports, the known issues, and the rollback target (the current live deployment). Facts only: nothing unverified is ticked.
2. `gh pr create --repo <githubRepo> --base <releaseBranch> --head release/<run> --title "chore(release): promote <baseBranch> to production" --body-file <run>/PR.md --reviewer <release.approvers>` (a PR already opened by this run: `gh pr edit`). Record its number and URL in the state. Then wait for `gh pr view <n> --json mergeable,mergeStateStatus,statusCheckRollup`: MERGEABLE, CI and host checks green, blocked only on the approval. The host's check on the PR is a preview of the branch (preview variables): it shows the code builds, not that the production configuration works. You cannot approve a PR you opened: approval and merge belong to the maintainer, and so does the promote unless `release.promote` is `agent`.
3. **Announcement** (if `release.announce` is set): short, in users' words, one one-line bullet per area, each PR in a few words, the checks in one clause, the maintainer tagged with a real mention that notifies them (Slack `<@USER_ID>`, a Telegram text mention `<a href="tg://user?id=<id>">Name</a>` in HTML mode or their `@username`, Discord `<@id>`), never just their name, and check the sent message carries it. Every message is idempotent:
   - before sending, write `status: "sending"` in the state; once the channel returns an id, write `status: "sent"` and the id; with no id back (rate limit, network, permission), write `failed`, do not retry blindly, and say so in the report;
   - on resume, `sending` without an id means a send may have happened with an unknown outcome: do not resend, tell the owner;
   - an id already in the state means already posted: reply in its thread instead of posting a second message. Without a first message, no follow-up is ever sent.
   - Write message text to a file and send the file, never as a shell argument (the shell would interpret `$` and quotes).
4. **Tracker**: nothing at this stage. Cards move when the build is staged (A) and when it is live (B). Existing cards only: list PRs without a card to the owner, create nothing.

## P6. Report to the owner

Short: what ships (one line per visible PR), the verdict and its numbers, what could not be verified, the known issues, the links (PR, announcement sent or not, both cloud sessions), and the rollback target (the current live deployment). Then stop the local servers and remove the local build. The run stays open until `/release after` is done.

When `release.promote` is `agent`, then wait for the merge in the background, with one long-running command and a long timeout, for example `until s=$(gh pr view <n> --repo <githubRepo> --json state -q .state) && [ "$s" != OPEN ]; do sleep 60; done; echo "$s"`. `MERGED`: run `/release after` right away, without asking again. `CLOSED` (closed without a merge): stop and tell the owner. The wait ends with no merge (timeout): tell the owner that `/release after` resumes from here.

## After the merge (`/release after`)

Two steps: the maintainer's merge only stages the build, which goes live when it is promoted: by the maintainer (`release.promote` is `maintainer`, the default), or by you once its smoke is clean (`agent`). `/release after` resumes at the first step not done (`staged`, then `live`, in the state).

**A. Merge -> staged build**

1. `gh pr view <n> --json state,mergeCommit,mergedBy,mergedAt`: not merged, say so and stop. Merged by squash: point it out (the integration branch is no longer an ancestor of the production branch; the next release will need a back-merge).
2. Wait for the host's production deployment of the merge commit (full SHA): expected ready and staged (not on the production domains). No deployment after 15 minutes means the host skipped it: tell the owner (recreating it goes through the host's API, with their go). Already live means the host assigns domains automatically again: production took the build without a smoke; say so and go to B.
3. Smoke the staged build's URL on `release.smokeRoutes` (it is behind the host's deployment protection; on Vercel the CLI can fetch a protected deployment): 0 difference from production other than those the release intends.
4. Announcement thread: "Staged build of <merge SHA> is ready and smoke-tested (<n> routes, <d> differ from production: which and why): ready to promote, <url>" (with `release.promote` `agent`: "promoting it now, <url>"). The same news in one sentence on the mirror channel, as a reply to the release message. Already posted (id in the state): do not resend. An unexpected difference: no message at all and no promote, tell the owner and stop.
5. Tracker: features to "staging, needs testing" with a dated line; bugs stay "in progress" with a dated line.

**B. Promote -> production**

6. Promote. Already live in A2: nothing to promote, go to 7.
   - `release.promote` is `maintainer` (the default): in the background, wait (up to 30 minutes) for the live production deployment to carry the merge commit. Not promoted yet: tell the owner the build is waiting for the maintainer's promote and that `/release after` resumes here; no endless wait.
   - `release.promote` is `agent`: only when A ended clean (merged, staged, smoke with no unexpected difference). Recheck first that production has not moved since the smoke (the live deployment is still the one the smoke compared against); moved: stop and ask. Then promote the staged build without asking again (on Vercel: `vercel promote <staged build URL> --yes --timeout 5m`, from a folder linked to the project) and record who, which URL and when in the state. Then wait in the background (up to 10 minutes) for the live production deployment to carry the merge commit. Not live: tell the owner and do not promote again blindly (on Vercel: `vercel promote status`).
7. Live: smoke production on `release.productionUrl`.
8. Error monitor (for example Sentry): new and regressed production issues since the promote time, compared with the hour before. A one-hour window: read again at +15 and +60 minutes.
9. Tracker: features to "in production", bugs to "done". Thread: "Live in production, <deployment>, no new error-monitor issue" (or what was seen), and the same sentence on the mirror channel, each sent once.
10. Give the owner the `CLEANUP` variables (removal is their call). The `release/<run>` branch stays on GitHub (nothing is deleted): mention it in case they want to tidy up.
11. Close: write `after` (production deployment, error-monitor result) in the state, append the line to `releases.tsv` (run, cut, PR, merge commit, verdicts, overrides, staged and live times), and remove `LOCK.json`.
