"""The service on its own, with stand-ins for what it needs: `python -m unittest test_serve`."""
import asyncio, json, socket, tempfile, unittest
from pathlib import Path

import aiohttp

import serve
import stand_ins
from notes import CappedLog


class Helpers(stand_ins.Helpers):
    """`chat` says whether the chat server is there, and `up` whether the programs run."""
    has_own_profile = False

    def __init__(self, chat):
        super().__init__()
        self.chat, self.met, self.stopped, self.refuses = chat, 0, False, 0

    async def start(self): pass
    async def stop(self): self.stopped = True
    async def gone(self): return {"ears": 134}
    async def answers(self): return self.chat.is_set()

    async def meet(self):
        if self.refuses:
            self.refuses -= 1
            raise RuntimeError("the user's words")
        self.met += 1

    async def lost(self):
        while self.chat.is_set(): await asyncio.sleep(.01)


class ServeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder, self.all, self.chat = Path(folder.name), [], asyncio.Event()
        self.chat.set()
        again, serve.AGAIN = serve.AGAIN, .05
        self.addCleanup(setattr, serve, "AGAIN", again)
        self.note = CappedLog(self.folder / "log.jsonl")
        self.addCleanup(self.note.close)

    def open_helpers(self, _):
        self.all.append(Helpers(self.chat))
        return self.all[-1]

    async def serve(self, port=None):
        self.over = asyncio.Event()
        self.service = serve.Service(self.open_helpers, self.note, port)
        at = {"port": port} if port else {"socket": str(self.folder / "service.sock")}
        self.running = asyncio.create_task(self.service.run(at, self.over))
        async def end():
            self.over.set()
            await self.running
        self.addAsyncCleanup(end)
        self.http = aiohttp.ClientSession(f"http://127.0.0.1:{port}" if port else "http://127.0.0.1",
                                          connector=None if port else aiohttp.UnixConnector(at["socket"]))
        self.addAsyncCleanup(self.http.close)
        await asyncio.sleep(.05)

    async def status(self, path="/readyz", method="GET", **headers):
        async with self.http.request(method, path, headers=headers) as r: return r.status

    async def state(self):
        async with self.http.get("/state") as r: return await r.json()

    async def until(self, true):
        async with asyncio.timeout(5):
            while not await true(): await asyncio.sleep(.01)

    async def ready(self): return await self.status() == 200

    def events(self): return [json.loads(line) for line in (self.folder / "log.jsonl").read_text().splitlines()]

    async def test_a_conversation_begins_as_with_edgein_and_only_one_at_a_time(self):
        await self.serve()
        await self.until(self.ready)
        async with self.http.ws_connect("/v1/realtime") as ws:
            created = json.loads((await ws.receive(timeout=5)).data)
            self.assertEqual(created["type"], "session.created")
            self.assertIn("owns_calls", json.dumps(created))
            self.assertTrue((await self.state())["talking"])
            with self.assertRaises(aiohttp.WSServerHandshakeError) as refused: await self.http.ws_connect("/v1/realtime")
            self.assertEqual(refused.exception.status, 503)
        async def free(): return not (await self.state())["talking"]
        await self.until(free)
        async with self.http.ws_connect("/v1/realtime") as ws: await ws.receive(timeout=5)

    async def test_it_waits_for_the_chat_server_and_takes_it_back_after_it_was_gone(self):
        self.chat.clear()
        await self.serve()
        self.assertEqual(await self.status(), 503)
        self.assertEqual((await self.state())["waits_for"], "chat")
        self.chat.set()
        await self.until(self.ready)
        self.chat.clear()
        async def away(): return not await self.ready()
        await self.until(away)
        self.chat.set()
        await self.until(self.ready)
        self.assertEqual((len(self.all), self.all[0].met), (1, 2))   # The other helpers stayed.

    async def test_a_conversation_ends_with_the_chat_server(self):
        await self.serve()
        await self.until(self.ready)
        async with self.http.ws_connect("/v1/realtime") as ws:
            await ws.receive(timeout=5)
            self.chat.clear()
            async for _ in ws: pass
            self.assertEqual(ws.close_code, 1011)
        async def written(): return ("ended", "chat_left") in [(one["event"], one.get("why")) for one in self.events()]
        await self.until(written)

    async def test_a_dead_helper_ends_the_conversation_and_all_are_started_again(self):
        await self.serve()
        await self.until(self.ready)
        async with self.http.ws_connect("/v1/realtime") as ws:
            await ws.receive(timeout=5)
            self.all[0].up = False
            async for _ in ws: pass
            self.assertEqual(ws.close_code, 1011)
        await self.until(self.ready)
        self.assertEqual((len(self.all), self.all[0].stopped), (2, True))
        self.assertEqual([one["ears"] for one in self.events() if one["event"] == "helpers_failed"], [134])

    async def test_a_chat_server_that_refuses_is_asked_again_and_the_log_has_no_words(self):
        opened = self.open_helpers
        def refusing(note):
            helpers = opened(note)
            helpers.refuses = 2
            return helpers
        self.open_helpers = refusing
        await self.serve()
        await self.until(self.ready)
        self.assertEqual([one["event"] for one in self.events()], ["helpers_ready", "chat_failed", "chat_failed", "ready"])
        self.assertNotIn("words", (self.folder / "log.jsonl").read_text())

    async def test_while_it_rests_no_conversation_begins(self):
        await self.serve()
        await self.until(self.ready)
        async with self.http.ws_connect("/v1/realtime") as ws:
            await ws.receive(timeout=5)
            self.assertEqual(await self.status("/rest", "POST"), 409)
        async def rests(): return await self.status("/rest", "POST") == 200
        await self.until(rests)
        self.assertEqual(await self.status(), 503)
        self.service.rests_until = 0.0
        self.assertEqual(await self.status(), 200)

    async def test_pages_in_a_browser_are_refused(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        await self.serve(port)
        await self.until(self.ready)
        for headers in ({"Origin": f"http://127.0.0.1:{port}"}, {"Origin": "null"}, {"Host": f"evil.example:{port}"}, {"Sec-Fetch-Site": "same-origin"}):
            for path in ("/readyz", "/state", "/v1/realtime"): self.assertEqual(await self.status(path, **headers), 403, headers)

    async def test_stopping_the_service_ends_the_conversation_and_the_helpers(self):
        await self.serve()
        await self.until(self.ready)
        ws = await self.http.ws_connect("/v1/realtime")
        await ws.receive(timeout=5)
        self.over.set()
        async for _ in ws: pass
        self.assertEqual(ws.close_code, 1001)
        await asyncio.wait_for(self.running, 5)
        self.assertTrue(self.all[0].stopped)
        self.assertFalse((self.folder / "service.sock").exists())


class LogTest(unittest.TestCase):
    def test_the_log_never_takes_more_than_two_files(self):
        with tempfile.TemporaryDirectory() as folder:
            note = CappedLog(Path(folder) / "log.jsonl", most=500)
            for number in range(100): note("tried", number=number)
            note.close()
            files = sorted(Path(folder).iterdir())
            self.assertEqual([file.name for file in files], ["log.jsonl", "log.jsonl.1"])
            for file in files:
                self.assertLess(file.stat().st_size, 600)
                self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(files[0].read_text().splitlines()[-1])["number"], 99)


if __name__ == "__main__": unittest.main()
