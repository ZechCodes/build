"""Starting and stopping our own Dory: `python -m unittest test_own_dory`."""
import asyncio, types, unittest

from aiohttp import web

import own_dory


class OwnDoryTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self): self.over = asyncio.Event()

    async def start(self, answers=True):
        async def complete(request): return web.Response(text='data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n')

        async def run(*command, keep_output=True):
            self.command = command
            if answers:
                app = web.Application()
                app.add_routes([web.get("/health", lambda request: web.Response()), web.post("/v1/chat/completions", complete)])
                runner = web.AppRunner(app)
                await runner.setup()
                self.addAsyncCleanup(runner.cleanup)
                await web.UnixSite(runner, f"{command[2]}/dory.sock").start()
            else: self.over.set()
            return types.SimpleNamespace(returncode=None, wait=self.over.wait)

        self.helpers = own_dory.Helpers(lambda *_, **__: None)
        self.helpers.run = run
        await asyncio.wait_for(self.helpers.load_dory(), 2)

    async def test_it_waits_for_its_own_server_and_takes_its_folder_away(self):
        await self.start()
        self.assertEqual(self.command[0], own_dory.SERVER)
        folder = self.command[2]
        self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
        await self.helpers.stop()
        self.assertFalse(folder.exists())

    async def test_a_server_that_ends_at_once_is_said_to_have_failed(self):
        with self.assertRaisesRegex(RuntimeError, "didn't start"): await self.start(answers=False)
        await self.helpers.stop()
        self.assertFalse(self.command[2].exists())


if __name__ == "__main__": unittest.main()
