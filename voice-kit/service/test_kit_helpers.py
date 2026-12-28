"""The helpers of the service on its own: `python -m unittest test_kit_helpers`."""
import asyncio, json, os, struct, tempfile, unittest
from pathlib import Path

from aiohttp import web

import kit_helpers
from dory_helpers import Server
from ears import NAMES
from kit_helpers import Helpers
from prompts import STANDARD

FILE = Path(__file__).with_name("profiles") / "standard.json"


class ProfileTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.file = self.folder / "brief.json"
        self.write("Be brief.")

    def write(self, text):
        profile = json.loads(FILE.read_text())
        profile["prompt"][0]["text"] = text
        self.file.write_text(json.dumps(profile))
        self.file.chmod(0o600)

    def prompts(self, file):
        async def count(profile): return 2_000
        return kit_helpers.OneProfile(file, count, lambda *_, **__: None)

    async def test_without_a_file_it_is_standard(self):
        self.assertEqual((await self.prompts(None).current()).hash, STANDARD.hash)

    async def test_a_file_replaces_it_and_nothing_is_written_beside_the_file(self):
        found = await self.prompts(self.file).current()
        self.assertIn("Be brief.", found.rules)
        self.assertEqual(os.listdir(self.folder), ["brief.json"])

    async def test_what_is_wrong_with_the_file_leaves_the_last_good_one(self):
        prompts = self.prompts(self.file)
        await prompts.current()
        self.file.write_text("{")
        self.assertIn("Be brief.", (await prompts.current()).rules)
        self.assertTrue(prompts.trouble)

    async def test_a_missing_file_a_link_and_one_that_others_can_change_are_refused(self):
        link = self.folder / "link.json"
        link.symlink_to(self.file)
        for file in (self.folder / "none.json", self.folder / "none" / "brief.json", link):
            prompts = self.prompts(file)
            self.assertEqual((await prompts.current()).id, "standard", file.name)
            self.assertTrue(prompts.trouble)
        self.file.chmod(0o622)
        self.assertEqual((await self.prompts(self.file).current()).id, "standard")


class Pipe:
    def __init__(self): self.stdin, self.got = self, b""
    def write(self, data): self.got += data


class HelpersTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.socket = f"{folder.name}/chat.sock"
        self.asked = []
        for name, value in {"EVERY": .02}.items():
            self.addCleanup(setattr, kit_helpers, name, getattr(kit_helpers, name))
            setattr(kit_helpers, name, value)

    def helpers(self):
        helpers = Helpers(lambda *_, **__: None, Server(self.socket), "alba")
        self.addAsyncCleanup(helpers.stop)
        return helpers

    async def serve(self):
        async def complete(request):
            self.asked.append((await request.json())["messages"][0]["content"])
            return web.Response(text='data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n')
        async def healthy(_): return web.Response()
        app = web.Application()
        app.add_routes([web.get("/health", healthy), web.post("/v1/chat/completions", complete)])
        runner = web.AppRunner(app)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        await web.UnixSite(runner, self.socket).start()
        return runner

    async def test_it_listens_with_nemotron(self): self.assertEqual(self.helpers().kind, "nemotron")

    async def test_it_doesnt_wait_for_the_chat_server_and_has_it_read_the_rules_each_time_it_comes(self):
        helpers = self.helpers()
        await asyncio.wait_for(helpers.load_dory(), 1)
        self.assertFalse(await helpers.answers())
        for times in (1, 2):
            runner = await self.serve()
            await helpers.meet()
            self.assertEqual(self.asked, [STANDARD.rules] * 2 * times)
            gone = asyncio.create_task(helpers.lost())
            await asyncio.sleep(.1)
            self.assertFalse(gone.done())
            await runner.cleanup()
            await asyncio.wait_for(gone, 2)

    async def test_nothing_of_a_conversation_is_left_for_the_next(self):
        helpers = self.helpers()
        helpers.ears = Pipe()
        helpers.favour(["Paper Mill"])
        await helpers.remember("The user has 1 device: Attic.")
        helpers.ears.got = b""
        helpers.leave()
        self.assertEqual((helpers.names, helpers.devices.text), ([], ""))
        self.assertEqual(helpers.ears.got, struct.pack("<I", NAMES | 2) + b"[]")

    async def test_the_log_can_say_which_program_ended(self):
        helpers = self.helpers()
        self.assertEqual(await helpers.gone(), {})
        helpers.ears = await asyncio.create_subprocess_exec("/usr/bin/sleep", "9")
        self.addCleanup(helpers.ears.kill)
        helpers.speech = await asyncio.create_subprocess_exec("/usr/bin/sh", "-c", "sleep .2; exit 3")
        self.assertEqual(await helpers.gone(), {"speech": 3})


if __name__ == "__main__": unittest.main()
