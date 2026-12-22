"""Under scripts/heavy-build.sh the qualification keeps the gated target and job cap."""

import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


runner = load("qualification_runner_heavy", "run.py")
fixture = load("qualification_fixture_heavy", "fixture.py")

GATED = {
    "BUILD_HEAVY_CARGO_TARGET_DIR": "/heavy/cargo-target/proj/checkout",
    "CARGO_TARGET_DIR": "/heavy/cargo-target/proj/checkout",
    "CARGO_BUILD_JOBS": "1",
    "CARGO_INCREMENTAL": "0",
    "CARGO_PROFILE_DEV_DEBUG": "line-tables-only",
    "CARGO_PROFILE_TEST_DEBUG": "line-tables-only",
}
HEAVY_KEYS = ("BUILD_HEAVY_CARGO_TARGET_DIR", "BUILD_HEAVY_POLICY", "XDG_CONFIG_HOME")


def without_heavy_environment():
    return {key: value for key, value in os.environ.items() if key not in HEAVY_KEYS}


class GatedEnvironment(unittest.TestCase):
    def test_gated_run_keeps_the_gate_target_and_cargo_limits(self):
        run_dir = Path("/scratch/run-x")
        with patch.dict(os.environ, {**without_heavy_environment(), **GATED}, clear=True):
            env = runner.base_environment(run_dir)
        for key, value in GATED.items():
            self.assertEqual(env[key], value, key)

    def test_ungated_run_keeps_its_scratch_target(self):
        with patch.dict(os.environ, without_heavy_environment(), clear=True):
            env = runner.base_environment(Path("/scratch/run-x"))
        self.assertEqual(env["CARGO_TARGET_DIR"], str(runner.SCRATCH / "target"))
        self.assertEqual(env["CARGO_BUILD_JOBS"], "8")
        self.assertNotIn("BUILD_HEAVY_CARGO_TARGET_DIR", env)

    def test_the_machine_policy_survives_the_disposable_home(self):
        # The run swaps HOME, which would hide the policy from the rustc guard.
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            policy = home / ".config/build/heavy-build.conf"
            policy.parent.mkdir(parents=True)
            policy.write_text("HEAVY_ROOT=/unused\n")
            with patch.dict(os.environ, {**without_heavy_environment(), "HOME": str(home)}, clear=True):
                env = runner.base_environment(home / "run-x")
            self.assertEqual(env["BUILD_HEAVY_POLICY"], str(policy))
            with patch.dict(os.environ, {**without_heavy_environment(), "HOME": directory + "/none"}, clear=True):
                self.assertNotIn("BUILD_HEAVY_POLICY", runner.base_environment(home / "run-x"))

    def test_binary_must_come_from_the_gated_target_when_gated(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gated, scratch = root / "gated", root / "scratch"
            for target in (gated, scratch / "target"):
                target.mkdir(parents=True)
                (target / "build-bridge").write_text("disposable executable fixture\n")
                (target / "build-bridge").chmod(0o700)
            environ = {**without_heavy_environment(), "BUILD_HEAVY_CARGO_TARGET_DIR": str(gated)}
            with patch.dict(os.environ, environ, clear=True), patch.object(runner, "SCRATCH", scratch):
                self.assertEqual(runner.qualification_binary(str(gated / "build-bridge")), gated / "build-bridge")
                with self.assertRaises(ValueError):
                    runner.qualification_binary(str(scratch / "target/build-bridge"))

    def test_terminal_fixture_reads_the_lib_test_from_the_gated_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gated, scratch = root / "gated", root / "scratch"
            name = "build_bridge-0123456789abcdef"
            for deps in (gated / "debug/deps", scratch / "target/debug/deps"):
                deps.mkdir(parents=True)
                (deps / name).write_text("test executable\n")
            environ = {**without_heavy_environment(), "BUILD_HEAVY_CARGO_TARGET_DIR": str(gated)}
            with patch.dict(os.environ, environ, clear=True):
                self.assertEqual(fixture.lib_test_binary(gated / "debug/deps" / name, scratch),
                                 (gated / "debug/deps" / name).resolve())
                with self.assertRaises(ValueError):
                    fixture.lib_test_binary(scratch / "target/debug/deps" / name, scratch)
            with patch.dict(os.environ, without_heavy_environment(), clear=True):
                self.assertEqual(fixture.lib_test_binary(scratch / "target/debug/deps" / name, scratch),
                                 (scratch / "target/debug/deps" / name).resolve())


if __name__ == "__main__":
    unittest.main()
