#!/usr/bin/env python3
"""Unit tests of the Google Antigravity Cloud /ship launcher, VTScreen and multi-account isolation.

No network and no cloud: the remotes are local bare repositories, the CLI is never started. The
settings (SHIP_CONFIG) and the Google accounts registry are fixtures written before the modules load.

Run: python3 -I scripts/google/verify-in-google-cloud.test.py
"""
from __future__ import annotations

import base64
import contextlib
import io
import gzip
import hashlib
import atexit
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

GOOGLE_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(GOOGLE_DIR))

# Fixture settings and Google accounts registry, in place before any module reads them.
FIXTURE_DIR = Path(tempfile.mkdtemp(prefix="vgc-fixture-"))
atexit.register(shutil.rmtree, FIXTURE_DIR, True)
MIRROR_HOME = FIXTURE_DIR / "mirror-home"
MIRROR_HOME.mkdir()
ACCOUNTS_FILE = FIXTURE_DIR / "google-accounts.json"
PROJECT = {
    "projectId": "00000000-0000-4000-8000-000000000000",
    "repo": "owner/repo",
    "url": "https://antigravity.google.com/remote?project=00000000-0000-4000-8000-000000000000",
    "verified": True,
}
ACCOUNTS_FILE.write_text(
    json.dumps(
        {
            "defaultAccount": "main",
            "accounts": {
                "main": {"label": "Main", "email": "you@example.com", "mirrorHome": None, "projects": {"my-app": PROJECT}},
                "acct-second": {
                    "label": "Second",
                    "email": "you@example.com",
                    "mirrorHome": str(MIRROR_HOME),
                    "projects": {"my-app": PROJECT},
                },
            },
        }
    ),
    encoding="utf-8",
)
CONFIG_FILE = FIXTURE_DIR / "ship.config.json"
CONFIG_FILE.write_text(
    json.dumps({"stateDir": str(FIXTURE_DIR / "state"), "google": {"accountsFile": str(ACCOUNTS_FILE)}}),
    encoding="utf-8",
)
os.environ["SHIP_CONFIG"] = str(CONFIG_FILE)
os.environ.pop("SHIP_REVIEW_PUSH_URL", None)
os.environ.pop("SHIP_IGNORE_GOOGLE_ALLOWANCE_COOLDOWN", None)
os.environ.pop("ANTIGRAVITY_APP_DATA_DIR", None)
os.environ.pop("ANTIGRAVITY_BIN", None)

from vt_screen import VTScreen  # noqa: E402


def _load_module(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, GOOGLE_DIR / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


rgc = _load_module("test_rgc", "run-in-google-cloud.py")
vgc = _load_module("test_vgc", "verify-in-google-cloud.py")


class TestVTScreen(unittest.TestCase):
    def test_ignores_kitty_and_private_csi_without_corrupting_text(self):
        scr = VTScreen(rows=24, cols=120)
        # Kitty push/pop (\x1b[>1u, \x1b[<u) and DECRQM (\x1b[?2026$p) must not jump cursor.
        raw = (
            b"\x1b[?2026$p\x1b[>4;2m\x1b[>1u"
            b"FINAL_REPORT_START\r\n"
            b"HEADER: feat(checkout): \x1b[<uopen the saved card's form (#633)\r\n"
            b"SWAP: Swap:          8.0Gi          0B       8.0Gi\r\n"
            b"FINAL_REPORT_END\r\n"
        )
        scr.feed(raw)
        scr.flush()
        extracted = rgc.extract_report(scr.full_text())
        self.assertIsNotNone(extracted)
        assert extracted is not None
        self.assertIn("HEADER: feat(checkout): open the saved card's form (#633)", extracted)
        self.assertIn("SWAP: Swap:          8.0Gi          0B       8.0Gi", extracted)

    def test_inplace_spinner_repaint_does_not_split_report(self):
        scr = VTScreen(rows=10, cols=100)
        scr.feed(b"FINAL_REPORT_START\r\nLine A\r\nLine B\r\nFINAL_REPORT_END\r\n")
        # Spinner repaints below in place
        scr.feed(b"\xe2\xa0\x8b Working...\r\x1b[2K\xe2\xa0\x99 Working...\r\x1b[2K? for shortcuts")
        scr.flush()
        extracted = rgc.extract_report(scr.full_text())
        self.assertEqual(extracted, "Line A\nLine B")
        self.assertTrue(rgc._is_tui_idle(scr.screen_text()))

    def test_scrollback_preserves_long_report(self):
        scr = VTScreen(rows=20, cols=100)
        lines = ["FINAL_REPORT_START"] + [f"L{i:03d}: ok" for i in range(1, 96)] + ["FINAL_REPORT_END"]
        scr.feed(("\r\n".join(lines) + "\r\n").encode("utf-8"))
        scr.flush()
        extracted = rgc.extract_report(scr.full_text())
        self.assertIsNotNone(extracted)
        assert extracted is not None
        self.assertIn("L001: ok", extracted)
        self.assertIn("L095: ok", extracted)


class TestExtractReport(unittest.TestCase):
    REPORT = "POINTS :\n• [B/M] a.ts:1 : x\nREJECTIONS : none\nROUND REPORT\nLEDGER grade=C important=1\nEND OF REPORT"

    def test_nothing_written_yet_is_no_report(self):
        # Cold state: only the prompt echo is on screen, its markers sit inside a sentence.
        echo = "Put your complete final response between the exact standalone marker lines `FINAL_REPORT_START` and `FINAL_REPORT_END`.\n\nTask:\nreview"
        self.assertIsNone(rgc.extract_report(echo))
        self.assertIsNone(rgc.extract_report(""))

    def test_a_report_still_being_written_is_no_report(self):
        self.assertIsNone(rgc.extract_report("FINAL_REPORT_START\nPOINTS :\n• [B/M] a.ts:1 : x"))

    def test_closing_marker_with_a_glued_mark_closes_the_report(self):
        # A "FINAL_REPORT_END*" closing line once made the launcher keep the last 8,000 characters only.
        text = f"  FINAL_REPORT_START\n  {self.REPORT}\n  FINAL_REPORT_END*\n> \n? for shortcuts"
        extracted = rgc.extract_report(text)
        assert extracted is not None
        self.assertTrue(extracted.startswith("POINTS :"))
        self.assertTrue(extracted.endswith("END OF REPORT"))

    def test_a_repainted_start_line_does_not_come_back_in_the_report(self):
        text = f"FINAL_REPORT_START\nPOINTS :\n• [B/M] a.ts:1 : x\nFINAL_REPORT_START\n{self.REPORT}\nFINAL_REPORT_END\n"
        extracted = rgc.extract_report(text)
        assert extracted is not None
        self.assertNotIn("FINAL_REPORT_START", extracted)
        self.assertEqual(extracted.count("POINTS :"), 1)

    def test_a_missing_closing_marker_ends_on_the_last_line_of_the_report(self):
        text = f"FINAL_REPORT_START\nPOINTS :\nFINAL_REPORT_START\n{self.REPORT}\n> \nesc to cancel"
        self.assertEqual(rgc.extract_report(text, final=True), self.REPORT)
        # While the task runs, rows under the start line can still show an older report's last line.
        self.assertIsNone(rgc.extract_report(text))

    def test_a_later_report_without_closing_marker_wins_over_an_earlier_one(self):
        text = f"FINAL_REPORT_START\nold\nFINAL_REPORT_END\nFINAL_REPORT_START\n{self.REPORT}\n"
        self.assertEqual(rgc.extract_report(text, final=True), self.REPORT)

    def test_a_second_report_being_written_hides_the_first(self):
        # The model can close a report, correct a typo and write it again. The launcher stops the task once it holds a report: the first must not be it.
        first = f"FINAL_REPORT_START\nfirst\nEND OF REPORT\nFINAL_REPORT_END\n"
        writing = first + "I fix a typo.\nFINAL_REPORT_START\nPOINTS :\nP1 [B/M] a.ts:1 : x"
        self.assertIsNone(rgc.extract_report(writing))
        self.assertEqual(rgc.extract_report(writing + "\nREJECTIONS : none\nFINAL_REPORT_END\n"), "POINTS :\nP1 [B/M] a.ts:1 : x\nREJECTIONS : none")
        # The task was cut before the second one ended: the first, whole, is better than a tail of the screen.
        self.assertEqual(rgc.extract_report(writing, final=True), "first\nEND OF REPORT")

    def test_a_start_line_painted_over_another_line_drops_the_draft_before_it(self):
        # A repaint can leave another line's tail glued: "FINAL_REPORT_START261 : contradiction doc/JSDoc ...".
        text = f"FINAL_REPORT_START\nPOINTS :\n• [S] draft\nFINAL_REPORT_START261 : contradiction\n{self.REPORT}\nFINAL_REPORT_END\n"
        self.assertEqual(rgc.extract_report(text), self.REPORT)

    def test_a_word_glued_to_a_marker_is_not_a_marker(self):
        text = "FINAL_REPORT_STARTdge.ts, x\nbody\nFINAL_REPORT_ENDING\n"
        self.assertIsNone(rgc.extract_report(text))


class TestKeptPointsCheck(unittest.TestCase):
    LEDGER = "LEDGER grade=C gates=pass bugproof=0/0 fixproof=0/0 important=2 bm=1 s=1 nits=0 rejected=1 preexisting=0 scope=full verdict=non-empty models=m"
    EMPTY = LEDGER.replace("important=2 bm=1 s=1", "important=0 bm=0 s=0").replace("non-empty", "empty")

    def report(self, points: str, ledger: str | None = None) -> str:
        return f"POINTS :\n{points}\nREJECTIONS :\n• c.ts:3 : refuted\nNITS_PREEXISTING : none\nROUND REPORT\n{ledger or self.LEDGER}\nEND OF REPORT"

    def test_every_numbered_point_is_in_the_report(self):
        self.assertEqual(vgc.kept_points_check(self.report("  P1 [B/M] a.ts:1 : x\n  wrapped line\n  • P2 [S] b.ts:2 : y")), "ok")

    def test_a_numbered_point_the_screen_lost_is_named(self):
        self.assertEqual(
            vgc.kept_points_check(self.report("P1 [B/M] a.ts:1 : x")),
            "mismatch important=2 missing=P2 unexpected=none: read REVIEW_LOG",
        )

    def test_a_point_painted_twice_cannot_stand_for_a_lost_one(self):
        # A repaint can rewrite the head of the first point and drop the second. Counted by line, the two copies made two and the check said ok.
        twice = "P1 [B/M] a.ts:1 : x\nP1 [B/M] src/a.ts:1 : x, repainted"
        self.assertTrue(vgc.kept_points_check(self.report(twice)).startswith("mismatch important=2 missing=P2"))
        self.assertEqual(vgc.kept_points_check(self.report(twice + "\nP2 [S] b.ts:2 : y")), "ok")

    def test_a_point_the_ledger_does_not_count_is_a_mismatch(self):
        self.assertEqual(
            vgc.kept_points_check(self.report("P1 [B/M] a.ts:1 : x\nP2 [S] b.ts:2 : y\nP3 [S] c.ts:3 : z")),
            "mismatch important=2 missing=none unexpected=P3: read REVIEW_LOG",
        )

    def test_a_ledger_line_that_does_not_add_up(self):
        ledger = self.LEDGER.replace("bm=1 s=1", "bm=1 s=0")
        self.assertEqual(
            vgc.kept_points_check(self.report("P1 [B/M] a.ts:1 : x\nP2 [S] b.ts:2 : y", ledger)),
            "mismatch LEDGER important=2 bm=1 s=0: read REVIEW_LOG",
        )

    def test_an_empty_round_says_so(self):
        tail = f"REJECTIONS : none\nNITS_PREEXISTING : none\nROUND REPORT\n{self.EMPTY}\nEND OF REPORT"
        self.assertEqual(vgc.kept_points_check(f"POINTS : none\n{tail}"), "ok")
        # The list was lost and only its header is left: that is not an empty round.
        self.assertTrue(vgc.kept_points_check(f"POINTS :\n{tail}").startswith("mismatch important=0 without"))
        self.assertTrue(vgc.kept_points_check(f"POINTS : none\nP1 [B/M] a.ts:1 : x\n{tail}").startswith("mismatch important=0"))

    def test_an_unnumbered_list_is_counted_by_line_and_says_so(self):
        legacy = "ok (unnumbered list, counted by line)"
        self.assertEqual(vgc.kept_points_check(self.report("  • [B/M] a.ts:1 : x\n  wrapped line\n  • [S] b.ts:2 : y")), legacy)
        self.assertEqual(vgc.kept_points_check(self.report("  • [B/M] a.ts:1 : x")), "mismatch important=2 seen=1: read REVIEW_LOG")
        # A repaint can cut the first copy where the screen wrapped.
        head = "• [B/M] " + "src/client/modules/settings/profile/api/quick-save/" * 3
        self.assertEqual(vgc.kept_points_check(self.report(f"{head}draft-\n{head}draft-s turned on\n• [S] b.ts:2 : y")), legacy)
        path = "• [B/M] src/client/modules/dashboard/widgets/sales-chart/trend/trend-canvas.ts"
        self.assertEqual(vgc.kept_points_check(self.report(f"{path}:113,423 : stale move\n{path}:396-403 : no drag threshold")), legacy)

    def test_no_ledger_line_or_no_report_is_not_checked(self):
        # The launcher then prints a placeholder LEDGER_LINE: the check must say so, not "ok".
        self.assertTrue(vgc.kept_points_check("tail of a report\nEND OF REPORT").startswith("n/a no LEDGER line"))
        self.assertTrue(vgc.kept_points_check(None).startswith("n/a no LEDGER line"))
        self.assertTrue(vgc.kept_points_check(self.LEDGER).startswith("n/a no POINTS list"))


class TestLedgerRowRefusal(unittest.TestCase):
    LEDGER = TestKeptPointsCheck.LEDGER
    EMPTY = TestKeptPointsCheck.EMPTY

    def refusal(self, report: str | None) -> str | None:
        return vgc.ledger_row_refusal(report, vgc.kept_points_check(report))

    def test_a_round_with_its_own_ledger_line_is_written(self):
        self.assertIsNone(self.refusal(f"POINTS :\nP1 [B/M] a.ts:1 : x\nP2 [S] b.ts:2 : y\nREJECTIONS : none\n{self.LEDGER}"))
        self.assertIsNone(self.refusal(f"POINTS : none\nREJECTIONS : none\n{self.EMPTY}"))
        # A kept point the screen lost: the numbers are still the round's own, and it is not an empty verdict.
        self.assertIsNone(self.refusal(f"POINTS :\nP1 [B/M] a.ts:1 : x\nREJECTIONS : none\n{self.LEDGER}"))

    def test_numbers_the_launcher_made_up_are_never_written(self):
        # Cold state too: nothing was captured at all.
        self.assertEqual(self.refusal(None), "no LEDGER line in the captured report")
        self.assertEqual(self.refusal("the last 8,000 characters of the screen\nEND OF REPORT"), "no LEDGER line in the captured report")

    def test_a_ledger_line_that_does_not_add_up_is_not_written(self):
        bad = self.LEDGER.replace("bm=1 s=1", "bm=0 s=0")
        self.assertEqual(self.refusal(f"POINTS :\nP1 [B/M] a.ts:1 : x\nREJECTIONS : none\n{bad}"), "the LEDGER line does not add up")

    def test_an_empty_verdict_beside_kept_points_is_not_written(self):
        self.assertEqual(
            self.refusal(f"POINTS :\nP1 [B/M] a.ts:1 : x\nREJECTIONS : none\n{self.EMPTY}"),
            "an empty verdict the captured report does not confirm",
        )
        self.assertEqual(
            self.refusal(f"ROUND REPORT\n{self.EMPTY}"), "an empty verdict the captured report does not confirm"
        )


class TestMultiAccountAndTuiStatus(unittest.TestCase):
    def test_detects_the_account_and_fails_closed_on_unknown(self):
        shell = "/home/user/Library/Application Support/Shell"
        second_env = {"ANTIGRAVITY_APP_DATA_DIR": f"{shell}/google-accounts/acct-second/home/.gemini/antigravity-cli"}
        acc_id, acc = rgc.load_account(None, env=second_env)
        self.assertEqual(acc_id, "acct-second")
        self.assertEqual(acc["label"], "Second")

        main_env = {"ANTIGRAVITY_APP_DATA_DIR": f"{shell}/antigravity-profile/.gemini/antigravity-cli"}
        acc_id2, acc2 = rgc.load_account(None, env=main_env)
        self.assertEqual(acc_id2, "main")  # the shell's main profile is the registry's defaultAccount
        self.assertEqual(acc2["label"], "Main")
        self.assertEqual(rgc.load_account(None, env={})[0], "main")
        self.assertEqual(rgc.load_account("Second", env={})[0], "acct-second")  # by label

        unknown_env = {"ANTIGRAVITY_APP_DATA_DIR": f"{shell}/google-accounts/acct-unknown999/home/.gemini/antigravity-cli"}
        with self.assertRaises(SystemExit) as ctx:
            rgc.load_account(None, env=unknown_env)
        self.assertIn("Refusing to fall back", str(ctx.exception))

    def test_no_default_account_takes_the_only_one_or_refuses_to_guess(self):
        with tempfile.TemporaryDirectory(prefix="rgc-registry-") as td:
            registry = Path(td) / "accounts.json"
            one = {"accounts": {"solo": {"label": "Solo", "email": "you@example.com", "projects": {"my-app": PROJECT}}}}
            registry.write_text(json.dumps(one), encoding="utf-8")
            acc_id, acc = rgc.load_account(None, registry, env={})
            self.assertEqual(acc_id, "solo")
            self.assertEqual(rgc.load_project(acc_id, acc)[0], "my-app")  # the only project
            two = {"accounts": {**one["accounts"], "other": {"label": "Other", "email": "you@example.com", "projects": {}}}}
            registry.write_text(json.dumps(two), encoding="utf-8")
            with self.assertRaises(SystemExit) as ctx:
                rgc.load_account(None, registry, env={})
            self.assertIn("Refusing to guess", str(ctx.exception))
            with self.assertRaises(SystemExit) as ctx:
                rgc.load_account(None, Path(td) / "missing.json", env={})
            self.assertIn("google-accounts.example.json", str(ctx.exception))
            with self.assertRaises(SystemExit):
                rgc.load_project("other", two["accounts"]["other"])  # no project at all

    def test_cli_binary_comes_from_env_then_settings_then_path(self):
        with tempfile.TemporaryDirectory(prefix="rgc-bin-") as td:
            for version in ("1.2.0", "1.10.0-alpha.2", "1.10.0-rc.1", "1.10.0", "1.5.25", "1.5.9"):
                path = Path(td) / version / "antigravity"
                path.parent.mkdir()
                path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                path.chmod(0o755)
            explicit = str(Path(td) / "1.2.0" / "antigravity")
            self.assertEqual(rgc.find_antigravity_bin({"ANTIGRAVITY_BIN": explicit}), explicit)
            with self.assertRaises(SystemExit):
                rgc.find_antigravity_bin({"ANTIGRAVITY_BIN": str(Path(td) / "nope")})
            other_config = Path(td) / "ship.config.json"
            other_config.write_text(
                json.dumps({"stateDir": str(FIXTURE_DIR / "state"), "google": {"cliPath": f"{td}/*/antigravity"}}),
                encoding="utf-8",
            )
            os.environ["SHIP_CONFIG"] = str(other_config)
            try:
                found = rgc.find_antigravity_bin({})
                self.assertEqual(found, str(Path(td) / "1.10.0" / "antigravity"))  # newest stable semver wins
                (Path(td) / "1.10.0" / "antigravity").unlink()
                found_rc = rgc.find_antigravity_bin({})
                self.assertEqual(found_rc, str(Path(td) / "1.10.0-rc.1" / "antigravity"))  # rc.1 > alpha.2
                (Path(td) / "1.10.0-rc.1" / "antigravity").unlink()
                (Path(td) / "1.10.0-alpha.2" / "antigravity").unlink()
                found_patch = rgc.find_antigravity_bin({})
                self.assertEqual(found_patch, str(Path(td) / "1.5.25" / "antigravity"))  # 1.5.25 > 1.5.9
            finally:
                os.environ["SHIP_CONFIG"] = str(CONFIG_FILE)

    def test_lost_connection_banner_is_detected_and_fails_closed(self):
        banner = (
            "Antigravity CLI 1.5.0\n"
            "⚠ Lost connection to agent updates\n"
            "  ⎿  Stopped receiving updates for this conversation after repeated errors.\n"
            "> \n? for shortcuts\n"
        )
        self.assertTrue(rgc.has_lost_connection(banner))
        # Variation selector U+FE0F after warning sign is also detected.
        self.assertTrue(rgc.has_lost_connection(banner.replace("⚠", "⚠️")))
        status, rep = rgc.resolve_task_outcome(banner, live_report=None, onboarding_required=False, lost_connection=True)
        self.assertEqual(status, "LOST_CONNECTION")
        self.assertIsNone(rep)
        # Echoed prompt/diff phrases without the 2-line CLI banner must NOT abort valid runs.
        self.assertFalse(rgc.has_lost_connection("diff: test 'Lost connection to agent updates'\n"))
        self.assertFalse(rgc.has_lost_connection("Stopped receiving updates for this conversation\n"))
        self.assertFalse(rgc.has_lost_connection(""))
        # VT in-place footer redraw erasing an active spinner after an earlier closed report must STILL fail closed.
        scr = VTScreen(rows=24, cols=120)
        scr.feed(
            b"FINAL_REPORT_START\r\nLEDGER bm=0 verdict=empty\r\nFINAL_REPORT_END\r\n"
            b"\x1b[20;1H\xe2\xa0\x8b Thinking... (esc to cancel)"
        )
        scr.feed(
            b"\x1b[20;1H\x1b[2K\xe2\x9a\xa0 Lost connection to agent updates\r\n"
            b"  \xe2\x8e\xbf  Stopped receiving updates for this conversation after repeated errors.\r\n"
            b"> \r\n? for shortcuts\r\n"
        )
        scr.flush()
        redrawn = scr.full_text()
        self.assertFalse(rgc._is_tui_active(redrawn))
        status2, rep2 = rgc.resolve_task_outcome(redrawn, live_report="stale", onboarding_required=False, lost_connection=False)
        self.assertEqual(status2, "LOST_CONNECTION")
        self.assertIsNone(rep2)
        # Shard LOST_CONNECTION forces gates=fail in reconcile AND escalates overall status to LOST_CONNECTION.
        review_ok = "POINTS : none\nROUND REPORT\nLEDGER grade=C gates=pass bugproof=0/0 fixproof=0/0 important=0 bm=0 s=0 nits=0 rejected=0 preexisting=0 scope=full verdict=empty models=gemini-4-neon-xhigh\nEND OF REPORT"
        dropped_shard = {
            "shard": "1/2",
            "exit": 0,
            "files_passed": 10,
            "files_total": 10,
            "tests_passed": 50,
            "tests_total": 50,
            "regressions": [],
            "preexisting": [],
            "parsed": True,
            "status": "LOST_CONNECTION",
        }
        _, ledger_line = vgc.reconcile_ledger_and_report(
            review_ok, [dropped_shard], grade_letter="C", scope="full", models_label="gemini-4-neon-xhigh"
        )
        self.assertIn("gates=fail", ledger_line)
        self.assertIn("verdict=non-empty", ledger_line)
        self.assertEqual(vgc.aggregate_run_status("COMPLETED", [dropped_shard]), "LOST_CONNECTION")
        self.assertEqual(vgc.aggregate_run_status("LOST_CONNECTION", []), "LOST_CONNECTION")
        self.assertEqual(vgc.aggregate_run_status("COMPLETED", [{"status": "COMPLETED"}]), "COMPLETED")

    def test_tui_active_during_subagents_and_background_tasks(self):
        self.assertTrue(rgc._is_tui_active("Managing subagents...\n? for shortcuts"))
        self.assertFalse(rgc._is_tui_idle("Managing subagents...\n? for shortcuts"))
        self.assertTrue(rgc._is_tui_active("? for shortcuts   remote · 1 task(s) · /tasks"))
        self.assertFalse(rgc._is_tui_idle("? for shortcuts   remote · 1 task(s) · /tasks"))
        self.assertTrue(rgc._is_tui_idle("? for shortcuts   remote · my-app · Gemini 4 Neon · high"))

    def test_stale_scrollback_spinner_and_repainted_end_markers_do_not_hang(self):
        # Cold state: empty viewport is neither active nor idle and has no send error.
        self.assertFalse(rgc._is_tui_active(""))
        self.assertFalse(rgc._is_tui_idle(""))
        self.assertFalse(rgc._bottom_line_is_shortcuts(""))
        self.assertFalse(rgc.has_send_error(""))
        self.assertIsNone(rgc.extract_send_error(""))

        # 1. Stale spinner above the `>` prompt must NOT keep _is_tui_active stuck True.
        stale_above_prompt = "\n".join(
            [
                "  FINAL_REPORT_START",
                "  POINTS : none",
                "⣷  Generating...        stale repaint ghost",
                *[f"  detail line {i}" for i in range(12)],
                "  END OF REPORT",
                "  FINAL_REPORT_END",
                "─" * 40,
                ">",
                "─" * 40,
                "? for shortcuts    remote · my-app · Gemini 4 Neon · xhigh",
            ]
        )
        self.assertFalse(rgc._is_tui_active(stale_above_prompt))
        self.assertTrue(rgc._is_tui_idle(stale_above_prompt))
        self.assertTrue(rgc._bottom_line_is_shortcuts(stale_above_prompt))

        # 2. Stale `esc to cancel` row painted immediately above `? for shortcuts` is still idle.
        stale_esc = (
            "  FINAL_REPORT_START\n  POINTS : none\n  END OF REPORT\n"
            "  FINAL_REPORT_END" + ("─" * 40) + "\n"
            "⣻  Loading...\n>\n" + ("─" * 40) + "\nesc to cancel\n? for shortcuts\n"
        )
        self.assertFalse(rgc._is_tui_active(stale_esc))
        self.assertTrue(rgc._is_tui_idle(stale_esc))
        extracted_div = rgc.extract_report(stale_esc)
        self.assertIsNotNone(extracted_div)
        assert extracted_div is not None
        self.assertIn("POINTS : none", extracted_div)
        self.assertTrue(extracted_div.endswith("END OF REPORT"))

        # 3. Overpainted step-status tail (`ctrl+t`) and 2-row spinner-split markers both extract cleanly.
        ctrl_t_end = (
            "  FINAL_REPORT_START\n  POINTS : none\n  END OF REPORT\n"
            "  FINAL_REPORT_ENDapping up   ctrl+t\n ✓ ▸ 6/6 steps done   ctrl+t\n"
            + ("─" * 40) + "\n>\n" + ("─" * 40) + "\n? for shortcuts\n"
        )
        self.assertEqual(rgc.extract_report(ctrl_t_end), "POINTS : none\n  END OF REPORT")
        self.assertTrue(rgc._is_tui_idle(ctrl_t_end))

        spinner_split_1 = (
            "  FINAL_REPORT_START\n  POINTS : none\n  END OF REPO\n               T\n"
            "  FINAL_RE\n⡿  Working..PORT_END\n" + ("─" * 40) + "\nesc to cancel\n? for shortcuts\n"
        )
        self.assertIsNotNone(rgc.extract_report(spinner_split_1))
        self.assertTrue(rgc._is_tui_idle(spinner_split_1))

        spinner_split_2 = (
            "  FINAL_REPORT_START\n  POINTS : none\n  END OF REP\n⢿  Generating...  ORT\n"
            "  FINAL_\n⣻  GenerL_REPORT_END\n" + ("─" * 40) + "\n>\n" + ("─" * 40) + "\n? for shortcuts\n"
        )
        self.assertIsNotNone(rgc.extract_report(spinner_split_2))
        self.assertTrue(rgc._is_tui_idle(spinner_split_2))

        # Split `END OF REPORT` fallback on final=True when the closing marker never rendered.
        spinner_split_fin_only = (
            "  FINAL_REPORT_START\n  POINTS : none\n  END OF REP\n⢿  Generating...  ORT\n"
        )
        self.assertIsNone(rgc.extract_report(spinner_split_fin_only, final=False))
        extracted_fin = rgc.extract_report(spinner_split_fin_only, final=True)
        self.assertIsNotNone(extracted_fin)
        assert extracted_fin is not None
        self.assertIn("POINTS : none", extracted_fin)

        # Ordinary word continuations remain rejected (single-line and split).
        self.assertIsNone(rgc.extract_report("FINAL_REPORT_START\nbody\nFINAL_REPORT_ENDING\n"))
        self.assertIsNone(rgc.extract_report("FINAL_REPORT_START\nbody\n  FINAL_RE\n⡿  Working..PORT_ENDING\n"))

        # 4. Live background shell task or live subagent tray below `>` MUST stay active (not idle!).
        live_task = (
            "─" * 40 + "\n>\n" + "─" * 40 + "\n"
            "  ● [13:40:18] pnpm exec vitest run --shard=1/4 running\n"
            + "─" * 40 + "\n? for shortcuts   remote · my-app · 1 task(s) · /tasks\n"
        )
        self.assertTrue(rgc._is_tui_active(live_task))
        self.assertFalse(rgc._is_tui_idle(live_task))
        self.assertFalse(rgc._bottom_line_is_shortcuts(live_task))

        live_subagents = (
            "─" * 40 + "\n>\n"
            "  ● Agent(subagent-00000001)  Processing... · 11s\n"
            "  ● Agent(subagent-00000002)  Processing... · 11s\n"
            "? for shortcuts   remote · my-app · Gemini 4 Neon · high · 2 subagent(s)\n"
        )
        self.assertTrue(rgc._is_tui_active(live_subagents))
        self.assertFalse(rgc._is_tui_idle(live_subagents))
        self.assertTrue(rgc._bottom_line_is_shortcuts(live_subagents))

    def test_send_message_error_and_conversation_not_found_fail_closed(self):
        quota_banner = (
            "Antigravity CLI 1.5.15\n"
            "⚠ Send Message Error\n"
            "  ⎿  Failed to send message: resource_exhausted: Reached the limit of 15 running environments; wait for one to stop or delete a conversation.\n"
            ">\n? for shortcuts\n"
        )
        net_banner = (
            "Antigravity CLI 1.5.15\n"
            "⚠️ Send Message Error\n"
            '  ⎿  Failed to send message: setting up the cloud environment: Post "https://aicode.googleapis.com/v1alpha/remote:ensureEnvironment": read: operation timed out\n'
            ">\n? for shortcuts\n"
        )
        not_found_banner = (
            "Antigravity CLI 1.5.15\n"
            "⚠ Conversation Not Found\n"
            "  ⎿  Remote agent conversation 00000000-0000-4000-8000-000000000001 not found\n"
            ">\n? for shortcuts\n"
        )
        for banner in (quota_banner, net_banner, not_found_banner):
            self.assertTrue(rgc.has_send_error(banner))
            self.assertIsNotNone(rgc.extract_send_error(banner))
            # Even if live_report was populated with tail text, resolve_task_outcome fails closed as SEND_ERROR.
            status, rep = rgc.resolve_task_outcome(banner, live_report=banner, onboarding_required=False, lost_connection=False)
            self.assertEqual(status, "SEND_ERROR")
            self.assertIsNone(rep)

        # Echoed diff or prose mentioning the phrase without the 2-line CLI banner must NOT fail closed.
        self.assertFalse(rgc.has_send_error("diff: handle 'Send Message Error' and 'Failed to send message:' in parser\n"))
        self.assertFalse(rgc.has_send_error("Failed to send message: resource_exhausted\n"))

        # Shard SEND_ERROR escalates overall status to SEND_ERROR (never COMPLETED) and fails reconciled gates.
        review_ok = (
            "POINTS : none\nROUND REPORT\n"
            "LEDGER grade=C gates=pass bugproof=0/0 fixproof=0/0 important=0 bm=0 s=0 nits=0 rejected=0 preexisting=0 scope=full verdict=empty models=gemini-4-neon-xhigh\n"
            "END OF REPORT"
        )
        failed_shard = {
            "shard": "3/4",
            "exit": 1,
            "files_passed": 0,
            "files_total": 0,
            "tests_passed": 0,
            "tests_total": 0,
            "regressions": ["(shard result missing or incomplete)"],
            "preexisting": [],
            "parsed": False,
            "status": "SEND_ERROR",
        }
        self.assertEqual(vgc.aggregate_run_status("COMPLETED", [failed_shard]), "SEND_ERROR")
        self.assertEqual(vgc.aggregate_run_status("SEND_ERROR", []), "SEND_ERROR")
        self.assertEqual(vgc.aggregate_run_status("LOST_CONNECTION", [failed_shard]), "LOST_CONNECTION")
        _, ledger_line = vgc.reconcile_ledger_and_report(
            review_ok, [failed_shard], grade_letter="C", scope="full", models_label="gemini-4-neon-xhigh"
        )
        self.assertIn("gates=fail", ledger_line)
        self.assertIn("verdict=non-empty", ledger_line)

    def test_build_child_env_bypasses_keychain_only_for_isolated_mirror_home(self):
        real_home = rgc.real_user_home()
        with tempfile.TemporaryDirectory(prefix="rgc-mirror-") as mirror:
            isolated_env, target_home = rgc.build_child_env(
                "acct-isolated",
                {"mirrorHome": mirror},
                base_env={"PATH": "/usr/bin", "ANTIGRAVITY_CONVERSATION_ID": "drop-me"},
            )
            self.assertEqual(target_home, mirror)
            self.assertEqual(isolated_env["HOME"], mirror)
            self.assertEqual(isolated_env["WSL_INTEROP"], "disabled")
            self.assertNotIn("ANTIGRAVITY_CONVERSATION_ID", isolated_env)

            # An account on the real HOME clears any inherited WSL_INTEROP so it keeps using the login keychain.
            native_env, native_home = rgc.build_child_env(
                "main",
                {"mirrorHome": None},
                base_env={"PATH": "/usr/bin", "WSL_INTEROP": "disabled", "ANTIGRAVITY_AGENT": "1"},
            )
            self.assertEqual(native_home, real_home)
            self.assertNotIn("WSL_INTEROP", native_env)
            self.assertNotIn("ANTIGRAVITY_AGENT", native_env)

            # A mirrorHome resolving to real_user_home is treated as native, not isolated.
            same_env, _ = rgc.build_child_env(
                "main",
                {"mirrorHome": f"{real_home}/"},
                base_env={"PATH": "/usr/bin", "WSL_INTEROP": "disabled"},
            )
            self.assertNotIn("WSL_INTEROP", same_env)

    def test_sigterm_terminates_active_session_children_without_orphans(self):
        import signal
        import time

        for mode in ("rgc", "vgc"):
            if mode == "rgc":
                setup = (
                    f"spec = importlib.util.spec_from_file_location('rgc', {str(GOOGLE_DIR / 'run-in-google-cloud.py')!r})\n"
                    "mod = importlib.util.module_from_spec(spec); sys.modules['rgc'] = mod; spec.loader.exec_module(mod)\n"
                    "mod.install_signal_cleanup()\n"
                )
            else:
                setup = (
                    f"spec = importlib.util.spec_from_file_location('vgc', {str(GOOGLE_DIR / 'verify-in-google-cloud.py')!r})\n"
                    "vgc_mod = importlib.util.module_from_spec(spec); sys.modules['vgc'] = vgc_mod; spec.loader.exec_module(vgc_mod)\n"
                    "mod = vgc_mod._load_rgc()\n"
                    "vgc_mod._active_rgc = mod\n"
                    "vgc_mod._install_signal_cleanup()\n"
                )
            script = (
                "import importlib.util, os, subprocess, sys, time\n"
                + setup
                + "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], start_new_session=True)\n"
                + "with mod._active_procs_lock: mod._active_procs[child.pid] = child\n"
                + "print(child.pid, flush=True)\n"
                + "time.sleep(60)\n"
            )
            launcher = subprocess.Popen(
                [sys.executable, "-c", script],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            grandchild_pid: int | None = None
            try:
                assert launcher.stdout is not None and launcher.stderr is not None
                line = launcher.stdout.readline().strip()
                err = "" if line.isdigit() else launcher.stderr.read()
                self.assertTrue(line.isdigit(), f"[{mode}] unexpected output: {line!r} stderr={err!r}")
                grandchild_pid = int(line)
                launcher.terminate()
                launcher.wait(timeout=5)
                deadline = time.monotonic() + 3.0
                alive = True
                while time.monotonic() < deadline:
                    try:
                        os.kill(grandchild_pid, 0)
                    except ProcessLookupError:
                        alive = False
                        break
                    time.sleep(0.05)
                self.assertFalse(alive, f"[{mode}] grandchild pid {grandchild_pid} survived launcher SIGTERM")
            finally:
                if launcher.poll() is None:
                    launcher.kill()
                    launcher.wait(timeout=3)
                if launcher.stdout:
                    launcher.stdout.close()
                if launcher.stderr:
                    launcher.stderr.close()
                if grandchild_pid is not None:
                    try:
                        os.killpg(grandchild_pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass


class TestVerifyInGoogleCloud(unittest.TestCase):
    def test_rejects_claude_models(self):
        self.assertEqual(vgc.DEFAULT_SHARD_MODEL, "gemini-4-hydrogen-low")
        for bad in ("claude-opus-5-5-high", "opus", "opus-only", "fable-5-2", "claude-sonnet-5-5-high"):
            self.assertTrue(vgc.is_claude_model(bad), bad)
        for good in ("gemini-4-neon-xhigh", "gemini-4-neon-high", "gemini-4-carbon-high", "gemini-4-hydrogen-low"):
            self.assertFalse(vgc.is_claude_model(good), good)

    def test_extract_listed_tests(self):
        txt = """
1. Feature summary
## Round 2
**Bug tests**: src/client/foo/bar.test.ts, src/client/foo/bar2.test.tsx
src/client/foo/bar.test.ts
## Fix tests
- `src/client/baz/qux.test.tsx` (R1 P1 proven note, extra text)
- (none)
- none
## Rejection registry
- src/client/ignored.test.ts
"""
        bugs, fixes = vgc.extract_listed_tests(txt)
        self.assertEqual(bugs, ["src/client/foo/bar.test.ts", "src/client/foo/bar2.test.tsx"])
        self.assertEqual(fixes, ["src/client/baz/qux.test.tsx"])

    def test_default_test_shards_is_zero_and_preflight_blocks_unproven_proof(self):
        self.assertEqual(vgc.DEFAULT_TEST_SHARDS, 0)
        with tempfile.TemporaryDirectory(prefix="vgc-proof-gate-") as td:
            root = Path(td)
            origin, repo, _base, round_one, _head = self._repo_with_unpushed_fix(root)
            (repo / "package.json").write_text("{}\n", encoding="utf-8")
            self._run("git", "-C", str(repo), "add", "package.json")
            self._run("git", "-C", str(repo), "commit", "-m", "chore: add package.json")
            round_file = root / "round-2.md"
            round_file.write_text("1. fix x\n# Fix tests\n- a.test.ts\n", encoding="utf-8")
            bin_dir = root / "bin"
            bin_dir.mkdir()
            fake_pnpm = bin_dir / "pnpm"
            fake_pnpm.write_text("#!/bin/sh\necho ' Tests  1 passed (1)'\nexit 0\n", encoding="utf-8")
            fake_pnpm.chmod(0o755)

            env = dict(os.environ)
            env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
            env["PRE_SHIP_LOG"] = "/dev/null"
            # Unproven fix test (fake vitest stays green after reverse-apply) must fail pre-flight before dry-run/cloud.
            res = subprocess.run(
                [
                    sys.executable,
                    str(GOOGLE_DIR / "verify-in-google-cloud.py"),
                    "--account",
                    "main",
                    "--dry-run",
                    "--fixed-since",
                    round_one,
                    str(repo),
                    str(round_file),
                ],
                capture_output=True,
                text=True,
                env=env,
                timeout=60,
            )
            self.assertEqual(res.returncode, 1, res.stdout + res.stderr)
            self.assertIn("ship-proof (Fix tests) failed locally", res.stderr)

            # With --skip-preflight, dry-run confirms default TEST_SHARDS=0 and vitest related in prompt.
            res_dry = subprocess.run(
                [
                    sys.executable,
                    str(GOOGLE_DIR / "verify-in-google-cloud.py"),
                    "--account",
                    "main",
                    "--dry-run",
                    "--skip-preflight",
                    str(repo),
                    str(round_file),
                ],
                capture_output=True,
                text=True,
                env=env,
                timeout=60,
            )
            self.assertEqual(res_dry.returncode, 0, res_dry.stdout + res_dry.stderr)
            self.assertIn("TEST_SHARDS=0", res_dry.stdout)
            self.assertIn("vitest related --run", res_dry.stdout)

            # Explicit --test-shards 4 still works when requested, and smoke with 0 shards runs inline related tests.
            res_smoke = subprocess.run(
                [
                    sys.executable,
                    str(GOOGLE_DIR / "verify-in-google-cloud.py"),
                    "--account",
                    "main",
                    "--dry-run",
                    "--prompt",
                    "smoke",
                    str(repo),
                ],
                capture_output=True,
                text=True,
                env=env,
                timeout=60,
            )
            self.assertEqual(res_smoke.returncode, 0, res_smoke.stdout + res_smoke.stderr)
            self.assertIn("TEST_SHARDS=0", res_smoke.stdout)
            self.assertIn("vitest related --run", res_smoke.stdout)

    def test_reconcile_forces_fail_on_shard_regression(self):
        review = (
            "POINTS : none\n"
            "ROUND REPORT\n"
            "LEDGER grade=B gates=pass bugproof=0/0 fixproof=0/0 important=0 bm=0 s=0 nits=0 rejected=0 preexisting=0 scope=full verdict=empty models=gemini-4-neon-xhigh\n"
            "END OF REPORT"
        )
        s1 = vgc.parse_shard_result(
            "SHARD_RESULT shard=1/2 exit=0 files=375/375 tests=3700/3700 regressions=none preexisting=none", 1, 2
        )
        s2 = vgc.parse_shard_result(
            "SHARD_RESULT shard=2/2 exit=1 files=374/375 tests=3699/3700 regressions=src/foo.test.ts preexisting=none", 2, 2
        )
        merged, ledger = vgc.reconcile_ledger_and_report(
            review, [s1, s2], grade_letter="B", scope="full", models_label="gemini-4-neon-xhigh"
        )
        self.assertIn("gates=fail", ledger)
        self.assertIn("verdict=non-empty", ledger)
        self.assertIn("749/750 files passed", merged)
        self.assertIn("src/foo.test.ts", merged)

    def test_reconcile_handles_tui_indented_ledger_line(self):
        review = (
            "ROUND REPORT\n"
            "  LEDGER grade=A gates=pass smoke=checks-only verdict=empty models=gemini-4-neon-high\n"
            "  END OF REPORT"
        )
        merged, ledger = vgc.reconcile_ledger_and_report(
            review, [], grade_letter="A", scope="full", models_label="gemini-4-neon-high"
        )
        self.assertEqual(
            ledger,
            "LEDGER grade=A gates=pass smoke=checks-only verdict=empty models=gemini-4-neon-high",
        )
        self.assertIn("verdict=empty", merged)

    def test_reconcile_keeps_empty_when_all_shards_pass(self):
        review = (
            "POINTS : none\n"
            "ROUND REPORT\n"
            "LEDGER grade=A gates=pass bugproof=0/0 fixproof=0/0 important=0 bm=0 s=0 nits=1 rejected=0 preexisting=0 scope=full verdict=empty models=gemini-4-neon-xhigh\n"
            "END OF REPORT"
        )
        s1 = vgc.parse_shard_result(
            "SHARD_RESULT shard=1/2 exit=0 files=375/375 tests=3700/3700 regressions=none preexisting=none", 1, 2
        )
        s2 = vgc.parse_shard_result(
            "SHARD_RESULT shard=2/2 exit=0 files=375/375 tests=3745/3745 regressions=none preexisting=none", 2, 2
        )
        merged, ledger = vgc.reconcile_ledger_and_report(
            review, [s1, s2], grade_letter="A", scope="full", models_label="gemini-4-neon-xhigh"
        )
        self.assertIn("gates=pass", ledger)
        self.assertIn("verdict=empty", ledger)
        self.assertIn("750/750 files passed, 7445/7445 tests passed, status=PASS", merged)

    def test_zero_push_transport_round_trips_patch_and_sha256(self):
        with tempfile.TemporaryDirectory(prefix="vgc-test-") as td:
            root = Path(td)
            origin = root / "origin.git"
            repo = root / "work"
            subprocess.run(["git", "init", "--bare", str(origin)], check=True, stdout=subprocess.DEVNULL)
            subprocess.run(["git", "clone", str(origin), str(repo)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(["git", "-C", str(repo), "config", "user.email", "you@example.com"], check=True)
            subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
            subprocess.run(["git", "-C", str(repo), "checkout", "-b", "dev"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            (repo / "a.ts").write_text("export const x = 1;\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "a.ts"], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-m", "chore: init"], check=True, stdout=subprocess.DEVNULL)
            subprocess.run(["git", "-C", str(repo), "push", "-u", "origin", "dev"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            base_full = vgc.git(repo, "rev-parse", "HEAD")

            # Local feature commit (NOT pushed to origin)
            subprocess.run(["git", "-C", str(repo), "checkout", "-b", "fix/local-only"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            (repo / "a.ts").write_text("export const x = 2;\n", encoding="utf-8")
            (repo / "a.test.ts").write_text("expect(2).toBe(2);\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "a.ts", "a.test.ts"], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-m", "fix: update x"], check=True, stdout=subprocess.DEVNULL)
            head_full = vgc.git(repo, "rev-parse", "HEAD")

            plan = vgc.build_transport_plan(
                repo=repo,
                branch="fix/local-only",
                head_full=head_full,
                base_full=base_full,
                base_ref="origin/dev",
                fixed_since=base_full,
                need_ship_proof=True,
            )
            self.assertEqual(plan["mode"], "zero-push-patch")
            self.assertTrue(plan["has_fixes_diff"])
            self.assertIn("GZIPPED_BASE64_APPLY_DIFF_START", plan["review_payload_blocks"])
            self.assertIn("GZIPPED_BASE64_FIX_DIFF_START", plan["review_payload_blocks"])
            self.assertIn("GZIPPED_BASE64_SHIP_PROOF_START", plan["review_payload_blocks"])

            # Verify apply.diff decodes and matches SHA-256 and applies cleanly on base
            import re
            m_b64 = re.search(r"GZIPPED_BASE64_APPLY_DIFF_START\n(.*?)\nGZIPPED_BASE64_APPLY_DIFF_END", plan["review_payload_blocks"], re.S)
            m_sha = re.search(r"sha256sum /tmp/ship-review/apply\.diff` equals `([0-9a-f]{64})`", plan["review_setup_commands"])
            assert m_b64 and m_sha
            raw_diff = gzip.decompress(base64.b64decode(m_b64.group(1)))
            self.assertEqual(hashlib.sha256(raw_diff).hexdigest(), m_sha.group(1))

            # Apply in fresh clone at base
            clone2 = root / "cloud-vm"
            subprocess.run(["git", "clone", str(origin), str(clone2)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(["git", "-C", str(clone2), "checkout", "--detach", base_full], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            patch_path = root / "apply.diff"
            patch_path.write_bytes(raw_diff)
            subprocess.run(["git", "-C", str(clone2), "apply", "--index", str(patch_path)], check=True)
            self.assertEqual((clone2 / "a.ts").read_text("utf-8"), "export const x = 2;\n")
            self.assertEqual((clone2 / "a.test.ts").read_text("utf-8"), "expect(2).toBe(2);\n")

            # Push branch -> switches automatically to published mode (zero diff transfer)
            subprocess.run(["git", "-C", str(repo), "push", "-u", "origin", "fix/local-only"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            plan_pub = vgc.build_transport_plan(
                repo=repo,
                branch="fix/local-only",
                head_full=head_full,
                base_full=base_full,
                base_ref="origin/dev",
                fixed_since=None,
                need_ship_proof=False,
            )
            self.assertEqual(plan_pub["mode"], "published")
            self.assertEqual(plan_pub["shard_payload_blocks"], "")
            self.assertIn(f"git checkout --detach {head_full}", plan_pub["review_setup_commands"])

    def test_push_url_comes_from_env_then_settings_then_the_repository_and_never_shows_a_token(self):
        self.assertEqual(vgc.review_push_url("owner/repo"), "https://github.com/owner/repo.git")
        self.assertEqual(vgc.review_push_url(""), "")
        os.environ["SHIP_REVIEW_PUSH_URL"] = "/srv/mirror.git"
        try:
            self.assertEqual(vgc.review_push_url("owner/repo"), "/srv/mirror.git")
        finally:
            os.environ.pop("SHIP_REVIEW_PUSH_URL", None)
        self.assertEqual(vgc.redact_url("https://user:tok@git.example.com/o/r.git"), "https://git.example.com/o/r.git")
        self.assertEqual(vgc.redact_url("/srv/mirror.git"), "/srv/mirror.git")
        with tempfile.TemporaryDirectory(prefix="vgc-slug-") as td:
            repo = Path(td)
            self._run("git", "init", "-q", str(repo))
            self.assertEqual(vgc.repo_slug(repo), "")
            self._run("git", "-C", str(repo), "remote", "add", "origin", "https://user:tok@git.example.com/acme/widgets.git")
            self.assertEqual(vgc.repo_slug(repo), "acme/widgets")
            self.assertEqual(vgc.repo_slug(repo, "owner/repo"), "owner/repo")

    def test_every_google_prompt_renders_without_placeholders_and_a_dry_run_pushes_nothing(self):
        with tempfile.TemporaryDirectory(prefix="vgc-render-") as td:
            root = Path(td)
            origin, repo, _base, _round_one, _head = self._repo_with_unpushed_fix(root)
            for prompt in (None, "smoke", str(vgc.PROMPTS_DIR / "transport-check.md")):
                argv = ["--account", "main", "--dry-run", "--skip-preflight", "--test-shards", "2"]
                if prompt:
                    argv += ["--prompt", prompt]
                out = io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(vgc.main(argv + [str(repo)]), 0)
                text = out.getvalue()
                self.assertNotIn("{{", text, prompt)
                self.assertIn("FINAL_REPORT_START", text, prompt)
                self.assertIn("dry run: nothing pushed", text, prompt)
                self.assertNotIn("\u2014", text, prompt)
            listed = subprocess.run(["git", "ls-remote", str(origin)], check=True, stdout=subprocess.PIPE, text=True).stdout
            self.assertNotIn("refs/ship-review/", listed)

    def _run(self, *cmd: str, cwd: Path | None = None) -> None:
        subprocess.run(cmd, cwd=cwd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def _repo_with_unpushed_fix(self, root: Path) -> tuple[Path, Path, str, str, str]:
        """origin holds `dev`; the work clone holds two commits of `fix/local-only` that origin lacks."""
        origin, repo = root / "origin.git", root / "work"
        self._run("git", "init", "--bare", str(origin))
        self._run("git", "clone", str(origin), str(repo))
        self._run("git", "-C", str(repo), "config", "user.email", "you@example.com")
        self._run("git", "-C", str(repo), "config", "user.name", "Test")
        self._run("git", "-C", str(repo), "checkout", "-b", "dev")
        (repo / "a.ts").write_text("export const x = 1;\n", encoding="utf-8")
        (repo / "it's b.ts").write_text("export const y = 1;\n", encoding="utf-8")
        self._run("git", "-C", str(repo), "add", ".")
        self._run("git", "-C", str(repo), "commit", "-m", "chore: init")
        self._run("git", "-C", str(repo), "push", "-u", "origin", "dev")
        base_full = vgc.git(repo, "rev-parse", "HEAD")
        self._run("git", "-C", str(repo), "checkout", "-b", "fix/local-only")
        (repo / "a.ts").write_text("export const x = 2;\n", encoding="utf-8")
        self._run("git", "-C", str(repo), "commit", "-am", "fix: update x")
        round_one = vgc.git(repo, "rev-parse", "HEAD")
        (repo / "it's b.ts").write_text("export const y = 2;\n", encoding="utf-8")
        (repo / "a.test.ts").write_text("expect(2).toBe(2);\n", encoding="utf-8")
        self._run("git", "-C", str(repo), "add", ".")
        self._run("git", "-C", str(repo), "commit", "-m", "fix: review point")
        return origin, repo, base_full, round_one, vgc.git(repo, "rev-parse", "HEAD")

    def test_review_ref_name_is_one_per_run_and_never_a_branch(self):
        when = datetime(2026, 11, 26, 20, 5, 9, tzinfo=timezone.utc)
        name = vgc.review_ref_name("fix/points api..unreachable", "0123456789abcdef0123", when)
        self.assertEqual(name, f"refs/ship-review/fix-points-api.unreachable/20261126200509-{os.getpid()}-0123456789ab")
        self.assertRegex(name, vgc.REVIEW_REF_NAME_RE)
        self.assertRegex(vgc.review_ref_name("", "0123456789abcdef", when), r"^refs/ship-review/detached/")
        # Nothing but a review ref is ever pushed or deleted by these helpers: no remote is even contacted.
        for ref in ("refs/heads/dev", "refs/heads/main", "refs/tags/v1", "refs/ship-review/../heads/dev", "dev"):
            with self.assertRaises(SystemExit):
                vgc.push_review_ref(Path("/nonexistent"), "/nonexistent.git", ref, "0" * 40)
            with self.assertRaises(SystemExit):
                vgc.delete_review_ref(Path("/nonexistent"), "/nonexistent.git", ref)

    def test_stale_review_refs_are_those_older_than_a_day(self):
        now = datetime(2026, 11, 26, 20, 0, 0, tzinfo=timezone.utc)
        listing = "\n".join(
            [
                f"{'a' * 40}\trefs/ship-review/fix-x/20261125195959-11-aaaaaaaaaaaa",  # a day and a second
                f"{'b' * 40}\trefs/ship-review/fix-x/20261125200001-12-bbbbbbbbbbbb",  # a second short of a day
                f"{'c' * 40}\trefs/ship-review/fix-x/20261126195900-13-cccccccccccc",  # a round under way
                f"{'d' * 40}\trefs/heads/dev",
                f"{'e' * 40}\trefs/ship-review/someone-elses-name",
            ]
        )
        self.assertEqual(vgc.stale_review_refs(listing, now), ["refs/ship-review/fix-x/20261125195959-11-aaaaaaaaaaaa"])
        self.assertEqual(vgc.stale_review_refs("", now), [])

    def test_secret_like_files_are_env_files_but_not_their_sample(self):
        files = [".env", ".env.local", "apps/web/.env.production.local", ".env.example", "docs/environment.md", "src/env.ts"]
        self.assertEqual(vgc.secret_like_files(files), [".env", ".env.local", "apps/web/.env.production.local"])

    def test_review_ref_transport_lets_the_vm_fetch_the_commit_and_make_every_diff(self):
        with tempfile.TemporaryDirectory(prefix="vgc-test-") as td:
            root = Path(td)
            origin, repo, base_full, round_one, head_full = self._repo_with_unpushed_fix(root)
            ref = vgc.review_ref_name("fix/local-only", head_full)
            self.assertTrue(vgc.push_review_ref(repo, str(origin), ref, head_full))
            try:
                listed = subprocess.run(["git", "ls-remote", str(origin)], check=True, stdout=subprocess.PIPE, text=True).stdout
                self.assertIn(f"{head_full}\t{ref}", listed)
                self.assertNotIn("refs/heads/fix/local-only", listed)  # no branch was created

                plan = vgc.build_transport_plan(
                    repo=repo,
                    branch="fix/local-only",
                    head_full=head_full,
                    base_full=base_full,
                    base_ref="origin/dev",
                    fixed_since=round_one,
                    need_ship_proof=True,
                    review_ref=ref,
                )
                self.assertEqual(plan["mode"], "review-ref")
                self.assertTrue(plan["has_fixes_diff"])
                self.assertEqual(plan["shard_payload_blocks"], "")
                # Nothing of the branch is written back by hand any more: only the proof script travels.
                self.assertNotIn("_DIFF_START", plan["review_payload_blocks"])
                self.assertIn("GZIPPED_BASE64_SHIP_PROOF_START", plan["review_payload_blocks"])

                # What the VM does: a clone of origin that never saw the branch runs the setup lines.
                vm, out = root / "cloud-vm", root / "ship-review"
                self._run("git", "clone", str(origin), str(vm))
                for line in plan["review_setup_commands"].splitlines():
                    command = line.strip()[2:]
                    if command.startswith("Decode "):
                        continue
                    self._run("bash", "-c", command.replace("/tmp/ship-review", str(out)), cwd=vm)
                self.assertEqual(vgc.git(vm, "rev-parse", "HEAD"), head_full)
                self.assertEqual((out / "branch.diff").read_bytes(), vgc.git(repo, "diff", base_full, "--binary", binary=True))
                fixes = (out / "fixes.diff").read_text("utf-8")
                self.assertIn("it's b.ts", fixes)
                self.assertIn("a.test.ts", fixes)
                self.assertNotIn("a/a.ts", fixes)  # changed before the round under review
                fix = (out / "fix.diff").read_text("utf-8")
                self.assertIn("it's b.ts", fix)
                self.assertNotIn("a.test.ts", fix)  # the fix without its tests
                self.assertEqual(vgc._pushed_review_refs, [(repo, str(origin), ref)])  # deleted at exit
            finally:
                vgc._delete_pushed_review_refs()
            self.assertEqual(vgc._pushed_review_refs, [])
            listed = subprocess.run(["git", "ls-remote", str(origin)], check=True, stdout=subprocess.PIPE, text=True).stdout
            self.assertNotIn("refs/ship-review/", listed)

    def test_review_ref_is_not_used_for_what_it_does_not_hold(self):
        with tempfile.TemporaryDirectory(prefix="vgc-test-") as td:
            root = Path(td)
            origin, repo, base_full, round_one, head_full = self._repo_with_unpushed_fix(root)
            common = dict(repo=repo, branch="fix/local-only", head_full=head_full, base_full=base_full, base_ref="origin/dev", need_ship_proof=False)
            ref = vgc.review_ref_name("fix/local-only", head_full)

            # A fixed-since commit that an amend took out of the branch is not on the VM: its diffs travel.
            self._run("git", "-C", str(repo), "checkout", "-b", "elsewhere", base_full)
            (repo / "c.ts").write_text("export const z = 1;\n", encoding="utf-8")
            self._run("git", "-C", str(repo), "add", ".")
            self._run("git", "-C", str(repo), "commit", "-m", "chore: not an ancestor")
            orphan = vgc.git(repo, "rev-parse", "HEAD")
            self._run("git", "-C", str(repo), "checkout", "fix/local-only")
            plan = vgc.build_transport_plan(**common, fixed_since=orphan, review_ref=ref)
            self.assertEqual(plan["mode"], "review-ref")
            self.assertIn("GZIPPED_BASE64_FIXES_DIFF_START", plan["review_payload_blocks"])
            self.assertNotIn("GZIPPED_BASE64_APPLY_DIFF_START", plan["review_payload_blocks"])

            # Uncommitted changes are in no commit: the ref is ignored and the whole diff travels.
            (repo / "a.ts").write_text("export const x = 3;\n", encoding="utf-8")
            plan = vgc.build_transport_plan(**common, fixed_since=None, review_ref=ref)
            self.assertEqual(plan["mode"], "zero-push-patch")
            self.assertIn("GZIPPED_BASE64_APPLY_DIFF_START", plan["review_payload_blocks"])

    def test_a_failed_push_is_reported_so_the_patch_goes_instead(self):
        with tempfile.TemporaryDirectory(prefix="vgc-test-") as td:
            root = Path(td)
            _origin, repo, _base, _round_one, head_full = self._repo_with_unpushed_fix(root)
            ref = vgc.review_ref_name("fix/local-only", head_full)
            self.assertFalse(vgc.push_review_ref(repo, str(root / "no-such-remote.git"), ref, head_full))
            self.assertEqual(vgc._pushed_review_refs, [])  # nothing to delete at exit

    def test_ledger_row_compatible_with_ship_reviewed_mjs(self):
        with tempfile.TemporaryDirectory(prefix="vgc-ledger-") as td:
            root = Path(td)
            repo = root / "work"
            subprocess.run(["git", "init", str(repo)], check=True, stdout=subprocess.DEVNULL)
            subprocess.run(["git", "-C", str(repo), "config", "user.email", "you@example.com"], check=True)
            subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
            subprocess.run(["git", "-C", str(repo), "checkout", "-b", "dev"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            (repo / "f.ts").write_text("export const a = 1;\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "f.ts"], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-m", "chore: init"], check=True, stdout=subprocess.DEVNULL)
            subprocess.run(["git", "-C", str(repo), "checkout", "-b", "fix/google-ship"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            (repo / "f.ts").write_text("export const a = 2;\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "f.ts"], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-m", "fix: update a"], check=True, stdout=subprocess.DEVNULL)
            head_short = vgc.git(repo, "rev-parse", "--short=9", "HEAD")

            orig_runs = vgc.RUNS_DIR
            try:
                vgc.RUNS_DIR = root / "runs"
                report_path, ledger_path = vgc.save_round_traceability(
                    branch="fix/google-ship",
                    round_num="1",
                    head_short=head_short,
                    base_short="000000000",
                    account_id="main",
                    account_label="Main",
                    cloud_url=PROJECT["url"],
                    session_id="agy_test_1",
                    review_log=root / "review.log",
                    report_text="ROUND REPORT\nEND OF REPORT",
                    ledger_line="LEDGER grade=A gates=pass bugproof=0/0 fixproof=0/0 important=0 bm=0 s=0 nits=0 rejected=0 preexisting=0 scope=full verdict=empty models=gemini-4-neon-xhigh+gemini-4-hydrogen-low-shards",
                )
                self.assertTrue(report_path.exists())
                res = subprocess.run(
                    [
                        "node",
                        str(vgc.SCRIPTS_DIR / "ship-reviewed.mjs"),
                        "--repo",
                        str(repo),
                        "--base",
                        "dev",
                        "--ledger",
                        str(ledger_path),
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                )
                self.assertEqual(res.returncode, 0, res.stdout)
                self.assertIn("READY: fix/google-ship", res.stdout)
            finally:
                vgc.RUNS_DIR = orig_runs

    def test_tall_streaming_report_and_tui_footer_do_not_bloat_or_hang(self):
        # Cold state: empty viewport is neither active nor idle.
        self.assertFalse(rgc._is_tui_active(""))
        self.assertFalse(rgc._is_tui_idle(""))
        self.assertGreaterEqual(rgc.PTY_ROWS, 600)

        # Simulate Ink streaming a 180-line report via cursor-up differential redraws after 120 tool lines.
        scr = VTScreen(rows=rgc.PTY_ROWS, cols=rgc.PTY_COLS)
        scr.feed(("Setting up environment...\r\n" + "\r\n".join(f"tool line {i}" for i in range(120)) + "\r\n").encode())
        body_lines = (
            ["FINAL_REPORT_START", "POINTS :"]
            + [f"P{i} [S] src/f{i}.ts:{i} : detail line {i}" for i in range(1, 5)]
            + [f"## Section {k}: detail line {k} with full context" for k in range(1, 170)]
            + ["ROUND REPORT", "LEDGER grade=C gates=pass bugproof=0/0 fixproof=0/0 important=4 bm=0 s=4 nits=0 rejected=0 preexisting=0 scope=full verdict=non-empty models=gemini-4-neon-xhigh", "END OF REPORT", "FINAL_REPORT_END"]
        )
        prev_height = 0
        for step in (40, 95, 140, len(body_lines)):
            frame = body_lines[:step] + ["─" * 40, ">", "─" * 40, "⠋ Generating (esc to cancel)" if step < len(body_lines) else "? for shortcuts"]
            if prev_height > 0:
                scr.feed(f"\r\x1b[{prev_height - 1}A\x1b[J".encode())
            scr.feed("\r\n".join(frame).encode())
            prev_height = len(frame)

        viewport = scr.screen_text()
        # Even though "Setting up environment..." remains visible near the top of the 600-row screen,
        # footer-scoped idle detection sees "? for shortcuts" cleanly.
        self.assertFalse(rgc._is_tui_active(viewport))
        self.assertTrue(rgc._is_tui_idle(viewport))
        extracted = rgc.extract_report(scr.full_text(), final=True)
        expected = "\n".join(body_lines[1:-1])
        self.assertEqual(extracted, expected)

    def test_overpainted_markers_feedback_prompt_and_ledger_sanitization(self):
        # Cold state: empty strings fail closed cleanly.
        self.assertEqual(vgc.sanitize_ledger_line("", models_label="gemini-4-neon-xhigh"), "")
        self.assertFalse(vgc.ledger_line_is_valid(""))

        # 1. Overpainted FINAL_REPORT_START (e.g. token counter or path tail) recovers cleanly.
        overpainted_start = (
            "▸ Thought for 2s\n"
            "  FINAL_REPORT_, 567 tokens\n"
            "  POINTS : none\n"
            "  REJECTIONS : none\n"
            "  ROUND REPORT\n"
            "  LEDGER grade=B gates=pass bugproof=2/2 fixproof=0/0 important=0 bm=0 s=0 nits=3 rejected=0 preexisting=0 scope=full verdict=empty models=gemini-4-neon-xhigh\n"
            "  END OF REPORT\n"
            "  FINAL_REPORT_END\n"
        )
        extracted_start = rgc.extract_report(overpainted_start)
        self.assertIsNotNone(extracted_start)
        assert extracted_start is not None
        self.assertTrue(extracted_start.startswith("POINTS : none"))
        self.assertTrue(extracted_start.endswith("END OF REPORT"))
        # Without an authentic report anchor, overpainted prefix alone is never accepted.
        self.assertIsNone(rgc.extract_report("  FINAL_REPORT_, 567 tokens\nrandom prose\n  FINAL_REPORT_END\n"))

        # 2. Split END* / Lo OF REPORT and FINAL_REPOR*· wrapping up ctrl+t / Loading... T_END*.
        split_ctrl_t = (
            "  FINAL_REPORT_START\n"
            "  POINTS :\n  P1 [S] src/a.ts:1 : x\n  REJECTIONS : none\n"
            "  ROUND REPORT\n"
            "  LEDGER grade=B gates=pass bugproof=0/0 fixproof=0/0 important=1 bm=0 s=1 nits=0 rejected=0 preexisting=0 scope=full verdict=non-empty models=gemini-4-neon-xhigh\n"
            "  END*\n"
            "⢿  Lo OF REPORT\n"
            "  FINAL_REPOR*· wrapping up   ctrl+t\n"
            "⣻  Loading... T_END*\n"
            ">\n" + ("─" * 40) + "\n? for shortcuts\n"
        )
        extracted_split = rgc.extract_report(split_ctrl_t)
        self.assertIsNotNone(extracted_split)
        assert extracted_split is not None
        self.assertIn("LEDGER grade=B", extracted_split)
        # Split END* / Lo OF REPORT also closes a final=True report when the closing marker never rendered.
        split_fin_only = (
            "  FINAL_REPORT_START\n"
            "  POINTS : none\n  REJECTIONS : none\n  ROUND REPORT\n"
            "  END*\n"
            "⢿  Lo OF REPORT\n"
        )
        self.assertIsNone(rgc.extract_report(split_fin_only, final=False))
        self.assertIsNotNone(rgc.extract_report(split_fin_only, final=True))

        # 3. Split END OF RE / Loading..PORT and footer-tip tail on FINAL_REPORT_END.
        tip_tail = (
            "  FINAL_REPORT_START\n"
            "  POINTS : none\n  REJECTIONS : none\n  ROUND REPORT\n"
            "  LEDGER grade=C gates=pass bugproof=0/0 fixproof=1/1 important=0 bm=0 s=0 nits=5 rejected=2 preexisting=0 scope=full verdict=empty models=gemini-4-neon-xhigh\n"
            "  END OF RE\n"
            "⣾  Loading..PORT\n"
            "  FINAL_REPORT_END to open an external editor for long prompts.\n"
        )
        extracted_tip = rgc.extract_report(tip_tail)
        self.assertIsNotNone(extracted_tip)
        assert extracted_tip is not None
        self.assertIn("verdict=empty", extracted_tip)
        # Ordinary prose sentence after FINAL_REPORT_END remains rejected.
        self.assertIsNone(rgc.extract_report("FINAL_REPORT_START\nPOINTS : none\nFINAL_REPORT_END is the closing token\n"))

        # 4. NPS feedback prompt replacing composer above `? for shortcuts` is idle.
        nps_viewport = "\n".join(
            [
                "⡿  Generating... stale scrollback spinner",
                "  FINAL_REPORT_START",
                "  CONFIRMED_POINTS : none",
                "  END OF REPORT",
                "  FINAL_REPORT_END",
                " How's the CLI experience so far? Help us improve:",
                " [1] Good  [2] Fine  [3] Bad  [0] Skip",
                "? for shortcuts    remote · my-app · Gemini 4 Neon · xhigh",
            ]
        )
        self.assertFalse(rgc._is_tui_active(nps_viewport))
        self.assertTrue(rgc._is_tui_idle(nps_viewport))
        # Feedback prompt with live background task on bottom bar MUST stay active.
        nps_busy = nps_viewport.replace("Gemini 4 Neon · xhigh", "1 task(s) · /tasks")
        self.assertTrue(rgc._is_tui_active(nps_busy))
        self.assertFalse(rgc._is_tui_idle(nps_busy))

        # 5. Trailing TUI path residue on `models=` is repaired cleanly to models_label.
        garbled_models_report = (
            "POINTS : none\nREJECTIONS : none\nROUND REPORT\n"
            "LEDGER grade=C gates=pass bugproof=0/0 fixproof=0/0 important=0 bm=0 s=0 nits=1 rejected=0 preexisting=0 scope=fixes verdict=empty "
            "models=gemini-4-neon-xhights/modules/checkout/providers/CartProvider.test\n"
            "END OF REPORT"
        )
        merged_clean, ledger_clean = vgc.reconcile_ledger_and_report(
            garbled_models_report, [], grade_letter="C", scope="fixes", models_label="gemini-4-neon-xhigh"
        )
        self.assertTrue(ledger_clean.endswith(" models=gemini-4-neon-xhigh"))
        self.assertIn("models=gemini-4-neon-xhigh\nEND OF REPORT", merged_clean)
        self.assertIsNone(
            vgc.ledger_row_refusal(garbled_models_report, vgc.kept_points_check(garbled_models_report), models_label="gemini-4-neon-xhigh")
        )

        # 6. Middle-field TUI corruption fails closed and is refused from ledger.tsv.
        corrupt_mid_report = (
            "POINTS :\nP1 [B/M] a.ts:1 : bug\nREJECTIONS : R1 b.ts:2 : no\nROUND REPORT\n"
            "LEDGER grade=C gates=pass bugproof=0/0 fixproof=4/4 important=1 bm=1 s=0 nits=3 rejected=2pkg-example@1.2.3pe=full verdict=non-empty models=gemini-4-neon-xhigh\n"
            "END OF REPORT"
        )
        self.assertEqual(
            vgc.ledger_row_refusal(corrupt_mid_report, vgc.kept_points_check(corrupt_mid_report), models_label="gemini-4-neon-xhigh"),
            "the LEDGER line is corrupted by terminal repaint",
        )

    def test_a_model_the_cli_would_silently_replace_is_refused_or_reported(self):
        # 2026-12-24: `gemini-4-carbon` is not a name, the CLI ran Neon High with exit code 0.
        with tempfile.TemporaryDirectory() as tmp:
            launched, cli = Path(tmp) / "launched", Path(tmp) / "antigravity"
            cli.write_text(
                "#!/bin/sh\n"
                'if [ "$1" = models ]; then printf "gemini-4-carbon-high\\tGemini Carbon (High)\\ngemini-4-neon-high\\tGemini Neon (High)\\n"; exit 0; fi\n'
                f'touch "{launched}"\n'
                'printf "Antigravity CLI 1.5.15\\r\\n${FAKE_BANNER}\\r\\n\\r\\n> task about Gemini Carbon (High)\\r\\n\\r\\nFINAL_REPORT_START\\r\\nOK\\r\\nFINAL_REPORT_END\\r\\n"\n',
                encoding="utf-8",
            )
            cli.chmod(0o755)
            account = ("test", {"email": "a@example.com", "label": "Test"})
            patches = [
                mock.patch.object(rgc, "find_antigravity_bin", lambda *a, **k: str(cli)),
                mock.patch.object(rgc, "load_account", lambda *a, **k: account),
                mock.patch.object(rgc, "load_project", lambda *a, **k: ("p", {"projectId": "1"})),
                mock.patch.object(rgc, "tasks_dir", lambda: Path(tmp) / "tasks"),
            ]
            for patch in patches:
                patch.start()
                self.addCleanup(patch.stop)
            run = lambda model, **more: rgc.run_remote_task(task_text="x", model=model, timeout=20, **more)
            for name in ("gemini-4-carbon", "gemini-4-carbon-xhigh"):
                with self.assertRaisesRegex(SystemExit, "unknown model"):
                    run(name)
            self.assertFalse(launched.exists())
            for banner, more, status in (
                ("Gemini Carbon (High)", {}, "COMPLETED"),
                ("Gemini 4 Carbon (High)", {}, "COMPLETED"),
                ("Gemini Neon (High)", {}, "WRONG_MODEL"),
                ("Gemini Carbon (Low)", {}, "WRONG_MODEL"),
                ("Gemini Carbon (Low)", {"effort": "low"}, "COMPLETED"),
                ("", {}, "WRONG_MODEL"),
            ):
                with self.subTest(banner=banner, more=more), mock.patch.dict(os.environ, {"FAKE_BANNER": banner}):
                    res = run("gemini-4-carbon-high", **more)
                    self.assertEqual((res.status, res.real_model), (status, banner or None))
            cli.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
            with self.assertRaisesRegex(SystemExit, "could not read the model list"):
                run("gemini-4-carbon-high")
        self.assertEqual(vgc.aggregate_run_status("COMPLETED", [{"status": "WRONG_MODEL"}]), "WRONG_MODEL")
        self.assertEqual(vgc.aggregate_run_status("WRONG_MODEL", []), "WRONG_MODEL")


class TestRoundRulesAndKnownIssues(unittest.TestCase):
    """Known-issues selection, round cap and report format."""

    KNOWN_HEAD = "Known issues already on the base branch. Triage only.\n\n"

    def test_known_issues_cold_case_is_none(self):
        self.assertEqual(vgc.filter_known_issues("", ["src/a.ts"]), "(none)")
        self.assertIn("none of the 0 entries", vgc.filter_known_issues("Header only.\n", []))

    def test_known_issues_keep_the_newest_entries_without_cap_or_directory_words(self):
        old = [f"- 2026-10-{(i % 28) + 1:02d} · src/client/modules/shop/catalog/x{i}.tsx · {'old ' * 40}" for i in range(400)]
        target = "src/client/modules/shop/common/widgets/cart-form/form/use-cart-form-controller.ts"
        mine_old = f"- 2026-11-03 · {target}:180-183 · cold overwrite on dev"
        mine_new = "- 2026-12-01 · use-cart-form-controller.ts:183 · the same line, cited by name"
        known = self.KNOWN_HEAD + "\n".join(old + [mine_old] + old[:50] + [mine_new]) + "\n"
        self.assertGreater(len(known), 24_000)
        out = vgc.filter_known_issues(known, [target, "src/locales/de.po", "src/client/modules/shop/catalog/Other.tsx"])
        entries = [line for line in out.splitlines() if line.startswith("- ")]
        self.assertEqual(entries, [mine_new, mine_old])  # newest first, no "shop" or "de" match
        self.assertNotIn("truncated", out)
        self.assertTrue(out.startswith("Known issues"))

    def test_round_number_comes_from_round_or_the_round_file(self):
        self.assertEqual(vgc.round_number("7", None), 7)
        self.assertEqual(vgc.round_number("6-smoke", None), 6)
        self.assertEqual(vgc.round_number(None, "/x/runs/fix-a/round-8.md"), 8)
        self.assertIsNone(vgc.round_number(None, "/x/intention.md"))
        self.assertIsNone(vgc.round_number(None, None))

    def test_dated_file_is_no_round_and_an_unknown_round_says_so(self):
        self.assertIsNone(vgc.round_number(None, "/x/2026-12-02-intention.md"))
        self.assertEqual(vgc.round_number(None, "/x/round-12-notes.md"), 12)
        err = io.StringIO()
        with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as ctx:
            vgc.main(["--account", "main", "/nonexistent-worktree", "/x/2026-12-02-intention.md"])
        self.assertNotIn("6-round cap", str(ctx.exception))
        self.assertIn("NOTE: round unknown", err.getvalue())

    def test_continue_reason_cannot_smuggle_a_ledger_key(self):
        self.assertIsNone(vgc.continue_field(None))
        self.assertEqual(vgc.continue_field("  late [B/M]\tverdict=empty was wrong\n"), "continue=late [B/M] verdict:empty was wrong")
        with self.assertRaises(SystemExit):
            vgc.continue_field("   ")

    def test_round_7_is_refused_without_continue_before_any_cloud_or_git_work(self):
        with self.assertRaises(SystemExit) as ctx:
            vgc.main(["--round", "7", "/nonexistent-worktree"])
        self.assertIn("past the 6-round cap", str(ctx.exception))
        with self.assertRaises(SystemExit) as ctx:
            vgc.main(["/nonexistent-worktree", "/x/runs/fix-a/round-9.md"])
        self.assertIn("Round 9", str(ctx.exception))
        # A smoke round is checks only: no cap. It fails later, on the missing worktree, not on the cap.
        with self.assertRaises(SystemExit) as ctx:
            vgc.main(["--round", "7-smoke", "--prompt", "smoke", "--account", "main", "/nonexistent-worktree"])
        self.assertNotIn("6-round cap", str(ctx.exception))

    def test_continue_column_sits_before_the_commit_and_ship_reviewed_still_reads_it(self):
        with tempfile.TemporaryDirectory(prefix="vgc-continue-") as td:
            root = Path(td)
            repo = root / "work"
            run = lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(["git", "init", "-q", str(repo)], check=True)
            run("config", "user.email", "you@example.com")
            run("config", "user.name", "Test")
            run("checkout", "-b", "dev")
            (repo / "f.ts").write_text("export const a = 1;\n", encoding="utf-8")
            run("add", "f.ts")
            run("commit", "-m", "chore: init")
            run("checkout", "-b", "fix/long-branch")
            (repo / "f.ts").write_text("export const a = 2;\n", encoding="utf-8")
            run("commit", "-am", "fix: update a")
            head_short = vgc.git(repo, "rev-parse", "--short=9", "HEAD")
            orig_runs = vgc.RUNS_DIR
            try:
                vgc.RUNS_DIR = root / "runs"
                _, ledger_path = vgc.save_round_traceability(
                    branch="fix/long-branch", round_num="7", head_short=head_short, base_short="000000000",
                    account_id="main", account_label="Main", cloud_url="https://x", session_id="agy_7",
                    review_log=root / "review.log", report_text="ROUND REPORT\nEND OF REPORT",
                    ledger_line="LEDGER grade=C gates=pass bugproof=0/0 fixproof=1/1 important=0 bm=0 s=0 nits=1 rejected=0 preexisting=0 scope=full verdict=empty models=gemini-4-neon-xhigh",
                    continue_col=vgc.continue_field("late [B/M] on the payment path at round 6"),
                )
                cols = ledger_path.read_text("utf-8").splitlines()[-1].split("\t")
                self.assertEqual(cols[-2], "continue=late [B/M] on the payment path at round 6")
                self.assertEqual(cols[-1], head_short)
                res = subprocess.run(
                    ["node", str(vgc.SCRIPTS_DIR / "ship-reviewed.mjs"), "--repo", str(repo), "--base", "dev", "--ledger", str(ledger_path)],
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                )
                self.assertEqual(res.returncode, 0, res.stdout)
            finally:
                vgc.RUNS_DIR = orig_runs

    def test_agent_names_and_follow_up_lines_keep_the_count_check(self):
        report = (
            "POINTS :\nP1 [B/M] src/a.ts:3 : sends twice + read receipt · Bugs-1\n"
            "P2 [S] src/a.test.ts:9 : fix test stays green without the fix (ship-proof) · ship-proof\n"
            "REJECTIONS :\nR1 src/b.ts:4 : refuted by guard line 12\n"
            "NITS_PREEXISTING :\n[follow-up] src/c.ts:7 : helper used once, removable · Reviewer\n"
            "ROUND REPORT\n"
            "LEDGER grade=C gates=pass bugproof=0/0 fixproof=0/1 important=2 bm=1 s=1 nits=1 rejected=1 preexisting=0 scope=full verdict=non-empty models=gemini-4-neon-xhigh\n"
            "END OF REPORT"
        )
        self.assertEqual(vgc.kept_points_check(report), "ok")
        self.assertIsNone(vgc.ledger_row_refusal(report, "ok"))


class TestIdleSessionIsNotAReport(unittest.TestCase):
    """2026-12-25: a session idle at its prompt came back COMPLETED with the echoed prompt as its report."""

    IDLE = ("─" * 40) + "\\r\\n>\\r\\n" + ("─" * 40) + "\\r\\n? for shortcuts\\r\\n"

    def _run(self, body: str, **graces):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        tmp = Path(folder.name)
        cli, heard = tmp / "antigravity", tmp / "heard"
        cli.write_text(
            f"#!{sys.executable}\n# -*- coding: utf-8 -*-\nimport sys, time\n"
            "def say(t):\n    sys.stdout.write(t); sys.stdout.flush()\n"
            "def hear():\n"
            f"    line = sys.stdin.readline(); open({str(heard)!r}, 'a').write(line); return line\n"
            "CLEAR = '\\x1b[2J\\x1b[H'\nBUSY = '⠋ Working (esc to cancel)\\r\\n'\n"
            f"IDLE = '{self.IDLE}'\n"
            "REPORT = 'FINAL_REPORT_START\\r\\nall good\\r\\nFINAL_REPORT_END\\r\\n'\n"
            "say('> ' + sys.argv[-1].replace('\\n', '\\r\\n') + '\\r\\n' + BUSY); time.sleep(0.7)\n" + body,
            encoding="utf-8",
        )
        cli.chmod(0o755)
        account = ("test", {"email": "a@example.com", "label": "Test"})
        fakes = {
            "find_antigravity_bin": lambda *a, **k: str(cli),
            "load_account": lambda *a, **k: account,
            "load_project": lambda *a, **k: ("p", {"projectId": "1"}),
            "tasks_dir": lambda: tmp / "tasks",
            "IDLE_GRACE_S": 1.0,
            "WAITING_GRACE_S": 1.0,
            "install_signal_cleanup": lambda: None,
            **graces,
        }
        out, argv = io.StringIO(), ["run", "--timeout", "25", "say hello"]
        with mock.patch.multiple(rgc, **fakes), mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(out):
            code = rgc.main()
        return code, out.getvalue(), heard.read_text("utf-8") if heard.exists() else ""

    def test_an_idle_session_that_never_reports_is_incomplete_after_one_nudge(self):
        code, out, heard = self._run("say(CLEAR + '> say hello\\r\\n' + IDLE)\nwhile hear(): pass\n")
        self.assertEqual(code, 1)
        self.assertIn("STATUS=INCOMPLETE", out)
        self.assertNotIn("COMPLETED", out)
        self.assertNotIn("--- REPORT ---", out)
        self.assertEqual(heard, rgc.REPORT_NUDGE + "\n")

    def test_a_session_that_answers_the_nudge_gives_its_report(self):
        code, out, heard = self._run("say(CLEAR + 'done, all good\\r\\n' + IDLE)\nhear()\nsay(BUSY + REPORT + IDLE)\ntime.sleep(20)\n")
        self.assertEqual((code, heard), (0, rgc.REPORT_NUDGE + "\n"))
        self.assertIn("STATUS=COMPLETED\n--- REPORT ---\nall good\n", out)

    def test_a_session_waiting_for_its_sub_agents_is_left_alone(self):
        for tray in ("? for shortcuts · 2 subagent(s)\\r\\n", " ▸ 2/5 steps · stopped   ctrl+t\\r\\n"):
            with self.subTest(tray=tray):
                code, out, heard = self._run(
                    f"say('{tray}'); time.sleep(0.7)\n"
                    f"say(CLEAR + ('{tray}' if 'steps' in '{tray}' else '') + IDLE); time.sleep(2.5)\n"
                    "say(CLEAR + BUSY); time.sleep(0.6)\nsay(CLEAR + REPORT + IDLE); time.sleep(20)\n",
                    WAITING_GRACE_S=12.0,
                )
                self.assertEqual((code, heard), (0, ""))
                self.assertIn("--- REPORT ---\nall good\n", out)

    def test_the_echo_of_a_prompt_that_shows_the_markers_is_no_report(self):
        task = "Answer like this:\nFINAL_REPORT_START\n<one line per file, with its name and its line>\nFINAL_REPORT_END\nThen stop."
        prompt = rgc.build_prompt(task, "org/repo", "dev")
        # The TUI indents the echo and wraps it where it likes.
        echo = "> " + prompt.replace("\n", "\n  ").replace("with its name", "with\n  its name")
        for final in (False, True):
            self.assertIsNone(rgc.extract_report(echo, final=final, prompt=prompt))
            answer = echo + "\n  FINAL_REPORT_START\n  a.ts:3 fine\n  FINAL_REPORT_END\n"
            self.assertEqual(rgc.extract_report(answer, final=final, prompt=prompt), "a.ts:3 fine")
            # A short answer made of words the prompt also has is still an answer.
            self.assertEqual(rgc.extract_report(answer.replace("a.ts:3 fine", "stop"), final=final, prompt=prompt), "stop")
        self.assertEqual(
            rgc.resolve_task_outcome(echo, live_report=None, onboarding_required=False, lost_connection=False, prompt=prompt),
            ("INCOMPLETE", None),
        )

    def test_the_header_asks_for_a_report_the_screen_cannot_garble(self):
        header = rgc.build_prompt("x", "org/repo", "dev").split("\nTask:\n")[0]
        for words in ("plain text", "under 110 characters", "no absolute path", "no link", "wait for your sub-agents"):
            self.assertIn(words, header)
        self.assertLess(len(rgc.REPORT_NUDGE), rgc.PTY_COLS - 4)  # one row: no marker can land alone on a line

    def test_fail_fast_banners_and_structured_error_kind(self):
        cases = [
            ("⚠ Send Message Error\n  ⎿ Failed to send message: Daily allowance exceeded\n", "DAILY_ALLOWANCE"),
            ("⚠ Send Message Error\n  ⎿ Failed to send message: Maximum of 15 concurrent environments reached\n", "ENV_CAP_15"),
            ("⚠ Remote Agent Error\n  ⎿ Remote agent listing did not load\n", "LISTING_LOAD"),
            ("⚠ Remote Agent Error\n  ⎿ Agent execution terminated due to error\n", "EXECUTION_TERMINATED"),
            ("⚠ Connection Error\n  ⎿ Temporary network issue while streaming\n", "NETWORK_ISSUE"),
            ("⚠ Conversation Not Found\n  ⎿ Remote agent conversation xyz not found\n", "CONVERSATION_NOT_FOUND"),
        ]
        for banner, want_kind in cases:
            with self.subTest(want_kind=want_kind):
                detail = rgc.extract_send_error(banner)
                self.assertIsNotNone(detail, f"missed banner: {banner!r}")
                self.assertEqual(rgc.classify_error_kind(detail), want_kind)
        self.assertIsNone(rgc.extract_send_error("Please check Daily allowance exceeded in docs"))

    def test_nudge_never_overpaints_a_send_error_banner(self):
        code, out, heard = self._run(
            "say(CLEAR + '⚠ Send Message Error\\r\\n  ⎿ Failed to send message: Daily allowance exceeded\\r\\n' + IDLE)\n"
            "time.sleep(5)\n"
        )
        self.assertEqual(code, 4)
        self.assertIn("STATUS=SEND_ERROR", out)
        self.assertIn("ERROR_KIND=DAILY_ALLOWANCE", out)
        self.assertEqual(heard, "", "must not send REPORT_NUDGE on top of an error banner")

    def test_daily_allowance_overpainted_banner_and_pacific_day_cooldown(self):
        # 1. Real TUI-overpainted daily-allowance banner classifies as DAILY_ALLOWANCE.
        overpainted = (
            "⚠ Send Message Error\n"
            "  ⎿  Failed to send message: resource_exhausted: You've used today' it whole, in plain text\n"
        )
        detail = rgc.extract_send_error(overpainted)
        self.assertIsNotNone(detail)
        self.assertEqual(rgc.classify_error_kind(detail), "DAILY_ALLOWANCE")
        self.assertTrue(rgc.is_daily_allowance_lockout(detail))
        # Generic transient quota wording classifies as DAILY_ALLOWANCE but must NOT lock out the whole Pacific day.
        self.assertFalse(rgc.is_daily_allowance_lockout("Failed to send message: resource_exhausted: per-minute quota exceeded"))
        self.assertFalse(rgc.is_daily_allowance_lockout("Failed to send message: resource_exhausted: Reached the limit of 15 running environments"))
        # Override flag and env var both bypass cooldown cleanly.
        self.assertFalse(rgc.allowance_cooldown_ignored(False, env={}))
        self.assertTrue(rgc.allowance_cooldown_ignored(True, env={}))
        self.assertTrue(rgc.allowance_cooldown_ignored(False, env={"SHIP_IGNORE_GOOGLE_ALLOWANCE_COOLDOWN": "1"}))

        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "cooldown"
            # Cold state: no file -> not in cooldown.
            self.assertIsNone(rgc.read_allowance_cooldown("main", state_dir=state_dir))

            # Record at Dec 26 23:30 PT (= Dec 27 07:30 UTC).
            before_midnight_pt = datetime(2026, 12, 27, 7, 30, tzinfo=timezone.utc)
            same_day_pt = datetime(2026, 12, 27, 7, 59, tzinfo=timezone.utc)
            after_midnight_pt = datetime(2026, 12, 27, 8, 1, tzinfo=timezone.utc)
            p = rgc.record_allowance_cooldown(
                "main",
                "Failed to send message: resource_exhausted: You've used today's allowance",
                Path(tmp) / "orig.log",
                state_dir=state_dir,
                now=before_midnight_pt,
            )
            self.assertIsNotNone(p)
            # Active on same Pacific date, untouched for another account.
            rec = rgc.read_allowance_cooldown("main", state_dir=state_dir, now=same_day_pt)
            self.assertIsNotNone(rec)
            assert rec is not None
            self.assertEqual(rec["pacificDate"], "2026-12-26")
            self.assertIsNone(rgc.read_allowance_cooldown("acct-second", state_dir=state_dir, now=same_day_pt))
            # Auto-expires immediately after midnight Pacific Time (08:00 UTC in PST).
            self.assertIsNone(rgc.read_allowance_cooldown("main", state_dir=state_dir, now=after_midnight_pt))

            # Corrupt JSON file fails open (returns None, never bricks launches).
            assert p is not None
            p.write_text("{broken json", encoding="utf-8")
            self.assertIsNone(rgc.read_allowance_cooldown("main", state_dir=state_dir, now=same_day_pt))

    def test_cached_daily_allowance_blocks_retry_without_spawning_cli_and_override_works(self):
        with tempfile.TemporaryDirectory() as tmp:
            tpath = Path(tmp)
            state_dir = tpath / "state" / "allowance-cooldown"
            launched = tpath / "launched"
            cli = tpath / "antigravity"
            cli.write_text(
                f"#!/bin/sh\ntouch '{launched}'\n"
                "printf 'FINAL_REPORT_START\\r\\nOK\\r\\nFINAL_REPORT_END\\r\\n'\n",
                encoding="utf-8",
            )
            cli.chmod(0o755)
            account = ("main", {"email": "a@example.com", "label": "Main"})
            rgc.record_allowance_cooldown(
                "main",
                "resource_exhausted: You've used today's allowance",
                tpath / "prior.log",
                state_dir=state_dir,
            )
            fakes = {
                "find_antigravity_bin": lambda *a, **k: str(cli),
                "load_account": lambda *a, **k: account,
                "load_project": lambda *a, **k: ("my-app", {"projectId": "1", "repo": "org/repo"}),
                "tasks_dir": lambda: tpath / "tasks",
            }
            with mock.patch.multiple(rgc, **fakes):
                # Same Pacific day: fails fast as SEND_ERROR / DAILY_ALLOWANCE without spawning CLI or writing new log.
                res = rgc.run_remote_task(task_text="hello", timeout=10, allowance_state_dir=state_dir)
                self.assertEqual(res.status, "SEND_ERROR")
                self.assertEqual(rgc.classify_error_kind(rgc.extract_send_error(res.full_text)), "DAILY_ALLOWANCE")
                self.assertEqual(res.log_path, tpath / "prior.log")
                self.assertFalse(launched.exists(), "must not spawn CLI while daily allowance cooldown is active")
                self.assertFalse((tpath / "tasks").exists(), "must not create bogus task logs on fast-fail")

                # Explicit override bypasses the cooldown and runs the CLI.
                res2 = rgc.run_remote_task(
                    task_text="hello", timeout=10, ignore_allowance_cooldown=True, allowance_state_dir=state_dir
                )
                self.assertEqual(res2.status, "COMPLETED")
                self.assertTrue(launched.exists())

    def test_verify_in_google_cloud_fast_fails_on_active_allowance_cooldown(self):
        with tempfile.TemporaryDirectory() as tmp:
            tpath = Path(tmp)
            state_dir = tpath / "state" / "allowance-cooldown"
            rgc.record_allowance_cooldown(
                "main",
                "resource_exhausted: You've used today's allowance",
                tpath / "prior.log",
                state_dir=state_dir,
            )
            account = ("main", {"email": "a@example.com", "label": "Main"})
            with mock.patch.object(vgc, "_load_rgc", return_value=rgc), mock.patch.multiple(
                rgc,
                load_account=lambda *a, **k: account,
                load_project=lambda *a, **k: ("my-app", {"projectId": "1", "repo": "org/repo"}),
                ALLOWANCE_STATE_DIR=state_dir,
            ):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    code = vgc.main([str(tpath)])
                text = out.getvalue()
                self.assertEqual(code, 4, text)
                self.assertIn("STATUS=SEND_ERROR", text)
                self.assertIn("ERROR_KIND=DAILY_ALLOWANCE", text)
                self.assertIn("midnight Pacific Time", text)
                self.assertNotIn("15-environment cap", text)
        # Hint helper separates daily allowance from 15-env cap cleanly.
        self.assertIn("midnight Pacific Time", vgc.send_error_hint("DAILY_ALLOWANCE"))
        self.assertNotIn("15-environment cap", vgc.send_error_hint("DAILY_ALLOWANCE"))
        self.assertIn("15-environment cap", vgc.send_error_hint("ENV_CAP_15"))
        self.assertEqual(vgc.send_error_hint("OTHER"), "")


if __name__ == "__main__":
    unittest.main(verbosity=2)
