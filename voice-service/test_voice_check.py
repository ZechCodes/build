# SPDX-License-Identifier: Apache-2.0
"""Run the installed command from a copy with no Build checkout or user state."""

import os
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent


class VoiceCheck(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="voice-check-")
        self.addCleanup(temp.cleanup)
        scratch = Path(temp.name)
        self.home = scratch / "home"
        self.home.mkdir(mode=0o700)
        self.package = scratch / "voice-service"
        shutil.copytree(
            ROOT, self.package, ignore=shutil.ignore_patterns("__pycache__")
        )
        self.socket = scratch / "s"
        self.env = {
            "HOME": str(self.home),
            "PATH": os.defpath,
            "LC_ALL": "C",
            "PYTHONDONTWRITEBYTECODE": "1",
        }

    def run_python(self, *args):
        return subprocess.run(
            [sys.executable, "-B", *map(str, args)],
            cwd=self.home,
            env=self.env,
            capture_output=True,
            text=True,
            timeout=45,
            check=False,
        )

    def check(self, *args):
        return self.run_python(
            self.package / "voice-check", "--socket", self.socket, *args
        )

    def run_peer(self, *args, checker_args=(), tcp=False):
        endpoint = ("--port", "0") if tcp else ("--socket", str(self.socket))
        with subprocess.Popen(
            [
                sys.executable,
                "-B",
                str(self.package / "check_peer.py"),
                *endpoint,
                *args,
            ],
            cwd=self.home,
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ) as peer:
            try:
                self.assertTrue(
                    select.select([peer.stdout], [], [], 5)[0], "peer did not start"
                )
                address = peer.stdout.readline().strip()
                if tcp:
                    self.assertRegex(address, r"^port=[1-9][0-9]*$")
                    return self.run_python(
                        self.package / "voice-check",
                        "--port",
                        address.split("=")[1],
                        *checker_args,
                    )
                self.assertEqual(address, "listening")
                return self.check(*checker_args)
            finally:
                peer.terminate()
                peer.wait(timeout=5)
                if not tcp:
                    self.socket.unlink(missing_ok=True)
                self.assertEqual(peer.stderr.read(), "")

    def assert_status(self, result, code, *lines):
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        self.assertEqual(result.stderr, "")
        for line in lines:
            self.assertIn(line, result.stdout)
        for private in (
            "PRIVATE_PAYLOAD",
            str(self.home),
            str(self.socket),
            "Sample message",
        ):
            self.assertNotIn(private, result.stdout)

    def test_minimal(self):
        result = self.run_peer("--features", "none")
        self.assert_status(
            result,
            0,
            "unsupported=tools,context,announcements,local_debug",
            "PASS discard_gap",
            "PASS hold_and_cancel",
            "PASS cut_during_and_after",
            "PASS reset",
            "PASS frame_boundary",
            "PASS fragmented_limit",
            "PASS duplicate_key",
        )

    def test_full_and_runtime_bindings(self):
        result = self.run_peer(
            "--features",
            "all",
            "--allow-local-debug",
            checker_args=("--allow-local-debug",),
            tcp=True,
        )
        self.assert_status(
            result,
            0,
            "PASS reverse_results",
            "PASS withdraw_and_cut",
            "PASS round_overflow_after_final",
            "PASS new_debug_session",
            "PASS context_announcement_debug",
        )

    def test_partial_and_consent(self):
        result = self.run_peer("--features", "announcements,local_debug")
        self.assert_status(
            result,
            2,
            "PASS context_announcement_debug",
            "INCONCLUSIVE local_debug",
            "--allow-local-debug",
        )
        result = self.run_peer("--features", "tools,context")
        self.assert_status(
            result, 0, "PASS context_announcement_debug", "PASS policy_denial"
        )

    def test_abbreviated_debug_consent_fails_before_network_io(self):
        for spelling in ("--a", "--allow-local-debu"):
            with (
                self.subTest(spelling=spelling),
                socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener,
            ):
                listener.bind(("127.0.0.1", 0))
                listener.listen()
                port = listener.getsockname()[1]
                result = self.run_python(
                    self.package / "voice-check",
                    "--port",
                    port,
                    "--scenario",
                    "new_debug_session",
                    spelling,
                )
                self.assertFalse(
                    select.select([listener], [], [], 0)[0],
                    "invalid consent contacted the listener",
                )
                self.assertEqual(result.returncode, 2)
                self.assertIn("invalid arguments", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_example_peer_rejects_abbreviated_debug_consent_before_binding(self):
        for spelling in ("--a", "--allow-local-debu"):
            with (
                self.subTest(spelling=spelling),
                subprocess.Popen(
                    [
                        sys.executable,
                        "-B",
                        str(self.package / "check_peer.py"),
                        "--socket",
                        str(self.socket),
                        "--features",
                        "local_debug",
                        spelling,
                    ],
                    cwd=self.home,
                    env=self.env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                ) as peer,
            ):
                try:
                    self.assertTrue(select.select([peer.stdout], [], [], 5)[0])
                    self.assertEqual(peer.stdout.readline(), "")
                    self.assertEqual(peer.wait(timeout=5), 2)
                    self.assertIn("unrecognized arguments", peer.stderr.read())
                    self.assertFalse(self.socket.exists())
                finally:
                    if peer.poll() is None:
                        peer.terminate()
                        peer.wait(timeout=5)
                    self.socket.unlink(missing_ok=True)

    def test_queued_reply_cannot_stand_in_for_fresh_input(self):
        for name in ("finish_pre_mute", "cut_during_and_after"):
            with self.subTest(name=name):
                scenario = ("--scenario", name)
                result = self.run_peer(*scenario, checker_args=scenario)
                self.assert_status(result, 0, f"PASS {name}")
                result = self.run_peer(
                    *scenario, "--fault", "early_fresh_reply", checker_args=scenario
                )
                self.assert_status(result, 1, f"FAIL {name}", "field=type")

    def test_violation_and_no_payloads(self):
        for fault, field in (
            ("echo", "features"),
            ("offset", "start"),
            ("binary", "frame.opcode"),
            ("gap", "type"),
            ("late_done", "type"),
            ("result", "call_ids"),
            ("size", "frame.size"),
            ("utf8", "frame.utf8"),
            ("wrong_close", "frame.close"),
            ("echo_tools", "tools"),
            ("early", "type"),
        ):
            with self.subTest(fault=fault):
                result = self.run_peer("--fault", fault)
                self.assert_status(result, 1, f"field={field}")

    def test_unavailable_busy_and_silent(self):
        self.assert_status(self.check(), 2, "INCONCLUSIVE readiness")
        self.assert_status(self.run_peer("--fault", "busy"), 2, "field=state")
        self.assert_status(
            self.run_peer("--fault", "silent"), 2, "INCONCLUSIVE minimal"
        )

    def test_idle_announcement_may_be_dropped(self):
        result = self.run_peer(
            "--features",
            "announcements",
            "--drop-idle",
            "--scenario",
            "context_announcement_debug",
            checker_args=("--scenario", "context_announcement_debug"),
        )
        self.assert_status(result, 0, "PASS context_announcement_debug")

    def test_stale_overflow_can_be_omitted(self):
        scenario = ("--scenario", "round_overflow_after_continuation")
        result = self.run_peer(*scenario, "--suppress-stale", checker_args=scenario)
        self.assert_status(result, 0, "PASS round_overflow_after_continuation")

    def test_stale_report_must_leave_the_continuation_live(self):
        scenario = ("--scenario", "round_overflow_after_continuation")
        for fault in ("lost_continuation", "wrong_overflow_turn"):
            with self.subTest(fault=fault):
                result = self.run_peer(
                    *scenario, "--fault", fault, checker_args=scenario
                )
                self.assert_status(result, 1, "FAIL round_overflow_after_continuation")

    def test_client_setup_deadline_and_recovery(self):
        scenario = ("--scenario", "setup_deadline")
        result = self.run_peer(
            *scenario, "--fault", "stall_setup", checker_args=scenario
        )
        self.assert_status(result, 0, "PASS setup_deadline")
        self.assertRegex(result.stdout, r"setup_deadline features=- ms=5[0-9]{3} ")

    def test_violation_wins_without_debug_consent(self):
        result = self.run_peer("--features", "all", "--fault", "echo")
        self.assert_status(result, 1, "INCONCLUSIVE local_debug", "FAIL minimal")

    def test_unsafe_socket(self):
        self.socket.symlink_to(self.home / "missing")
        self.assert_status(self.check(), 2, "field=socket.privacy")

    def test_manifest_drift(self):
        (self.package / "vectors.json").write_text("{}")
        self.assert_status(self.check(), 2, "field=manifest")


if __name__ == "__main__":
    unittest.main()
