"""Starting Dory: `python -m unittest test_dory_helpers`."""
import types, unittest

from aiohttp import web

import dory_words as D
from dory_helpers import ASIDE, MAIN, Helpers


class StartTest(unittest.IsolatedAsyncioTestCase):
    async def test_dory_has_read_its_rules_in_both_places_before_the_mode_is_ready(self):
        asked = []

        async def complete(request):
            asked.append(await request.json())
            return web.Response(text='data: {"choices":[{"delta":{"content":"Hi"}}],"timings":{"prompt_n":5}}\n\n')

        async def run(name, folder, *settings, keep_output=True):
            app = web.Application()
            app.add_routes([web.get("/health", lambda request: web.Response()), web.post("/v1/chat/completions", complete)])
            self.runner = web.AppRunner(app)
            await self.runner.setup()
            await web.UnixSite(self.runner, f"{folder}/dory.sock").start()
            return types.SimpleNamespace(returncode=None)

        helpers = Helpers(lambda *_, **__: None)
        helpers.run = run
        await helpers.load_dory()
        self.assertEqual([(one["id_slot"], one["max_tokens"]) for one in asked], [(MAIN, 1), (ASIDE, 1)])
        # What a conversation begins with is the same, so only the user's devices are left to read.
        for one in asked: self.assertTrue(D.told([{"name": "Workshop"}]).startswith(one["messages"][0]["content"]))
        await helpers.stop()
        await self.runner.cleanup()


if __name__ == "__main__": unittest.main()
