"""Offline full-tests contracts. All tier programs, SSH and gh are fixtures."""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import full_tests as runner
import full_tests_worker as worker
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = Path(".github/workflows/ci.yml")
LINUX = {"bridge", "bridge-http-runtime", "interop", "transport", "web", "web-e2e", "spa",
         "landing", "scripts", "skriftapp", "skriftapp-postgres", "shell", "buildctl", "desktop"}


class Workflow(unittest.TestCase):
    def setUp(self):
        self.workflow = yaml.safe_load((ROOT / WORKFLOW).read_text())

    def test_real_plan(self):
        plan = runner.plan(self.workflow, mac=True)
        self.assertEqual(set(plan), LINUX | {"bridge-macos", "desktop-macos"})
        self.assertEqual(set(runner.plan(self.workflow, mac=False)), LINUX)
        for tier, job in plan.items():
            self.assertTrue(job["steps"], tier)
            for step in job["steps"]:
                self.assertIn("run", step)
        self.assertIn("npx vitest run", [s["run"] for s in plan["spa"]["steps"]])
        self.assertIn("cargo test --all --no-fail-fast", [s["run"] for s in plan["bridge"]["steps"]])
        self.assertEqual(plan["desktop"]["steps"], plan["desktop-macos"]["steps"])
        scripts = [s["run"] for s in plan["scripts"]["steps"]]
        self.assertIn(".github/test-changed-tiers.sh", scripts)
        self.assertIn("python3 .github/test-transport-workflow.py", scripts)

    def test_start_independent_work_beside_the_heavy_queue(self):
        plan = runner.plan(self.workflow, mac=True)
        first_batch = set(list(plan)[:6])
        self.assertTrue({"bridge", "spa", "bridge-macos", "skriftapp"} <= first_batch)

    def test_all_check_commands_survive_local_setup(self):
        plan = runner.plan(self.workflow, mac=True)
        for tier, job in plan.items():
            script = worker.steps({"job": job, "spa_workers": 8})
            subprocess.run(["bash", "-n"], input=script, text=True, check=True)
            self.assertNotIn("sudo ", script)
            self.assertNotIn("${{", script)
            self.assertNotIn("npm install -g npm@", script)
            if tier == "spa":
                self.assertIn("npx vitest run --maxWorkers=8", script)
                self.assertIn("npm run test:captures", script)
            if tier == "skriftapp-postgres":
                self.assertIn("TEST_DEV_POSTGRES_ADMIN_URL", script)
                self.assertIn("skipped", script)
                self.assertEqual(job["postgres"]["image"], "postgres:16-alpine")

    def test_missing_extra_empty_or_conditional(self):
        jobs = self.workflow["jobs"]
        needs = jobs["validation"]["needs"]
        needs.remove("spa")
        with self.assertRaises(ValueError):
            runner.plan(self.workflow, mac=False)
        needs.extend(["spa", "new-check"])
        with self.assertRaises(ValueError):
            runner.plan(self.workflow, mac=False)
        needs.pop()
        for steps in ([], [{"run": "true", "if": "false"}], [{"uses": "unknown/action@1"}]):
            jobs["spa"]["steps"] = steps
            with self.assertRaises(ValueError):
                runner.plan(self.workflow, mac=False)


class EndToEnd(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, text=True).strip()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.git("init", "-q")
        self.git("config", "user.name", "fixture")
        self.git("config", "user.email", "ci@example.invalid")
        (self.repo / "scripts").mkdir()
        for name in ("full-tests.sh", "full_tests.py", "full_tests_worker.py"):
            shutil.copy(ROOT / "scripts" / name, self.repo / "scripts")
        self.config = self.root / "config/build/full-tests.json"
        self.config.parent.mkdir(parents=True)
        self.env = dict(os.environ, XDG_STATE_HOME=str(self.root / "state"),
                        XDG_CONFIG_HOME=str(self.root / "config"),
                        PATH=f"{self.root}:{os.environ['PATH']}")
        self.fake("gh", 'echo "$@" >> "$(dirname "$0")/posted"')
        self.fake("ssh", "exit 0")
        self.posts = self.root / "posted"
        self.workflow = yaml.safe_load((ROOT / WORKFLOW).read_text())
        for name in LINUX | {"bridge-macos"}:
            check = f"""test "$(cat tracked)" = committed
test ! -e untracked
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
echo {name} >> "{self.root}/ran"
test ! -f "{self.root}/fail-{name}"
"""
            self.workflow["jobs"][name] = {"steps": [{"name": "Test", "run": check}]}
        (self.repo / WORKFLOW).parent.mkdir(parents=True)
        (self.repo / "tracked").write_text("committed")
        self.commit()
        (self.repo / "untracked").touch()
        (self.repo / "tracked").write_text("dirty")
        (self.repo / WORKFLOW).write_text("invalid")
        (self.repo / "scripts/full_tests_worker.py").write_text("raise SystemExit(0)")

    def fake(self, name, body):
        path = self.root / name
        path.write_text(f"#!/bin/sh\n{body}\n")
        path.chmod(0o700)

    def commit(self):
        (self.repo / WORKFLOW).write_text(yaml.safe_dump(self.workflow))
        self.git("add", ".")
        self.git("-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
        self.sha = self.git("rev-parse", "HEAD")

    def invoke(self, *args, ok=False):
        result = subprocess.run(["scripts/full-tests.sh", self.sha, *args],
                                cwd=self.repo, env=self.env, capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode == 0, ok, result.stdout + result.stderr)
        self.assertEqual(self.posts.exists(), ok and "--no-publish" not in args)

    def test_exact_checkout_resume_and_post(self):
        fail = self.root / "fail-spa"
        fail.touch()
        self.invoke()
        fail.unlink()
        self.invoke("--resume", ok=True)
        ran = (self.root / "ran").read_text().splitlines()
        self.assertCountEqual(ran, [*LINUX, "spa"])
        self.assertEqual(self.posts.read_text().strip(),
                         f"api --method POST repos/ZechCodes/build/statuses/{self.sha} "
                         "-f state=success -f context=build/local-tests -f description=Linux passed")

    def test_zero_exit_without_completion_is_not_success(self):
        self.config.write_text(json.dumps({"macos": {"ssh": "fixture"}}))
        self.invoke()

    def test_ssh_fetches_exact_commit_and_resume_rejects_wrong_receipt(self):
        self.fake("ssh", 'test "$6" = fixture || exit 2; shift 6; exec "$@"')
        remote = {"ssh": "fixture", "source": str(self.repo), "tiers": ["landing"]}
        self.config.write_text(json.dumps({"remote": [remote]}))
        self.invoke("--no-publish", ok=True)
        receipt = next((self.root / "state").rglob("landing.passed"))
        receipt.write_text("0" * 40 + " landing 1")
        self.invoke("--resume", ok=True)
        ran = (self.root / "ran").read_text().splitlines()
        self.assertCountEqual(ran, [*LINUX, "landing"])

    def test_missing_tier_or_gh_failure(self):
        self.fake("gh", "exit 1")
        self.invoke()
        self.assertCountEqual((self.root / "ran").read_text().splitlines(), LINUX)
        self.fake("gh", 'touch "$(dirname "$0")/posted"')
        self.git("reset", "--hard", "-q")
        self.workflow["jobs"]["validation"]["needs"].remove("spa")
        self.commit()
        self.invoke("--resume")
        self.assertCountEqual((self.root / "ran").read_text().splitlines(), LINUX)

    def test_empty_heavy_gate_cannot_report_a_pass(self):
        self.git("reset", "--hard", "-q")
        self.git("clean", "-fdq")
        gate = self.repo / "scripts/heavy-build.sh"
        gate.write_text("#!/bin/sh\nexit 0\n")
        gate.chmod(0o755)
        (self.config.parent / "heavy-build.conf").touch()
        self.commit()
        self.invoke()
        self.assertIn("without completing", next((self.root / "state").rglob("web.log")).read_text())

    def test_no_publish_and_short_sha(self):
        self.invoke("--no-publish", ok=True)
        self.sha = self.sha[:9]
        self.invoke()

    def test_timeout(self):
        self.git("reset", "--hard", "-q")
        self.git("clean", "-fdq")
        self.workflow["jobs"]["shell"]["steps"][0]["run"] = "sleep 15"
        self.commit()
        self.config.write_text('{"timeout": 2}')
        self.invoke()
        self.assertIn("timeout", next((self.root / "state").rglob("shell.log")).read_text().lower())


if __name__ == "__main__":
    unittest.main(verbosity=2)
