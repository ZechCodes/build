"""Starting Dory: `python -m unittest test_dory_helpers`."""
import asyncio, json, tempfile, types, unittest
from pathlib import Path

from aiohttp import web

from dory_helpers import ASIDE, MAIN, Helpers
from dory_memory import Memory
from prompts import STANDARD


async def template(request): return web.json_response({"prompt": "\n".join(m["content"] for m in (await request.json())["messages"])})
async def tokenize(request): return web.json_response({"tokens": (await request.json())["content"].split()})


class StartTest(unittest.IsolatedAsyncioTestCase):
    moved = False   # Does its address send everything on to another one?

    async def start(self, *routes, state=None, refuses=None):
        """Starts Dory, and tells what it was asked to write."""
        asked = []

        async def complete(request):
            if self.moved: raise web.HTTPTemporaryRedirect("/elsewhere")
            asked.append(await request.json())
            if refuses and refuses in asked[-1]["messages"][0]["content"]: return web.Response(status=400)
            return web.Response(text='data: {"choices":[{"delta":{"content":"Hi"}}],"timings":{"prompt_n":5}}\n\n')

        async def run(name, folder, *settings, keep_output=True):
            app = web.Application()
            app.add_routes([web.get("/health", lambda request: web.Response()), web.post("/v1/chat/completions", complete), *routes])
            runner = web.AppRunner(app)
            await runner.setup()
            self.addAsyncCleanup(runner.cleanup)
            await web.UnixSite(runner, f"{folder}/dory.sock").start()
            return types.SimpleNamespace(returncode=None)

        helpers = Helpers(lambda *_, **__: None, state)
        helpers.run = run
        self.addAsyncCleanup(helpers.stop)
        await helpers.load_dory()
        return helpers, asked

    async def test_dory_has_read_its_rules_in_both_places_before_the_mode_is_ready(self):
        helpers, asked = await self.start()
        self.assertEqual([(one["id_slot"], one["max_tokens"]) for one in asked], [(MAIN, 1), (ASIDE, 1)])
        for one in asked: self.assertEqual(one["messages"], [{"role": "system", "content": STANDARD.rules}])
        self.assertEqual(await helpers.profile(), STANDARD)

    async def test_it_has_also_read_the_devices_it_remembers_just_as_the_first_conversation_will_send_them(self):
        with tempfile.TemporaryDirectory() as state:
            helpers, _ = await self.start(state=Path(state))
            await helpers.remember("The user has 1 device: Attic.")
            _, asked = await self.start(state=Path(state))
            memory = Memory()
            memory.begin(STANDARD, "The user has 1 device: Attic.")
            rules = [{"role": "system", "content": STANDARD.rules}]
            self.assertEqual([one["messages"] for one in asked[:2]], [rules] * 2)  # The mode is ready as soon as it was before.
            await self.until(lambda: len(asked) == 4)
            self.assertEqual([(one["id_slot"], one["messages"]) for one in asked[2:]], [(MAIN, memory.to_warm_up()), (ASIDE, memory.to_warm_up())])

    async def test_what_the_user_said_never_goes_on_to_another_address(self):
        went_on = []
        async def moved(_): raise web.HTTPTemporaryRedirect("/elsewhere")
        async def elsewhere(request):
            went_on.append(await request.json())
            return web.json_response({"tokens": []})
        helpers, _ = await self.start(web.post("/tokenize", moved), web.post("/elsewhere", elsewhere))
        self.moved = True
        with self.assertRaisesRegex(RuntimeError, "307"): await helpers.ask("tokenize", content="the user's words")
        with self.assertRaisesRegex(RuntimeError, "307"):
            async for _ in helpers.write([{"role": "user", "content": "the user's words"}]): pass
        self.assertEqual(went_on, [])

    async def until(self, true):
        async with asyncio.timeout(2):
            while not true(): await asyncio.sleep(.01)

    async def test_profiles_are_still_watched_if_what_it_remembers_is_too_much_for_dory(self):
        with tempfile.TemporaryDirectory() as state:
            helpers, _ = await self.start(state=Path(state))
            await helpers.remember("The user has 1 device: Attic.")
            helpers, asked = await self.start(state=Path(state), refuses="1 device: Attic")
            await self.until(lambda: len(asked) == 3)
            await asyncio.sleep(.05)
            self.assertFalse(helpers.watching.done())

    async def test_it_begins_with_the_profile_that_is_chosen_in_the_folder_and_counts_its_tokens(self):
        with tempfile.TemporaryDirectory() as made:
            state, folder = Path(made) / "state", Path(made) / "voice-dory"
            state.mkdir()
            (folder / "profiles").mkdir(parents=True)
            (state / "prompts").write_text(f"{folder}\n")
            (folder / "active.json").write_text('{"format": 1, "profile": "mine"}')
            (folder / "profiles/mine.json").write_text(json.dumps(
                {"format": 1, "prompt": [{"id": "tools", "title": "", "text": "Be a pirate."}], "tools": [], "examples": [{"user": "ahoy", "agent": "Ahoy, matey."}], "notes": []}))
            helpers, asked = await self.start(web.post("/apply-template", template), web.post("/tokenize", tokenize), state=state)
            self.assertTrue(asked[0]["messages"][0]["content"].startswith("Be a pirate."))
            it = await helpers.profile()
            self.assertEqual((it.id, it.tokens), ("mine", len(it.rules.split()) + 3))
            self.assertEqual(json.loads((folder / "status.json").read_text())["tokens"], it.tokens)

    async def test_a_request_is_not_lost_when_dory_closes_an_idle_connection(self):
        """Dory's server does so after 5 s, which can be just as the next request is sent."""
        async def answer_once(reader, writer):
            head = (await reader.readuntil(b"\r\n\r\n")).lower()
            if b"content-length: " in head: await reader.readexactly(int(head.partition(b"content-length: ")[2].split()[0]))
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
            await reader.read(1)
            writer.close()

        async def run(name, folder, *settings, keep_output=True):
            self.server = await asyncio.start_unix_server(answer_once, f"{folder}/dory.sock")
            return types.SimpleNamespace(returncode=None)

        helpers = Helpers(lambda *_, **__: None)
        helpers.run = run
        self.addAsyncCleanup(helpers.stop)
        await asyncio.wait_for(helpers.load_dory(), 2)
        for _ in range(3): self.assertEqual([part async for part in helpers.write([])], [("done", {})])
        self.server.close()


if __name__ == "__main__": unittest.main()
