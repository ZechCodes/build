"""The program against a stand-in for EdgeIn's server: `python -m unittest test_front`."""
import asyncio, json, socket, tempfile, unittest
from pathlib import Path

import aiohttp
from aiohttp import web

import front as program


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Upstream:
    """Answers one conversation at a time, as EdgeIn's server does, and repeats what it is sent."""

    def __init__(self, path): self.path, self.status, self.busy, self.got, self.ended = path, 200, False, [], asyncio.Event()

    async def start(self):
        async def readyz(_): return web.Response(status=self.status, text="ready")
        async def realtime(request):
            if self.busy: return web.Response(status=503)
            self.busy = True
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            self.ws = ws
            await ws.send_str('{"type": "session.created",  "odd":"spacing"}')
            async for m in ws:
                self.got.append(m.data)
                await ws.send_str(m.data) if isinstance(m.data, str) else await ws.send_bytes(m.data)
            self.busy = False
            self.ended.set()
            return ws
        app = web.Application()
        app.add_routes([web.get("/readyz", readyz), web.get("/v1/realtime", realtime)])
        self.runner = web.AppRunner(app, shutdown_timeout=.2)
        await self.runner.setup()
        await web.UnixSite(self.runner, str(self.path)).start()


class Loud:
    """A mode that marks each message with the way it went."""

    def __init__(self, to_app, to_model, note):
        self.to_app, self.to_model, self.note, self.closed = to_app, to_model, note, False
    async def from_app(self, m):
        if m.get("type") == "break": raise ValueError("the user's words")
        await self.to_model({**m, "down": True})
    async def from_model(self, m):
        self.note("passed", tool="search", said="open the vault", count=2)
        await self.to_app({**m, "up": True})
    async def close(self): self.closed = True


class Alone:
    """A mode that needs no EdgeIn. It repeats what it is sent, and ends when it is told to."""

    def __init__(self, to_app, to_model, note):
        self.to_app, self.to_model, self.over, self.closed = to_app, to_model, asyncio.Event(), False
    async def from_app(self, m):
        if m["type"] == "break": self.over.set()
        await self.to_app(m)
    async def run(self):
        await self.over.wait()
        raise RuntimeError("the user's words")
    async def close(self): self.closed = True


class FrontTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.root = Path(self.folder.name)
        self.up = Upstream(self.root / "edge.sock")
        await self.up.start()
        self.modes = []
        await self.launch()
        self.http = aiohttp.ClientSession()

    async def launch(self):
        def open_mode(name, *a):
            self.modes.append((Alone if program.MODES[name].alone else Loud)(*a))
            return self.modes[-1]
        self.port, self.page = free_port(), free_port()
        self.front = program.Front(self.root / "edge.sock", self.root / "state", self.page, open_mode)
        self.front.parts = lambda name: (Loud, None)
        await self.front.start(self.port)

    async def asyncTearDown(self):
        await self.http.close()
        await self.front.stop()
        await self.up.runner.cleanup()
        self.folder.cleanup()

    def talk(self, **kw): return self.http.ws_connect(f"http://127.0.0.1:{self.port}/v1/realtime?model=x", **kw)
    async def ready(self):
        async with self.http.get(f"http://127.0.0.1:{self.port}/readyz") as r: return r.status
    async def choose(self, mode, status=200, **headers):
        async with self.http.post(f"http://127.0.0.1:{self.page}/mode", json={"mode": mode}, headers=headers) as r:
            self.assertEqual(r.status, status)
            return await r.json() if status == 200 else None
    def log(self): return [json.loads(x) for x in (self.root / "state/log.jsonl").read_text().splitlines()]

    async def test_todays_mode_passes_everything_on_unchanged(self):
        self.assertEqual(await self.ready(), 200)
        async with self.talk() as ws:
            self.assertEqual((await ws.receive()).data, '{"type": "session.created",  "odd":"spacing"}')
            for sent in ('{"b":1,   "a": "\\u00e9 é"}', "not json", "x" * 200_000):
                await ws.send_str(sent)
                self.assertEqual((await ws.receive()).data, sent)
            await ws.send_bytes(b"\0\1")
            self.assertEqual((await ws.receive()).data, b"\0\1")
        await asyncio.wait_for(self.up.ended.wait(), 2)
        self.assertEqual(self.modes, [])

    async def test_busy_and_not_ready_reach_the_bridge(self):
        async with self.talk():
            with self.assertRaises(aiohttp.WSServerHandshakeError) as e: await self.talk()
            self.assertEqual(e.exception.status, 503)
        self.up.status = 503
        self.assertEqual(await self.ready(), 503)
        await self.up.runner.cleanup()
        self.assertEqual(await self.ready(), 503)
        with self.assertRaises(aiohttp.WSServerHandshakeError) as e: await self.talk()
        self.assertEqual(e.exception.status, 503)

    async def test_both_sides_end_together(self):
        async with self.talk() as ws:
            await ws.receive()
            await self.up.ws.close(code=1011)
            self.assertEqual((await ws.receive()).type, aiohttp.WSMsgType.CLOSE)
            self.assertEqual(ws.close_code, 1011)

    async def test_other_sites_are_refused(self):
        with self.assertRaises(aiohttp.WSServerHandshakeError) as e: await self.talk(headers={"Origin": "http://example.test"})
        self.assertEqual(e.exception.status, 403)
        await self.choose("seven", 403, Origin="http://example.test")
        await self.choose("seven", 403, Host="example.test")
        await self.choose("seven", 403, **{"Sec-Fetch-Site": "cross-site"})
        async with self.http.post(f"http://127.0.0.1:{self.page}/mode", data='{"mode":"seven"}') as r: self.assertEqual(r.status, 415)
        await self.choose("nonsense", 400)
        self.assertEqual(self.front.choice.get(), "today")

    async def test_a_choice_applies_to_the_next_conversation_and_survives_a_restart(self):
        async with self.talk() as ws:
            await ws.receive()
            now = await self.choose("seven")
            self.assertTrue(now["talking"])
            await ws.send_str("{}")
            self.assertEqual((await ws.receive()).data, "{}")
        await self.front.stop()
        await self.launch()
        await asyncio.wait_for(self.front.starting["seven"], 2)
        self.assertEqual(await self.ready(), 200)
        await asyncio.wait_for(self.up.ended.wait(), 2)
        async with self.talk() as ws:
            self.assertEqual((await ws.receive_json())["up"], True)
            await ws.send_str('{"n":1}')
            self.assertEqual(await ws.receive_json(), {"n": 1, "down": True, "up": True})
        await asyncio.sleep(.1)
        self.assertTrue(self.modes[0].closed)

    async def test_a_mode_that_fails_ends_the_conversation_and_the_log_holds_no_words(self):
        await self.choose("seven")
        await asyncio.wait_for(self.front.starting["seven"], 2)
        async with self.talk() as ws:
            await ws.receive()
            await ws.send_str('{"type":"break"}')
            self.assertEqual((await asyncio.wait_for(ws.receive(), 2)).type, aiohttp.WSMsgType.CLOSE)
        await asyncio.sleep(.1)
        text = (self.root / "state/log.jsonl").read_text()
        self.assertNotIn("vault", text)
        self.assertNotIn("words", text)
        self.assertEqual([x["event"] for x in self.log()], ["chosen", "began", "passed", "mode_failed", "ended"])
        self.assertEqual(self.log()[3]["kind"], "ValueError")
        self.assertEqual((self.root / "state/log.jsonl").stat().st_mode & 0o777, 0o600)

    async def test_the_words_are_kept_beside_the_log_under_the_same_number(self):
        await self.choose("seven")
        await self.front.starting["seven"]
        async with self.talk() as ws:
            await ws.receive()
            await ws.send_str('{"type":"break"}')
            await ws.receive()
        await asyncio.sleep(.1)
        kept = [json.loads(line) for line in (self.root / "state/transcripts.jsonl").read_text().splitlines()]
        self.assertEqual([(e["conversation"], e["event"]) for e in kept], [(1, "began"), (1, "passed"), (1, "mode_failed"), (1, "failed"), (1, "ended")])
        self.assertEqual(kept[3]["error"], "the user's words")
        self.assertEqual([e["conversation"] for e in self.log()[1:]], [1] * 4)
        self.assertNotIn("the user's words", (self.root / "state/log.jsonl").read_text())

    async def test_two_modes_with_the_same_helpers_share_them(self):
        """Dory fits on the graphics card once, and takes long to load."""
        class Shared:
            made, stopped = [], []
            def __init__(self, *_): self.made.append(self); self.modes = []
            def choose(self, mode): self.modes.append(mode)
            async def start(self): await asyncio.sleep(.05)
            async def stop(self): self.stopped.append(self)
            def alive(self): return self not in self.stopped
        class Other(Shared): made, stopped = [], []
        self.front.parts = lambda name: (Loud, {"dory": Shared, "plain": Shared, "needle": Other}.get(name))
        async def chosen(mode):
            await self.choose(mode)
            while not self.front.ready(mode): await asyncio.sleep(.01)
        await self.choose("dory")   # Another choice before it is loaded.
        await chosen("plain")
        await chosen("dory")
        await chosen("plain")
        self.assertEqual((len(Shared.made), Shared.stopped, Shared.made[0].modes[-1]), (1, [], "plain"))
        await chosen("needle")
        self.assertEqual((len(Shared.stopped), len(Other.made)), (1, 1))
        await chosen("plain")
        self.assertEqual((len(Shared.made), Shared.made[1].modes[-1], len(Other.stopped)), (2, "plain", 1))

    async def test_a_mode_that_is_not_there_says_so(self):
        def missing(name): raise LookupError("This mode isn't installed.")
        self.front.parts = missing
        await self.choose("needle")
        await asyncio.sleep(.05)
        self.assertEqual(await self.ready(), 503)
        async with self.http.get(f"http://127.0.0.1:{self.page}/mode") as r: self.assertEqual((await r.json())["trouble"], "This mode isn't installed.")

    async def test_a_mode_can_work_without_edgein(self):
        await self.up.runner.cleanup()
        await self.choose("dory")
        await asyncio.sleep(.05)
        self.assertEqual(await self.ready(), 200)
        async with self.talk() as ws:
            self.assertIsNone(self.modes[0].to_model)
            await ws.send_json({"type": "hello"})
            self.assertEqual(await ws.receive_json(), {"type": "hello"})
            with self.assertRaises(aiohttp.WSServerHandshakeError) as e: await self.talk()
            self.assertEqual(e.exception.status, 503)
            await ws.send_json({"type": "break"})
            while (await ws.receive()).type is not aiohttp.WSMsgType.CLOSE: pass
            self.assertEqual(ws.close_code, 1011)
        await asyncio.sleep(.05)
        self.assertTrue(self.modes[0].closed)
        self.assertEqual([e["why"] for e in self.log() if e["event"] == "ended"], ["mode_failed"])
        self.assertNotIn("words", (self.root / "state/log.jsonl").read_text())

    async def test_a_full_disk_neither_ends_a_conversation_nor_keeps_the_next_one_out(self):
        await self.choose("dory")
        await self.front.starting["dory"]
        self.front.note.close()
        self.front.note = program.Log("/dev/full")
        for _ in range(2):
            async with self.talk() as ws:
                for _ in range(200): self.front.note("tried")
                await ws.send_json({"type": "hello"})
                self.assertEqual(await ws.receive_json(), {"type": "hello"})
            await asyncio.sleep(.1)
        self.assertFalse(self.front.talking)


if __name__ == "__main__": unittest.main()
