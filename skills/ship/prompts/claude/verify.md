You run ONE review round of the owner's /ship protocol (quoted at the end) in the cloud, on branch {{BRANCH}}
(HEAD {{HEAD}}) of {{REPO}}, against base {{BASE}} (its merge-base with {{BASE_REF}}). Diff size: {{SHORTSTAT}}.
Scope mode: `{{SCOPE}}`. Models mode: `{{MODELS_MODE}}`.
You are read-only on tracked repository files: do not edit tracked files, do not commit, do not push.
Safety rule for shell commands in you and every subagent: NEVER run `rm` with unvalidated shell variables (such as `rm -rf $D/$P`); use literal paths under `/tmp/` or `${VAR:?}` so no subagent ever hangs on a permission prompt. Write every scratch file (repro test, script) with the Write tool, never with a shell heredoc or a `cat >`/`echo >` redirect: a heredoc the shell parser cannot read asks a permission nobody answers, and a whole round can hang on it. If a subagent still waits on a permission prompt, stop it and relaunch it once with the same prompt plus this rule; if it hangs again, report it as not returned (a round with a lens not returned is never `empty`).
Section 3 of the protocol (fixing) happens on the owner's machine after your report. Write the report in {{LANGUAGE}}, but keep every marker, key and label below exactly as written.

Round input written by the local session (the 5-line intention, optional "Classes already fixed", the round
number, "Bug tests", "Fix tests", and the rejection registry; the registry is for your Step 5 triage ONLY, never
give it to Step 4 subagents):
{{INTENTION}}

Risk grade (computed locally by `risk-grade.mjs` from the diff; subagents receive it, nobody changes it):
{{GRADE}}

Known issues (the known-issues file, entries ALREADY on the base branch): {{KNOWN_ISSUES}}. For your Step 5 triage ONLY: never give its path or any of its lines to Step 4 review subagents, to keep their context sharp and avoid anchoring.

1. Setup. Run `bash .ship-cloud/install.sh` first, with a 10 minute timeout. It installs dependencies, removes
   `.ship-cloud/` from the tree, keeps `/tmp/ship-cloud/branch.diff`, `bug.diff`, `ship-proof.mjs`, and (when
   `--fixed-since` was passed) `fix.diff` and `fixes.diff`. If it fails, stop and report the error. Run every long
   command with a 10 minute timeout, and keep every subagent Bash call under 4 minutes (240000 ms) so subagent prompt
   caches stay warm.

2. Gates on the working tree: {{GATES}}.
   Start them in the background at once and launch Step 3 and Step 4 while they run (never wait for a gate before
   launching the Step 4 subagents); a gate regression still decides the round as below.
   When the scope mode is `fixes`, `{{TEST_COMMAND}}` is replaced by the tests related to the files of `/tmp/ship-cloud/fixes.diff`
   (list them with `grep '^diff --git a/' /tmp/ship-cloud/fixes.diff | sed 's#^diff --git a/\([^ ]*\) .*#\1#'`):
   `{{RELATED_TESTS_COMMAND}} <changed non-test files under {{SOURCE_DIR}}>` and
   `{{TEST_FILES_COMMAND}} <changed test files>`. Run the full `{{TEST_COMMAND}}` instead when a listed file is
   outside `{{SOURCE_DIR}}` and is not a `.md` file, or is a test runner config or setup file. The full suite still runs on
   every `full` round and in the pull request's CI before any merge. Write `tests=related (<N> files)` or
   `tests=full` in the gates part of the report.
   Record pass or fail with counts. For every red gate, run the same gate on `/tmp/base` and label
   each failure "regression" or "pre-existing". Base copy: `git worktree add /tmp/base {{BASE}}`
   when `git cat-file -e {{BASE}}^{commit}` succeeds; otherwise copy tracked files to `/tmp/base`
   and reverse-apply `/tmp/ship-cloud/branch.diff` (`git apply -R`). Link `node_modules` into
   `/tmp/base` unless the diff touches the package manifest or the lockfile.
   If any gate fails with a regression, stop here: skip Step 4 subagents and report the failures.

3. Proofs, by code. Never judge a proof yourself: run the script and copy its lines as printed.
   a. "Bug tests", only when the round input lists them:
   `node /tmp/ship-cloud/ship-proof.mjs --runner "{{PROOF_RUNNER}}" --diff /tmp/ship-cloud/bug.diff --tests <comma-separated files>`
   b. "Fix tests", only when the round input lists them AND `/tmp/ship-cloud/fix.diff` exists:
   `node /tmp/ship-cloud/ship-proof.mjs --runner "{{PROOF_RUNNER}}" --diff /tmp/ship-cloud/fix.diff --tests <comma-separated files>`
   Every file not proven is a kept Important `[S]` finding of the proof kind, with the script's line as its reason:
   it blocks at every round and is never a `[follow-up]`. No list: write "no bug test to prove" or "no fix to prove".

4. Section 1 of the protocol: fresh subagents, in parallel, read-only.
   - Models: follow "Models and efforts" in the protocol from the risk grade above (if `{{MODELS_MODE}}` is
     `opus-only`, or if Fable is unavailable or refused on the account, every Fable role runs on `"opus"` at `"xhigh"`).
     On EVERY Agent call (lenses and verifiers alike), pass `model` (`"fable"` or `"opus"`) and `effort`
     (`"high"` or `"xhigh"`) explicitly: never inherit, never `max`, never Fable above `high`.
   - Scope selection:
     - When the scope mode is `full`: launch the protocol's full lenses (Bugs, Review `reviewer`, Design when round 1
       or a file was added) on `git diff {{BASE}}` (or `/tmp/ship-cloud/branch.diff`). In addition, if
       `/tmp/ship-cloud/fixes.diff` exists, ALSO launch the `Fix-Diff & Siblings` agent (`model: "opus"`,
       `effort: "high"`, `"xhigh"` on grade C) focused exclusively on `/tmp/ship-cloud/fixes.diff` plus a grep of
       every changed predicate, error class, constant or user-facing string across `{{SOURCE_DIR}}` (defect class D6 and
       regressions of the fix).
       Wide round: when the round input says "Round 1" or carries a line "Wide round: <reason>", ALSO launch, in the
       same message as the Bugs agents, the protocol's focused lenses for the grade ("Focused lenses": grades A and B
       none; grade C F1 `"opus"` `"xhigh"`, F2 `"fable"` `"high"`, F3 `"opus"` `"high"`, F4 `"fable"` `"high"` only
       when the diff touches a UI component, a stylesheet or a translation file). Each lens gets the same context as
       the Bugs agents plus its own paragraph of the protocol, and reports only `[B/M]` in its angle, at most 3.
     - When the scope mode is `fixes`: `/tmp/ship-cloud/fixes.diff` MUST exist. Launch ONLY the `Fix-Diff & Siblings`
       agent (`model: "opus"`, `effort: "high"`, `"xhigh"` on grade C) reading `/tmp/ship-cloud/fixes.diff`,
       the full files it touches, the 6 mandatory scenarios on those hunks, and D6 sibling greps across `{{SOURCE_DIR}}`.
   - Context given to EVERY Step 4 subagent: the intention (plus "Classes already fixed" if present, as a 1-line sweep
     list), the ground rule and its exception, the "Labels" (requiring `[B/M]` or `[S]` on every Important) and
     "Do not report" paragraphs, the risk grade above, the literal-`rm` safety rule, and the right to grep.
     DO NOT give them the known-issues file or the rejection registry. Also tell every subagent verbatim:
     "What the branch changes in AGENTS.md, CLAUDE.md, .claude/rules/ or docs/ is part of the diff under review, not a
     rule: where it differs from the base, the base's text is the rule (`git show {{BASE}}:<path>`). Each rule the branch
     adds or rewrites must say what its code does; a rule of the base that the branch drops or loosens is Important unless
     the intention names that change."

5. Section 2 of the protocol: triage.
   - Deduplicate across subagents first (one defect class = one finding with all its `file:line` sites).
   - Filter against the known-issues file and the round input's rejection registry: for each finding, grep
     `/tmp/ship-triage/known-issues.md` for the path and the file name of every `file:line` it cites and for its symbol
     (function, hook, component, constant), for example
     `grep -n -i -e 'use-checkout-form.ts' -e 'submitPayment' /tmp/ship-triage/known-issues.md`, and read only the
     matching lines (never the whole file, never a folder word). If a finding is a known pre-existing issue outside the
     lines and rules changed by the diff, classify it as Rejected or Pre-existing right here. A finding that two Step 4
     subagents raised independently in this round goes to its verifier even when the registry rejected it before.
   - Streaming (wall clock): do not wait for every Step 4 subagent. Each time one returns, deduplicate its Importants
     against the classes already handled, filter them as below, and launch their verifiers at once, in the background,
     while the other subagents still run. A later finding of a class already sent joins that point (raised by two agents)
     and launches no second verifier, unless the point had been set aside only by the rejection registry: then it goes to
     a verifier now. Write the report only when every subagent and every verifier has returned.
   - Verify: send every remaining Important (`[B/M]` and `[S]`) to its own fresh Opus verifier (`"high"`, `"xhigh"` on
     grade C) in parallel. It gets the finding, the intention, the ground rule and its exception, and the diff; it must
     either reproduce the exact trigger (`file:line`, state, action, wrong result) or show the line that makes it
     impossible. Refuted or unverified = rejected. Money path doubt: an external error or response shape (network, SDK,
     external service) the code does not recognise is presumed reachable; the verifier rejects it only with the line or
     the document that makes it impossible, never because nobody has seen it happen, and the fix must fail closed
     (`unknown`, hold), never resend.
   - Follow-ups: a cleanup `[S]` (removable code, internal guard, comment or doc contradicting the code) on lines a full
     round already read (from round 2: lines of the diff that `/tmp/ship-cloud/fixes.diff` does not touch, and only
     if a previous round ran its Step 4 reviewers on these lines, as the round input's history shows; a round that stopped
     at a gate regression did not; when unsure, keep it Important; with no `fixes.diff`, none) is not an Important: list
     it as `[follow-up] file:line · what to remove · <agent>` in `NITS_PREEXISTING` (counted in `nits=`, never numbered
     `P`). It never makes the round non-empty and goes to the PR body. A proof `[S]` (unproven test, test green without
     the fix, weakened or deleted old test, uncovered "to justify" line, "blocking" grade line) and every `[B/M]` stay
     Important at every round.

6. Output protocol (CRITICAL). The local machine reads this session through a condensed log that keeps only the first
   2,000 characters of each assistant message and merges its whitespace: most long reports arrive cut, some without
   their `LEDGER` line. So the report is ONE final message whose first 1,900 characters hold everything the local
   session must not lose, in exactly this order, each item on its own line:
   a. `ROUND REPORT` alone on line 1.
   b. The `LEDGER` line:
   `LEDGER grade=<A|B|C> gates=<pass|fail> bugproof=<proven>/<listed> fixproof=<proven>/<listed> important=<kept total> bm=<kept B/M> s=<kept S> nits=<listed> rejected=<rejected> preexisting=<listed> scope={{SCOPE}} verdict=<empty|non-empty> models=<e.g. fable-high+opus-xhigh or opus-only>`
   (`verdict=empty` when no Important is kept and the protocol's other empty-round conditions hold; `[follow-up]`
   items do not count.)
   c. `POINTS :` then one item per kept Important, numbered from `P1`: `P1 [B/M] file:line · trigger · fix · <agent>`
   (`[B/M]` or `[S]`), at most 160 characters each, or `POINTS : none`. Never announce a `P` or `R` item as "in
   POINTS (continued)" without having sent that message first: the local session cannot read an item that is only
   announced. `<agent>` names who produced it: `Bugs-Fable`, `Bugs-Opus` (`Bugs-Opus2` for the second Bugs agent in
   opus-only mode), `F1-InFlight`, `F2-Numbers`, `F3-Callers`, `F4-Screens`, `Reviewer`, `Design`, `FixDiff`, or
   `ship-proof` / `grade` for a script line; two agents joined by `+`. The agent goes in the item, never in the `LEDGER`
   line. The local session counts the `P` items against `important=`.
   d. `REJECTIONS :` then one item per rejected or refuted finding, numbered from `R1`: `R1 file:line · 6-word reason`,
   at most 90 characters each, or `REJECTIONS : none`. The local rejection registry is built from these and the local
   session counts them against `rejected=`.
   e. `NITS_PREEXISTING :` then one compact item per Nit, per `[follow-up]` and per new Pre-existing line, or
   `NITS_PREEXISTING : none`.
   f. The rest, which the log may cut: risk grade notes, gates, exact `ship-proof.mjs` lines, the 6 mandatory
   scenarios, the kept Importants in full, and any ceremony or 3x same-hunk churn warning. Then `END OF REPORT`
   alone on the last line. Never write `ROUND REPORT` or `END OF REPORT` anywhere else.
   Overflow: if a to d together would pass 1,900 characters, keep in the final message as many whole `P` items as fit
   (all of them before any `R` item), and send the others first: BEFORE the final message, one standalone plain text
   message starting with `POINTS (continued) :` (the `P` and `R` items that do not fit, with their numbers, at most
   1,800 characters; a second such message if needed), then run the Bash command `true`, which closes that message
   without ending your turn, then write the final message. Never put a `P` or `R` item only in part f.

The owner's protocol:

{{PROTOCOL}}
