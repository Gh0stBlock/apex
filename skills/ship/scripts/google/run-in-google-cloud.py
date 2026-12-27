#!/usr/bin/env python3
"""Launch a task in a Google Antigravity Remote Agents cloud project.

Uses the unmodified official Antigravity CLI with `--remote-agent` under a pseudo-terminal
(`--remote-agent` has no `--print` mode): the screen is emulated (vt_screen.py) and the report is
read between two marker lines. Runs from a neutral empty directory so local `.env*` files and
secrets never leave the machine.

Accounts and projects come from the Google accounts registry (settings `google.accountsFile`,
default `<stateDir>/google-accounts.json`; shape in `google-accounts.example.json`).

Multi-account isolation:
- Detects the active Google account from `ANTIGRAVITY_APP_DATA_DIR` when the CLI runs inside a
  desktop shell that keeps one profile per account (`.../google-accounts/<id>/home/...`), else
  uses the registry's `defaultAccount`, else its only account; `--account <id|label|email>` wins.
- Sets `HOME` to the account's isolated mirror HOME (`mirrorHome`) or the real HOME, and strips
  the parent's `ANTIGRAVITY_*` session variables.
- Fails closed if the resolved account or project is not in the registry (never silently falls
  back to another Google account's quota).

CLI binary: `ANTIGRAVITY_BIN`, else settings `google.cliPath` (a glob; the newest semver match
wins), else `antigravity` on PATH.

Examples:
  run-in-google-cloud.py --project my-app --branch main "Run the type check and report."
  run-in-google-cloud.py --account work --project my-app --branch fix/my-pr --prompt-file review.md
  run-in-google-cloud.py --project my-app --dry-run "Check gates"
"""
from __future__ import annotations

import argparse
import atexit
import fcntl
import glob
import json
import os
import pty
import pwd
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent
SCRIPTS_DIR = ROOT.parent
for _p in (ROOT, SCRIPTS_DIR):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

from ship_config import load_config  # noqa: E402
from vt_screen import VTScreen  # noqa: E402

NEUTRAL_CWD = Path("/tmp/ship-google-launch")
ALLOWANCE_STATE_DIR: Path | None = None
PACIFIC_TZ = ZoneInfo("America/Los_Angeles")


def registry_path() -> Path:
    """The Google accounts registry named by the /ship settings (read at call time, never cached here)."""
    return Path(load_config()["google"]["accountsFile"])


def tasks_dir() -> Path:
    return Path(load_config()["tasksDir"]) / "google"

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
GOOGLE_ACCOUNT_DIR_RE = re.compile(r"/google-accounts/([^/]+)/home(?:/|$)", re.I)
ACTIVE_TUI_RE = re.compile(
    r"esc to cancel|Managing subagents|Setting up environment|Cloning repositor"
    r"|\b[1-9]\d*\s+task\(s\)\s+·\s+/tasks"
    r"|\b[1-9]\d*\s+subagent\(s\)"
    r"|^[ \t]*●[ \t]+(?:\[\d{2}:\d{2}:\d{2}\][^\n]*\brunning\b|Agent\()",
    re.I | re.M,
)
SPINNER_ACTIVE_RE = re.compile(r"[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s*(?:Working|Generating|Thinking|Running|Managing|Cloning|Setting up|Loading)")
# Strictly anchored to the 2-line Antigravity CLI error banners so echoed prompts/diffs never trigger them.
LOST_CONNECTION_RE = re.compile(
    r"^[ \t]*⚠\ufe0f?[ \t]+Lost connection to agent updates[ \t]*\n[ \t]*⎿[ \t]+Stopped receiving updates for this conversation\b",
    re.M,
)
SEND_ERROR_RE = re.compile(
    r"^[ \t]*⚠\ufe0f?[ \t]+Send Message Error[ \t]*\n[ \t]*⎿[ \t]+Failed to send message:[ \t]*([^\n]+)",
    re.M,
)
CONVERSATION_NOT_FOUND_RE = re.compile(
    r"^[ \t]*⚠\ufe0f?[ \t]+Conversation Not Found[ \t]*\n[ \t]*⎿[ \t]+(Remote agent conversation\b[^\n]*)",
    re.M,
)
REMOTE_RUNTIME_ERROR_RE = re.compile(
    r"^[ \t]*⚠\ufe0f?[ \t]+[^\n]*Error[^\n]*\n[ \t]*⎿[ \t]+([^\n]*(?:listing did not load|Agent execution terminated due to error|network issue|connection dropped)[^\n]*)",
    re.M | re.I,
)
SEMVER_DIR_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$")

PTY_ROWS = 600
PTY_COLS = 220

# An idle prompt is not the end of a task: an agent also stops there while it waits for a sub-agent or a command.
# After this long without a report the session is asked for it once; idle as long again, the task is INCOMPLETE.
IDLE_GRACE_S = 60.0
WAITING_GRACE_S = 240.0  # sub-agents were seen, or the step list stopped before its last step
# One screen row at most (PTY_COLS), so that the echo of a marker never stands alone on a line.
REPORT_NUDGE = (
    "Your report has not arrived. Wait for what still runs, then write it whole, in plain text, "
    "between the lines `FINAL_REPORT_START` and `FINAL_REPORT_END`. Do not start the work over."
)

_active_procs_lock = threading.Lock()
_active_procs: dict[int, subprocess.Popen] = {}
_shutting_down = threading.Event()


def _snapshot_active_procs() -> list[tuple[int, subprocess.Popen]]:
    for _ in range(5):
        try:
            return list(_active_procs.items())
        except RuntimeError:
            continue
    return []


def terminate_active_tasks(grace_s: float = 1.5, *, shutting_down: bool = False) -> None:
    """Terminate all active child antigravity process groups (safe from atexit and signal handlers)."""
    if shutting_down:
        _shutting_down.set()
    items = _snapshot_active_procs()
    if not items:
        return
    alive: list[tuple[int, subprocess.Popen]] = []
    for pid, proc in items:
        if proc.poll() is not None:
            _active_procs.pop(pid, None)
            continue
        try:
            os.killpg(pid, signal.SIGTERM)
            alive.append((pid, proc))
        except (ProcessLookupError, PermissionError):
            _active_procs.pop(pid, None)
    if alive and grace_s > 0:
        deadline = time.monotonic() + grace_s
        while alive and time.monotonic() < deadline:
            still: list[tuple[int, subprocess.Popen]] = []
            for pid, proc in alive:
                if proc.poll() is None:
                    still.append((pid, proc))
                else:
                    _active_procs.pop(pid, None)
            alive = still
            if alive:
                time.sleep(0.05)
    for pid, proc in alive:
        if proc.poll() is None:
            try:
                os.killpg(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        _active_procs.pop(pid, None)


def _cleanup_on_signal(signum: int, _frame: object) -> None:
    terminate_active_tasks(shutting_down=True)
    signal.signal(signum, signal.SIG_DFL)
    os.kill(os.getpid(), signum)


def install_signal_cleanup() -> None:
    try:
        for signum in (signal.SIGTERM, signal.SIGHUP):
            signal.signal(signum, _cleanup_on_signal)
    except ValueError:
        pass  # not the main thread


atexit.register(terminate_active_tasks)


@dataclass
class RemoteTaskResult:
    status: str  # COMPLETED | LOST_CONNECTION | SEND_ERROR | NEEDS_FIRST_RUN_SETUP | WRONG_MODEL | INCOMPLETE
    account_id: str
    account_label: str
    account_email: str
    project_key: str
    project_id: str
    cloud_url: str
    log_path: Path
    report: str | None
    full_text: str
    real_model: str | None = None  # as the session's own banner names it


# The CLI replaces a model name it does not know with its default, silently and with exit code 0 (2026-12-24:
# `gemini-4-carbon` ran Neon High for a whole night of reviews). So: the name is checked before, the banner after.
def list_models(binary: str, env: dict[str, str]) -> dict[str, str]:
    """Names this account may ask for, with the label the session banner shows."""
    for _attempt in range(2):
        try:
            out = subprocess.run(
                [binary, "models"], capture_output=True, text=True, timeout=60, env=env, stdin=subprocess.DEVNULL
            ).stdout
        except (OSError, subprocess.TimeoutExpired):
            continue
        found = dict(re.findall(r"^([a-z0-9][\w.-]*)\t(\S.*?)\s*$", re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", out), re.M))
        if found:
            return found
    return {}


def require_model(model: str, account_selector: str | None = None) -> str:
    """Refuse a name the CLI would silently replace. Returns the label its banner must show."""
    account_id, account = load_account(account_selector)
    env, _home = build_child_env(account_id, account)
    known = list_models(find_antigravity_bin(), env)
    if not known:
        raise SystemExit(f"ERROR: could not read the model list of {account_id}, so {model} cannot be checked. Nothing was launched.")
    if model not in known:
        raise SystemExit(
            f"ERROR: unknown model {model}: Antigravity would silently run its default instead. Nothing was launched. "
            f"Known: {', '.join(sorted(known))}"
        )
    return known[model]


def banner_model(text: str) -> str | None:
    """The model in the header the CLI prints above the prompt."""
    header = re.split(r"^\s*>", text, maxsplit=1, flags=re.M)[0]
    found = re.search(r"(?:Gemini|Claude|Orchestrator)\b[^\n(]{0,30}\([A-Za-z]+\)", header)
    return found.group(0) if found else None


def same_model(label: str, banner: str | None, *, effort_set: bool = False) -> bool:
    """Same family and effort; version numbers come and go in the labels. With --effort only the family counts."""
    words = lambda text: re.findall(r"[a-z]+", text.lower())
    wanted, real = words(label), words(banner or "")
    return bool(real) and (wanted[:-1] == real[:-1] if effort_set else wanted == real)


def _antigravity_semver_key(bin_path: str) -> tuple[int, int, int, int, tuple[tuple[int, int, str], ...], str]:
    p = Path(bin_path)
    for part in reversed(p.parts):
        m = SEMVER_DIR_RE.match(part)
        if m:
            major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3))
            pre = m.group(4)
            is_stable = 1 if pre is None else 0
            pre_parts = (
                tuple((0, int(tok), "") if tok.isdigit() else (1, 0, tok) for tok in pre.split("."))
                if pre
                else ()
            )
            return (major, minor, patch, is_stable, pre_parts, bin_path)
    nums = tuple(int(part) for part in re.findall(r"\d+", p.parent.parent.name))
    major, minor, patch = (nums + (0, 0, 0))[:3]
    return (major, minor, patch, 0, (), bin_path)


def has_lost_connection(text: str) -> bool:
    return bool(LOST_CONNECTION_RE.search(text or ""))


def extract_send_error(text: str) -> str | None:
    """Return the Antigravity CLI send/launch error detail when its 2-line error banner is present."""
    src = text or ""
    m = SEND_ERROR_RE.search(src)
    if m:
        return f"Failed to send message: {m.group(1).strip()}"
    m2 = CONVERSATION_NOT_FOUND_RE.search(src)
    if m2:
        return m2.group(1).strip()
    m3 = REMOTE_RUNTIME_ERROR_RE.search(src)
    if m3:
        return m3.group(1).strip()
    return None


def classify_error_kind(detail: str | None) -> str:
    """Structured error classifier so shell wrappers never grep raw prompt text."""
    s = (detail or "").lower()
    if "allowance" in s or "daily" in s or "quota" in s or "you've used today" in s:
        return "DAILY_ALLOWANCE"
    if "concurrent" in s or "15 " in s or "too many" in s or "active environment" in s:
        return "ENV_CAP_15"
    if "listing did not load" in s:
        return "LISTING_LOAD"
    if "terminated due to error" in s:
        return "EXECUTION_TERMINATED"
    if "network issue" in s or "connection dropped" in s:
        return "NETWORK_ISSUE"
    if "remote agent conversation" in s:
        return "CONVERSATION_NOT_FOUND"
    return "OTHER"


def is_daily_allowance_lockout(detail: str | None) -> bool:
    """True only when the CLI banner confirms Pacific-day allowance exhaustion (not generic short-term quota)."""
    s = (detail or "").lower()
    return "allowance" in s or "daily" in s or "you've used today" in s or "midnight pacific" in s


def default_allowance_state_dir() -> Path:
    """Derive per-account daily-allowance cooldown directory from tasks_dir() unless explicitly overridden."""
    if ALLOWANCE_STATE_DIR is not None:
        return ALLOWANCE_STATE_DIR
    return tasks_dir().parent / "google-allowance-cooldown"


def pacific_today(now: datetime | None = None) -> str:
    """Current YYYY-MM-DD in America/Los_Angeles (Google Remote Agents daily allowance reset boundary)."""
    current = now if now is not None else datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    return current.astimezone(PACIFIC_TZ).date().isoformat()


def _allowance_cooldown_path(account_id: str, state_dir: Path | None = None) -> Path:
    base = state_dir if state_dir is not None else default_allowance_state_dir()
    safe = re.sub(r"[^a-zA-Z0-9._-]+", "-", account_id).strip("-") or "default"
    return base / f"{safe}.json"


def allowance_cooldown_ignored(flag: bool = False, env: dict[str, str] | None = None) -> bool:
    source_env = os.environ if env is None else env
    return bool(flag) or source_env.get("SHIP_IGNORE_GOOGLE_ALLOWANCE_COOLDOWN") == "1"


def read_allowance_cooldown(
    account_id: str,
    *,
    state_dir: Path | None = None,
    now: datetime | None = None,
) -> dict | None:
    """Return active daily-allowance cooldown record for this account on the current Pacific date, else None."""
    path = _allowance_cooldown_path(account_id, state_dir=state_dir)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    if data.get("pacificDate") != pacific_today(now):
        return None
    return data


def record_allowance_cooldown(
    account_id: str,
    detail: str,
    log_path: Path | str,
    *,
    state_dir: Path | None = None,
    now: datetime | None = None,
) -> Path | None:
    """Atomically persist a per-account daily-allowance marker valid until midnight Pacific Time."""
    path = _allowance_cooldown_path(account_id, state_dir=state_dir)
    current = now if now is not None else datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    payload = {
        "accountId": account_id,
        "pacificDate": pacific_today(current),
        "recordedAtUtc": current.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "detail": (detail or "")[:300],
        "log": str(log_path),
    }
    tmp_path: Path | None = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp", delete=False
        ) as fh:
            json.dump(payload, fh, indent=2)
            fh.write("\n")
            tmp_path = Path(fh.name)
        os.replace(tmp_path, path)
        return path
    except OSError:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
        return None


def has_send_error(text: str) -> bool:
    return extract_send_error(text) is not None


def resolve_task_outcome(
    rendered: str,
    *,
    live_report: str | None,
    onboarding_required: bool,
    lost_connection: bool,
    send_error: bool = False,
    prompt: str = "",
) -> tuple[str, str | None]:
    """Fail-closed status and report resolution. Dropped streams and CLI send errors never exit COMPLETED."""
    footer = _tui_footer(rendered)
    if not lost_connection and has_lost_connection(footer):
        lost_connection = True
    if not send_error and has_send_error(footer):
        send_error = True
    if onboarding_required:
        return "NEEDS_FIRST_RUN_SETUP", None
    if lost_connection:
        return "LOST_CONNECTION", None
    if send_error:
        return "SEND_ERROR", None
    final_report = extract_report(rendered, final=True, prompt=prompt) or live_report
    if final_report:
        return "COMPLETED", final_report
    return "INCOMPLETE", None


def find_antigravity_bin(env: dict[str, str] | None = None) -> str:
    source_env = os.environ if env is None else env
    explicit = source_env.get("ANTIGRAVITY_BIN", "").strip()
    if explicit:
        path = os.path.expanduser(explicit)
        if not (os.path.isfile(path) and os.access(path, os.X_OK)):
            raise SystemExit(f"ERROR: ANTIGRAVITY_BIN is not an executable file: {path}")
        return path
    pattern = str(load_config()["google"].get("cliPath") or "").strip()
    if pattern:
        candidates = sorted(
            (c for c in glob.glob(os.path.expanduser(pattern)) if os.access(c, os.X_OK)),
            key=_antigravity_semver_key,
        )
        if not candidates:
            raise SystemExit(f"ERROR: settings google.cliPath matches no executable file: {pattern}")
        return candidates[-1]
    found = shutil.which("antigravity")
    if found:
        return found
    raise SystemExit(
        "ERROR: Antigravity CLI not found. Set ANTIGRAVITY_BIN, or google.cliPath in the /ship settings, "
        "or put `antigravity` on PATH."
    )


def real_user_home() -> str:
    try:
        return pwd.getpwuid(os.getuid()).pw_dir
    except KeyError:
        return os.path.expanduser("~")


def detect_active_account_id(data: dict, env: dict[str, str] | None = None) -> str:
    """The account the calling session runs as, or "" when nothing says it.

    A desktop shell that keeps one Antigravity profile per Google account exposes it in
    `ANTIGRAVITY_APP_DATA_DIR`: `.../google-accounts/<id>/home/...` names the account, and its main
    profile (`.../antigravity-profile`) is the registry's `defaultAccount`."""
    source_env = os.environ if env is None else env
    app_data = source_env.get("ANTIGRAVITY_APP_DATA_DIR", "")
    match = GOOGLE_ACCOUNT_DIR_RE.search(app_data)
    if match:
        return match.group(1)
    return str(data.get("defaultAccount") or "")


def load_account(
    requested: str | None,
    registry: Path | None = None,
    env: dict[str, str] | None = None,
) -> tuple[str, dict]:
    registry = registry or registry_path()
    if not registry.is_file():
        raise SystemExit(
            f"ERROR: no Google accounts registry at {registry}. Copy scripts/google/google-accounts.example.json "
            "there (or set google.accountsFile in the /ship settings) and fill in your account and project."
        )
    data = json.loads(registry.read_text("utf-8"))
    accounts = data.get("accounts")
    if not isinstance(accounts, dict) or not accounts:
        raise SystemExit(f"ERROR: {registry} has no `accounts` object (see google-accounts.example.json).")

    selector = (requested or "").strip() or detect_active_account_id(data, env=env)
    if not selector:
        if len(accounts) == 1:
            only = next(iter(accounts))
            return only, accounts[only]
        raise SystemExit(
            f"ERROR: several Google accounts in {registry} and none selected: pass --account <id|label|email> "
            "or set `defaultAccount`. Refusing to guess."
        )
    if selector in accounts:
        return selector, accounts[selector]

    needle = selector.lower()
    for acc_id, acc in accounts.items():
        if (
            acc_id.lower() == needle
            or str(acc.get("label", "")).lower() == needle
            or str(acc.get("email", "")).lower() == needle
        ):
            return acc_id, acc

    known = ", ".join(
        f"{k} ({v.get('label', '')} / {v.get('email', '')})" for k, v in accounts.items()
    )
    raise SystemExit(
        f"ERROR: Google account '{selector}' is not configured in {registry}. "
        f"Known accounts: {known}. Refusing to fall back to another account."
    )


def load_project(account_id: str, account: dict, name_or_id: str | None = None) -> tuple[str, dict]:
    projects = account.get("projects", {}) or {}
    name_or_id = (name_or_id or "").strip() or str(load_config()["google"].get("project") or "").strip()
    if not name_or_id:
        if len(projects) == 1:
            only = next(iter(projects))
            return only, projects[only]
        raise SystemExit(
            f"ERROR: no project selected for Google account {account_id}: pass --project or set google.project "
            f"in the /ship settings. Configured projects: {', '.join(projects) or '(none)'}."
        )
    if name_or_id in projects:
        return name_or_id, projects[name_or_id]
    for key, val in projects.items():
        if val.get("projectId") == name_or_id or val.get("repo") == name_or_id:
            return key, val
    if UUID_RE.match(name_or_id):
        return name_or_id, {
            "projectId": name_or_id,
            "repo": "",
            "url": f"https://antigravity.google.com/remote?project={name_or_id}",
        }
    known = ", ".join(projects.keys()) or "(none)"
    raise SystemExit(
        f"ERROR: Project '{name_or_id}' is not configured for Google account "
        f"{account_id} ({account.get('email', '')}) in {registry_path()}. "
        f"Configured projects: {known}."
    )


def build_child_env(
    account_id: str,
    account: dict,
    *,
    base_env: dict[str, str] | None = None,
) -> tuple[dict[str, str], str]:
    mirror_home = account.get("mirrorHome")
    real_home = real_user_home()
    if mirror_home:
        home_path = Path(mirror_home)
        if not home_path.is_dir():
            raise SystemExit(
                f"ERROR: Isolated mirror HOME for {account_id} does not exist: {home_path}. "
                "Sign this account in once with the Antigravity CLI run with HOME set to that folder."
            )
        target_home = str(home_path)
    else:
        target_home = real_home

    isolated = Path(target_home).resolve() != Path(real_home).resolve()
    source_env = os.environ if base_env is None else base_env
    env = {
        k: v
        for k, v in source_env.items()
        if not k.startswith("ANTIGRAVITY_")
    }
    env["HOME"] = target_home
    env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
    env["TERM"] = "xterm-256color"
    env["COLUMNS"] = str(PTY_COLS)
    env["LINES"] = str(PTY_ROWS)
    # An isolated mirror HOME has no ~/Library/Keychains; setting WSL_INTEROP tells the
    # Antigravity CLI to use file-based token storage directly instead of calling macOS
    # /usr/bin/security (which opens a modal "Keychain not found" dialog on token refresh).
    if isolated:
        env["WSL_INTEROP"] = "disabled"
    else:
        env.pop("WSL_INTEROP", None)
    return env, target_home


def build_prompt(task: str, repo: str, branch: str | None) -> str:
    protected = ", ".join(load_config().get("protectedBranches") or []) or "the base branches"
    header_lines = [
        "Google Antigravity Cloud remote task.",
        f"Hard rules: no secrets or .env* reads; never push to {protected}; never merge or force-push; never push or open a PR unless the task explicitly asks; no em dash (U+2014).",
    ]
    if repo:
        header_lines.append(f"Expected cloned repository: {repo}.")
    if branch:
        header_lines.append(
            f"First, inside the cloned repository, fetch and check out the published branch `{branch}` cleanly "
            f"(`git fetch origin +refs/heads/{branch}:refs/remotes/origin/{branch} && git checkout -B {branch} origin/{branch}`) before inspecting or running checks. "
            f"If the branch does not exist on origin, stop and report that immediately."
        )
    header_lines.append(
        "Put your complete final response between the exact standalone marker lines `FINAL_REPORT_START` and `FINAL_REPORT_END`. "
        "Without both lines nothing is received: wait for your sub-agents and commands, and never stop before that response."
    )
    header_lines.append(
        "Unless the task sets its own report format: plain text, every line under 110 characters, a file as its bare name "
        "and line (`cart.ts:42`), no absolute path, no link."
    )
    return "\n".join(header_lines) + "\n\nTask:\n" + task.strip()


REPORT_START_LINE_RE = re.compile(r"^[ \t]*FINAL_REPORT_START[ \t]*$")
# The TUI can leave a cursor, emphasis mark ("FINAL_REPORT_END*"), divider bar ("FINAL_REPORT_END─────..."),
# overpainted step-status tail ("FINAL_REPORT_ENDapping up   ctrl+t"), or footer tip tail
# ("FINAL_REPORT_END to open an external editor for long prompts.") glued to the closing marker,
# while ordinary word continuations like "FINAL_REPORT_ENDING" remain rejected.
REPORT_END_LINE_RE = re.compile(
    r"^[ \t]*FINAL_REPORT_END(?:[^\w\n]*|[^\n]*\bctrl\+t[ \t]*|[ \t]+(?:to open an external editor|Tip:|Press |Use /|for shortcuts|remote ·)[^\n]*)[ \t]*$"
)
REPORT_LAST_LINE_RE = re.compile(r"^[ \t]*END OF REPORT[ \t]*$")
# Spinner repaints can split a marker across two adjacent rows ("  FINAL_RE" / "⡿  Working..PORT_END",
# "  FINAL_REPOR*· wrapping up   ctrl+t" / "⣻  Loading... T_END*", or "  END*" / "⢿  Lo OF REPORT").
_SPINNER_PREFIX_RE = re.compile(r"^[ \t]*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]")
_SPLIT_END_HEAD_RE = re.compile(
    r"^[ \t]*FINAL_(?:R|RE|REP|REPO|REPOR|REPORT|REPORT_|REPORT_E|REPORT_EN)?(?:[^\w\n]*|[^\n]*\bctrl\+t[ \t]*)[ \t]*$"
)
_SPLIT_END_TAIL_RE = re.compile(
    r"(?:FINAL_REPORT_END|INAL_REPORT_END|NAL_REPORT_END|AL_REPORT_END|L_REPORT_END|_REPORT_END"
    r"|REPORT_END|EPORT_END|PORT_END|ORT_END|RT_END|T_END|_END|[.… \t]END)[^\w\n]*[ \t]*$"
)
_SPLIT_FIN_HEAD_RE = re.compile(
    r"^[ \t]*END(?:[ \t]+OF(?:[ \t]+R(?:E(?:P(?:O(?:R)?)?)?)?)?)?[^\w\n]*[ \t]*$"
)
_SPLIT_FIN_TAIL_RE = re.compile(
    r"(?:[ \t]|[.…])(?:OF[ \t]+REPORT|REPORT|EPORT|PORT|ORT|RT|T)[^\w\n]*[ \t]*$"
)
_PROMPT_LINE_RE = re.compile(r"^[ \t]*>[ \t]*$")
_DIVIDER_LINE_RE = re.compile(r"^[ \t]*─{20,}[ \t]*$")
_SHORTCUTS_LINE_RE = re.compile(r"^[ \t]*\? for shortcuts\b")
_FEEDBACK_PROMPT_RE = re.compile(r"^[ \t]*(?:How's the CLI experience so far\?|\[1\]\s+Good\s+\[2\]\s+Fine)\b", re.I)
_ESC_ONLY_LINE_RE = re.compile(r"^[ \t]*esc to cancel\b", re.I)
_TASKS_ACTIVE_RE = re.compile(r"\b[1-9]\d*\s+task\(s\)\s+·\s+/tasks", re.I)


def _is_prompt_echo(body: str, prompt: str = "") -> bool:
    """The screen shows the prompt too, indented and wrapped: a report template in it is not an answer."""
    if body == "` and `" or "standalone marker lines" in body or "\nTask:\n" in body:
        return True
    template = f"FINAL_REPORT_START{body}FINAL_REPORT_END"
    return "".join(template.split()) in "".join(prompt.split())


# A start line painted over an older line keeps that line's tail ("FINAL_REPORT_START261 : ...",
# "FINAL_REPORT_, 567 tokens", or "FINAL_REPORT_START   /home/...").
REPORT_START_RESIDUE_RE = re.compile(r"^[ \t]*FINAL_REPORT_(?:START|(?=[,·*─]))")
_OVERPAINTED_START_LINE_RE = re.compile(r"^[ \t]*FINAL_REPORT_(?:START(?=[\s,.:;·*─/\\-])|(?=[,·*─]))")
_REPORT_BODY_ANCHOR_RE = re.compile(
    r"^[ \t]*(?:POINTS[ \t]*:|CONFIRMED_POINTS[ \t]*:|ROUND REPORT\b|FINAL REPORT\b|SHARD_RESULT\b)",
    re.M,
)


def _report_block(lines: list[str], start: int, stop: int) -> str:
    """The report between two line numbers, without the draft a repaint left at its head.

    A start line with another line's tail glued to it is no marker of its own (a sentence can begin
    with the word), but inside a block it is where the model started again: what precedes it there
    is the draft it gave up."""
    for i in range(stop - 1, start, -1):
        if REPORT_START_RESIDUE_RE.match(lines[i]):
            start = i
            break
    return "\n".join(lines[start + 1 : stop]).strip()


def _find_end_indices(lines: list[str]) -> list[int]:
    """Closing marker line indices, including markers split across two rows by an in-place TUI spinner."""
    ends: list[int] = []
    n = len(lines)
    for i, line in enumerate(lines):
        if REPORT_END_LINE_RE.match(line):
            ends.append(i)
        elif (
            i + 1 < n
            and _SPLIT_END_HEAD_RE.match(line)
            and _SPINNER_PREFIX_RE.match(lines[i + 1])
            and _SPLIT_END_TAIL_RE.search(lines[i + 1])
        ):
            ends.append(i)
    return ends


def _find_last_fin_index(lines: list[str], start: int) -> int | None:
    """Last `END OF REPORT` line after `start`, including a 2-row spinner-split line."""
    last: int | None = None
    n = len(lines)
    for i in range(start + 1, n):
        if REPORT_LAST_LINE_RE.match(lines[i]):
            last = i
        elif (
            i + 1 < n
            and _SPLIT_FIN_HEAD_RE.match(lines[i])
            and _SPINNER_PREFIX_RE.match(lines[i + 1])
            and _SPLIT_FIN_TAIL_RE.search(lines[i + 1])
        ):
            last = i + 1
    return last


def extract_report(text: str, final: bool = False, prompt: str = "") -> str | None:
    """Extract the last real assistant block bounded by standalone marker lines.

    A block runs from a `FINAL_REPORT_START` line to a `FINAL_REPORT_END` line after it. The TUI
    repaints while the model writes, so the start line can show twice: the block is taken from the
    start line nearest its closing line, never from the first one, which would bring the repainted
    head back inside the report.

    While the task runs (`final` false), a start line with no closing line after it is a report
    being written: nothing is returned, even when an earlier report is whole on the screen. The
    model wrote that one, then started again to correct it, and the caller stops the task as soon
    as it holds a report. Rows under the new start line can still show the old report's last line,
    so `END OF REPORT` proves nothing yet either.

    Once the task is over (`final` true), the screen will not change: a last report whose closing
    marker never showed ends on its own last line (`END OF REPORT`), and failing that the last
    whole report is returned. Without this the caller would keep only the last characters of the
    screen and lose the head of the report, where the kept findings and the LEDGER line are."""
    # Leading TUI margin whitespace is allowed on marker lines so indented assistant output matches.
    lines = text.split("\n")
    starts = [i for i, line in enumerate(lines) if REPORT_START_LINE_RE.match(line)]
    ends = _find_end_indices(lines)
    if starts:
        last_start = starts[-1]
        if not any(end > last_start for end in ends):
            if not final:
                return None
            last_line = _find_last_fin_index(lines, last_start)
            if last_line is not None:
                body = _report_block(lines, last_start, last_line + 1)
                if body and not _is_prompt_echo(body, prompt):
                    return body
        for end in reversed(ends):
            start = max((i for i in starts if i < end), default=None)
            if start is None:
                continue
            body = _report_block(lines, start, end)
            if body and not _is_prompt_echo(body, prompt):
                return body

    # Fallback when the only FINAL_REPORT_START row was overpainted by a TUI counter or path
    # (e.g. "FINAL_REPORT_, 567 tokens"): require an authentic report anchor inside the block.
    overpainted = [
        i for i, line in enumerate(lines) if _OVERPAINTED_START_LINE_RE.match(line) and not REPORT_START_LINE_RE.match(line)
    ]
    if not overpainted:
        return None
    last_over = overpainted[-1]
    if not any(end > last_over for end in ends):
        if not final:
            return None
        last_line = _find_last_fin_index(lines, last_over)
        if last_line is not None:
            body = _report_block(lines, last_over, last_line + 1)
            if body and not _is_prompt_echo(body, prompt) and _REPORT_BODY_ANCHOR_RE.search(body):
                return body
    for end in reversed(ends):
        start = max((i for i in overpainted if i < end), default=None)
        if start is None:
            continue
        body = _report_block(lines, start, end)
        if body and not _is_prompt_echo(body, prompt) and _REPORT_BODY_ANCHOR_RE.search(body):
            return body
    return None


def _tui_footer(viewport: str, max_lines: int = 35) -> str:
    lines = [line for line in viewport.splitlines() if line.strip()]
    return "\n".join(lines[-max_lines:])


def _live_status_lines(viewport: str) -> list[str]:
    """Extract only the live TUI composer/status lines below the last standalone `>` prompt.

    Older scrollback above `>` can retain ghost spinner cells (`⣷ Generating...`) or `esc to cancel`
    from earlier repaints; scoping to lines below the last `>` prevents those ghosts from keeping
    `_is_tui_active` stuck True after the agent has returned to `? for shortcuts`.
    """
    tail = [line for line in viewport.splitlines() if line.strip()][-35:]
    if not tail:
        return []
    prompt_idx = max((i for i, line in enumerate(tail) if _PROMPT_LINE_RE.match(line)), default=None)
    if prompt_idx is None:
        if _SHORTCUTS_LINE_RE.match(tail[-1]):
            div_idx = max((i for i, line in enumerate(tail[:-1]) if _DIVIDER_LINE_RE.match(line)), default=None)
            if div_idx is not None:
                below = tail[div_idx + 1 :]
                return [line for i, line in enumerate(below) if i == len(below) - 1 or not _ESC_ONLY_LINE_RE.match(line)]
            fb_idx = max((i for i, line in enumerate(tail[:-1]) if _FEEDBACK_PROMPT_RE.match(line)), default=None)
            if fb_idx is not None:
                below = tail[fb_idx:]
                return [line for i, line in enumerate(below) if i == len(below) - 1 or not _ESC_ONLY_LINE_RE.match(line)]
        return tail
    below = tail[prompt_idx + 1 :]
    if not below:
        return tail[-5:]
    # If the bottom status line is `? for shortcuts`, ignore a stale `esc to cancel` row painted right above it.
    if _SHORTCUTS_LINE_RE.match(below[-1]):
        return [line for i, line in enumerate(below) if i == len(below) - 1 or not _ESC_ONLY_LINE_RE.match(line)]
    # No `? for shortcuts` below `>`: keep the composer plus the 2 lines directly above `>` for live spinners.
    return tail[max(0, prompt_idx - 2) :]


def _bottom_line_is_shortcuts(viewport: str) -> bool:
    for line in reversed(viewport.splitlines()):
        if line.strip():
            return bool(_SHORTCUTS_LINE_RE.match(line)) and not bool(_TASKS_ACTIVE_RE.search(line))
    return False


def _is_tui_active(viewport: str) -> bool:
    live = "\n".join(_live_status_lines(viewport))
    return bool(ACTIVE_TUI_RE.search(live) or SPINNER_ACTIVE_RE.search(live))


def _is_tui_idle(viewport: str) -> bool:
    live = "\n".join(_live_status_lines(viewport))
    return "? for shortcuts" in live and not _is_tui_active(viewport)


def _is_waiting(viewport: str, footer: str) -> bool:
    """Sub-agents at work, or a step list stopped before its last step: the agent will come back by itself."""
    if "Managing subagents" in viewport or re.search(r"\b[1-9]\d*\s+subagent\(s\)", footer):
        return True
    steps = re.findall(r"\b(\d+)/(\d+)\s+steps\s+·\s+stopped", footer)
    return bool(steps) and int(steps[-1][0]) < int(steps[-1][1])


def run_remote_task(
    *,
    task_text: str,
    account_selector: str | None = None,
    project: str | None = None,
    branch: str | None = None,
    model: str | None = None,
    effort: str | None = None,
    timeout: int = 900,
    raw_prompt: bool = False,
    log_prefix: str | None = None,
    ignore_allowance_cooldown: bool = False,
    allowance_state_dir: Path | None = None,
) -> RemoteTaskResult:
    account_id, account = load_account(account_selector)
    account_email = account.get("email", "")
    account_label = account.get("label", account_id)
    proj_key, proj = load_project(account_id, account, project)
    project_id = proj["projectId"]
    repo = proj.get("repo", "")
    url = proj.get("url", f"https://antigravity.google.com/remote?project={project_id}")
    if not allowance_cooldown_ignored(ignore_allowance_cooldown):
        cached = read_allowance_cooldown(account_id, state_dir=allowance_state_dir)
        if cached is not None:
            cached_log = Path(str(cached.get("log") or (tasks_dir() / "cooldown-cached.log")))
            cached_detail = (
                f"resource_exhausted: daily remote agent allowance already exhausted for {account_id} "
                f"on {cached['pacificDate']} PT (resets at midnight Pacific Time; prior log: {cached_log}; "
                "pass --ignore-allowance-cooldown to override)"
            )
            cached_text = f"⚠ Send Message Error\n  ⎿  Failed to send message: {cached_detail}\n"
            return RemoteTaskResult(
                status="SEND_ERROR",
                account_id=account_id,
                account_label=account_label,
                account_email=account_email,
                project_key=proj_key,
                project_id=project_id,
                cloud_url=url,
                log_path=cached_log,
                report=None,
                full_text=cached_text,
                real_model=None,
            )
    binary = find_antigravity_bin()
    env, _target_home = build_child_env(account_id, account)
    label = require_model(model, account_selector) if model else None
    full_prompt = task_text.strip() if raw_prompt else build_prompt(task_text, repo, branch)

    cmd = [
        binary,
        "--remote-agent",
        "--project",
        project_id,
        "--mode",
        "auto",
    ]
    if model:
        cmd.extend(["--model", model])
    if effort:
        cmd.extend(["--effort", effort])
    cmd.extend(["-i", full_prompt])

    NEUTRAL_CWD.mkdir(parents=True, exist_ok=True)
    task_dir = tasks_dir()
    task_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    safe_label = re.sub(r"[^a-zA-Z0-9_-]+", "-", account_label).strip("-").lower() or "google"
    tag = f"{log_prefix}-" if log_prefix else ""
    log_path = task_dir / f"{ts}-{os.getpid()}-{tag}{safe_label}-{proj_key}.log"

    if _shutting_down.is_set():
        raise InterruptedError("Google Cloud launcher is shutting down.")

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", PTY_ROWS, PTY_COLS, 0, 0))
    try:
        proc = subprocess.Popen(
            cmd,
            cwd=str(NEUTRAL_CWD),
            stdin=slave,
            stdout=slave,
            stderr=slave,
            env=env,
            start_new_session=True,
            close_fds=True,
        )
    except Exception:
        os.close(slave)
        os.close(master)
        raise
    os.close(slave)
    with _active_procs_lock:
        _active_procs[proc.pid] = proc

    screen = VTScreen(rows=PTY_ROWS, cols=PTY_COLS)
    trusted = False
    onboarding_required = False
    lost_connection = False
    send_error = False
    saw_active = False
    waiting = False
    nudged = False
    idle_since: float | None = None
    report_seen_since: float | None = None
    report: str | None = None
    deadline = time.time() + timeout

    try:
        if _shutting_down.is_set():
            raise InterruptedError("Google Cloud launcher is shutting down.")
        while time.time() < deadline:
            ready, _, _ = select.select([master], [], [], 0.5)
            now = time.time()
            if ready:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                screen.feed(chunk)
                viewport = screen.screen_text()
                footer = _tui_footer(viewport)
                if "Choose your color scheme:" in viewport or "Terms of Service & Data Use" in viewport:
                    onboarding_required = True
                    break
                if has_lost_connection(footer):
                    lost_connection = True
                    break
                if has_send_error(footer):
                    send_error = True
                    break
                if not trusted and "Do you trust the contents of this project?" in viewport:
                    time.sleep(0.3)
                    os.write(master, b"\r")
                    trusted = True
                if _is_tui_active(viewport):
                    saw_active = True
                    idle_since = None
                waiting = waiting or _is_waiting(viewport, footer)
                full_now = screen.full_text()
                found = extract_report(full_now, prompt=full_prompt)
                if found:
                    report = found
                    if report_seen_since is None:
                        report_seen_since = now
                    if _is_tui_idle(viewport):
                        time.sleep(1.0)
                        break
            elif proc.poll() is not None:
                break
            else:
                viewport = screen.screen_text()
                full_now = screen.full_text()
                found = extract_report(full_now, prompt=full_prompt)
                if found:
                    report = found
                    if report_seen_since is None:
                        report_seen_since = now
                    # Wait briefly for TUI to settle on idle, or finish after 4s of silence once markers are intact
                    # and the bottom bar is back at `? for shortcuts` (even if an orphaned subagent tray entry lingers).
                    if _is_tui_idle(viewport) or (
                        now - report_seen_since >= 4.0
                        and (not _is_tui_active(viewport) or _bottom_line_is_shortcuts(viewport))
                    ):
                        break
                    continue

                if saw_active and _is_tui_idle(viewport):
                    if idle_since is None:
                        idle_since = now
                    if now - idle_since >= (WAITING_GRACE_S if waiting else IDLE_GRACE_S):
                        # Never overpaint an error banner with REPORT_NUDGE.
                        err_footer = _tui_footer(viewport) + "\n" + _tui_footer(full_now)
                        if has_lost_connection(err_footer):
                            lost_connection = True
                            break
                        if has_send_error(err_footer):
                            send_error = True
                            break
                        # A report that only lost its closing marker is read now. Anything else on the screen is no report.
                        report = extract_report(full_now, final=True, prompt=full_prompt)
                        if report or nudged:
                            break
                        nudged, idle_since = True, now
                        try:
                            os.write(master, REPORT_NUDGE.encode())
                            time.sleep(0.5)  # typed text first, then the key: together the TUI can take them for a paste
                            os.write(master, b"\r")
                        except OSError:
                            break
                else:
                    idle_since = None
    finally:
        for sig, wait in ((signal.SIGINT, 2), (signal.SIGTERM, 3), (signal.SIGKILL, 1)):
            if proc.poll() is not None:
                break
            try:
                os.killpg(proc.pid, sig)
            except (ProcessLookupError, PermissionError):
                break
            try:
                proc.wait(wait)
            except subprocess.TimeoutExpired:
                pass
        with _active_procs_lock:
            _active_procs.pop(proc.pid, None)
        try:
            os.close(master)
        except OSError:
            pass

    screen.flush()
    rendered = screen.full_text()
    log_path.write_text(rendered, encoding="utf-8")
    status, final_report = resolve_task_outcome(
        rendered,
        live_report=report,
        onboarding_required=onboarding_required,
        lost_connection=lost_connection,
        send_error=send_error,
        prompt=full_prompt,
    )
    if status == "SEND_ERROR":
        err_detail = extract_send_error(rendered)
        if is_daily_allowance_lockout(err_detail):
            record_allowance_cooldown(
                account_id,
                err_detail or "daily allowance exhausted",
                log_path,
                state_dir=allowance_state_dir,
            )
    real_model = banner_model(rendered)
    if label and status == "COMPLETED" and not same_model(label, real_model, effort_set=bool(effort)):
        status = "WRONG_MODEL"

    return RemoteTaskResult(
        status=status,
        account_id=account_id,
        account_label=account_label,
        account_email=account_email,
        project_key=proj_key,
        project_id=project_id,
        cloud_url=url,
        log_path=log_path,
        report=final_report,
        full_text=rendered,
        real_model=real_model,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Run a task in a Google Antigravity Cloud project.")
    parser.add_argument(
        "--account",
        help="Google account ID, label, or email from the Google accounts registry (default: the detected or default account)",
    )
    parser.add_argument(
        "--project",
        help="Project key from the registry or remote project UUID (default: settings google.project, else the account's only project)",
    )
    parser.add_argument("--branch", help="Published GitHub branch to fetch and checkout inside the cloud sandbox")
    parser.add_argument("--model", help="Exact name from `antigravity models`, such as gemini-4-carbon-high. Any other name is refused")
    parser.add_argument("--effort", choices=["low", "medium", "high", "xhigh", "max"], help="Optional reasoning effort")
    parser.add_argument("--timeout", type=int, default=900, help="Timeout in seconds (default: 900)")
    parser.add_argument("--prompt-file", help="Path to a secret-free prompt file")
    parser.add_argument(
        "--ignore-allowance-cooldown",
        action="store_true",
        help="Bypass the per-account Pacific-day cooldown recorded after a daily allowance exhaustion",
    )
    parser.add_argument("--dry-run", action="store_true", help="Print resolved command and prompt without launching")
    parser.add_argument("prompt", nargs="?", help="Inline task prompt")
    args = parser.parse_args()

    if args.prompt_file:
        task_text = Path(args.prompt_file).read_text("utf-8")
    elif args.prompt:
        task_text = args.prompt
    else:
        parser.error("Provide either a prompt argument or --prompt-file.")

    account_id, account = load_account(args.account)
    account_email = account.get("email", "")
    account_label = account.get("label", account_id)
    proj_key, proj = load_project(account_id, account, args.project)
    project_id = proj["projectId"]
    repo = proj.get("repo", "")
    url = proj.get("url", f"https://antigravity.google.com/remote?project={project_id}")
    binary = find_antigravity_bin()
    _env, target_home = build_child_env(account_id, account)
    full_prompt = build_prompt(task_text, repo, args.branch)

    if args.dry_run:
        cooldown = read_allowance_cooldown(account_id)
        print(f"ACCOUNT_ID={account_id}")
        print(f"ACCOUNT_LABEL={account_label}")
        print(f"ACCOUNT_EMAIL={account_email}")
        print(f"HOME={target_home}")
        print(f"PROJECT_KEY={proj_key}")
        print(f"PROJECT_ID={project_id}")
        print(f"CLOUD_URL={url}")
        print(f"BINARY={binary}")
        print(f"ALLOWANCE_COOLDOWN={'active (' + cooldown['pacificDate'] + ' PT)' if cooldown else 'none'}")
        print("--- PROMPT ---")
        print(full_prompt)
        return 0

    install_signal_cleanup()
    res = run_remote_task(
        task_text=task_text,
        account_selector=args.account,
        project=args.project,
        branch=args.branch,
        model=args.model,
        effort=args.effort,
        timeout=args.timeout,
        ignore_allowance_cooldown=args.ignore_allowance_cooldown,
    )

    print(f"ACCOUNT_ID={res.account_id}")
    print(f"ACCOUNT_EMAIL={res.account_email}")
    print(f"PROJECT_ID={res.project_id}")
    print(f"CLOUD_URL={res.cloud_url}")
    print(f"LOG={res.log_path}")
    print(f"REAL_MODEL={res.real_model or 'unknown'}")
    if res.status == "WRONG_MODEL":
        print("STATUS=WRONG_MODEL")
        print(f"ERROR: asked for {args.model}, the session ran {res.real_model or 'an unknown model'}. Do not record it as {args.model}. Its answer is in the log.")
        return 5
    if res.status == "COMPLETED" and res.report:
        print("STATUS=COMPLETED")
        print("--- REPORT ---")
        print(res.report)
        return 0
    if res.status == "LOST_CONNECTION":
        print("STATUS=LOST_CONNECTION")
        print("ERROR_KIND=LOST_CONNECTION")
        print(
            f"ERROR: Antigravity CLI ({binary}) lost the remote agent update stream "
            f"for {res.account_id} ({res.account_email}). Check CLI version / remote backend health and log: {res.log_path}"
        )
        return 3
    if res.status == "SEND_ERROR":
        detail = extract_send_error(res.full_text) or "Send Message Error"
        print("STATUS=SEND_ERROR")
        print(f"ERROR_KIND={classify_error_kind(detail)}")
        print(
            f"ERROR: Google Remote Agents refused or failed to launch task for {res.account_id} ({res.account_email}): "
            f"{detail} (log: {res.log_path})"
        )
        return 4
    if res.status == "NEEDS_FIRST_RUN_SETUP":
        print("STATUS=NEEDS_FIRST_RUN_SETUP")
        print(
            f"ERROR: Google account {res.account_id} ({res.account_email}) has not completed the "
            "official Antigravity CLI first-run Terms/Theme setup yet. Run the Antigravity CLI once in a "
            "terminal, with HOME set to this account's mirrorHome when it has one, and finish that setup."
        )
        return 2
    print("STATUS=INCOMPLETE")
    print(f"ERROR: no report between the two marker lines. What follows is the end of the screen, not an answer (log: {res.log_path}).")
    print("--- TAIL ---")
    print(res.full_text[-8000:])
    return 1


if __name__ == "__main__":
    sys.exit(main())
