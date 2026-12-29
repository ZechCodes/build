"""Build v1 conversations through the kit's real HTTP and WebSocket listener."""
import asyncio
import base64
import tempfile
import unittest
from pathlib import Path

import aiohttp

import serve
import stand_ins
from v1_wire import PROTOCOL, Fault, Rate, Wire

BLOCK = base64.b64encode(b"\x00\x30" * 960).decode()
TOOL = {
    "type": "function", "name": "create_task", "description": "File a task.",
    "parameters": {"type": "object", "additionalProperties": False, "required": ["title"],
                   "properties": {"title": {"type": "string"}}},
}


class Script(stand_ins.Helpers):
    has_own_profile = False

    def __init__(self, words, replies):
        super().__init__()
        self.words, self.actions = iter(words), iter(replies)
        self.tail, self.feed = None, 0

    async def start(self):
        pass

    async def stop(self):
        pass

    async def answers(self):
        return True

    async def meet(self):
        pass

    async def lost(self):
        await asyncio.Event().wait()

    def hear(self, sound):
        super().hear(sound)
        self.feed += 1
        if (plan := next(self.words, None)) is not None:
            self.tail, end = plan
            if end:
                self.finish()

    def finish(self):
        if self.tail is not None:
            text, self.tail = self.tail, None
            self.listener(text, True)

    def start_again(self):
        super().start_again()
        self.tail = None

    async def flush(self):
        self.finish()

    async def write(self, messages, **_):
        self.read.append([dict(message) for message in messages])
        action = next(self.actions, "-")
        if isinstance(action, tuple):
            text, pause = action
            yield "text", text
            await asyncio.sleep(pause)
        else:
            yield "text", action


class Listener:
    def __init__(self, test, scripts):
        self.test, self.scripts = test, iter(scripts)

    async def wait(self, runner):
        self.over.set()
        await runner

    async def start(self):
        folder = tempfile.TemporaryDirectory()
        self.test.addCleanup(folder.cleanup)
        self.socket = str(Path(folder.name) / "voice")
        self.service = serve.Service(self.open_helpers, lambda *a, **k: None, adapter="build")
        self.over = asyncio.Event()
        runner = asyncio.create_task(self.service.run({"socket": self.socket}, self.over))
        self.test.addAsyncCleanup(self.wait, runner)
        self.http = aiohttp.ClientSession("http://127.0.0.1", connector=aiohttp.UnixConnector(self.socket), trust_env=False)
        self.test.addAsyncCleanup(self.http.close)
        async with asyncio.timeout(2):
            while not self.service.ready:
                if runner.done():
                    runner.result()
                await asyncio.sleep(.01)
        return self

    def open_helpers(self, _):
        self.helper = next(self.scripts)
        return self.helper

    async def connect(self, tools=(), *, features=()):
        ws = await self.http.ws_connect("/v1/realtime", protocols=[PROTOCOL])
        self.test.addAsyncCleanup(ws.close)
        self.test.assertEqual((await receive(ws))["type"], "session.created")
        selected = ["tools", *features] if tools else list(features)
        await send(ws, "session.update", version=1, features=selected, tools=list(tools))
        self.test.assertEqual((await receive(ws))["type"], "session.updated")
        return ws


async def send(ws, kind, **fields):
    await ws.send_json({"type": kind, **fields})


async def receive(ws, timeout=2):
    return await ws.receive_json(timeout=timeout)


async def audible(ws):
    emitted = 0
    while (msg := await receive(ws))["type"] == "response.output_audio.delta":
        assert msg["start"] == emitted
        emitted += len(base64.b64decode(msg["delta"])) // 2
    assert msg["type"] == "response.done", msg
    return emitted, msg


class V1(unittest.IsolatedAsyncioTestCase):
    async def quiet(self, ws):
        with self.assertRaises(TimeoutError):
            await receive(ws, .12)

    async def test_gate_flush_and_a_gap_never_join_recognized_words(self):
        helper = Script([("lost", False), ("tail", False), ("fresh", False), ("again", True)], ["One.", "Two."])
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()

        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        await send(ws, "input.gap", at=960)
        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        await send(ws, "input.gate", open=False)
        await self.quiet(ws)
        self.assertEqual(helper.read, [])

        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=1920, audio=BLOCK)
        await self.quiet(ws)
        await send(ws, "input.gate", open=False)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        samples, done = await audible(ws)
        self.assertEqual(done["status"], "completed")
        self.assertGreater(samples, 0)
        self.assertEqual(helper.read[0][-1]["content"], "fresh")
        self.assertEqual(helper.feed, 3)
        await self.quiet(ws)

        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=2880, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 2})
        await audible(ws)
        self.assertEqual(helper.read[1][-1]["content"], "again")

    async def test_result_goes_to_the_model_and_arguments_can_be_corrected(self):
        helper = Script([("File an example", True)], ['create_task()', 'create_task(title="Example")', "Filed."])
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect([TOOL])
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)

        for number, args, output in (
            (1, {}, '{"error":"invalid_arguments","hint":"Use a title."}'),
            (2, {"title": "Example"}, '{"status":"filed","number":17}'),
        ):
            self.assertEqual(await receive(ws), {"type": "response.created", "turn": number})
            call = await receive(ws)
            self.assertEqual((call["type"], call["turn"], call["arguments"]), ("response.function_call_arguments.done", number, args))
            self.assertEqual(call["call_id"], f"call-{number}")
            self.assertEqual((await receive(ws))["status"], "completed")
            item = {"type": "function_call_output", "call_id": call["call_id"], "output": output}
            await send(ws, "conversation.item.create", item=item)
            await send(ws, "conversation.item.create", item=item)

        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 3})
        await audible(ws)
        self.assertIn('"error":"invalid_arguments"', helper.read[1][-1]["content"])
        self.assertIn('"status":"filed","number":17', helper.read[2][-1]["content"])
        await self.quiet(ws)
        self.assertEqual(len(helper.read), 3)

    async def test_dropped_update_and_gap_tail_do_not_taint_the_first_complete_request(self):
        helper = Script([("broken start", False), ("broken tail", True), ("clean request", True)],
                        ['create_task(title="Example")', "-"])
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect([TOOL], features=["announcements"])
        await send(ws, "announcement", text="Task 12 has one update.")
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        await send(ws, "input.gap", at=960)
        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        await send(ws, "input_audio_buffer.append", start=1920, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        call = await receive(ws)
        self.assertEqual((call["name"], call["arguments"]), ("create_task", {"title": "Example"}))
        self.assertEqual((await receive(ws))["status"], "completed")
        self.assertEqual([messages[-1]["content"] for messages in helper.read], ["clean request"])

    async def test_hold_retires_calls_and_releases_only_on_fresh_input(self):
        helper = Script([("first", True), ("held", True), ("fresh", True)], [('create_task(title="Example")\n', 8), "Fresh."])
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect([TOOL])
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        self.assertEqual((await receive(ws))["turn"], 1)
        call = await receive(ws)

        await send(ws, "session.hold", held=True)
        self.assertEqual(await receive(ws), {"type": "response.done", "turn": 1, "status": "cancelled"})
        await send(ws, "conversation.item.create", item={"type": "function_call_output", "call_id": call["call_id"], "output": '{"status":"unknown"}'})
        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        await send(ws, "session.hold", held=False)
        await self.quiet(ws)
        self.assertEqual(helper.feed, 2)
        await send(ws, "input_audio_buffer.append", start=1920, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 2})
        await audible(ws)
        self.assertEqual(helper.read[-1][-1]["content"], "fresh")

    async def test_muted_audio_is_refused_and_the_slot_is_released(self):
        helper = Script([], [])
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        await send(ws, "input.gate", open=False)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "error", "code": "protocol"})
        self.assertEqual((await ws.receive(timeout=2)).data, 1002)
        self.assertEqual(helper.feed, 0)
        async with asyncio.timeout(2):
            while listener.service.talking:
                await asyncio.sleep(.01)
        self.assertTrue(listener.service.ready)

    def test_rate_is_bounded_per_session(self):
        at = 0.0
        rate = Rate(lambda: at)
        for _ in range(1024):
            rate.take()
        with self.assertRaises(Fault):
            rate.take()
        at += 1
        for _ in range(128):
            rate.take()
        with self.assertRaises(Fault):
            rate.take()

    async def test_blocked_writer_has_a_one_second_deadline(self):
        class Blocked:
            async def send_str(self, _):
                await asyncio.Event().wait()

        with self.assertRaises(Fault) as failure:
            await asyncio.wait_for(Wire(Blocked()).send("response.created", turn=1), 1.5)
        self.assertEqual((failure.exception.code, failure.exception.close), ("slow_connection", 1011))
