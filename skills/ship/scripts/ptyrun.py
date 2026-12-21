#!/usr/bin/env python3
"""Run a command under a pseudo-terminal and stop it once its output matches a pattern.

`claude --cloud` refuses to start without an interactive terminal, so a launcher run from a
non-interactive shell (a Claude session's Bash tool) goes through this wrapper:

    ptyrun.py --until 'claude --teleport \\S+' --timeout 600 -- claude --cloud "task"

Prints the command's output without terminal escape codes. Once the pattern is seen the command
gets --grace seconds to exit on its own (`claude --cloud` exits by itself right after printing the
session link) before it is stopped. Exit 0 when the pattern was seen, 1 otherwise.

--respond PATTERN KEYS answers a known interactive question once: when PATTERN first appears in the output, KEYS
(backslash escapes allowed, e.g. '\\x1b[B\\r' for arrow down then Enter) are typed into the terminal.
"""
import codecs
import argparse
import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time

ANSI = re.compile(rb"\x1b\[[0-9;?<=>]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78]")


def clean(raw: bytes) -> str:
    text = ANSI.sub(b"", raw).replace(b"\r\n", b"\n").replace(b"\r", b"\n").decode("utf-8", "replace")
    lines, seen = [], set()
    for line in text.split("\n"):
        line = line.rstrip()
        if line.strip() and line not in seen:
            seen.add(line)
            lines.append(line)
    return "\n".join(lines)


def stop(proc: subprocess.Popen) -> None:
    for sig, wait in ((signal.SIGINT, 3), (signal.SIGTERM, 3), (signal.SIGKILL, 1)):
        if proc.poll() is not None:
            return
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            # Gone already: macOS answers EPERM for a group whose last process has just exited.
            return
        try:
            proc.wait(wait)
        except subprocess.TimeoutExpired:
            pass


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--until", help="regex that ends the run once it appears in the output")
    parser.add_argument("--timeout", type=float, default=600)
    parser.add_argument("--grace", type=float, default=60, help="seconds to let the command exit after a match")
    parser.add_argument("--log", help="also append the raw output to this file as it arrives")
    parser.add_argument("--respond", nargs=2, action="append", default=[], metavar=("PATTERN", "KEYS"),
                        help="type KEYS once when PATTERN first appears in the output")
    parser.add_argument("cmd", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    cmd = args.cmd[1:] if args.cmd[:1] == ["--"] else args.cmd
    if not cmd:
        parser.error("missing command")

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 200, 0, 0))
    proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, start_new_session=True, close_fds=True)
    os.close(slave)

    pattern = re.compile(args.until) if args.until else None
    answers = [[re.compile(p), codecs.decode(k, "unicode_escape").encode("latin-1"), False] for p, k in args.respond]
    raw, match = b"", None
    deadline = time.time() + args.timeout
    while time.time() < deadline:
        ready, _, _ = select.select([master], [], [], 0.5)
        if ready:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            if not chunk:
                break
            raw += chunk
            if args.log:
                with open(args.log, "ab") as log:
                    log.write(chunk)
            text = clean(raw)
            for answer in answers:
                if not answer[2] and answer[0].search(text):
                    answer[2] = True
                    time.sleep(0.3)  # let the menu finish drawing before typing
                    os.write(master, answer[1])
            if match is None and pattern and (found := pattern.search(text)):
                match = found.group(0)
                deadline = min(deadline, time.time() + args.grace)
        elif proc.poll() is not None:
            break

    stop(proc)
    print(clean(raw))
    print(f"\n[ptyrun] {'matched: ' + match if match else 'no match'} (exit code {proc.returncode})")
    return 0 if match else 1


if __name__ == "__main__":
    sys.exit(main())
