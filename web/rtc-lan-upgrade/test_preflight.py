"""The fixture names what is missing before it creates any namespace."""

import os
from pathlib import Path
import tempfile
import unittest

import preflight


def program(directory, name, body="exit 0"):
    path = directory / name
    path.write_text(f"#!/bin/sh\n{body}\n")
    path.chmod(0o755)
    return path


class PreflightTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.shims = self.root / "shims"
        self.node = self.root / "node" / "bin"
        self.checkout = self.root / "checkout"
        for directory in [self.shims, self.node, *(self.checkout / path for path in preflight.PACKAGES)]:
            directory.mkdir(parents=True)
        for name in preflight.PROGRAMS:
            program(self.shims, name)
        self.chromium = program(self.root, "chromium")
        program(self.shims, "node", f"echo {self.node}/node")

    def run_preflight(self):
        return preflight.fixture_path(str(self.shims), self.checkout, self.chromium)

    def failure(self):
        with self.assertRaises(preflight.CannotStart) as raised:
            self.run_preflight()
        return str(raised.exception)

    def test_puts_the_real_node_and_python_ahead_of_version_manager_shims(self):
        directories = self.run_preflight().split(os.pathsep)
        self.assertEqual(directories, [str(self.node), str(Path(preflight.sys.executable).parent), str(self.shims)])

    def test_names_every_missing_program_and_package_at_once(self):
        for path in [self.shims / "nft", self.shims / "node", self.chromium]:
            path.unlink()
        (self.checkout / "spa/node_modules/vite").rmdir()
        message = self.failure()
        for expected in ["`nft`", "nftables", "`node`", str(self.chromium), "spa/node_modules/vite", "npm ci"]:
            self.assertIn(expected, message)
        self.assertNotIn("`ip`", message)

    def test_reports_why_a_node_launcher_does_not_run(self):
        program(self.shims, "node", "echo 'mise ERROR not trusted' >&2; exit 1")
        self.assertIn("mise ERROR not trusted", self.failure())

    def test_reports_refused_user_namespaces(self):
        program(self.shims, "unshare", "echo 'unshare failed: Operation not permitted' >&2; exit 1")
        message = self.failure()
        self.assertIn("user namespace", message)
        self.assertIn("Operation not permitted", message)


if __name__ == "__main__":
    unittest.main()
