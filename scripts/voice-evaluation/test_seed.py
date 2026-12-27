"""python -m unittest test_seed"""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from seed import make_repository

SIGNER = """#!/bin/sh
echo called >> {calls}
cat > /dev/null
echo "[GNUPG:] SIG_CREATED " >&2
"""


class RepositoryTest(unittest.TestCase):
    """Whoever runs the suite may sign every commit, or run hooks of their own. Made-up commits get neither."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.calls = self.folder / "calls"
        signer = self.folder / "signer"
        signer.write_text(SIGNER.format(calls=self.calls))
        signer.chmod(0o755)
        self.signing = f"[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = {signer}\n[user]\n\tsigningkey = somebody\n"

    def commits_after(self, environment):
        with patch.dict(os.environ, environment):
            make_repository(self.folder / "harbor")
        return subprocess.run(["git", "log", "--format=%an <%ae>"], cwd=self.folder / "harbor", capture_output=True,
                              text=True, check=True).stdout

    def test_ignores_the_settings_of_the_person_running_it(self):
        (self.folder / ".gitconfig").write_text(self.signing)
        home = {"HOME": str(self.folder), "XDG_CONFIG_HOME": str(self.folder), "GIT_CONFIG_GLOBAL": str(self.folder / ".gitconfig")}
        self.assertEqual(self.commits_after(home), "Example <example@example.com>\n")
        self.assertFalse(self.calls.exists(), "a made-up commit was signed")

    def test_ignores_git_settings_in_the_environment(self):
        elsewhere = {"GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "commit.gpgsign", "GIT_CONFIG_VALUE_0": "true",
                     "GIT_CONFIG_KEY_1": "gpg.program", "GIT_CONFIG_VALUE_1": str(self.folder / "signer"),
                     "GIT_AUTHOR_NAME": "Somebody"}
        self.assertEqual(self.commits_after(elsewhere), "Example <example@example.com>\n")
        self.assertFalse(self.calls.exists(), "a made-up commit was signed")


if __name__ == "__main__":
    unittest.main()
