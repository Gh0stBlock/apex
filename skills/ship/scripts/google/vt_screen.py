#!/usr/bin/env python3
"""Minimal pure-Python VT100 terminal screen + scrollback buffer for PTY output.

Ink / Antigravity CLI TUIs repaint status spinners in place using CSI cursor
movement (A/B/C/D/G/H) and line erase (2K/J). Stripping ANSI bytes linearly
interleaves spinner frames into streamed assistant output. Interpreting the
terminal state preserves clean scrollback and lets callers inspect the live
viewport accurately.
"""
from __future__ import annotations

import codecs
import unicodedata


def _char_width(ch: str) -> int:
    if not ch:
        return 0
    o = ord(ch)
    if o < 32 or o == 127:
        return 0
    if unicodedata.combining(ch):
        return 0
    if unicodedata.east_asian_width(ch) in ("W", "F"):
        return 2
    return 1


class VTScreen:
    """Bounded VT100 screen buffer with scrollback."""

    def __init__(self, rows: int = 80, cols: int = 220, max_scrollback: int = 20000) -> None:
        self.rows = max(4, rows)
        self.cols = max(20, cols)
        self.max_scrollback = max_scrollback
        self._grid: list[list[str]] = [[" "] * self.cols for _ in range(self.rows)]
        self._scrollback: list[str] = []
        self._row = 0
        self._col = 0
        self._pending_wrap = False
        self._scroll_top = 0
        self._scroll_bottom = self.rows - 1
        self._saved_cursor = (0, 0)
        self._alt_saved: tuple[list[list[str]], int, int, bool] | None = None

        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._state = "NORMAL"
        self._csi_buf = ""
        self._last_char = ""

    def feed(self, data: bytes) -> None:
        if not data:
            return
        text = self._decoder.decode(data, final=False)
        for ch in text:
            self._process_char(ch)

    def flush(self) -> None:
        tail = self._decoder.decode(b"", final=True)
        for ch in tail:
            self._process_char(ch)

    def _trim_row(self, row: list[str]) -> str:
        return "".join(row).rstrip()

    def _push_scrollback(self, line: str) -> None:
        self._scrollback.append(line)
        if len(self._scrollback) > self.max_scrollback:
            del self._scrollback[: len(self._scrollback) - self.max_scrollback]

    def _scroll_up(self, count: int = 1) -> None:
        count = max(1, count)
        top, bottom = self._scroll_top, self._scroll_bottom
        for _ in range(count):
            popped = self._grid.pop(top)
            if top == 0 and bottom == self.rows - 1 and self._alt_saved is None:
                self._push_scrollback(self._trim_row(popped))
            self._grid.insert(bottom, [" "] * self.cols)

    def _scroll_down(self, count: int = 1) -> None:
        count = max(1, count)
        top, bottom = self._scroll_top, self._scroll_bottom
        for _ in range(count):
            self._grid.pop(bottom)
            self._grid.insert(top, [" "] * self.cols)

    def _newline(self) -> None:
        self._pending_wrap = False
        if self._row == self._scroll_bottom:
            self._scroll_up(1)
        elif self._row < self.rows - 1:
            self._row += 1

    def _put_char(self, ch: str) -> None:
        w = _char_width(ch)
        if w == 0:
            return
        if self._pending_wrap:
            self._col = 0
            self._newline()
            self._pending_wrap = False
        if w == 2 and self._col == self.cols - 1:
            self._grid[self._row][self._col] = " "
            self._col = 0
            self._newline()
        row = self._grid[self._row]
        # Clean up any half-overwritten wide character cell.
        if row[self._col] == "" and self._col > 0:
            row[self._col - 1] = " "
        if self._col + 1 < self.cols and row[self._col + 1] == "":
            row[self._col + 1] = " "
        row[self._col] = ch
        if w == 2 and self._col + 1 < self.cols:
            if self._col + 2 < self.cols and row[self._col + 2] == "":
                row[self._col + 2] = " "
            row[self._col + 1] = ""
        self._last_char = ch
        self._col += w
        if self._col >= self.cols:
            self._col = self.cols - 1
            self._pending_wrap = True

    def _process_char(self, ch: str) -> None:
        st = self._state
        if st == "NORMAL":
            if ch == "\x1b":
                self._state = "ESC"
            elif ch == "\r":
                self._col = 0
                self._pending_wrap = False
            elif ch in ("\n", "\x0b", "\x0c"):
                self._newline()
            elif ch == "\b":
                if self._pending_wrap:
                    self._pending_wrap = False
                elif self._col > 0:
                    self._col -= 1
            elif ch == "\t":
                self._pending_wrap = False
                next_tab = ((self._col // 8) + 1) * 8
                self._col = min(self.cols - 1, next_tab)
            elif ord(ch) >= 32 and ord(ch) != 127:
                self._put_char(ch)
            return

        if st == "ESC":
            if ch == "[":
                self._state = "CSI"
                self._csi_buf = ""
            elif ch == "]":
                self._state = "OSC"
            elif ch in ("P", "X", "^", "_"):
                self._state = "DCS"
            elif ch in ("(", ")", "*", "+"):
                self._state = "CHARSET"
            elif ch == "7":
                self._saved_cursor = (self._row, self._col)
                self._state = "NORMAL"
            elif ch == "8":
                self._row, self._col = self._saved_cursor
                self._pending_wrap = False
                self._state = "NORMAL"
            elif ch == "M":
                # Reverse index
                self._pending_wrap = False
                if self._row == self._scroll_top:
                    self._scroll_down(1)
                elif self._row > 0:
                    self._row -= 1
                self._state = "NORMAL"
            elif ch == "D":
                self._newline()
                self._state = "NORMAL"
            elif ch == "E":
                self._col = 0
                self._newline()
                self._state = "NORMAL"
            elif ch == "c":
                # Full reset
                self._grid = [[" "] * self.cols for _ in range(self.rows)]
                self._row = 0
                self._col = 0
                self._pending_wrap = False
                self._scroll_top = 0
                self._scroll_bottom = self.rows - 1
                self._state = "NORMAL"
            else:
                self._state = "NORMAL"
            return

        if st == "CHARSET":
            self._state = "NORMAL"
            return

        if st == "OSC":
            if ch == "\x07":
                self._state = "NORMAL"
            elif ch == "\x1b":
                self._state = "OSC_ESC"
            return

        if st == "OSC_ESC":
            if ch == "\\":
                self._state = "NORMAL"
            elif ch != "\x1b":
                self._state = "OSC"
            return

        if st == "DCS":
            if ch == "\x1b":
                self._state = "DCS_ESC"
            return

        if st == "DCS_ESC":
            if ch == "\\":
                self._state = "NORMAL"
            elif ch != "\x1b":
                self._state = "DCS"
            return

        if st == "CSI":
            o = ord(ch)
            if 0x40 <= o <= 0x7E:
                self._handle_csi(self._csi_buf, ch)
                self._state = "NORMAL"
            else:
                if len(self._csi_buf) < 64:
                    self._csi_buf += ch
            return

    def _parse_params(self, raw: str, default: int = 1) -> list[int]:
        clean = raw.lstrip("?>=!<")
        if not clean:
            return [default]
        out: list[int] = []
        for part in clean.split(";"):
            sub = part.split(":")[0]
            if sub.isdigit():
                out.append(int(sub))
            else:
                out.append(default)
        return out

    def _handle_csi(self, raw: str, cmd: str) -> None:
        # Private/DEC/Kitty sequences with prefix (?, >, <, =) or intermediate bytes (0x20..0x2F).
        if raw.startswith("?"):
            if any(0x20 <= ord(c) <= 0x2F for c in raw):
                return
            params = self._parse_params(raw, 0)
            if cmd == "h" and any(p in (47, 1047, 1049) for p in params):
                if self._alt_saved is None:
                    self._alt_saved = (self._grid, self._row, self._col, self._pending_wrap)
                    self._grid = [[" "] * self.cols for _ in range(self.rows)]
                    self._row = 0
                    self._col = 0
                    self._pending_wrap = False
            elif cmd == "l" and any(p in (47, 1047, 1049) for p in params):
                if self._alt_saved is not None:
                    self._grid, self._row, self._col, self._pending_wrap = self._alt_saved
                    self._alt_saved = None
            return

        if raw and (raw[0] in "<>=" or any(0x20 <= ord(c) <= 0x2F for c in raw)):
            return

        if cmd == "m":
            return

        if cmd == "b":
            if self._last_char:
                n = min(self.cols, max(1, self._parse_params(raw, 1)[0]))
                for _ in range(n):
                    self._put_char(self._last_char)
            return

        if cmd == "A":
            n = max(1, self._parse_params(raw, 1)[0])
            self._row = max(self._scroll_top, self._row - n)
            self._pending_wrap = False
        elif cmd == "B":
            n = max(1, self._parse_params(raw, 1)[0])
            self._row = min(self._scroll_bottom, self._row + n)
            self._pending_wrap = False
        elif cmd == "C":
            n = max(1, self._parse_params(raw, 1)[0])
            self._col = min(self.cols - 1, self._col + n)
            self._pending_wrap = False
        elif cmd == "D":
            n = max(1, self._parse_params(raw, 1)[0])
            self._col = max(0, self._col - n)
            self._pending_wrap = False
        elif cmd == "E":
            n = max(1, self._parse_params(raw, 1)[0])
            self._row = min(self._scroll_bottom, self._row + n)
            self._col = 0
            self._pending_wrap = False
        elif cmd == "F":
            n = max(1, self._parse_params(raw, 1)[0])
            self._row = max(self._scroll_top, self._row - n)
            self._col = 0
            self._pending_wrap = False
        elif cmd in ("G", "`"):
            c = max(1, self._parse_params(raw, 1)[0])
            self._col = min(self.cols - 1, c - 1)
            self._pending_wrap = False
        elif cmd == "d":
            r = max(1, self._parse_params(raw, 1)[0])
            self._row = min(self.rows - 1, r - 1)
            self._pending_wrap = False
        elif cmd in ("H", "f"):
            parts = self._parse_params(raw, 1)
            r = max(1, parts[0]) if len(parts) >= 1 else 1
            c = max(1, parts[1]) if len(parts) >= 2 else 1
            self._row = min(self.rows - 1, r - 1)
            self._col = min(self.cols - 1, c - 1)
            self._pending_wrap = False
        elif cmd == "K":
            mode = self._parse_params(raw, 0)[0]
            row = self._grid[self._row]
            if mode == 0:
                for i in range(self._col, self.cols):
                    row[i] = " "
            elif mode == 1:
                for i in range(0, min(self._col + 1, self.cols)):
                    row[i] = " "
            elif mode == 2:
                self._grid[self._row] = [" "] * self.cols
        elif cmd == "J":
            mode = self._parse_params(raw, 0)[0]
            if mode == 0:
                for i in range(self._col, self.cols):
                    self._grid[self._row][i] = " "
                for r in range(self._row + 1, self.rows):
                    self._grid[r] = [" "] * self.cols
            elif mode == 1:
                for r in range(0, self._row):
                    self._grid[r] = [" "] * self.cols
                for i in range(0, min(self._col + 1, self.cols)):
                    self._grid[self._row][i] = " "
            elif mode in (2, 3):
                if self._alt_saved is None:
                    # Preserve non-empty screen content into scrollback before clearing.
                    trimmed = [self._trim_row(r) for r in self._grid]
                    while trimmed and not trimmed[-1]:
                        trimmed.pop()
                    for line in trimmed:
                        self._push_scrollback(line)
                self._grid = [[" "] * self.cols for _ in range(self.rows)]
        elif cmd == "L":
            n = max(1, self._parse_params(raw, 1)[0])
            if self._scroll_top <= self._row <= self._scroll_bottom:
                for _ in range(min(n, self._scroll_bottom - self._row + 1)):
                    self._grid.pop(self._scroll_bottom)
                    self._grid.insert(self._row, [" "] * self.cols)
        elif cmd == "M":
            n = max(1, self._parse_params(raw, 1)[0])
            if self._scroll_top <= self._row <= self._scroll_bottom:
                for _ in range(min(n, self._scroll_bottom - self._row + 1)):
                    self._grid.pop(self._row)
                    self._grid.insert(self._scroll_bottom, [" "] * self.cols)
        elif cmd == "P":
            n = max(1, self._parse_params(raw, 1)[0])
            row = self._grid[self._row]
            del row[self._col : self._col + n]
            row.extend([" "] * (self.cols - len(row)))
        elif cmd == "@":
            n = max(1, self._parse_params(raw, 1)[0])
            row = self._grid[self._row]
            row[self._col : self._col] = [" "] * n
            del row[self.cols :]
        elif cmd == "X":
            n = max(1, self._parse_params(raw, 1)[0])
            row = self._grid[self._row]
            for i in range(self._col, min(self.cols, self._col + n)):
                row[i] = " "
        elif cmd == "S":
            self._scroll_up(max(1, self._parse_params(raw, 1)[0]))
        elif cmd == "T":
            self._scroll_down(max(1, self._parse_params(raw, 1)[0]))
        elif cmd == "r":
            parts = self._parse_params(raw, 0)
            top = max(1, parts[0]) - 1 if len(parts) >= 1 and parts[0] > 0 else 0
            bottom = (
                min(self.rows, parts[1]) - 1
                if len(parts) >= 2 and parts[1] > 0
                else self.rows - 1
            )
            if top < bottom:
                self._scroll_top = top
                self._scroll_bottom = bottom
                self._row = 0
                self._col = 0
                self._pending_wrap = False
        elif cmd == "s":
            self._saved_cursor = (self._row, self._col)
        elif cmd == "u":
            self._row, self._col = self._saved_cursor
            self._pending_wrap = False

    def screen_text(self) -> str:
        """Current visible terminal viewport."""
        lines = [self._trim_row(r) for r in self._grid]
        while lines and not lines[-1]:
            lines.pop()
        return "\n".join(lines)

    def full_text(self) -> str:
        """Scrollback plus current visible viewport."""
        lines = list(self._scrollback)
        screen_lines = [self._trim_row(r) for r in self._grid]
        while screen_lines and not screen_lines[-1]:
            screen_lines.pop()
        lines.extend(screen_lines)
        return "\n".join(lines)
