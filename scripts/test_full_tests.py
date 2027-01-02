"""Offline full-tests contracts. All tier programs, SSH and gh are fixtures."""
import contextlib
import fcntl
import json
import os
import shutil
import signal
import subprocess
import tempfile
import time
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
        self.assertEqual({tier for tier, job in plan.items() if "rust" in job},
                         {"bridge", "bridge-macos", "bridge-http-runtime", "interop", "transport", "spa"})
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


class Supervision(unittest.TestCase):
    def test_command_exits_between_timeout_and_reaping(self):
        with subprocess.Popen(["sh", "-c", "exit 37"]) as command:
            os.waitid(os.P_PID, command.pid, os.WEXITED | os.WNOWAIT)
            worker.reap_exited_orphans(command.pid)
            self.assertEqual(command.wait(), 37)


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
        self.env.pop("BUILD_HEAVY_POLICY", None)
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
        return result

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
        self.fake("ssh", f"""shift 6
if mkdir "{self.root}/preflight" 2>/dev/null; then exec sh -c "$1"; fi
sh -c "$1" >/dev/null
""")
        remote = {"ssh": "fixture", "source": str(self.repo), "tiers": ["shell"]}
        self.config.write_text(json.dumps({"remote": [remote]}))
        self.invoke()
        self.assertIn("did not confirm", next((self.root / "state").rglob("shell.log")).read_text())

    def fake_ssh(self):
        self.fake("ssh", 'test "$6" = fixture || exit 2; shift 6; exec sh -c "$1"')

    def test_ssh_fetches_exact_commit_and_resume_rejects_wrong_receipt(self):
        self.fake_ssh()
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
        self.heavy_policy()
        self.commit()
        self.invoke()
        self.assertIn("without completing", next((self.root / "state").rglob("web.log")).read_text())

    def test_no_publish_and_short_sha(self):
        self.invoke("--no-publish", ok=True)
        self.sha = self.sha[:9]
        self.invoke()

    def change_job(self, name, script, *, rust=False):
        self.git("reset", "--hard", "-q")
        self.git("clean", "-fdq")
        steps = self.workflow["jobs"][name]["steps"]
        steps[-1]["run"] = script
        if rust:
            steps.insert(0, {"uses": "dtolnay/rust-toolchain@fixture"})
            self.fake("rustc", 'echo "rustc $RUSTUP_TOOLCHAIN"')
        self.commit()

    def heavy_policy(self):
        (self.config.parent / "heavy-build.conf").write_text(
            f"HEAVY_ROOT={self.root}\nHEAVY_FS_UUID=fixture\nHEAVY_MIN_FREE_GIB=1\n"
            "SOURCE_MIN_FREE_GIB=1\nHEAVY_LOCK_WAIT_SECONDS=5\n"
        )

    def test_heavy_build_uses_stable_source_and_target(self):
        self.heavy_policy()
        self.fake("findmnt", """echo 'UUID="fixture"'""")
        self.git("reset", "--hard", "-q")
        self.git("clean", "-fdq")
        shutil.copy(ROOT / "scripts/heavy-build.sh", self.repo / "scripts")
        self.commit()
        self.check_cargo_paths(self.root / "cargo-target/full-tests/bridge")

    def test_stable_clean_cargo_checkout_and_profiles(self):
        self.env["XDG_CACHE_HOME"] = str(self.root / "cache")
        self.env["UV_CACHE_DIR"] = subprocess.check_output(["uv", "cache", "dir"], text=True).strip()
        self.check_cargo_paths(self.root / "cache/build/full-tests/bridge")

    def check_cargo_paths(self, expected_target):
        self.change_job("bridge", f"""
test ! -e leftover
touch leftover
echo "$RUST_TEST_THREADS" >> "{self.root}/threads"
echo "$PWD $CARGO_TARGET_DIR $CARGO_INCREMENTAL $CARGO_PROFILE_DEV_DEBUG $CARGO_PROFILE_TEST_DEBUG" >> "{self.root}/paths"
""", rust=True)
        self.config.write_text(json.dumps({"local": {"scratch": str(self.root), "min_free_gib": 1}}))
        self.invoke("--no-publish", ok=True)
        self.git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "next")
        self.sha = self.git("rev-parse", "HEAD")
        self.invoke("--no-publish", ok=True)
        self.assertEqual((self.root / "threads").read_text().splitlines(),
                         [str(min(8, len(os.sched_getaffinity(0))))] * 2)
        first, second = (self.root / "paths").read_text().splitlines()
        self.assertEqual(first, second)
        self.assertTrue(first.endswith(f" {expected_target} 0 line-tables-only line-tables-only"), first)
        self.assertFalse(Path(first.split()[0]).exists())

    def test_ssh_spa_cargo_uses_worker_thread_limit(self):
        self.fake_ssh()
        self.fake("cargo", f'echo "$RUST_TEST_THREADS" >> "{self.root}/threads"')
        self.change_job("spa", "cargo test --no-run", rust=True)
        remote = {"ssh": "fixture", "source": str(self.repo), "tiers": ["spa"],
                  "scratch": str(self.root), "min_free_gib": 1}
        cpus = len(os.sched_getaffinity(0))
        for limit in (2, cpus + 3):
            self.config.write_text(json.dumps({"remote": [remote], "rust_test_threads": limit}))
            self.invoke("--no-publish", ok=True)
        self.assertEqual((self.root / "threads").read_text().splitlines(), [str(min(2, cpus)), str(cpus)])

    def test_invalid_rust_threads_fail_before_work(self):
        for value in (True, 0, -1, "2"):
            self.config.write_text(json.dumps({"rust_test_threads": value}))
            self.assertIn("positive integer", self.invoke().stderr)
        self.assertFalse((self.root / "ran").exists())

    def test_stable_checkout_is_exclusive(self):
        self.change_job("bridge", "test ! -e ../leftover", rust=True)
        self.config.write_text(json.dumps({"local": {"scratch": str(self.root), "min_free_gib": 1},
                                          "timeout": 2}))
        parent = self.root / f"full-tests-{os.getuid()}"
        parent.mkdir(mode=0o700)
        stale = parent / "bridge"
        stale.mkdir()
        (stale / "leftover").touch()
        (stale / "build").symlink_to(self.repo, target_is_directory=True)
        with (parent / "bridge.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.invoke()
            self.assertIn("timeout", next((self.root / "state").rglob("bridge.log")).read_text())
            self.assertTrue((stale / "leftover").exists())
        self.invoke("--resume", ok=True)
        self.assertFalse(stale.exists())
        self.assertTrue((self.repo / "tracked").is_file())

    def test_low_space_stops_all_hosts_before_checks(self):
        self.fake_ssh()
        remote = {"ssh": "fixture", "source": str(self.repo), "tiers": ["shell"],
                  "min_free_gib": 999999999}
        self.config.write_text(json.dumps({"remote": [remote]}))
        result = self.invoke()
        self.assertFalse((self.root / "ran").exists())
        self.assertIn("fixture", result.stderr)
        self.assertIn("GiB free", result.stderr)

    def test_step_sees_orphan_finish_and_disappear(self):
        # The command substitution exits, leaving its background child to
        # the worker. The marker proves the worker let it finish normally.
        self.change_job("spa", """
pid=$( (sleep 0.15 && touch finished) >/dev/null & echo $! )
for _ in {1..100}; do
    if ! kill -0 "$pid" 2>/dev/null; then
        test -f finished
        exit 0
    fi
    sleep 0.02
done
echo "orphan still visible during the step" >&2
exit 1
""")
        self.invoke("--no-publish", ok=True)

    def test_failing_step_keeps_its_exit_code(self):
        self.change_job("shell", "sleep 0.15; exit 37")
        self.invoke()
        self.assertIn("exited 37", next((self.root / "state").rglob("shell.log")).read_text())

    def detached_child(self):
        self.change_job("spa", f"""python3 - <<'END'
import subprocess, sys
subprocess.run([sys.executable, "-c", '''
import fcntl, os, time
with open("{self.root}/lock", "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    open("{self.root}/pid", "w").write(str(os.getpid()))
    time.sleep(25)
'''], start_new_session=True, check=True)
END
""")

    def check_child_stopped(self):
        pid = int((self.root / "pid").read_text())
        try:
            with (self.root / "lock").open() as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)

    def test_timeout_reaps_new_session(self):
        self.detached_child()
        self.config.write_text('{"timeout": 2}')
        self.invoke()
        self.check_child_stopped()

    def test_stop_over_ssh_reaps_new_session(self):
        self.detached_child()
        self.fake_ssh()
        remote = {"ssh": "fixture", "source": str(self.repo), "tiers": ["spa"]}
        self.config.write_text(json.dumps({"remote": [remote], "parallel": 1}))
        with subprocess.Popen(["scripts/full-tests.sh", self.sha], cwd=self.repo, env=self.env,
                              stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as process:
            for _ in range(150):
                if (self.root / "pid").exists() or process.poll() is not None:
                    break
                time.sleep(0.05)
            process.terminate()
            self.assertNotEqual(process.wait(timeout=12), 0)
            self.assertTrue((self.root / "pid").exists(), process.stderr.read())
        self.check_child_stopped()
        self.assertFalse((self.root / "ran").exists())
        self.assertFalse(self.posts.exists())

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
