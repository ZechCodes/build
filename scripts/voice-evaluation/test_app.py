"""python -m unittest test_app"""

import asyncio
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import app
from app import App, AppError

ANSWERS_ONCE = """#!/bin/sh
read command
echo '{"ok": "here"}'
exec sleep 60
"""


class HangingBrowserTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        node = Path(folder.name) / "node"
        node.write_text(ANSWERS_ONCE)
        node.chmod(0o755)
        servers = SimpleNamespace(issuer="", account={"email": ""}, ca="", run_dir=Path(folder.name), bridges=[])
        self.app = App(servers, node)
        await self.app.open()
        for limit in ("LONGEST_SECONDS", "CLOSING_SECONDS"):
            self.enterContext(patch.object(app, limit, 0.2))

    async def test_a_command_without_an_answer_fails_and_so_does_everything_after_it(self):
        self.assertEqual(await self.app.do("state"), "here")
        with self.assertRaisesRegex(AppError, "stop: no answer"):
            await self.app.do("stop")
        with self.assertRaisesRegex(AppError, "the browser stopped"):
            await self.app.do("state")
        await asyncio.wait_for(self.app.close(), 2)

    async def test_closing_does_not_wait_for_ever(self):
        await self.app.do("state")
        await asyncio.wait_for(self.app.close(), 2)
        self.assertIsNotNone(self.app.browser.returncode)


if __name__ == "__main__":
    unittest.main()
