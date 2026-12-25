#!/usr/bin/env python3
"""Tests of verify-in-cloud.sh through --render-prompt-only and --dry-run (no fetch, no account, no cloud),
and of cloud-install.sh on a fixture repository.

Run: python3 -I scripts/verify-in-cloud.test.py
"""
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "verify-in-cloud.sh"
SKILL_DIR = HERE.parent


def git_in(repo):
    return lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, capture_output=True, text=True).stdout.strip()


class VerifyInCloud(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="vic-test-"))
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        git = git_in(self.repo)
        git("init", "-q", "-b", "dev")
        git("config", "user.email", "you@example.com")
        git("config", "user.name", "Test")
        (self.repo / "package.json").write_text("{}\n")
        (self.repo / "a.ts").write_text("export const a = 1;\n")
        git("add", "-A")
        git("commit", "-q", "-m", "chore: init")
        git("update-ref", "refs/remotes/origin/dev", "HEAD")
        git("checkout", "-q", "-b", "fix/x")
        (self.repo / "a.ts").write_text("export const a = 2;\n")
        git("commit", "-qam", "fix: change a")
        self.state = self.tmp / "state"
        self.state.mkdir()
        self.known = self.state / "known-issues.md"
        self.known.write_text("Header.\n\n- 2026-12-01 | src/a.ts:1 | one\n- 2026-12-02 | src/b.ts:2 | two\n")
        self.config = self.tmp / "ship.config.json"
        self.config.write_text(json.dumps({"stateDir": str(self.state), "knownIssuesFile": str(self.known)}))
        self.runs = self.tmp / "runs"
        self.runs.mkdir()
        self.env = {**os.environ, "SHIP_CONFIG": str(self.config), "PRE_SHIP_LOG": "/dev/null"}

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def round_file(self, name, text="1. does x\n"):
        path = self.runs / name
        path.write_text(text)
        return str(path)

    def run_script(self, *args):
        res = subprocess.run(
            ["zsh", str(SCRIPT), "--render-prompt-only", *args],
            capture_output=True,
            text=True,
            env=self.env,
            timeout=120,
        )
        return res.returncode, res.stdout, res.stderr

    def test_round_7_is_refused_without_continue(self):
        code, _, err = self.run_script(str(self.repo), self.round_file("round-7.md"))
        self.assertEqual(code, 1)
        self.assertIn("Round 7 is past the 6-round cap", err)
        code, _, err = self.run_script(str(self.repo), self.round_file("intention.md", "Intention\n## Round 9\n"))
        self.assertEqual(code, 1)
        self.assertIn("Round 9", err)

    def test_round_cap_comes_from_the_settings(self):
        self.config.write_text(json.dumps({"stateDir": str(self.state), "roundCap": 8}))
        code, out, err = self.run_script(str(self.repo), self.round_file("round-7.md"))
        self.assertEqual(code, 0, err)
        self.assertIn("ROUND=7", out)

    def test_continue_reason_is_printed_for_the_ledger_and_cannot_hold_a_key(self):
        code, out, err = self.run_script("--continue", "late [B/M]\tverdict=empty was wrong", str(self.repo), self.round_file("round-7.md"))
        self.assertEqual(code, 0, err)
        self.assertIn("ROUND=7", out)
        self.assertIn("LEDGER_CONTINUE=continue=late [B/M] verdict:empty was wrong\n", out)

    def test_rendered_prompt_ships_known_issues_as_a_file_and_carries_the_rules(self):
        code, out, err = self.run_script(str(self.repo), self.round_file("round-3.md"))
        self.assertEqual(code, 0, err)
        self.assertIn("ROUND=3", out)
        self.assertNotIn("LEDGER_CONTINUE", out)
        self.assertNotRegex(out, r"\{\{[A-Z0-9_]+\}\}")
        self.assertIn("the whole file (2 entries, oldest first, newest at the bottom) is at `/tmp/ship-triage/known-issues.md`", out)
        self.assertNotIn("- 2026-12-01 | src/a.ts:1 | one", out)  # zero prompt tokens: the entries stay in the file
        self.assertIn("## Risk grade:", out)
        self.assertIn("`pnpm type-check`, `pnpm lint`, `pnpm test`", out)
        for rule in (
            "grep -n -i -e",  # triage grep
            "never give its path or any of its lines to Step 4",
            "finding of the proof kind",
            "it blocks at every round and is never a `[follow-up]`",
            "presumed reachable",
            "two Step 4\n     subagents raised independently",  # registry override
            "it as `[follow-up] file:line",
            "`Bugs-Opus2`",
            "never in the `LEDGER`\n   line",
            "A proof `[S]`, which blocks at every round",  # protocol
            "Both launchers refuse any round past that cap without `--continue",  # protocol
        ):
            self.assertIn(rule, out, rule)

    def test_opus_only_mode_replaces_every_fable_role(self):
        code, out, err = self.run_script("--models", "opus-only", str(self.repo), self.round_file("round-1.md"))
        self.assertEqual(code, 0, err)
        self.assertNotIn("Fable 5.2 high", out)
        self.assertIn("Opus xhigh", out)

    def test_cold_case_without_known_issues_and_smoke_rounds_have_no_cap(self):
        self.known.unlink()
        code, out, err = self.run_script(str(self.repo), self.round_file("round-1.md"))
        self.assertEqual(code, 0, err)
        self.assertIn("(none: no known-issues file is uploaded with this round)", out)
        smoke = SKILL_DIR / "prompts" / "claude" / "smoke.md"
        code, out, err = self.run_script("--prompt", str(smoke), str(self.repo), self.round_file("round-8.md"))
        self.assertEqual(code, 0, err)
        self.assertIn("Infrastructure and static gates check", out)

    def test_header_only_known_issues_and_unknown_round(self):
        # A known-issues file with no entry must not kill the launcher (grep -c exits 1 under set -e).
        self.known.write_text("Header only, every entry pruned.\n")
        code, out, err = self.run_script(str(self.repo), self.round_file("round-2.md"))
        self.assertEqual(code, 0, err)
        self.assertIn("the whole file (0 entries", out)
        # A round file with no round number says the cap is not checked.
        code, out, err = self.run_script(str(self.repo), self.round_file("intention.md", "1. does x\n"))
        self.assertEqual(code, 0, err)
        self.assertIn("ROUND=unknown", out)
        self.assertIn("NOTE: round unknown", err)

    def test_protected_branch_is_refused(self):
        git_in(self.repo)("checkout", "-q", "dev")
        code, _, err = self.run_script(str(self.repo), self.round_file("round-1.md"))
        self.assertEqual(code, 1)
        self.assertIn("protected branch dev", err)

    def test_local_ship_proof_gate_blocks_unproven_fix_before_account_or_cloud(self):
        # A fake pnpm whose test runner always passes: reversing fix.diff still passes, so the fix is not proven.
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        fake_pnpm = bin_dir / "pnpm"
        fake_pnpm.write_text("#!/bin/sh\necho ' Tests  1 passed (1)'\nexit 0\n")
        fake_pnpm.chmod(0o755)
        git = git_in(self.repo)
        r1 = git("rev-parse", "HEAD")
        (self.repo / "a.ts").write_text("export const a = 2; // comment only\n")
        (self.repo / "a.test.ts").write_text("test('noop', () => {});\n")
        git("add", "-A")
        git("commit", "-q", "-m", "fix: comment and vacuous test")
        round_path = self.round_file("round-2.md", "1. does x\n# Fix tests\n- a.test.ts\n")
        node_dir = str(Path(shutil.which("node")).parent)
        env = {
            "PATH": f"{bin_dir}:{node_dir}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
            "PRE_SHIP_LOG": "/dev/null",
            "SHIP_CONFIG": str(self.config),
            "HOME": str(self.tmp),
        }
        res = subprocess.run(
            ["zsh", str(SCRIPT), "--dry-run", "--fixed-since", r1, str(self.repo), round_path],
            capture_output=True,
            text=True,
            env=env,
            timeout=120,
        )
        self.assertEqual(res.returncode, 1, res.stdout + res.stderr)
        self.assertIn("ship-proof (Fix tests) failed locally", res.stderr)
        self.assertNotIn("Claude account:", res.stdout)


class ProofDiffExcludes(unittest.TestCase):
    """bug.diff and fix.diff keep the tests AND their data: a fixture reverted with the fix makes a false "proven"."""

    TEST_FILES = [
        "src/a.test.ts", "src/a.spec.ts", "src/__tests__/b.ts", "src/__snapshots__/c.snap",
        "src/fill.fixtures.ts", "src/m/__fixtures__/d.json", "src/m/__fixtures__/live/e.ts", "scripts/fixtures/f.json",
    ]
    CODE_FILES = ["src/a.ts", "src/fixtures-list.ts"]
    SOURCES = ["verify-in-cloud.sh", "pre-ship-check.mjs", "google/verify-in-google-cloud.py", "../prompts/google/verify.md"]

    def excludes(self, name):
        found = re.findall(r":\(exclude\)[^'\"]+", (HERE / name).read_text())
        # Test patterns all start with a wildcard; pre-ship-check.mjs also has another list (lockfile, locales).
        tests = sorted({f for f in found if f.startswith(":(exclude)*")})
        self.assertTrue(tests, f"{name}: no exclusion list found")
        return tests

    def test_every_launcher_has_the_same_list_and_it_leaves_only_code(self):
        with tempfile.TemporaryDirectory(prefix="vic-excl-") as tmp:
            git = lambda *a: subprocess.run(["git", "-C", tmp, *a], check=True, capture_output=True, text=True).stdout
            git("init", "-q")
            for name in self.TEST_FILES + self.CODE_FILES:
                path = Path(tmp) / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("x\n")
            git("add", "-A")
            for source in self.SOURCES:
                with self.subTest(source=source):
                    specs = self.excludes(source)
                    self.assertEqual(specs, self.excludes(self.SOURCES[0]))
                    kept = git("diff", "--cached", "--name-only", "--", ".", *specs).split()
                    self.assertEqual(sorted(kept), sorted(self.CODE_FILES))


class PtyRun(unittest.TestCase):
    """ptyrun.py answers the upload-consent question that Claude Code 2.1.354 asks before a bundled cloud launch."""

    FAKE = (
        "import sys\n"
        "print('Upload this repository to Anthropic?')\n"
        "print('> No, don\\'t start the session')\n"
        "sys.stdout.flush()\n"
        "line = sys.stdin.readline()\n"
        "print('claude --teleport session_ABC' if '\\x1b[B' in line else 'Nothing was uploaded')\n"
    )

    def run_fake(self, *respond):
        with tempfile.TemporaryDirectory(prefix="ptyrun-test-") as tmp:
            fake = Path(tmp) / "fake_claude.py"
            fake.write_text(self.FAKE)
            return subprocess.run(
                ["python3", "-I", str(HERE / "ptyrun.py"), "--until", r"claude --teleport \S+|Nothing was uploaded",
                 "--timeout", "20", "--grace", "5", *respond, "--", "python3", "-I", str(fake)],
                capture_output=True, text=True, timeout=60,
            )

    def test_respond_moves_to_yes_and_creates_the_session(self):
        out = self.run_fake("--respond", r"Upload this repository to Anthropic\?", r"\x1b[B\r")
        self.assertIn("matched: claude --teleport session_ABC", out.stdout)
        self.assertEqual(out.returncode, 0)

    def test_without_respond_the_default_no_is_detected_not_hung(self):
        # Enter alone keeps the default answer; the launcher must stop on "Nothing was uploaded".
        out = self.run_fake("--respond", r"Upload this repository to Anthropic\?", r"\r")
        self.assertIn("matched: Nothing was uploaded", out.stdout)


class CloudInstall(unittest.TestCase):
    def test_known_issues_land_apart_from_the_reviewers_files(self):
        tmp = Path(tempfile.mkdtemp(prefix="install-test-"))
        try:
            repo, bin_dir, work_tmp = tmp / "repo", tmp / "bin", tmp / "t"
            for d in (repo / ".ship-cloud", bin_dir, work_tmp):
                d.mkdir(parents=True)
            (bin_dir / "pnpm").write_text("#!/bin/sh\nexit 0\n")
            (bin_dir / "pnpm").chmod(0o755)
            (repo / ".ship-cloud" / "branch.diff").write_text("diff\n")
            (repo / ".ship-cloud" / "known-issues.md").write_text("Header.\n- 2026-12-02 | a.ts | x\n")
            (repo / ".ship-cloud" / "ship.env").write_text("INSTALL_CMD='pnpm install --frozen-lockfile'\nPOST_INSTALL_CMD='touch installed.flag'\n")
            ident = ["-c", "user.email=you@example.com", "-c", "user.name=Test"]
            git = lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, capture_output=True)
            git("init", "-q")
            git(*ident, "add", "-A")
            git(*ident, "commit", "-qm", "chore: fixture")
            env = {"PATH": f"{bin_dir}:/usr/bin:/bin", "TMPDIR": str(work_tmp), "HOME": str(tmp)}
            res = subprocess.run(["bash", str(HERE / "cloud-install.sh")], cwd=repo, env=env, capture_output=True, text=True, timeout=60)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertTrue((work_tmp / "ship-triage" / "known-issues.md").exists())
            self.assertFalse((work_tmp / "ship-cloud" / "known-issues.md").exists())
            self.assertTrue((work_tmp / "ship-cloud" / "branch.diff").exists())
            self.assertFalse((repo / ".ship-cloud").exists())
            self.assertTrue((repo / "installed.flag").exists())
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
