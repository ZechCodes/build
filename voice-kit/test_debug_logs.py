"""Exercise both log families using disposable state and no running services."""
import fcntl
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent / "service"))

KIT = Path(__file__).resolve().with_name("voice-kit")


class DebugLogs(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.home = self.base / "home"
        self.home.mkdir(mode=0o700)
        self.bridge = self.home / ".local/state/build-dev"
        self.bridge.mkdir(mode=0o700, parents=True)
        self.install = self.home / "kit-install"
        self.kit = self.install / "desk/state"
        self.kit.mkdir(mode=0o700, parents=True)
        self.write(self.kit.parent / "voice-kit.json", json.dumps({"bridge": str(self.bridge)}).encode())
        self.bridge_logs = self.bridge / "voice-logs"
        self.kit_logs = self.kit / "logs"
        self.export_dir = self.home / "exports"
        self.export_dir.mkdir(mode=0o700)
        self.export = self.export_dir / "debug.jsonl"

    def cli(self, *args):
        return subprocess.run([sys.executable, "-B", str(KIT), "logs", *map(str, args)],
                              env={"HOME": str(self.home), "PATH": os.defpath},
                              capture_output=True, check=False)

    def write(self, path, content):
        with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as file:
            file.write(content)

    def seed(self, directory, writer):
        directory.mkdir(mode=0o700)
        rows = [json.dumps({"session_id": "fixture_session", "writer": writer, "rotation": rotation}).encode() + b"\n"
                for rotation in (2, 1, 0)]
        for suffix, row in zip((".2", ".1", ""), rows, strict=True):
            self.write(directory / f"voice.jsonl{suffix}", row)
        return b"".join(rows)

    def test_show_export_and_delete_both_writers_and_every_rotation(self):
        wanted = self.seed(self.bridge_logs, "bridge") + self.seed(self.kit_logs, "kit")
        extra = self.kit_logs / "unrelated.txt"
        self.write(extra, b"keep this")
        args = ("desk", "--folder", self.install)
        shown = self.cli("show", *args)
        self.assertEqual((shown.returncode, shown.stdout), (0, wanted), shown.stderr)
        self.assertIn(os.fsencode(self.bridge_logs), shown.stderr)
        self.assertIn(os.fsencode(self.kit_logs), shown.stderr)
        result = self.cli("export", *args, "--output", self.export)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(os.fsencode(self.bridge_logs), result.stderr)
        self.assertEqual(self.export.read_bytes(), wanted)
        self.assertEqual(stat.S_IMODE(self.export.stat().st_mode), 0o600)
        erased = self.cli("delete", *args)
        self.assertEqual(erased.returncode, 0, erased.stderr)
        self.assertIn(os.fsencode(self.bridge_logs), erased.stderr)
        self.assertEqual(list(self.bridge_logs.iterdir()), [])
        self.assertEqual(list(self.kit_logs.iterdir()), [extra])
        self.assertEqual(self.cli("show", *args).stdout, b"")
        self.assertEqual(self.cli("delete", *args).returncode, 0)

    def test_bridge_only_does_not_require_an_install_or_runtime(self):
        wanted = self.seed(self.bridge_logs, "bridge_only")
        (self.bridge_logs / "voice.jsonl").unlink()
        (self.bridge_logs / "voice.jsonl.1").unlink()
        wanted = wanted.splitlines(keepends=True)[0]
        neighbor = self.bridge / "bridge-settings.json"
        self.write(neighbor, b"neighbor")
        bridge_only = ("--channel", "dev")
        self.assertEqual(self.cli("show", *bridge_only).stdout, wanted)
        self.assertEqual(self.cli("export", "--bridge-folder", self.bridge, "--output", self.export).returncode, 0)
        self.assertEqual(self.export.read_bytes(), wanted)
        self.assertEqual(self.cli("delete", *bridge_only).returncode, 0)
        self.assertEqual(list(self.bridge_logs.iterdir()), [])
        self.assertEqual(neighbor.read_bytes(), b"neighbor")
        self.assertEqual(self.cli("show", "--channel", "production").returncode, 0)
        self.assertFalse((self.home / ".build").exists())

    def test_unsafe_source_blocks_all_read_export_and_delete(self):
        self.seed(self.bridge_logs, "bridge")
        self.kit_logs.mkdir(mode=0o700)
        outside = self.base / "do-not-touch"
        self.write(outside, b"outside\n")
        chosen = self.kit_logs / "voice.jsonl"
        args = ("desk", "--folder", self.install)
        for from_outside in (lambda: chosen.symlink_to(outside), lambda: os.link(outside, chosen),
                             lambda: os.mkfifo(chosen, 0o600), lambda: chosen.touch(mode=0o644)):
            with self.subTest(kind=from_outside):
                from_outside()
                shown = self.cli("show", *args)
                self.assertNotEqual(shown.returncode, 0)
                self.assertEqual(shown.stdout, b"")
                self.assertNotEqual(self.cli("export", *args, "--output", self.export).returncode, 0)
                self.assertNotEqual(self.cli("delete", *args).returncode, 0)
                self.assertFalse(self.export.exists())
                self.assertEqual(len(list(self.bridge_logs.iterdir())), 3)
                chosen.unlink()
        self.assertEqual(outside.read_bytes(), b"outside\n")

    def test_log_directory_and_ancestor_symlinks_are_refused(self):
        private = self.home / "other"
        self.seed(private, "should_stay_private")
        self.bridge_logs.symlink_to(private, target_is_directory=True)
        self.assertNotEqual(self.cli("delete", "--channel", "dev").returncode, 0)
        self.assertEqual(len(list(private.iterdir())), 3)
        self.bridge_logs.unlink()
        self.seed(self.bridge_logs, "bridge")
        alias = self.home / "alias"
        alias.symlink_to(self.bridge.parent, target_is_directory=True)
        self.assertNotEqual(self.cli("show", "--bridge-folder", alias / self.bridge.name).returncode, 0)
        self.assertNotEqual(self.cli("show", "desk", "--folder", self.install / ".." / self.install.name).returncode, 0)

    def test_exports_exclusively_to_an_explicit_owner_only_path(self):
        self.seed(self.bridge_logs, "bridge")
        args = ("export", "--channel", "dev", "--output")
        self.write(self.export, b"existing")
        public = self.home / "public"
        public.mkdir(mode=0o755)
        link = self.export_dir / "link.jsonl"
        link.symlink_to(self.export)
        for target in (self.export, public / "out.jsonl", link, "relative.jsonl", self.bridge_logs / "out.jsonl"):
            with self.subTest(target=target):
                self.assertNotEqual(self.cli(*args, target).returncode, 0)
        self.assertEqual(self.export.read_bytes(), b"existing")
        self.assertFalse((public / "out.jsonl").exists())
        self.assertFalse((self.bridge_logs / "out.jsonl").exists())

    def test_export_failure_removes_any_partially_written_file(self):
        from installer import logs

        self.seed(self.bridge_logs, "bridge")
        options = SimpleNamespace(id=None, folder=None, channel=None, bridge_folder=str(self.bridge),
                                  log_action="export", output=self.export)
        with redirect_stderr(io.StringIO()) as diagnostic, patch("installer.logs.os.fsync", side_effect=OSError("hidden")):
            self.assertEqual(logs.run(options), 1)
        self.assertFalse(self.export.exists())
        self.assertNotIn("hidden", diagnostic.getvalue())

    def test_cli_coordinates_with_bridge_writer_lock(self):
        self.seed(self.bridge_logs, "bridge")
        lock = os.open(self.bridge_logs, os.O_DIRECTORY | os.O_RDONLY)
        self.addCleanup(os.close, lock)
        fcntl.flock(lock, fcntl.LOCK_SH)
        self.assertEqual(self.cli("show", "--channel", "dev").returncode, 0)
        self.assertNotEqual(self.cli("delete", "--channel", "dev").returncode, 0)
        fcntl.flock(lock, fcntl.LOCK_EX)
        self.assertNotEqual(self.cli("show", "--channel", "dev").returncode, 0)
        self.assertEqual(len(list(self.bridge_logs.iterdir())), 3)

    def test_writer_is_idle_when_not_live_and_rotates_three_private_files(self):
        import debug_files

        debug_files.append(self.kit, b"off\n", lambda: False, limit=4)
        self.assertFalse(self.kit_logs.exists())
        for row in (b"one\n", b"two\n", b"new\n", b"end\n"):
            debug_files.append(self.kit, row, lambda: True, limit=4)
        self.assertEqual(stat.S_IMODE(self.kit_logs.stat().st_mode), 0o700)
        self.assertEqual(sorted(path.name for path in self.kit_logs.iterdir()), ["voice.jsonl", "voice.jsonl.1", "voice.jsonl.2"])
        for suffix, row in zip((".2", ".1", ""), (b"two\n", b"new\n", b"end\n"), strict=True):
            file = self.kit_logs / f"voice.jsonl{suffix}"
            self.assertEqual(file.read_bytes(), row)
            self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)

        self.assertEqual(self.cli("delete", "desk", "--folder", self.install).returncode, 0)
        debug_files.append(self.kit, b"old\n", lambda: False, limit=4)
        self.assertEqual(list(self.kit_logs.iterdir()), [])

    def test_write_failure_and_in_flight_revocation_roll_back(self):
        import debug_files

        debug_files.append(self.kit, b"prior\n", lambda: True)
        active = self.kit_logs / "voice.jsonl"
        real_write = os.write
        live = True

        def revoke(fd, pending):
            nonlocal live
            written = real_write(fd, pending)
            live = False
            return written

        with patch("debug_files.os.write", side_effect=revoke):
            debug_files.append(self.kit, b"discarded\n", lambda: live)
        self.assertEqual(active.read_bytes(), b"prior\n")

        def partial(fd, pending):
            real_write(fd, pending[:2])
            raise OSError("fixed diagnostic test")

        with patch("debug_files.os.write", side_effect=partial), self.assertRaises(OSError):
            debug_files.append(self.kit, b"failed\n", lambda: True)
        self.assertEqual(active.read_bytes(), b"prior\n")


if __name__ == "__main__":
    unittest.main()
