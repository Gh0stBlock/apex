#!/usr/bin/env python3
"""Run one /ship review round in Google Antigravity Cloud (Google native, no Claude dependency).

Google Cloud counterpart of scripts/verify-in-cloud.sh: no Claude account, no Claude CLI, no Claude
model, no RemoteTrigger. The Google account comes from the Google accounts registry (see
run-in-google-cloud.py), detected from the calling session or given with `--account`.

What runs locally:
  - Branch and untracked-files guard (refuses the protected branches of the settings and untracked files)
  - Local pre-flight via pre-ship-check.mjs (static checks + local ship-proof.mjs gate on listed tests)
  - Risk grade computed by code (risk-grade.mjs)
  - Transport of the reviewed commit: the published branch, a short-lived review ref
    (refs/ship-review/...), or the diff itself in the prompt (zero push)

What runs concurrently in Google Cloud on the selected account:
  - Main VM (settings google.reviewModel): setup + checker anti-tampering + static gates + related
    tests + ship-proof.mjs + parallel fresh read-only review subagents + independent verifiers.
  - Optional parallel test shard VMs (settings google.testShards, default 0: the full suite is left to
    CI; pass --test-shards N on a fast model, settings google.shardModel, to opt in).

Usage:
  verify-in-google-cloud.py [--account <id|label|email>] [--project <key|uuid>]
                            [--model <gemini-model>] [--shard-model <gemini-model>]
                            [--scope full|fixes] [--fixed-since <commit>] [--base <ref>]
                            [--test-shards <N>] [--round <N>] [--prompt <file|smoke>]
                            [--continue <reason>] [--ignore-allowance-cooldown]
                            [--skip-preflight] [--dry-run] [--timeout <sec>]
                            <worktree> [round-file]

Review rounds past the cap (settings roundCap, default 6; from --round or the round file's name)
are refused without --continue "<reason>"; the reason is written to the ledger row as a
`continue=` column before the commit.
"""
from __future__ import annotations

import argparse
import atexit
import base64
import concurrent.futures
import gzip
import hashlib
import importlib.util
import os
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import textwrap
import time
from datetime import datetime, timezone
from pathlib import Path

GOOGLE_DIR = Path(__file__).resolve().parent
SCRIPTS_DIR = GOOGLE_DIR.parent
SKILL_DIR = SCRIPTS_DIR.parent
PROMPTS_DIR = SKILL_DIR / "prompts" / "google"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from ship_config import load_config  # noqa: E402

CFG = load_config()
RUNS_DIR = Path(CFG["runsDir"])
REMOTE = CFG["remote"]
BASE_BRANCH = CFG["baseBranch"]
BASE_REF = CFG["baseRef"]

DEFAULT_REVIEW_MODEL = CFG["google"]["reviewModel"]
DEFAULT_SHARD_MODEL = CFG["google"]["shardModel"]
DEFAULT_TEST_SHARDS = int(CFG["google"]["testShards"])
DEFAULT_TIMEOUT = int(CFG["google"]["timeout"])
DEFAULT_SHARD_TIMEOUT = int(CFG["google"].get("shardTimeout") or 1200)
MAX_PROMPT_BYTES = 180_000
# The VM works in a clone of the project's repository, whose remote is always `origin`.
VM_REMOTE = "origin"
VM_DIR = "/tmp/ship-review"

NO_TEST_EXCLUDES = [
    ".",
    ":(exclude)*.test.*",
    ":(exclude)*.spec.*",
    ":(exclude)**/__tests__/**",
    ":(exclude)**/__snapshots__/**",
    # Test data stays with the tests: reverted with the fix, it turns a test red for nothing (a false "proven").
    ":(exclude)*.fixtures.*",
    ":(exclude)**/__fixtures__/**",
    ":(exclude)**/fixtures/**",
]


def _load_rgc():
    spec = importlib.util.spec_from_file_location("run_in_google_cloud", GOOGLE_DIR / "run-in-google-cloud.py")
    if spec is None or spec.loader is None:
        raise SystemExit("ERROR: unable to load run-in-google-cloud.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["run_in_google_cloud"] = mod
    spec.loader.exec_module(mod)
    return mod


def _git_env() -> dict[str, str]:
    env = dict(os.environ)
    # As verify-in-cloud.sh: no background git maintenance or auto-gc on a shared worktree.
    env["GIT_CONFIG_COUNT"] = "2"
    env["GIT_CONFIG_KEY_0"] = "maintenance.auto"
    env["GIT_CONFIG_VALUE_0"] = "false"
    env["GIT_CONFIG_KEY_1"] = "gc.auto"
    env["GIT_CONFIG_VALUE_1"] = "0"
    return env


def git(repo: Path, *args: str, check: bool = True, binary: bool = False):
    res = subprocess.run(
        ["git", "-C", str(repo), *args],
        env=_git_env(),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if check and res.returncode != 0:
        err = res.stderr.decode("utf-8", "replace").strip()
        raise SystemExit(f"ERROR: git {' '.join(args)} failed: {err}")
    if binary:
        return res.stdout if check else (res.returncode, res.stdout)
    out = res.stdout.decode("utf-8", "replace").strip()
    return out if check else (res.returncode, out)


def gzip_b64_with_sha256(raw: bytes) -> tuple[str, str]:
    sha = hashlib.sha256(raw).hexdigest()
    gz = gzip.compress(raw, compresslevel=9, mtime=0)
    b64 = base64.b64encode(gz).decode("ascii")
    wrapped = "\n".join(textwrap.wrap(b64, 76))
    return wrapped, sha


def is_claude_model(model: str) -> bool:
    low = model.strip().lower()
    return low.startswith("claude") or "opus" in low or "sonnet" in low or "haiku" in low or "fable" in low


_TEST_PATH_RE = re.compile(r"^[-•*\s]*(?:\d+[.)]\s*)?`?([^\s`()]+?\.(?:test|spec)\.[cm]?[jt]sx?)`?(?:\s|$|\(|:|;|,)")
_TEST_PLACEHOLDER_RE = re.compile(r"^(?:\(|none\b|n/a\b|empty\b)", re.I)


def extract_listed_tests(intention_text: str) -> tuple[list[str], list[str]]:
    """Parse the "Bug tests" and "Fix tests" file paths of a round file (same rules as pre-ship-check.mjs)."""
    bug_tests: list[str] = []
    fix_tests: list[str] = []
    seen_bug: set[str] = set()
    seen_fix: set[str] = set()

    def _push(target: list[str], seen: set[str], raw: str) -> None:
        trimmed = raw.strip()
        if not trimmed:
            return
        clean_start = trimmed.lstrip("-•* ").lstrip("`")
        if _TEST_PLACEHOLDER_RE.match(clean_start):
            return
        head_part = re.sub(r"\s+\([\s\S]*$", "", trimmed)
        for piece in head_part.split(","):
            m = _TEST_PATH_RE.match(piece.strip())
            if m and m.group(1) not in seen:
                seen.add(m.group(1))
                target.append(m.group(1))

    section: str | None = None
    for raw_line in intention_text.splitlines():
        line = raw_line.strip()
        low = line.lower()
        head = re.sub(r"^#{0,3}\s*(?:\*\*)?", "", low)
        if re.match(r"^bug tests\b", head):
            section = "bug"
            rest = re.sub(r"^#{0,3}\s*(?:\*\*)?bug tests(?:\*\*)?\s*:?\s*(?:\*\*)?", "", line, flags=re.I)
            _push(bug_tests, seen_bug, rest)
            continue
        if re.match(r"^fix tests\b", head):
            section = "fix"
            rest = re.sub(r"^#{0,3}\s*(?:\*\*)?fix tests(?:\*\*)?\s*:?\s*(?:\*\*)?", "", line, flags=re.I)
            _push(fix_tests, seen_fix, rest)
            continue
        if re.match(r"^#{1,3}\s+", line) or re.match(
            r"^(?:\*\*)?(?:rejection registry|round\s+\d+|classes already|intention\b|notes?\b)", head
        ):
            section = None
            continue
        if section and line:
            _push(bug_tests if section == "bug" else fix_tests, seen_bug if section == "bug" else seen_fix, line)
    return bug_tests, fix_tests


def filter_known_issues(known_text: str, changed_files: list[str]) -> str:
    """The known-issues entries that cite a changed file, newest first, no character cap.

    The VM cannot read the file itself (it is not in the repository), so the selection travels in the
    prompt. It is made by the shared helper `known-issues-filter.mjs`: exact relative path or specific
    filename only. A looser rule (any directory word, any stem, then a character cap) kept almost
    every entry and then cut the newest ones."""
    if not known_text.strip():
        return "(none)"
    with tempfile.TemporaryDirectory(prefix="ship-known-") as tmp:
        known_file = Path(tmp) / "known-issues.md"
        files_file = Path(tmp) / "files.txt"
        known_file.write_text(known_text, encoding="utf-8")
        files_file.write_text("\n".join(changed_files) + "\n", encoding="utf-8")
        res = subprocess.run(
            ["node", str(SCRIPTS_DIR / "known-issues-filter.mjs"), "--known", str(known_file), "--files", str(files_file)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
    if res.returncode != 0:
        raise SystemExit(f"ERROR: known-issues-filter.mjs failed: {res.stderr.strip()[:300]}")
    return res.stdout.strip()


ROUND_CAP = int(CFG["roundCap"])


def round_number(round_arg: str | None, intention_file: str | None) -> int | None:
    """The review round number: `--round` (`7`, `7-smoke`), else the round file's name (`round-7.md`)."""
    m = re.match(r"^(\d+)", round_arg or "")
    if m:
        return int(m.group(1))
    # Only a `round-<N>` name: a dated file (`2026-12-02-intention.md`) is not round 2026.
    m = re.match(r"^round-(\d+)", Path(intention_file).name if intention_file else "")
    return int(m.group(1)) if m else None


def continue_field(reason: str | None) -> str | None:
    """The ledger column of a round past the cap: `continue=<reason>` on one line, with no `=` or tab
    in the reason, so no parser can read a key (`verdict=empty`) out of it."""
    if reason is None:
        return None
    clean = re.sub(r"\s+", " ", reason.replace("=", ":")).strip()[:200]
    if not clean:
        raise SystemExit('ERROR: --continue needs a reason, e.g. --continue "late [B/M] on the payment path at round 6"')
    return f"continue={clean}"


REVIEW_REF_PREFIX = "refs/ship-review/"
REVIEW_REF_MAX_AGE_S = 24 * 3600
REVIEW_REF_NAME_RE = re.compile(r"^refs/ship-review/[A-Za-z0-9._-]+/(\d{14})-\d+-[0-9a-f]{12}$")
# A file that can hold secrets (`.env`, `.env.local`, `.env.production.local`), never its documented sample.
ENV_FILE_RE = re.compile(r"(?:^|/)\.env(?:\.[^/]*)?$")
ENV_SAMPLE_RE = re.compile(r"\.(?:example|sample|template)$")


def review_push_url(repo_slug: str) -> str:
    """Where a review ref is pushed: `SHIP_REVIEW_PUSH_URL` (tests), else settings `google.pushUrl`, else
    the project's GitHub repository by its https URL (a clone's `origin` may have its push URL
    disabled on purpose). Empty when there is no repository to name."""
    explicit = os.environ.get("SHIP_REVIEW_PUSH_URL") or str(CFG["google"].get("pushUrl") or "")
    if explicit:
        return explicit
    return f"https://github.com/{repo_slug}.git" if repo_slug else ""


_SLUG_RE = re.compile(r"[:/]([A-Za-z0-9._-]+/[A-Za-z0-9._-]+?)(?:\.git)?/?$")


def repo_slug(repo: Path, project_repo: str = "") -> str:
    """owner/repo of the reviewed repository: the Google project's `repo`, else settings `githubRepo`,
    else parsed from the remote's URL (the URL itself may hold a token and is never printed)."""
    if project_repo:
        return project_repo
    if CFG.get("githubRepo"):
        return str(CFG["githubRepo"])
    rc, url = git(repo, "remote", "get-url", REMOTE, check=False)
    match = _SLUG_RE.search(url) if rc == 0 else None
    return match.group(1) if match else ""


def redact_url(url: str) -> str:
    """A URL fit to print: any `user:token@` part removed."""
    return re.sub(r"(://)[^/@\s]+@", r"\1", url)


def review_ref_name(branch: str, head_full: str, now: datetime | None = None) -> str:
    """`refs/ship-review/<branch>/<UTC time>-<launcher pid>-<commit>`.

    The name is outside `refs/heads` and `refs/tags`: it is no branch, opens no pull request and
    starts no CI or preview build. Each run has its own (time, pid and commit), so a run that ends
    never deletes the ref another run's VMs have yet to fetch. The time lets a later run delete a
    ref that a killed launcher left behind."""
    slug = re.sub(r"\.{2,}", ".", re.sub(r"[^A-Za-z0-9._-]+", "-", branch)).strip("-.") or "detached"
    if slug.endswith(".lock"):
        slug += "-"
    stamp = (now or datetime.now(timezone.utc)).strftime("%Y%m%d%H%M%S")
    return f"{REVIEW_REF_PREFIX}{slug}/{stamp}-{os.getpid()}-{head_full[:12]}"


def secret_like_files(paths: list[str]) -> list[str]:
    """Changed files whose name says they can hold secrets. A pushed commit stays readable by its
    hash to everyone with access to the repository after its ref is deleted: such a branch is
    never pushed by the launcher."""
    return [path for path in paths if ENV_FILE_RE.search(path) and not ENV_SAMPLE_RE.search(path)]


def _git_remote(repo: Path, *args: str, timeout: int = 120) -> tuple[int, str]:
    """A git command that talks to the remote: never waits for a credential prompt, never hangs."""
    env = _git_env()
    env["GIT_TERMINAL_PROMPT"] = "0"
    try:
        res = subprocess.run(
            ["git", "-C", str(repo), *args], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout
        )
    except subprocess.TimeoutExpired:
        return 124, ""
    return res.returncode, res.stdout.decode("utf-8", "replace").strip()


def _require_review_ref(ref: str) -> None:
    if not ref.startswith(REVIEW_REF_PREFIX) or ".." in ref:
        raise SystemExit(f"ERROR: refusing to touch a ref outside {REVIEW_REF_PREFIX}: {ref}")


_pushed_review_refs: list[tuple[Path, str, str]] = []
_active_rgc: object | None = None
_cleanup_hooks_registered = False


def delete_review_ref(repo: Path, url: str, ref: str) -> bool:
    _require_review_ref(ref)
    rc, _ = _git_remote(repo, "push", "--quiet", url, f":{ref}")
    if rc == 0:
        _pushed_review_refs[:] = [entry for entry in _pushed_review_refs if entry != (repo, url, ref)]
    return rc == 0


def _delete_pushed_review_refs() -> None:
    for repo, url, ref in list(_pushed_review_refs):
        if not delete_review_ref(repo, url, ref):
            print(f"WARNING: review ref not deleted, the next run removes it after a day: {ref}", file=sys.stderr)


def _terminate_active_rgc_tasks(*, shutting_down: bool = False) -> None:
    terminate = getattr(_active_rgc, "terminate_active_tasks", None)
    if callable(terminate):
        terminate(shutting_down=shutting_down)


def _cleanup_on_signal(signum: int, _frame: object) -> None:
    """A killed launcher terminates active child VMs and deletes its review ref, then dies of the same signal."""
    _terminate_active_rgc_tasks(shutting_down=True)
    _delete_pushed_review_refs()
    signal.signal(signum, signal.SIG_DFL)
    os.kill(os.getpid(), signum)


def _install_signal_cleanup() -> None:
    global _cleanup_hooks_registered
    if not _cleanup_hooks_registered:
        atexit.register(_delete_pushed_review_refs)
        atexit.register(_terminate_active_rgc_tasks)
        _cleanup_hooks_registered = True
    try:
        for signum in (signal.SIGTERM, signal.SIGHUP):
            signal.signal(signum, _cleanup_on_signal)
    except ValueError:
        pass  # not the main thread: the exit hook still runs


def push_review_ref(repo: Path, url: str, ref: str, head_full: str) -> bool:
    """Push the reviewed commit under `ref`, never forced, and read it back.

    False means the commit is not there for the VM to fetch: the caller sends the patch instead.
    A ref that was pushed is deleted when the launcher exits, whatever the outcome."""
    _require_review_ref(ref)
    rc, _ = _git_remote(repo, "push", "--quiet", url, f"{head_full}:{ref}")
    if rc != 0:
        return False
    _install_signal_cleanup()
    _pushed_review_refs.append((repo, url, ref))
    rc, listing = _git_remote(repo, "ls-remote", url, ref)
    return rc == 0 and listing.split()[:1] == [head_full]


def stale_review_refs(listing: str, now: datetime) -> list[str]:
    """Review refs of an `ls-remote` listing made more than a day ago: a launcher that was killed
    could not delete its own."""
    stale = []
    for line in listing.splitlines():
        parts = line.split()
        match = REVIEW_REF_NAME_RE.match(parts[1]) if len(parts) == 2 else None
        if not match:
            continue
        made = datetime.strptime(match.group(1), "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
        if (now - made).total_seconds() > REVIEW_REF_MAX_AGE_S:
            stale.append(parts[1])
    return stale


def delete_stale_review_refs(repo: Path, url: str) -> int:
    rc, listing = _git_remote(repo, "ls-remote", url, f"{REVIEW_REF_PREFIX}*")
    if rc != 0:
        return 0
    return sum(delete_review_ref(repo, url, ref) for ref in stale_review_refs(listing, datetime.now(timezone.utc)))


def build_transport_plan(
    *,
    repo: Path,
    branch: str,
    head_full: str,
    base_full: str,
    base_ref: str,
    fixed_since: str | None,
    need_ship_proof: bool,
    review_ref: str | None = None,
) -> dict:
    """Choose how the VM gets the reviewed commit.

    `published`: the branch is on origin at HEAD, the VM fetches it. `review-ref`: the caller pushed
    HEAD under `review_ref`, the VM fetches that. In both the VM holds the commits, so every diff
    is made there by git. `zero-push-patch`: nothing is on the remote, the diff travels in the
    prompt as gzip+base64 and the model on the VM writes it back to a file."""
    dirty = bool(git(repo, "diff", "HEAD", "--name-only"))
    rc_origin, origin_branch_sha = git(repo, "rev-parse", "--verify", "-q", f"{REMOTE}/{branch}^{{commit}}", check=False)
    published = (not dirty) and rc_origin == 0 and origin_branch_sha == head_full
    if dirty:
        review_ref = None  # the ref holds HEAD, not the uncommitted changes
    fetched = published or bool(review_ref)

    # Determine a checkout base that exists on the remote for zero-push mode.
    checkout_base = base_full
    if not fetched:
        rc_anc, _ = git(repo, "merge-base", "--is-ancestor", base_full, BASE_REF, check=False)
        if rc_anc != 0:
            # Stacked on an unpushed local branch: anchor the checkout on the merge-base with the base branch.
            checkout_base = git(repo, "merge-base", "HEAD", BASE_REF)

    payload_blocks: list[str] = []
    setup_lines: list[str] = [f"mkdir -p {VM_DIR}"]
    branch_ref_fetch = f"+refs/heads/{BASE_BRANCH}:refs/remotes/{VM_REMOTE}/{BASE_BRANCH}"
    if base_ref.startswith(f"{REMOTE}/") and base_ref != BASE_REF:
        base_branch_name = base_ref[len(REMOTE) + 1 :]
        branch_ref_fetch += f" +refs/heads/{base_branch_name}:refs/remotes/{VM_REMOTE}/{base_branch_name}"

    if fetched:
        head_fetch = (
            f"+refs/heads/{branch}:refs/remotes/{VM_REMOTE}/{branch}" if published else f"+{review_ref}:refs/remotes/ship-review/head"
        )
        setup_lines.append(f"git fetch {VM_REMOTE} {head_fetch} {branch_ref_fetch}")
        setup_lines.append(f"git checkout --detach {head_full}")
        setup_lines.append(f'test "$(git rev-parse HEAD)" = "{head_full}"')
        setup_lines.append(f"git diff {base_full} --binary > {VM_DIR}/branch.diff")
    else:
        raw_apply_diff = git(repo, "diff", checkout_base, "--binary", binary=True)
        setup_lines.append(f"git fetch {VM_REMOTE} {branch_ref_fetch}")
        setup_lines.append(f"git checkout --detach {checkout_base}")
        if raw_apply_diff:
            b64_diff, sha_diff = gzip_b64_with_sha256(raw_apply_diff)
            setup_lines.append(
                f"Decode `GZIPPED_BASE64_APPLY_DIFF_START..END` (at the bottom of this prompt) to `{VM_DIR}/apply.diff`, "
                f"verify `sha256sum {VM_DIR}/apply.diff` equals `{sha_diff}`, and run `git apply --index {VM_DIR}/apply.diff`."
            )
            payload_blocks.append(
                f"GZIPPED_BASE64_APPLY_DIFF_START\n{b64_diff}\nGZIPPED_BASE64_APPLY_DIFF_END"
            )
            if checkout_base == base_full:
                setup_lines.append(f"cp {VM_DIR}/apply.diff {VM_DIR}/branch.diff")
            else:
                raw_review_diff = git(repo, "diff", base_full, "--binary", binary=True)
                b64_rdiff, sha_rdiff = gzip_b64_with_sha256(raw_review_diff)
                setup_lines.append(
                    f"Decode `GZIPPED_BASE64_REVIEW_DIFF_START..END` to `{VM_DIR}/branch.diff` "
                    f"(verify sha256 `{sha_rdiff}`)."
                )
                payload_blocks.append(
                    f"GZIPPED_BASE64_REVIEW_DIFF_START\n{b64_rdiff}\nGZIPPED_BASE64_REVIEW_DIFF_END"
                )
        else:
            setup_lines.append(f": > {VM_DIR}/branch.diff")

    # Optional --fixed-since diffs (only needed on the review VM, never on the test shards).
    review_extra_setup: list[str] = []
    review_extra_blocks: list[str] = []
    if fixed_since:
        fix_files_out = git(repo, "log", "--first-parent", "--no-merges", "--name-only", "--format=", f"{fixed_since}..HEAD")
        dirty_files_out = git(repo, "diff", "HEAD", "--name-only")
        fix_files = sorted({f.strip() for f in (fix_files_out + "\n" + dirty_files_out).splitlines() if f.strip()})
        raw_fixes_diff = (
            git(repo, "diff", fixed_since, "--binary", "--", *fix_files, binary=True) if fix_files else b""
        )
        raw_fix_diff = git(repo, "diff", fixed_since, "--binary", "--", *NO_TEST_EXCLUDES, binary=True)
        # With the commits on the VM, git makes the two fix diffs there: nothing to write back by hand.
        made_on_vm = fetched and git(repo, "merge-base", "--is-ancestor", fixed_since, head_full, check=False)[0] == 0
        if made_on_vm:
            if raw_fixes_diff:
                paths = " ".join(shlex.quote(f) for f in fix_files)
                review_extra_setup.append(f"git diff {fixed_since} --binary -- {paths} > {VM_DIR}/fixes.diff")
            if raw_fix_diff:
                excludes = " ".join(shlex.quote(spec) for spec in NO_TEST_EXCLUDES)
                review_extra_setup.append(f"git diff {fixed_since} --binary -- {excludes} > {VM_DIR}/fix.diff")
        if raw_fixes_diff and not made_on_vm:
            b64_fx, sha_fx = gzip_b64_with_sha256(raw_fixes_diff)
            review_extra_setup.append(
                f"Decode `GZIPPED_BASE64_FIXES_DIFF_START..END` to `{VM_DIR}/fixes.diff` (verify sha256 `{sha_fx}`)."
            )
            review_extra_blocks.append(
                f"GZIPPED_BASE64_FIXES_DIFF_START\n{b64_fx}\nGZIPPED_BASE64_FIXES_DIFF_END"
            )
        if raw_fix_diff and not made_on_vm:
            b64_f, sha_f = gzip_b64_with_sha256(raw_fix_diff)
            review_extra_setup.append(
                f"Decode `GZIPPED_BASE64_FIX_DIFF_START..END` to `{VM_DIR}/fix.diff` (verify sha256 `{sha_f}`)."
            )
            review_extra_blocks.append(
                f"GZIPPED_BASE64_FIX_DIFF_START\n{b64_f}\nGZIPPED_BASE64_FIX_DIFF_END"
            )
    else:
        raw_fixes_diff = b""

    if need_ship_proof:
        proof_raw = (SCRIPTS_DIR / "ship-proof.mjs").read_bytes()
        b64_proof, sha_proof = gzip_b64_with_sha256(proof_raw)
        review_extra_setup.append(
            f"Decode `GZIPPED_BASE64_SHIP_PROOF_START..END` to `{VM_DIR}/ship-proof.mjs` (verify sha256 `{sha_proof}`)."
        )
        review_extra_blocks.append(
            f"GZIPPED_BASE64_SHIP_PROOF_START\n{b64_proof}\nGZIPPED_BASE64_SHIP_PROOF_END"
        )

    return {
        "mode": "published" if published else ("review-ref" if review_ref else "zero-push-patch"),
        "checkout_base": checkout_base,
        "shard_setup_commands": "\n".join(f"  - {line}" for line in setup_lines),
        "shard_payload_blocks": ("\n\n" + "\n\n".join(payload_blocks)) if payload_blocks else "",
        "review_setup_commands": "\n".join(f"  - {line}" for line in (setup_lines + review_extra_setup)),
        "review_payload_blocks": (
            "\n\n" + "\n\n".join(payload_blocks + review_extra_blocks)
            if (payload_blocks or review_extra_blocks)
            else ""
        ),
        "has_fixes_diff": bool(raw_fixes_diff),
    }


def render_template(template_text: str, replacements: dict[str, str]) -> str:
    out = template_text
    for key, val in replacements.items():
        out = out.replace("{{" + key + "}}", val)
    unexpanded = sorted(set(re.findall(r"\{\{[A-Z0-9_]+\}\}", out)))
    if unexpanded:
        raise SystemExit(f"ERROR: unexpanded template placeholder(s): {', '.join(unexpanded)}")
    return out


def parse_shard_result(text: str, expected_index: int, expected_total: int) -> dict:
    m = re.search(
        r"SHARD_RESULT\s+shard=(\d+)/(\d+)\s+exit=(\d+)\s+files=(\d+)/(\d+)\s+tests=(\d+)/(\d+)"
        r"\s+regressions=(\S+)\s+preexisting=(\S+)",
        text or "",
    )
    if not m:
        return {
            "shard": f"{expected_index}/{expected_total}",
            "parsed": False,
            "exit": 1,
            "files_passed": 0,
            "files_total": 0,
            "tests_passed": 0,
            "tests_total": 0,
            "regressions": ["(shard result missing or incomplete)"],
            "preexisting": [],
        }
    reg_raw = m.group(8)
    pre_raw = m.group(9)
    regressions = [] if reg_raw.lower() in ("none", "-") else [x for x in reg_raw.split(",") if x]
    preexisting = [] if pre_raw.lower() in ("none", "-") else [x for x in pre_raw.split(",") if x]
    exit_code = int(m.group(3))
    if exit_code != 0 and not regressions and not preexisting:
        regressions = [f"(exit={exit_code} without classification)"]
    return {
        "shard": f"{m.group(1)}/{m.group(2)}",
        "parsed": True,
        "exit": exit_code,
        "files_passed": int(m.group(4)),
        "files_total": int(m.group(5)),
        "tests_passed": int(m.group(6)),
        "tests_total": int(m.group(7)),
        "regressions": regressions,
        "preexisting": preexisting,
    }


KEPT_POINT_LINE_RE = re.compile(r"^[ \t]*(?:[•*\-]|\d+[.)])[ \t]*\[(?:B/M|S)\]")
NUMBERED_POINT_RE = re.compile(r"^[ \t]*(?:[•*\-][ \t]*)?\**P(\d{1,3})\b")
REPORT_LEDGER_RE = re.compile(r"^[ \t]*LEDGER\s+(.+)$", re.M)
_LEDGER_KEY_PATTERNS = {
    "grade": re.compile(r"^[ABC]$"),
    "gates": re.compile(r"^(?:pass|fail)$"),
    "bugproof": re.compile(r"^\d+/\d+$"),
    "fixproof": re.compile(r"^\d+/\d+$"),
    "important": re.compile(r"^\d+$"),
    "bm": re.compile(r"^\d+$"),
    "s": re.compile(r"^\d+$"),
    "nits": re.compile(r"^\d+$"),
    "rejected": re.compile(r"^\d+$"),
    "preexisting": re.compile(r"^\d+$"),
    "scope": re.compile(r"^(?:full|fixes)$"),
    "verdict": re.compile(r"^(?:empty|non-empty)$"),
    "models": re.compile(r"^[A-Za-z0-9.+_-]+$"),
}
_REQUIRED_LEDGER_KEYS = (
    "grade",
    "gates",
    "bugproof",
    "fixproof",
    "important",
    "bm",
    "s",
    "nits",
    "rejected",
    "preexisting",
    "scope",
    "verdict",
    "models",
)


def sanitize_ledger_line(ledger_line: str, *, models_label: str = "") -> str:
    """Repair trailing TUI overpaint residue on `models=` when all other canonical LEDGER fields are intact.

    Example of terminal overpaint residue:
      `models=gemini-4-neon-xhights/modules/checkout/providers/CartProvider.test`
    Only repairs `models=` when its prefix matches `models_label` and the preceding 12 canonical
    fields are completely valid; corrupted middle fields are left untouched so `ledger_row_refusal`
    rejects them fail-closed.
    """
    raw = (ledger_line or "").strip()
    if not raw or not models_label:
        return raw
    m = re.match(r"^LEDGER\s+(.+)$", raw)
    if not m:
        return raw
    tokens = m.group(1).split()
    models_idx = next((i for i, tok in enumerate(tokens) if tok.startswith("models=")), None)
    if models_idx is None:
        return raw
    prefix_tokens = tokens[:models_idx]
    parsed_prefix: dict[str, str] = {}
    for tok in prefix_tokens:
        if "=" not in tok:
            return raw
        k, v = tok.split("=", 1)
        pat = _LEDGER_KEY_PATTERNS.get(k)
        if pat is None or not pat.match(v) or k in parsed_prefix:
            return raw
        parsed_prefix[k] = v
    required_before = [k for k in _REQUIRED_LEDGER_KEYS if k != "models"]
    if any(k not in parsed_prefix for k in required_before):
        return raw
    models_val = tokens[models_idx].split("=", 1)[1]
    trailing = tokens[models_idx + 1 :]
    needs_repair = (not _LEDGER_KEY_PATTERNS["models"].match(models_val)) or bool(trailing)
    if not needs_repair:
        return raw
    # Do not drop trailing tokens that look like valid key=val ledger fields.
    if any("=" in tok for tok in trailing):
        return raw
    prefix_need = min(12, len(models_label))
    if not models_val.startswith(models_label[:prefix_need]):
        return raw
    return "LEDGER " + " ".join([*prefix_tokens, f"models={models_label}"])


def ledger_line_is_valid(ledger_body: str) -> bool:
    """Return True only when every token on a non-smoke LEDGER line matches the canonical schema."""
    tokens = (ledger_body or "").strip().split()
    if not tokens:
        return False
    seen: dict[str, str] = {}
    for tok in tokens:
        if "=" not in tok:
            return False
        k, v = tok.split("=", 1)
        pat = _LEDGER_KEY_PATTERNS.get(k)
        if pat is None or not pat.match(v) or k in seen:
            return False
        seen[k] = v
    return all(k in seen for k in _REQUIRED_LEDGER_KEYS)


def kept_points_check(review_report: str | None) -> str:
    """Compare the kept Importants of the captured report with the LEDGER line.

    The report is read off a terminal screen, which can repaint, cut or drop lines: `ok` means the
    LEDGER line adds up (`bm + s = important`) and every kept finding it counts is in the captured
    report, anything else means REVIEW_LOG must be read before triage.

    The round numbers its kept findings `P1`, `P2`, ... so the check is on names, not on a count
    of lines: `P1` painted twice is one finding, and two copies cannot stand for a missing `P2`.
    An empty round must say `POINTS : none`. A report that does not number its findings is counted
    by line, as before (two lines are the same finding when their first 150 characters match), and
    says so: that count can be wrong both ways when the screen repaints."""
    text = review_report or ""
    ledger = REPORT_LEDGER_RE.search(text)
    counts = {key: int(value) for key, value in re.findall(r"\b(important|bm|s)=(\d+)\b", ledger.group(1))} if ledger else {}
    if "important" not in counts:
        return "n/a no LEDGER line in the captured report: LEDGER_LINE is a placeholder, read REVIEW_LOG"
    expected = counts["important"]
    if "bm" in counts and "s" in counts and counts["bm"] + counts["s"] != expected:
        return f"mismatch LEDGER important={expected} bm={counts['bm']} s={counts['s']}: read REVIEW_LOG"

    numbered = {int(m.group(1)) for m in map(NUMBERED_POINT_RE.match, text.split("\n")) if m}
    if numbered:
        wanted = set(range(1, expected + 1))
        if numbered == wanted:
            return "ok"
        missing = ",".join(f"P{n}" for n in sorted(wanted - numbered)) or "none"
        extra = ",".join(f"P{n}" for n in sorted(numbered - wanted)) or "none"
        return f"mismatch important={expected} missing={missing} unexpected={extra}: read REVIEW_LOG"

    says_none = bool(re.search(r"^[ \t]*POINTS[ \t]*:[ \t]*none\b", text, re.M))
    section = re.search(r"^[ \t]*POINTS[ \t]*:(.*?)^[ \t]*REJECTIONS[ \t]*:", text, re.M | re.S)
    if not section:
        return "n/a no POINTS list in the captured report: read REVIEW_LOG"
    seen = {line.strip()[:150] for line in section.group(1).split("\n") if KEPT_POINT_LINE_RE.match(line)}
    if expected == 0 and not seen:
        return "ok" if says_none else "mismatch important=0 without `POINTS : none`: read REVIEW_LOG"
    if len(seen) == expected and not says_none:
        return "ok (unnumbered list, counted by line)"
    return f"mismatch important={expected} seen={len(seen)}: read REVIEW_LOG"


def ledger_row_refusal(review_report: str | None, count_check: str, *, models_label: str = "") -> str | None:
    """Why this round must not be written to the ledger (`<runsDir>/ledger.tsv`), or None when it can be.

    The ledger is what the merge gate reads. A row is written only from a LEDGER line the round
    itself wrote and that adds up, matches canonical schema without TUI overpaint corruption, and
    an empty verdict only when the captured report confirms it: numbers made up by the launcher,
    garbled fields, or a `verdict=empty` beside kept findings never reach it."""
    ledger = REPORT_LEDGER_RE.search(review_report or "")
    if not ledger or count_check.startswith("n/a no LEDGER"):
        return "no LEDGER line in the captured report"
    if count_check.startswith("mismatch LEDGER"):
        return "the LEDGER line does not add up"
    cleaned = sanitize_ledger_line("LEDGER " + ledger.group(1), models_label=models_label)
    cleaned_body = re.sub(r"^LEDGER\s+", "", cleaned)
    if not ledger_line_is_valid(cleaned_body):
        return "the LEDGER line is corrupted by terminal repaint"
    if re.search(r"\bverdict=empty\b", cleaned_body) and not count_check.startswith("ok"):
        return "an empty verdict the captured report does not confirm"
    return None


def send_error_hint(err_kind: str) -> str:
    """Return an accurate action hint for Google Remote Agents SEND_ERROR kinds."""
    if err_kind == "DAILY_ALLOWANCE":
        return (
            " (account exhausted its daily remote-agent environment-time allowance: stop on this account "
            "and do not retry until midnight Pacific Time, or pass --ignore-allowance-cooldown to override)"
        )
    if err_kind == "ENV_CAP_15":
        return (
            " (account hit the 15-environment cap: keep --test-shards 0 when running parallel Google /ship rounds, "
            "or wait for active VMs to stop)"
        )
    return ""


def aggregate_run_status(review_status: str, shard_summaries: list[dict]) -> str:
    """Resolve overall round status across the review VM and every shard VM (fail-closed)."""
    statuses = [review_status, *(s.get("status", "COMPLETED") for s in shard_summaries)]
    if "NEEDS_FIRST_RUN_SETUP" in statuses:
        return "NEEDS_FIRST_RUN_SETUP"
    if "LOST_CONNECTION" in statuses:
        return "LOST_CONNECTION"
    if "SEND_ERROR" in statuses:
        return "SEND_ERROR"
    if "WRONG_MODEL" in statuses:
        return "WRONG_MODEL"
    return review_status


def reconcile_ledger_and_report(
    review_report: str | None,
    shard_summaries: list[dict],
    *,
    grade_letter: str,
    scope: str,
    models_label: str,
) -> tuple[str, str]:
    """Deterministically merge the test shard results into the final report and its LEDGER line."""
    any_shard_failed = any(
        (s.get("status", "COMPLETED") != "COMPLETED") or (not s["parsed"]) or bool(s["regressions"])
        for s in shard_summaries
    )
    total_files_pass = sum(s["files_passed"] for s in shard_summaries)
    total_files = sum(s["files_total"] for s in shard_summaries)
    total_tests_pass = sum(s["tests_passed"] for s in shard_summaries)
    total_tests = sum(s["tests_total"] for s in shard_summaries)

    report_text = (review_report or "").strip()
    ledger_match = re.search(r"^[ \t]*(LEDGER\s+.+)$", report_text, re.M)
    if ledger_match:
        raw_ledger_line = ledger_match.group(1).strip()
        ledger_line = sanitize_ledger_line(raw_ledger_line, models_label=models_label)
        if any_shard_failed:
            ledger_line = re.sub(r"\bgates=(?:pass|fail)\b", "gates=fail", ledger_line)
            ledger_line = re.sub(r"\bverdict=(?:empty|non-empty)\b", "verdict=non-empty", ledger_line)
        if ledger_line != raw_ledger_line:
            report_text = report_text[: ledger_match.start(1)] + ledger_line + report_text[ledger_match.end(1) :]
    else:
        gates_val = "fail" if (any_shard_failed or not report_text) else "pass"
        verdict_val = "non-empty"
        ledger_line = (
            f"LEDGER grade={grade_letter} gates={gates_val} bugproof=0/0 fixproof=0/0 "
            f"important=0 bm=0 s=0 nits=0 rejected=0 preexisting=0 scope={scope} "
            f"verdict={verdict_val} models={models_label}"
        )

    if shard_summaries:
        lines = [
            "",
            f"## Full test suite shards (Google Cloud, {len(shard_summaries)}/{len(shard_summaries)})",
            f"- Total: {total_files_pass}/{total_files} files passed, {total_tests_pass}/{total_tests} tests passed, status={'FAIL' if any_shard_failed else 'PASS'}",
        ]
        for s in shard_summaries:
            reg_str = ", ".join(s["regressions"]) if s["regressions"] else "none"
            pre_str = ", ".join(s["preexisting"]) if s["preexisting"] else "none"
            lines.append(
                f"- Shard {s['shard']}: exit={s['exit']} files={s['files_passed']}/{s['files_total']} "
                f"tests={s['tests_passed']}/{s['tests_total']} regressions={reg_str} preexisting={pre_str} "
                f"({s.get('duration_s', 0):.0f}s, log={s.get('log_path', '')})"
            )
        shard_block = "\n".join(lines)
        if "END OF REPORT" in report_text:
            report_text = report_text.replace("END OF REPORT", shard_block.strip() + "\n\nEND OF REPORT", 1)
        else:
            report_text = (report_text + "\n" + shard_block).strip()

    return report_text, ledger_line


def save_round_traceability(
    *,
    branch: str,
    round_num: str,
    head_short: str,
    base_short: str,
    account_id: str,
    account_label: str,
    cloud_url: str,
    session_id: str,
    review_log: Path,
    report_text: str,
    ledger_line: str,
    write_ledger: bool = True,
    continue_col: str | None = None,
) -> tuple[Path, Path | None]:
    slug = branch.replace("/", "-")
    branch_dir = RUNS_DIR / slug
    branch_dir.mkdir(parents=True, exist_ok=True)
    report_file = branch_dir / f"report-{round_num}.md"
    header = (
        f"# Report round {round_num} (`{branch}`)\n\n"
        f"Commit sent: `{head_short}` (base `{base_short}`)\n"
        f"Account: `{account_id}` (`{account_label}`), session `{session_id}`\n"
        f"Google Cloud: {cloud_url}\n"
        f"Log: `{review_log}`\n\n"
    )
    report_file.write_text(header + report_text.strip() + "\n", encoding="utf-8")
    if not write_ledger:
        return report_file, None

    ledger_path = RUNS_DIR / "ledger.tsv"
    today = datetime.now().strftime("%Y-%m-%d")
    fields = re.sub(r"^LEDGER\s+", "", ledger_line.strip()).split()
    acc_col = re.sub(r"[^a-zA-Z0-9_-]+", "-", account_label.lower()).strip("-") or account_id
    # A round past the cap carries its --continue reason as its own column, before the commit (last column).
    extra = [continue_col] if continue_col else []
    row = "\t".join([today, branch, acc_col, str(round_num), session_id, *fields, *extra, head_short]) + "\n"
    if not ledger_path.exists():
        ledger_path.write_text("date\tbranch\taccount\tround\tcloud_session\tledger\n", encoding="utf-8")
    with ledger_path.open("a", encoding="utf-8") as fh:
        fh.write(row)
    return report_file, ledger_path


def gates_text() -> str:
    """The gates of the settings (static checks, then the full test command), backticked."""
    gates = [*CFG["gates"].get("static", []), CFG["gates"].get("test", "")]
    return ", ".join(f"`{g}`" for g in gates if g)


def gate_lines() -> str:
    """The static gates of the settings, one bullet each, for Step 2 of the review prompt."""
    lines = [f"- `{g}`" for g in CFG["gates"].get("static", []) if g]
    return "\n".join(lines) or "- (no static gate configured)"


def install_text() -> str:
    install = CFG["install"]
    text = f"`{install['command']}`"
    if install.get("postCommand"):
        text += f", then `{install['postCommand']}`"
    return text


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run one /ship review round in Google Antigravity Cloud (Google native, no Claude dependency)."
    )
    parser.add_argument("--account", help="Google account ID, label, or email from the Google accounts registry")
    parser.add_argument(
        "--project",
        help="Project key from the registry (default: settings google.project, else the account's only project)",
    )
    parser.add_argument("--model", default=DEFAULT_REVIEW_MODEL, help=f"Gemini review model (default: {DEFAULT_REVIEW_MODEL})")
    parser.add_argument("--models", help=f"Alias for --model ('default' selects {DEFAULT_REVIEW_MODEL})")
    parser.add_argument("--shard-model", default=DEFAULT_SHARD_MODEL, help=f"Gemini model for test shards (default: {DEFAULT_SHARD_MODEL})")
    parser.add_argument("--scope", choices=["full", "fixes"], default="full", help="Review scope (default: full)")
    parser.add_argument("--fixed-since", help="Commit sent to the previous round (enables fix.diff and fixes.diff)")
    parser.add_argument("--base", default=BASE_REF, help=f"Base ref for the diff and the grade (default: {BASE_REF})")
    parser.add_argument(
        "--test-shards",
        type=int,
        default=DEFAULT_TEST_SHARDS,
        help=f"Parallel Google Cloud test shard VMs (default: {DEFAULT_TEST_SHARDS}; 0 leaves the full suite to CI)",
    )
    parser.add_argument("--prompt", help="Prompt file path, or 'smoke' for the checks-only smoke prompt")
    parser.add_argument("--round", help="Round number (e.g. 1, 2, or 6-smoke) to save report-<N>.md and append the ledger")
    parser.add_argument(
        "--continue",
        dest="continue_reason",
        metavar="REASON",
        help=f"Required from review round {ROUND_CAP + 1} on (cap: {ROUND_CAP} rounds): why the branch goes on; written to the ledger row",
    )
    parser.add_argument("--skip-preflight", action="store_true", help="Skip the local pre-ship-check.mjs")
    parser.add_argument("--allow-base-branch", action="store_true", help="Allow running on a protected branch (for smoke checks)")
    parser.add_argument(
        "--protocol",
        help="Protocol text to send instead of protocol.md (for example a candidate text replayed on a benchmark)",
    )
    parser.add_argument(
        "--no-push-ref",
        action="store_true",
        help="Never push the reviewed commit under refs/ship-review/: send the diff in the prompt instead",
    )
    parser.add_argument(
        "--ignore-allowance-cooldown",
        action="store_true",
        help="Bypass the per-account Pacific-day cooldown recorded after a daily allowance exhaustion",
    )
    parser.add_argument("--dry-run", action="store_true", help="Print the resolved settings, transport plan and prompt without launching")
    parser.add_argument(
        "--timeout",
        type=int,
        default=DEFAULT_TIMEOUT,
        help=f"Main review VM timeout in seconds (default: {DEFAULT_TIMEOUT}; a grade C round can take most of it)",
    )
    parser.add_argument(
        "--shard-timeout", type=int, default=DEFAULT_SHARD_TIMEOUT, help=f"Each test shard VM timeout in seconds (default: {DEFAULT_SHARD_TIMEOUT})"
    )
    parser.add_argument("worktree", help="Path to the local worktree of the branch under review")
    parser.add_argument("intention_file", nargs="?", help="Optional path to <runsDir>/<branch>/round-<N>.md")
    args = parser.parse_args(argv)

    review_model = args.model
    if args.models and args.models != "default":
        review_model = args.models
    if is_claude_model(review_model) or is_claude_model(args.shard_model):
        raise SystemExit(
            f"ERROR: Google Cloud /ship never relies on Claude models (got model={review_model}, shard-model={args.shard_model}). "
            f"Use a Gemini model such as {DEFAULT_REVIEW_MODEL} or {DEFAULT_SHARD_MODEL}."
        )

    if args.scope == "fixes" and not args.fixed_since:
        raise SystemExit("ERROR: --scope fixes requires --fixed-since <commit>.")
    if args.test_shards < 0 or args.test_shards > 8:
        raise SystemExit("ERROR: --test-shards must be between 0 and 8.")

    is_smoke = False
    if args.prompt == "smoke" or (args.prompt and Path(args.prompt).name == "smoke.md"):
        prompt_path = PROMPTS_DIR / "smoke.md"
        is_smoke = True
    elif args.prompt:
        prompt_path = Path(args.prompt).expanduser().resolve()
    else:
        prompt_path = PROMPTS_DIR / "verify.md"
    if not prompt_path.is_file():
        raise SystemExit(f"ERROR: prompt not found: {prompt_path}")
    if prompt_path.name == "transport-check.md" and args.round:
        raise SystemExit("ERROR: the transport check writes a placeholder LEDGER line: run it without --round.")

    # Rounds past the cap need a written reason: a branch that keeps churning goes on only with a reason on record.
    continue_col = continue_field(args.continue_reason)
    review_round = round_number(args.round, args.intention_file)
    if not is_smoke and review_round is not None and review_round > ROUND_CAP and not continue_col:
        raise SystemExit(
            f"ERROR: Round {review_round} is past the {ROUND_CAP}-round cap. Stop and report the churn to the owner, "
            'or relaunch with --continue "<reason>" (written to the ledger row).'
        )
    if not is_smoke and review_round is None:
        print(
            f"NOTE: round unknown (no --round and no round-<N>.md file name): the {ROUND_CAP}-round cap is not checked.",
            file=sys.stderr,
        )

    global _active_rgc
    rgc = _load_rgc()
    _active_rgc = rgc
    account_id, account = rgc.load_account(args.account)
    account_label = account.get("label", account_id)
    account_email = account.get("email", "")
    proj_key, proj = rgc.load_project(account_id, account, args.project)
    project_id = proj["projectId"]
    cloud_url = proj.get("url", f"https://antigravity.google.com/remote?project={project_id}")

    if not args.dry_run and not rgc.allowance_cooldown_ignored(args.ignore_allowance_cooldown):
        cached = rgc.read_allowance_cooldown(account_id)
        if cached is not None:
            prior_log = cached.get("log") or "unknown"
            print(f"ACCOUNT_ID={account_id}")
            print(f"ACCOUNT_LABEL={account_label}")
            print(f"ACCOUNT_EMAIL={account_email}")
            print(f"PROJECT_ID={project_id}")
            print(f"CLOUD_URL={cloud_url}")
            print("STATUS=SEND_ERROR")
            print("ERROR_KIND=DAILY_ALLOWANCE")
            print(
                f"ERROR: Google Remote Agents daily allowance is already exhausted for {account_id} ({account_email}) "
                f"on {cached['pacificDate']} PT (resets at midnight Pacific Time; prior log: {prior_log}; "
                "pass --ignore-allowance-cooldown to override)."
            )
            return 4

    repo = Path(args.worktree).expanduser().resolve()
    git(repo, "rev-parse", "--is-inside-work-tree")

    branch = git(repo, "branch", "--show-current") or "detached-HEAD"
    protected = set(CFG.get("protectedBranches") or [])
    if branch in protected and not (is_smoke or args.allow_base_branch):
        raise SystemExit(f"ERROR: refusing to run /ship directly on the protected branch '{branch}': work on a feature branch.")

    untracked = git(repo, "ls-files", "--others", "--exclude-standard")
    if untracked:
        indented = "\n  ".join(untracked.splitlines())
        raise SystemExit(f"ERROR: untracked files would not be verified. git add or commit them first:\n  {indented}")

    fixed_since_full: str | None = None
    if args.fixed_since:
        rc_fs, resolved = git(repo, "rev-parse", "--verify", "-q", f"{args.fixed_since}^{{commit}}", check=False)
        if rc_fs != 0:
            raise SystemExit(f"ERROR: --fixed-since unknown commit: {args.fixed_since}")
        fixed_since_full = resolved

    # Best-effort fetch of the base branch (skipped on a dry run, which never talks to the network).
    if not args.dry_run:
        subprocess.run(
            ["git", "-C", str(repo), "fetch", "-q", REMOTE, BASE_BRANCH],
            env=_git_env(),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    rc_base, _ = git(repo, "rev-parse", "--verify", "-q", f"{args.base}^{{commit}}", check=False)
    if rc_base != 0:
        raise SystemExit(f"ERROR: --base unknown ref: {args.base}")
    base_full = git(repo, "merge-base", "HEAD", args.base)
    base_short = base_full[:9]
    head_full = git(repo, "rev-parse", "HEAD")
    head_short = head_full[:9]
    shortstat = git(repo, "diff", "--shortstat", base_full) or "0 files changed"
    changed_files = [f for f in git(repo, "diff", "--name-only", base_full).splitlines() if f.strip()]

    intention_path: Path | None = None
    if args.intention_file:
        intention_path = Path(args.intention_file).expanduser().resolve()
        if not intention_path.is_file():
            raise SystemExit(f"ERROR: intention file not found: {intention_path}")
        intention_text = intention_path.read_text("utf-8").strip()
    else:
        intention_text = "(none given: infer it from the commit messages and say so in the report)"

    # Local pre-flight (static checks + local ship-proof.mjs gate on listed tests) before spending any cloud VM.
    preflight_script = SCRIPTS_DIR / "pre-ship-check.mjs"
    if not args.skip_preflight and not is_smoke and preflight_script.exists():
        pf_cmd = ["node", str(preflight_script), "--repo", str(repo), "--base", base_full]
        if intention_path is not None:
            pf_cmd.extend(["--intention", str(intention_path)])
        if fixed_since_full:
            pf_cmd.extend(["--fixed-since", fixed_since_full])
        pf = subprocess.run(pf_cmd)
        if pf.returncode != 0:
            return pf.returncode

    # Risk grade computed by code from the diff.
    grade_res = subprocess.run(
        ["node", str(SCRIPTS_DIR / "risk-grade.mjs"), "--repo", str(repo), "--base", base_full],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    grade_text = grade_res.stdout.strip() if grade_res.returncode == 0 else f"(risk grade unavailable: {grade_res.stdout.strip()})"
    grade_m = re.search(r"Risk grade:\s*([ABC])\b", grade_text)
    grade_letter = grade_m.group(1) if grade_m else "C"

    bug_tests, fix_tests = extract_listed_tests(intention_text)
    need_ship_proof = (not is_smoke) and bool(bug_tests or fix_tests)

    # A commit that is not on the remote is pushed under a ref of its own, which the VMs fetch and the
    # launcher deletes when it exits: the model on the VM never writes the diff back by hand.
    review_ref: str | None = None
    review_ref_note = ""
    dirty = bool(git(repo, "diff", "HEAD", "--name-only"))
    rc_pub, pub_sha = git(repo, "rev-parse", "--verify", "-q", f"{REMOTE}/{branch}^{{commit}}", check=False)
    slug = repo_slug(repo, proj.get("repo", ""))
    push_url = review_push_url(slug)
    if args.no_push_ref:
        review_ref_note = "--no-push-ref"
    elif dirty:
        review_ref_note = "uncommitted changes are not in a commit to push"
    elif rc_pub == 0 and pub_sha == head_full:
        review_ref_note = "the branch is on the remote at this commit"
    elif not push_url:
        review_ref_note = "no repository to push to (set the project's repo, githubRepo or google.pushUrl)"
    elif secret_like_files(changed_files):
        review_ref_note = "the branch changes " + ", ".join(secret_like_files(changed_files)) + ": never pushed by the launcher"
    else:
        candidate = review_ref_name(branch, head_full)
        shown_url = redact_url(push_url)
        if args.dry_run:
            review_ref, review_ref_note = candidate, "dry run: nothing pushed"
        else:
            delete_stale_review_refs(repo, push_url)
            if push_review_ref(repo, push_url, candidate, head_full):
                review_ref, review_ref_note = candidate, f"pushed to {shown_url}, deleted when this launcher exits"
            else:
                review_ref_note = f"push to {shown_url} failed: the diff goes in the prompt"
                print(f"NOTE: {review_ref_note}", file=sys.stderr)

    transport = build_transport_plan(
        repo=repo,
        branch=branch,
        head_full=head_full,
        base_full=base_full,
        base_ref=args.base,
        fixed_since=fixed_since_full,
        need_ship_proof=need_ship_proof,
        review_ref=review_ref,
    )
    if args.scope == "fixes" and not transport["has_fixes_diff"]:
        raise SystemExit(
            f"ERROR: --scope fixes: fixes.diff is empty since {fixed_since_full[:9] if fixed_since_full else '?'}; "
            "use --prompt smoke if only non-behaviour files (docs, translations) changed."
        )

    known_file = str(CFG.get("knownIssuesFile") or "")
    known_raw = Path(known_file).read_text("utf-8") if known_file and Path(known_file).is_file() else ""
    known_scoped = filter_known_issues(known_raw, changed_files)
    protocol_path = Path(args.protocol).expanduser().resolve() if args.protocol else SKILL_DIR / "protocol.md"
    protocol_text = protocol_path.read_text("utf-8").strip()

    # Detect checker changes locally to surface them loudly: the VM restores the base's copy.
    checker_paths = (".claude/agents", ".claude/hooks", ".claude/settings.json")
    changed_checker = [
        f
        for f in changed_files
        if f == ".claude/settings.json" or f.startswith(".claude/agents/") or f.startswith(".claude/hooks/")
    ]
    checker_note = ""
    if changed_checker:
        checker_list = ", ".join(changed_checker)
        print(
            f"The branch changes the round's own checker; the cloud runs {base_short}'s copy of: {checker_list}",
            file=sys.stderr,
        )
        checker_note = (
            f"IMPORTANT (checker anti-tampering): this branch modifies {checker_list}. "
            f"Step 1 restores `{base_short}`'s copy of `{', '.join(checker_paths)}` before running checks or reviewers; "
            f"review those changes from `{VM_DIR}/branch.diff`, never execute them.\n\n"
        )

    stacked_note = checker_note
    if args.base != BASE_REF:
        stacked_note += (
            f"This PR is stacked on `{args.base}`: wherever the protocol says the base branch, "
            f"read the base `{base_short}` and `git diff {base_short}`. What the base already holds is pre-existing.\n\n"
        )

    test_cmd = CFG["gates"].get("test", "")
    related_cmd = CFG["gates"].get("relatedTests", "")
    files_cmd = CFG["gates"].get("testFiles", "")
    source_dir = CFG.get("sourceDir", "src/")
    if args.test_shards > 0:
        test_mode_note = (
            f"The full `{test_cmd}` runs concurrently across {args.test_shards} dedicated Google Cloud test shard VMs "
            f"({args.shard_model}); here you run the static gates, the related tests, the proofs and the review."
        )
        inline_full_test = ""
    else:
        test_mode_note = (
            "Test shard VMs are off (`--test-shards 0`): run the related tests of the changed files under "
            f"`{source_dir}` and the changed test files (or the full `{test_cmd}` when a file outside `{source_dir}` "
            "other than `*.md`, or a test runner config or setup file, changes). The full suite is left to CI before any merge."
        )
        inline_full_test = (
            f"- Run `{related_cmd} <changed non-test files under {source_dir}>` and "
            f"`{files_cmd} <changed test files>` (or the full `{test_cmd}` if a file "
            f"outside `{source_dir}` other than `*.md`, or a test runner config or setup file, changed)."
            if is_smoke
            else ""
        )

    models_label = (
        f"{review_model}+{args.shard_model}-shards" if args.test_shards > 0 else review_model
    )

    common = {
        "REPO": slug or repo.name,
        "BRANCH": branch,
        "HEAD": head_short,
        "BASE": base_short,
        "LANGUAGE": str(CFG.get("language") or "English"),
        "INSTALL_COMMAND": install_text(),
        "PAYLOAD_BLOCKS": transport["review_payload_blocks"],
        "SETUP_COMMANDS": transport["review_setup_commands"],
        "MODELS_LABEL": models_label,
        "GRADE_LETTER": grade_letter,
        "SCOPE": args.scope,
        "TEST_FILES_COMMAND": files_cmd,
    }
    review_prompt = render_template(
        prompt_path.read_text("utf-8"),
        {
            **common,
            "BASE_REF": args.base,
            "SHORTSTAT": shortstat,
            "TEST_MODE_NOTE": test_mode_note,
            "STACKED_NOTE": stacked_note,
            "INTENTION": intention_text,
            "GRADE": grade_text,
            "KNOWN_ISSUES": known_scoped,
            "GATES": gates_text(),
            "GATE_LINES": gate_lines(),
            "TEST_COMMAND": test_cmd,
            "RELATED_TESTS_COMMAND": related_cmd,
            "SOURCE_DIR": source_dir,
            "PROOF_RUNNER": CFG["proof"]["runner"],
            "INLINE_FULL_TEST_STEP": inline_full_test,
            "PROTOCOL": protocol_text,
        },
    )

    shard_template = (PROMPTS_DIR / "shard.md").read_text("utf-8")
    shard_prompts: list[str] = []
    for idx in range(1, args.test_shards + 1):
        shard_prompts.append(
            render_template(
                shard_template,
                {
                    **common,
                    "SHARD_INDEX": str(idx),
                    "SHARD_TOTAL": str(args.test_shards),
                    "TEST_COMMAND": test_cmd,
                    "SETUP_COMMANDS": transport["shard_setup_commands"],
                    "PAYLOAD_BLOCKS": transport["shard_payload_blocks"],
                },
            )
        )

    review_bytes = len(review_prompt.encode("utf-8"))
    if review_bytes > MAX_PROMPT_BYTES:
        raise SystemExit(
            f"ERROR: assembled Google Cloud prompt is {review_bytes} bytes (limit {MAX_PROMPT_BYTES}). "
            "Commit everything so the launcher can push the commit under refs/ship-review/ and the VM fetches it "
            "(see REVIEW_REF in --dry-run), or trim large generated or binary files from the diff."
        )

    if args.dry_run:
        cooldown = rgc.read_allowance_cooldown(account_id)
        print(f"ACCOUNT_ID={account_id}")
        print(f"ACCOUNT_LABEL={account_label}")
        print(f"ACCOUNT_EMAIL={account_email}")
        print(f"PROJECT_KEY={proj_key}")
        print(f"PROJECT_ID={project_id}")
        print(f"CLOUD_URL={cloud_url}")
        print(f"ALLOWANCE_COOLDOWN={'active (' + cooldown['pacificDate'] + ' PT)' if cooldown else 'none'}")
        print(f"BRANCH={branch}")
        print(f"HEAD={head_short}")
        print(f"BASE={base_short} ({args.base})")
        print(f"GRADE={grade_letter}")
        print(f"SCOPE={args.scope}")
        print(f"TRANSPORT={transport['mode']}")
        print(f"REVIEW_REF={review_ref or 'none'} ({review_ref_note})")
        print(f"REVIEW_MODEL={review_model}")
        print(f"SHARD_MODEL={args.shard_model}")
        print(f"TEST_SHARDS={args.test_shards}")
        print(f"NEED_SHIP_PROOF={need_ship_proof}")
        print(f"ROUND={review_round if review_round is not None else 'unknown'} {continue_col or ''}".rstrip())
        print(f"REVIEW_PROMPT_BYTES={review_bytes}")
        print("--- REVIEW PROMPT ---")
        print(review_prompt)
        return 0

    for name in dict.fromkeys([review_model, *([args.shard_model] if shard_prompts else [])]):
        rgc.require_model(name, account_id)

    ts_id = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    session_id = f"agy_{ts_id}_{os.getpid()}"
    print(
        f"Launching Google Cloud /ship on {account_label} ({account_email}) -> {cloud_url}\n"
        f"  branch={branch} head={head_short} base={base_short} grade={grade_letter} scope={args.scope} "
        f"transport={transport['mode']} model={review_model} test_shards={args.test_shards} ({args.shard_model})",
        flush=True,
    )

    def _run_review():
        t0 = time.time()
        res = rgc.run_remote_task(
            task_text=review_prompt,
            account_selector=account_id,
            project=proj_key,
            model=review_model,
            timeout=args.timeout,
            log_prefix=f"ship-r{args.round or 'x'}-review",
            ignore_allowance_cooldown=args.ignore_allowance_cooldown,
        )
        return res, time.time() - t0

    def _run_shard(idx: int, prompt: str):
        if idx > 0:
            time.sleep(min(8.0, idx * 2.0))
        t0 = time.time()
        res = rgc.run_remote_task(
            task_text=prompt,
            account_selector=account_id,
            project=proj_key,
            model=args.shard_model,
            timeout=args.shard_timeout,
            log_prefix=f"ship-r{args.round or 'x'}-s{idx}of{args.test_shards}",
            ignore_allowance_cooldown=args.ignore_allowance_cooldown,
        )
        shard_src = (res.report or res.full_text) if res.status == "COMPLETED" else ""
        parsed = parse_shard_result(shard_src, idx, args.test_shards)
        parsed["status"] = res.status
        parsed["real_model"] = res.real_model
        parsed["send_error"] = rgc.extract_send_error(res.full_text) if res.status == "SEND_ERROR" else None
        parsed["log_path"] = str(res.log_path)
        parsed["duration_s"] = time.time() - t0
        return parsed

    _install_signal_cleanup()
    workers = 1 + len(shard_prompts)
    shard_summaries: list[dict] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        try:
            review_future = pool.submit(_run_review)
            shard_futures = [pool.submit(_run_shard, i + 1, p) for i, p in enumerate(shard_prompts)]
            review_res, review_dur = review_future.result()
            for sf in shard_futures:
                shard_summaries.append(sf.result())
        except BaseException:
            rgc.terminate_active_tasks(shutting_down=True)
            raise

    merged_report, ledger_line = reconcile_ledger_and_report(
        review_res.report,
        shard_summaries,
        grade_letter=grade_letter,
        scope=args.scope,
        models_label=models_label,
    )

    overall_status = aggregate_run_status(review_res.status, shard_summaries)
    count_check = "" if is_smoke else kept_points_check(review_res.report)
    ledger_refusal = None if is_smoke else ledger_row_refusal(review_res.report, count_check, models_label=models_label)
    saved_report_path: Path | None = None
    saved_ledger_path: Path | None = None
    if args.round and overall_status == "COMPLETED":
        saved_report_path, saved_ledger_path = save_round_traceability(
            branch=branch,
            round_num=str(args.round),
            head_short=head_short,
            base_short=base_short,
            account_id=account_id,
            account_label=account_label,
            cloud_url=cloud_url,
            session_id=session_id,
            review_log=review_res.log_path,
            report_text=merged_report,
            ledger_line=ledger_line,
            write_ledger=ledger_refusal is None,
            continue_col=continue_col,
        )

    print(f"ACCOUNT_ID={account_id}")
    print(f"ACCOUNT_LABEL={account_label}")
    print(f"ACCOUNT_EMAIL={account_email}")
    print(f"PROJECT_ID={project_id}")
    print(f"CLOUD_URL={cloud_url}")
    print(f"CLOUD_SESSION={session_id}")
    print(f"TRANSPORT={transport['mode']}")
    print(f"REVIEW_REF={review_ref or 'none'} ({review_ref_note})")
    print(f"REVIEW_LOG={review_res.log_path}")
    print(f"REVIEW_DURATION_S={review_dur:.0f}")
    print(f"REAL_MODEL={review_res.real_model or 'unknown'}")
    for s in shard_summaries:
        print(f"SHARD_LOG_{s['shard'].replace('/', '_')}={s.get('log_path', '')}")
    if saved_report_path:
        print(f"SAVED_REPORT={saved_report_path}")
    if saved_ledger_path:
        print(f"SAVED_LEDGER={saved_ledger_path}")
    elif saved_report_path:
        print(f"SAVED_LEDGER=none ({ledger_refusal}): read REVIEW_LOG")
    print(f"LEDGER_LINE={ledger_line}")
    if overall_status == "COMPLETED" and not is_smoke:
        print(f"COUNT_CHECK={count_check}")

    if overall_status == "NEEDS_FIRST_RUN_SETUP":
        print("STATUS=NEEDS_FIRST_RUN_SETUP")
        print(
            f"ERROR: Google account {account_id} ({account_email}) needs the one-time Antigravity CLI Terms and theme setup: "
            "run the CLI once in a terminal (with HOME set to the account's mirrorHome when it has one)."
        )
        return 2
    if overall_status == "LOST_CONNECTION":
        print("STATUS=LOST_CONNECTION")
        print(
            f"ERROR: Google Remote Agents lost the update stream for {account_id} ({account_email}). "
            f"Check Antigravity CLI version / remote backend health (REVIEW_LOG={review_res.log_path})."
        )
        return 3
    if overall_status == "SEND_ERROR":
        detail = rgc.extract_send_error(review_res.full_text) or next(
            (s.get("send_error") for s in shard_summaries if s.get("send_error")),
            "Send Message Error",
        )
        err_kind = rgc.classify_error_kind(detail)
        hint = send_error_hint(err_kind)
        print("STATUS=SEND_ERROR")
        print(f"ERROR_KIND={err_kind}")
        print(
            f"ERROR: Google Remote Agents failed to start a VM for {account_id} ({account_email}): "
            f"{detail}{hint} (REVIEW_LOG={review_res.log_path})."
        )
        return 4
    if overall_status == "WRONG_MODEL":
        real = [review_res.real_model or "unknown", *(s.get("real_model") or "unknown" for s in shard_summaries)]
        print("STATUS=WRONG_MODEL")
        print(f"ERROR: asked for {models_label}, the sessions ran {', '.join(real)}. This round does not count: nothing was recorded.")
        return 5
    if overall_status != "COMPLETED":
        print("STATUS=INCOMPLETE")
        print("--- REVIEW TAIL ---")
        print(review_res.full_text[-3000:])
        return 1

    print("STATUS=COMPLETED")
    print("--- REPORT ---")
    print(merged_report)
    return 0


if __name__ == "__main__":
    sys.exit(main())
