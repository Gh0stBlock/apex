#!/usr/bin/env python3
"""Tests of mission-in-cloud.sh, offline: a local bare repository plays GitHub, a fake `claude` plays the CLI and a
fake waiter plays the cloud log.

Run: python3 -I scripts/mission-in-cloud.test.py
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "mission-in-cloud.sh"
T = "claude/mission-fix-x-1"
NAME, EMAIL = "Test O'User", "1+test@example.com"
# LC_ALL=C: a Claude session often has no locale, and Python would otherwise give its children a UTF-8 one.
ENV = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "CLAUDE_", "APEX_"))} | {"LC_ALL": "C"}
# Answers the sign-in check, the GitHub check (what it says is in $FAKE_GITHUB) and the launch.
FAKE_CLAUDE = """#!/bin/sh
[ "$1" = auth ] && { echo '{"orgId":"org-a"}'; exit 0; }
for a; do [ "$prev" = --debug-file ] && log=$a; prev=$a; done
case " $* " in
  *" --cloud "*) echo "Git source: github.com/o/r, revision: $(git rev-parse HEAD)" > "$log"; echo "Resume with: claude --teleport session_ABC" ;;
  *) echo "$FAKE_GITHUB" > "$log" ;;
esac
"""


class Mission(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name).resolve()
        self.root, self.repo, self.hub, self.cloud = root, root / "repo", root / "github.com" / "o" / "r.git", root / "cloud"
        self.config = root / "ship.config.json"
        self.settings()
        self.env = {**ENV, "HOME": str(root), "SHIP_CONFIG": str(self.config), "MISSION_WAITER": str(root / "waiter.py")}
        self.git(root, "init", "-q", "--bare", str(self.hub))
        self.git(root, "init", "-q", "-b", "dev", str(self.repo))
        self.git(self.repo, "config", "user.name", NAME)
        self.git(self.repo, "config", "user.email", EMAIL)
        self.base = self.commit(self.repo, "chore: base")
        self.git(self.repo, "push", "-q", str(self.hub), "dev")
        self.git(self.repo, "remote", "add", "origin", str(self.hub))
        self.git(root, "clone", "-q", "-b", "dev", str(self.hub), str(self.cloud))

    def tearDown(self):
        self.tmp.cleanup()

    def settings(self, **extra):
        claude = {"environmentId": "env_AAAAAAAA", "orgId": "org-a"}
        self.config.write_text(json.dumps({"stateDir": str(self.root / "state"), "claude": claude, "forbidEmDash": True, **extra}))

    def git(self, cwd, *args):
        cmd = ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", *args]
        return subprocess.run(cmd, cwd=cwd, env=self.env, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, cwd, message, email=EMAIL, name="file.txt"):
        with open(cwd / name, "a") as f:
            f.write("x\n")
        self.git(cwd, "add", "-f", name)
        self.git(cwd, "-c", f"user.name={NAME}", "-c", f"user.email={email}", "commit", "-q", "-m", message)
        return self.git(cwd, "rev-parse", "HEAD")

    def push(self):
        self.git(self.cloud, "push", "-q", "origin", f"HEAD:refs/heads/{T}")

    def run_script(self, *args, **env):
        return subprocess.run(["zsh", str(SCRIPT), *map(str, args)], cwd=self.root, env={**self.env, **env},
                              capture_output=True, text=True, errors="backslashreplace", timeout=120)

    def collect(self, *args, head=None, commits=1, line=None, rc=0):
        head = head or self.git(self.cloud, "rev-parse", "HEAD")
        line = line or f"MISSION_RESULT status=done base={self.base} head={head} commits={commits}"
        (self.root / "waiter.py").write_text(f"import sys\nprint('FINAL REPORT {line} ok END OF REPORT')\nsys.exit({rc})\n")
        mission = self.root / "m.mission"
        if not mission.exists():
            fields = dict(SESSION="cse_x", ACCOUNT="cli", REPO=self.repo, REMOTE="origin", BASE=self.base, BRANCH="fix/x", TRANSPORT=T, WHO=f"{NAME} <{EMAIL}>")
            mission.write_text("".join(f"{k}={v}\n" for k, v in fields.items()))
        return self.run_script("collect", *args, mission)

    def launch(self, *args, github="GitHub app is installed on o/r", **env):
        fake = self.root / "bin" / "claude"
        fake.parent.mkdir(exist_ok=True)
        fake.write_text(FAKE_CLAUDE)
        fake.chmod(0o755)
        (self.root / "task.md").write_text("Fix the \"thing\" in `a.ts`, $HOME stays as is.\n")
        return self.run_script("launch", *args, self.root / "task.md", PATH=f"{fake.parent}:{ENV['PATH']}", FAKE_GITHUB=github, **env)

    def trust(self):
        (self.root / ".claude.json").write_text(json.dumps({"projects": {str(self.repo): {"hasTrustDialogAccepted": True}}}))

    def refused(self, out, text):
        self.assertEqual(out.returncode, 1, out.stdout + out.stderr)
        self.assertIn(text, out.stderr)
        self.assertEqual(self.git(self.repo, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/cloud-mission"), "refs/heads/dev")
        self.assertEqual(len(self.git(self.repo, "worktree", "list").splitlines()), 1)

    def test_launch_starts_from_github_and_writes_the_mission(self):
        self.trust()
        out = self.launch(self.repo, "origin/dev", "fix/x")
        self.assertEqual(out.returncode, 0, out.stdout + out.stderr)
        printed = dict(line.split("=", 1) for line in out.stdout.splitlines())
        self.assertEqual(printed["CLOUD_SESSION"], "cse_ABC")
        self.assertIn("--account cli ", printed["WAIT_CMD"])
        fields = dict(line.split("=", 1) for line in Path(printed["MISSION"]).read_text().splitlines())
        self.assertEqual(Path(printed["MISSION"]).parent, self.root / "state" / "tasks")
        self.assertRegex(fields.pop("TRANSPORT"), r"^claude/mission-fix-x-\d{12}$")
        self.assertEqual(fields, dict(SESSION="cse_ABC", ACCOUNT="cli", REPO=str(self.repo), REMOTE="origin", BASE=self.base, BRANCH="fix/x", WHO=f"{NAME} <{EMAIL}>"))
        self.assertEqual(self.git(self.repo, "for-each-ref", "--format=%(refname)", "refs/heads"), "refs/heads/dev")
        self.assertEqual(len(self.git(self.repo, "worktree", "list").splitlines()), 1)

    def test_dry_run_prints_a_prompt_that_follows_the_settings(self):
        self.trust()
        self.settings(language="Spanish", commits={"subjectMaxLength": 72, "forbidTrailers": False})
        out = self.launch("--dry-run", self.repo, "origin/dev", "fix/x")
        self.assertEqual(out.returncode, 0, out.stderr)
        for text in ("git config user.name 'Test O'\\''User' && git config user.email '1+test@example.com'", f"exactly `{NAME} <{EMAIL}> / {NAME} <{EMAIL}>`",
                     "Headers of 72 characters", "No em dash", "ONE final message, in Spanish", "Fix the \"thing\" in `a.ts`, $HOME stays as is."):
            self.assertIn(text, out.stdout)
        self.assertNotIn("No trailer", out.stdout)
        self.assertFalse((self.root / "state").exists())

    def test_an_untrusted_repository_names_the_accounts_that_trust_it(self):
        self.trust()
        work = self.root / "work"
        work.mkdir()
        (work / ".claude.json").write_text("{}")
        account = lambda i, **more: {"id": i, "label": i, "email": f"{i}@example.com", "orgId": "org-a", "environmentId": "env_AAAAAAAA", **more}
        self.settings(claude={"accounts": [account("main"), account("work", configDir=str(work))]})
        out = self.launch("--account", "work", self.repo, "origin/dev", "fix/x")
        self.refused(out, "Accounts that trust it already: --account main.")
        self.assertNotIn("/exit", out.stderr)
        self.assertEqual((work / ".claude.json").read_text(), "{}")

    def test_launch_refusals(self):
        self.refused(self.launch(self.repo, "origin/dev", "fix/x"), "does not trust")
        self.refused(self.launch(self.repo, "origin/dev", "fix/x"), "then /exit")
        self.trust()
        self.refused(self.launch(self.root / "nowhere", "origin/dev", "fix/x"), "not a git repository")
        self.refused(self.launch(self.repo, "origin/dev", "main"), "shared branch")
        self.refused(self.launch(self.repo, "nope", "fix/x"), "unknown ref")
        self.refused(self.launch("--account", "work", self.repo, "origin/dev", "fix/x"), "account not found")
        self.refused(self.launch(self.repo, "origin/dev", "fix/x", github="linked-account access: github_repo_not_found"), "does not see o/r")
        self.refused(self.launch(self.repo, "origin/dev", "fix/x", github=""), "no known answer")
        self.settings(claude={"environmentId": "env_AAAAAAAA", "orgId": "org-b"})
        self.refused(self.launch(self.repo, "origin/dev", "fix/x"), "expected org-b")
        self.commit(self.repo, "fix: local only")
        self.refused(self.launch(self.repo, "dev", "fix/x"), "not on GitHub")

    def test_good_commits_land_in_a_new_worktree_and_the_throwaway_branch_goes(self):
        self.commit(self.cloud, "fix: one")
        head = self.commit(self.cloud, "fix: " + "\u00e9" * 90)
        self.push()
        out = self.collect(commits=2)
        self.assertEqual(out.returncode, 0, out.stderr)
        wt = self.root / "repo-fix-x"
        self.assertEqual(self.git(wt, "rev-parse", "HEAD"), head)
        self.assertEqual(self.git(wt, "branch", "--show-current"), "fix/x")
        self.assertEqual(self.git(self.repo, "ls-remote", str(self.hub), f"refs/heads/{T}"), "")
        self.assertNotIn("cloud-mission", self.git(self.repo, "for-each-ref"))
        self.assertIn("already", self.collect(commits=2).stdout)

    def test_into_fast_forwards_the_worktree_that_holds_the_branch(self):
        wt = self.root / "mine"
        self.git(self.repo, "worktree", "add", "-q", "-b", "fix/x", str(wt))
        head = self.commit(self.cloud, "fix: one")
        self.push()
        self.assertEqual(self.collect().returncode, 1)
        (wt / "file.txt").write_text("work in progress")
        self.assertIn("uncommitted", self.collect("--into", str(wt)).stderr)
        self.git(wt, "checkout", "--", "file.txt")
        out = self.collect("--into", str(wt), "--keep-remote")
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(self.git(wt, "rev-parse", "HEAD"), head)
        self.assertIn(head, self.git(self.repo, "ls-remote", str(self.hub), f"refs/heads/{T}"))

    def test_collect_refusals(self):
        cases = [
            ("wrong author", lambda: self.commit(self.cloud, "fix: a", email="noreply@example.com"), {}, "wrong author or committer"),
            ("trailer", lambda: self.commit(self.cloud, "fix: a\n\nCo-Authored-By: Someone <noreply@example.com>"), {}, "attribution trailer"),
            ("long header", lambda: self.commit(self.cloud, "fix: " + "a" * 96), {}, "over 100"),
            ("em dash", lambda: self.commit(self.cloud, "fix: a \u2014 b"), {}, "em dash"),
            ("env file", lambda: self.commit(self.cloud, "fix: a", name=".env.local"), {}, "env files"),
            ("checksum", lambda: self.commit(self.cloud, "fix: a"), {"head": "a" * 40}, "checksum mismatch"),
            ("count", lambda: self.commit(self.cloud, "fix: a"), {"commits": 3}, "the session reported 3"),
            ("no commit", lambda: None, {"commits": 0}, "no commit"),
            ("blocked", lambda: None, {"line": "MISSION_RESULT status=blocked"}, "blocked"),
            ("no result line", lambda: None, {"line": "nothing"}, "no valid MISSION_RESULT"),
            ("not finished", lambda: self.commit(self.cloud, "fix: a"), {"rc": 2}, "no final report yet"),
        ]
        for name, change, kwargs, text in cases:
            with self.subTest(name):
                self.git(self.cloud, "checkout", "-q", "--detach", self.base)
                change()
                self.git(self.cloud, "push", "-q", "--force", "origin", f"HEAD:refs/heads/{T}")
                self.refused(self.collect(**kwargs), text)

    def test_nothing_pushed(self):
        self.commit(self.cloud, "fix: a")
        self.refused(self.collect(), "nothing came back")
        shutil.rmtree(self.hub)
        self.refused(self.collect(), "could not read")

    def test_another_history(self):
        self.git(self.cloud, "checkout", "-q", "--orphan", "other")
        self.commit(self.cloud, "fix: a")
        self.push()
        self.refused(self.collect(), "does not descend")

    def test_merge_commit(self):
        self.git(self.cloud, "checkout", "-q", "-b", "side")
        self.commit(self.cloud, "fix: side", name="side.txt")
        self.git(self.cloud, "checkout", "-q", "dev")
        self.commit(self.cloud, "fix: main")
        self.git(self.cloud, "-c", f"user.name={NAME}", "-c", f"user.email={EMAIL}", "merge", "-q", "--no-ff", "-m", "chore: merge", "side")
        self.push()
        self.refused(self.collect(commits=3), "merge commit")


if __name__ == "__main__":
    unittest.main(verbosity=2)
