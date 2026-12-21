# /orchestrate templates

Replace every `<...>`. Prompts to audit and review agents are in English.

## 1. STATE.md

```markdown
# Campaign "<name>" (started <date>)
Orchestrator: Apex conversation <id>. Re-read this file and the /orchestrate skill after any context summary.

## Owner's mandate (verbatim, dated)
<their words; then one line: what it covers, what it does not>

## Work
| # | Work | Conversation, account, model | Worktree, branch | Done means | State (SHA, round, PR) |
| --- | --- | --- | --- | --- | --- |

## Merge order and overlaps
## Decisions (date, choice, reason, what was rejected)
## Waiting on people (who, what, since when)
## Follow-ups and known issues
## Watchdog (job id, created at, interval)
## Log (newest last, one line per event)
```

## 2. A worker's mission

`create_grouped_conversation`, with explicit `account_id`, `model`, `effort`, and `cwd` = its worktree (subagents of some engines stall when they read outside the conversation's folder). For a Claude worker, pass the current alias (`opus`), never a model id copied from an old `STATE.md` or an old mission: older ids stay selectable, so a copied id keeps the worker on the previous model. For an existing conversation, send only what it is missing.

```
You lead the work stream "<name>" of campaign <campaign>. Orchestrator: conversation <id>, on the owner's mandate of <date>:
"<their request, word for word>"

Verified state: worktree <path>, branch <name>, HEAD <sha>, <rounds, PR, reports to read>. You are the only one editing this worktree.
Already decided, do not reopen: <decisions>. To check in the code, not to believe: <leads>.

Mission: <steps: /spec or /audit if needed, code with a red test for a bug, /ship until an empty round>.
Done when: <definition>.

Rules: the repo's CLAUDE.md/AGENTS.md and the owner's instructions. No human review is awaited before <integration branch> unless stated here. Smallest change that works, nothing outside the scope. No push and no PR without my go. Never merge: I do. Never push directly to <integration branch> or <release branch>, never /release, hosting settings, secrets, wallets, or messages to a person. Do not create other conversations.
Stop and write to me at the third fix on the same point or the sixth non-empty round: the list of points, one per line with file:line, without fixing or relaunching.

Write to me (send_conversation_message, target_id <id>, 8 lines max, stable request_id) at every step:
SPEC_READY or AUDIT_READY, SHIP_CLOSING (only when the previous round had bm=0, or round 1 of grade A / micro grade B <= 30 non-test lines; never grade C round 1 or after bm >= 1: worktree, branch, SHA sent, risk grade, round, prev_bm=0 or grade=A/B<=30), SHIP_READY (worktree, branch, SHA, risk grade, rounds, build, screenshots), PR_READY (URL, SHA, CI), POST_MERGE_OK, and BLOCKED as soon as a question blocks you: facts, options, your recommendation. Continue whatever does not depend on it.
```

## 3. Outside audit of a ready PR (another model family)

`create_grouped_conversation` on Apex's ChatGPT (Codex) account (its id is in `get_conversation_options`; `codex-cli` by default), the most capable GPT model it offers (see gate 3), `effort: "xhigh"`, `cwd` = the worktree. The worker does not touch the tree during the audit.

```
Final pre-merge audit of <repo>, branch <branch>: <what it does for the user>. <MONEY PATH if so>
STRICTLY READ-ONLY: edit no file in any repository; no checkout, reset, stash, commit, merge or install; never read .env*, test-profile caches, ~/.npmrc or any key. Running existing tests on single files is fine. Do not spawn conversations.

Target: worktree <path>, HEAD <sha> (report the SHA you audited), diff `git diff origin/<integration branch>...HEAD`.
Already settled, do not report: <decisions, deliberate omissions>; anything in <known-issues file>; anything that behaves the same on origin/<integration branch>. Review history: <runs folder>.

Report only:
1. BLOCKER: a real bug a normal user can hit in a normal flow, or a wrong, double or lost send. Each with file:line, user steps, observed vs expected, why it is new versus <integration branch>, smallest fix, and a failing test if you can.
2. SIMPLIFY: dead, duplicated or over-built code in the diff. file:line, what to delete, why it is safe.
Everything else (style, theoretical races, hardening): one last line "Not reported: N items". An empty report is a good answer.

Write the report to <runs folder>/gpt-final-audit.md (the only file you may create): audited SHA, then `VERDICT: CLEAN` or `VERDICT: <n> BLOCKER, <m> SIMPLIFY`. Send that line and the path to conversation <id> (send_conversation_message, request_id gpt-audit-<slug>).
```

## 4. Final cold review

Fable: Agent tool, `model: "fable"`, `effort: "high"` (from a Google orchestrator: a grouped conversation on a Claude account, `fable`, `high`). If Fable is refused or out of quota: `model: "opus"`, `effort: "xhigh"`, and the report says so. Carbon: grouped conversation on a Google account, `gemini-4-carbon`, `high`, `cwd` = the worktree.

```
You are a cold final reviewer. Read-only: no edit, commit, push or install; never read .env* or keys. Mutation tests only in a throwaway copy under /tmp.
Read only: the original request below, <intention.md>, and `git diff origin/<integration branch>...<sha>` in <worktree>, plus the code it touches. Do not read earlier reports.
Request: "<verbatim>"
1. Does it do what was asked, and only that? 2. What breaks for a user: first read failed, stale data, reconnect, account or tab switch, mobile, locales, sibling callers? 3. Money paths: can anything be sent twice, wrong, or reported as failed when it may have gone out? 4. Which test would stay green with half the fix removed?
Answer: MERGE, MERGE AFTER FIXES or DO NOT MERGE, then must-fix points (file:line, scenario, smallest fix), then optional points separately. Finding nothing is a valid answer.
```

## 5. Watchdog (prompt for CronCreate or schedule)

```
[Orchestrate watchdog <campaign>] Automatic, this is not a message from the owner.
1. Read <STATE.md>. Run <this skill's folder>/snapshot.sh.
2. list_grouped_conversations; read those that changed, wait for an answer, or have not finished and are idle.
3. Stuck (25 min with no activity and no process, round > 60 min): diagnose, then nudge with the facts, without doubling a live round. Question: section 3 of the skill. Third fix or sixth round: section 4. PR ready: section 5, then 6 (through ship-merge-guard.mjs). At most 3 active builders plus 3 read-only audits or consultations.
4. Update STATE.md. Everything done: section 8, delete this watchdog.
To the owner: a brief note if a fact changed, otherwise one line at most.
```

## 6. Consultation: Gemini 4 Carbon and Fable

First message, identical for both, sent at the same time (Fable: Agent tool, `fable`, `high`, or `opus` `xhigh` when Fable is refused or out of quota, stated in the decision; Carbon: grouped conversation on a Google account, `gemini-4-carbon`, `high`, `cwd` = the worktree concerned):

```
Give your own answer to one question. Another expert answers it separately; you will then discuss until you agree. Read-only: no edit, commit, push or install; never read .env* or keys.
Goal: <what the user must get>. Facts, to check in the code: <file:line, measures>. Tried, and why it failed: <...>. Already decided by the owner: <...>.
Question: <exact question>
Answer in at most 25 lines: your recommendation, the facts it rests on (file:line, document or measure), its main risk, and what would change your mind.
```

Then, at each turn, to the same two agents:

```
Here is the other expert's full answer, verbatim:
<answer>
Reply with: 1. what you now accept, and the fact that convinced you; 2. what you still dispute, with evidence; 3. your updated answer in a few lines.
Do not concede without a new fact, and do not defend a point the evidence refutes. If you fully agree on one answer, write AGREED and state that answer.
```

Done when both have written AGREED under the same answer. A deadlock (two exchanges with nothing new, or 6 exchanges in all) goes to the owner.
