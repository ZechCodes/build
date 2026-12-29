"""Build v1 conversations through the kit's real HTTP and WebSocket listener."""
import asyncio
import base64
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import aiohttp

import serve
import stand_ins
from v1_audio import Input
from v1_plain import MISSING_AUDIO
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
        self.loss_reply = "-"
        self.loss_started = asyncio.Event()
        self.delay_loss = None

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
        if messages[-1]["content"].startswith("[Some microphone audio"):
            self.loss_started.set()
            if self.delay_loss:
                await self.delay_loss.wait()
            action = self.loss_reply
        else:
            action = next(self.actions, "-")
        if isinstance(action, tuple):
            text, pause = action
            yield "text", text
            await asyncio.sleep(pause)
        else:
            yield "text", action


class PendingSound:
    needed = 0

    def __init__(self, samples=960, *, ready=False):
        self.size, self.samples = samples, 0
        self.started, self.release = asyncio.Event(), asyncio.Event()
        self.stopped = False
        if ready:
            self.release.set()

    def stop(self):
        self.stopped = True

    async def __aiter__(self):
        self.started.set()
        await self.release.wait()
        if not self.stopped:
            self.samples = self.size
            yield b"\x01\x10" * self.samples


class Listener:
    def __init__(self, test, scripts, *, debug=None):
        self.test, self.scripts = test, iter(scripts)
        self.debug = debug

    async def wait(self, runner):
        self.over.set()
        await runner

    async def start(self):
        folder = tempfile.TemporaryDirectory()
        self.test.addCleanup(folder.cleanup)
        self.socket = str(Path(folder.name) / "voice")
        self.service = serve.Service(self.open_helpers, lambda *a, **k: None, adapter="build", debug=self.debug)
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

    async def connect(self, tools=(), *, features=(), debug_id=None):
        ws = await self.http.ws_connect("/v1/realtime", protocols=[PROTOCOL])
        self.test.addAsyncCleanup(ws.close)
        self.test.assertEqual((await receive(ws))["type"], "session.created")
        selected = ["tools", *features] if tools else list(features)
        debug_fields = {"debug_id": debug_id} if debug_id is not None else {}
        await send(ws, "session.update", version=1, features=selected, tools=list(tools), **debug_fields)
        updated = await receive(ws)
        self.test.assertEqual(updated["type"], "session.updated")
        self.test.assertEqual(updated.get("debug_id"), debug_id)
        return ws


async def send(ws, kind, **fields):
    await ws.send_json({"type": kind, **fields})


async def receive(ws, timeout=2):
    return await ws.receive_json(timeout=timeout)


async def audible(ws, start=0):
    emitted = start
    while (msg := await receive(ws))["type"] == "response.output_audio.delta":
        assert msg["start"] == emitted
        emitted += len(base64.b64decode(msg["delta"])) // 2
    assert msg["type"] == "response.done", msg
    return emitted - start, msg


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
        self.assertEqual(helper.spoken, [])

        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=1920, audio=BLOCK)
        await self.quiet(ws)
        await send(ws, "input.gate", open=False)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        samples, done = await audible(ws)
        self.assertEqual(done["status"], "completed")
        self.assertGreater(samples, 0)
        self.assertEqual(helper.read[-1][-1]["content"], "fresh")
        self.assertEqual(helper.feed, 3)
        await self.quiet(ws)

        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=2880, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 2})
        await audible(ws)
        self.assertEqual(helper.read[-1][-1]["content"], "again")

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
        self.assertEqual(helper.read[-1][-1]["content"], "clean request")

    async def test_open_mic_loss_lets_plain_ask_for_a_repeat_before_a_clean_request(self):
        helper = Script([("damaged beginning", False), ("damaged ending", True), ("clean request", True)],
                        ["Fresh reply."])
        helper.loss_reply = 'Could you repeat that?\ncreate_task(title="Unrequested")'
        helper.lasts = .04
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect([TOOL])
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        await send(ws, "input.gap", at=960)
        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        samples, done = await audible(ws)
        self.assertGreater(samples, 0)
        self.assertEqual(done, {"type": "response.done", "turn": 1, "status": "completed"})
        self.assertIn("repeat", helper.read[0][-1]["content"])
        self.assertNotIn("damaged", helper.read[0][-1]["content"])
        await self.quiet(ws)  # Give the app time to play the single 40 ms block.

        await send(ws, "input_audio_buffer.append", start=1920, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 2})
        await audible(ws)
        self.assertEqual(helper.read[-1][-1]["content"], "clean request")
        self.assertEqual(helper.spoken, ["Could you repeat that?", "Fresh reply."])
        self.assertFalse(any("damaged" in message["content"] for prompt in helper.read for message in prompt))

    async def test_open_mic_accepts_the_first_answer_when_no_damaged_tail_finishes(self):
        helper = Script([("damaged beginning", False), None, ("first intact request", True)], ["Fresh reply."])
        helper.loss_reply = "Could you repeat that?"
        helper.delay_loss = asyncio.Event()
        helper.lasts = .04
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        await send(ws, "input.gap", at=960)
        await asyncio.wait_for(helper.loss_started.wait(), 2)
        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        await self.quiet(ws)
        loss_generation = helper.starts
        helper.delay_loss.set()

        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        _, done = await audible(ws)
        self.assertEqual(done["status"], "completed")
        await self.quiet(ws)
        await send(ws, "input_audio_buffer.append", start=1920, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 2})
        await audible(ws)
        self.assertEqual(helper.read[-1][-1]["content"], "first intact request")
        self.assertEqual(helper.starts, loss_generation + 1)

    def test_a_completed_repeat_does_not_reset_a_newer_gap(self):
        helper = Script([], [])
        heard = Input(helper, self.fail, self.fail)
        heard.gap()
        earlier_loss = heard.loss
        heard.gap()
        newer_loss, generation = heard.loss, helper.starts

        heard.repeat_emitted(earlier_loss)
        self.assertIs(heard.loss, newer_loss)
        self.assertEqual(helper.starts, generation)

    async def test_muting_allows_the_loss_reply_to_finish(self):
        helper = Script([("damaged beginning", False)], [])
        helper.loss_reply = "Could you repeat that?"
        helper.delay_loss = asyncio.Event()
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        await send(ws, "input.gap", at=960)
        await asyncio.wait_for(helper.loss_started.wait(), 2)

        await send(ws, "input.gate", open=False)
        await self.quiet(ws)
        helper.delay_loss.set()
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        samples, done = await audible(ws)
        self.assertGreater(samples, 0)
        self.assertEqual(done, {"type": "response.done", "turn": 1, "status": "completed"})
        self.assertEqual(helper.spoken, ["Could you repeat that?"])

    async def test_a_new_press_supersedes_a_loss_reply_before_it_opens_a_turn(self):
        helper = Script([("damaged beginning", False), ("damaged ending", False), ("clean request", True)],
                        ["Fresh reply."])
        helper.loss_reply = "Could you repeat that?"
        helper.delay_loss = asyncio.Event()
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        await send(ws, "input.gap", at=960)
        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        await asyncio.wait_for(helper.loss_started.wait(), 2)

        await send(ws, "input.gate", open=False)
        await self.quiet(ws)
        await send(ws, "input.gate", open=True)
        await self.quiet(ws)
        helper.delay_loss.set()
        await send(ws, "input_audio_buffer.append", start=1920, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        await audible(ws)
        await self.quiet(ws)
        self.assertEqual(helper.read[-1][-1]["content"], "clean request")
        self.assertEqual(helper.spoken, ["Fresh reply."])
        self.assertFalse(any("damaged" in message["content"] for prompt in helper.read for message in prompt))

    async def test_fresh_press_keeps_the_socket_when_the_worker_wakes_during_cancellation(self):
        model_active, model_finished, worker_waiting = asyncio.Event(), asyncio.Event(), asyncio.Event()
        original_sleep = asyncio.sleep

        class WaitingModel(Script):
            async def write(self, messages, **kwargs):
                if messages[-1]["content"] == MISSING_AUDIO:
                    asyncio.current_task().add_done_callback(lambda _: model_finished.set())
                    model_active.set()
                    await asyncio.Event().wait()
                async for piece in super().write(messages, **kwargs):
                    yield piece

        async def wake_before_cleanup(delay, result=None):
            worker = asyncio.current_task().get_coro().__qualname__ == "Conversation.work"
            if worker and model_active.is_set() and not model_finished.is_set():
                worker_waiting.set()
                await model_finished.wait()
                return result
            return await original_sleep(delay, result)

        helper = WaitingModel([("damaged beginning", False), ("fresh request", True)], ["Fresh reply."])
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        with patch.object(asyncio, "sleep", wake_before_cleanup):
            await send(ws, "input.gate", open=True)
            await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
            await send(ws, "input.gap", at=960)
            await asyncio.wait_for(worker_waiting.wait(), 2)
            await send(ws, "input.gate", open=False)
            await send(ws, "input.gate", open=True)
            await asyncio.wait_for(model_finished.wait(), 2)
            await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
            self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
            samples, done = await audible(ws)
            self.assertGreater(samples, 0)
            self.assertEqual(done, {"type": "response.done", "turn": 1, "status": "completed"})
        self.assertEqual(helper.spoken, ["Fresh reply."])
        self.assertEqual(helper.read[-1][-1]["content"], "fresh request")
        await self.quiet(ws)

    async def test_cancelling_a_repeat_still_surfaces_a_backend_failure(self):
        class FailingModel(Script):
            async def write(self, messages, **kwargs):
                if messages[-1]["content"] == MISSING_AUDIO:
                    self.loss_started.set()
                    try:
                        await asyncio.Event().wait()
                    except asyncio.CancelledError as error:
                        raise RuntimeError("the backend failed during cleanup") from error
                async for piece in super().write(messages, **kwargs):
                    yield piece

        helper = FailingModel([("damaged beginning", False)], [])
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        await send(ws, "input.gap", at=960)
        await asyncio.wait_for(helper.loss_started.wait(), 2)
        await send(ws, "input.gate", open=False)
        await send(ws, "input.gate", open=True)
        self.assertEqual(await receive(ws), {"type": "error", "code": "backend_unavailable"})
        self.assertEqual((await ws.receive(timeout=2)).data, 1011)

    async def test_a_new_press_cuts_an_audible_loss_reply(self):
        helper = Script([("damaged beginning", False), ("clean request", True)], ["Fresh reply."])
        helper.loss_reply = ("Could you repeat that?\n", 8)
        helper.lengths["Could you repeat that?"] = .32
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        await send(ws, "input.gap", at=960)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        audio = await receive(ws)
        self.assertEqual((audio["type"], audio["turn"]), ("response.output_audio.delta", 1))

        await send(ws, "input.gate", open=False)
        await send(ws, "input.gate", open=True)
        while (message := await receive(ws))["type"] == "response.output_audio.delta":
            self.assertEqual(message["turn"], 1)
        self.assertEqual(message, {"type": "playback.stop", "turn": 1})
        await send(ws, "conversation.item.truncate", turn=1, played_samples=0)
        self.assertEqual(await receive(ws), {"type": "response.done", "turn": 1, "status": "cancelled"})

        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 2})
        await audible(ws)
        self.assertEqual(helper.read[-1][-1]["content"], "clean request")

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

    async def test_hold_stops_synthesis_before_its_first_block(self):
        sound = PendingSound()
        helper = Script([("first", True)], ["Old reply."])
        helper.speak = lambda _: sound
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        await asyncio.wait_for(sound.started.wait(), 2)

        await send(ws, "session.hold", held=True)
        self.assertEqual(await receive(ws), {"type": "response.done", "turn": 1, "status": "cancelled"})
        sound.release.set()
        await self.quiet(ws)
        self.assertTrue(sound.stopped)

    async def test_hold_release_does_not_relabel_old_speech_as_a_fresh_reply(self):
        old, fresh = PendingSound(), PendingSound(ready=True)
        helper = Script([("first", True), ("second", True), ("third", True)], ["Old reply.", "-", "Fresh reply."])
        helper.speak = {"Old reply.": old, "Fresh reply.": fresh}.__getitem__
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        await asyncio.wait_for(old.started.wait(), 2)
        await send(ws, "session.hold", held=True)
        self.assertEqual(await receive(ws), {"type": "response.done", "turn": 1, "status": "cancelled"})

        await send(ws, "session.hold", held=False)
        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 2})
        old.release.set()
        self.assertEqual(await receive(ws), {"type": "response.done", "turn": 2, "status": "completed"})
        await self.quiet(ws)
        await send(ws, "input_audio_buffer.append", start=1920, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 3})
        samples, done = await audible(ws)
        self.assertEqual((samples, done["turn"], done["status"]), (960, 3, "completed"))
        self.assertTrue(old.stopped)
        self.assertTrue(fresh.started.is_set())

    async def test_hold_drops_sub_block_pcm_before_a_fresh_reply(self):
        tail, pending, fresh = PendingSound(480, ready=True), PendingSound(), PendingSound(ready=True)
        helper = Script([("first", True), ("fresh", True)], [("Short reply.\nLonger reply.\n", 8), "Fresh reply."])
        helper.speak = {"Short reply.": tail, "Longer reply.": pending, "Fresh reply.": fresh}.__getitem__
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        await asyncio.wait_for(pending.started.wait(), 2)
        self.assertEqual(tail.samples, 480)
        await send(ws, "session.hold", held=True)
        self.assertEqual(await receive(ws), {"type": "response.done", "turn": 1, "status": "cancelled"})
        pending.release.set()
        await self.quiet(ws)

        await send(ws, "session.hold", held=False)
        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 2})
        samples, done = await audible(ws)
        self.assertEqual((samples, done["turn"], done["status"]), (960, 2, "completed"))
        self.assertTrue(pending.stopped)

    async def test_hold_discards_input_already_waiting_for_a_playback_cut_receipt(self):
        old = PendingSound(7680, ready=True)
        fresh = PendingSound(ready=True)
        helper = Script([("first", True), ("before hold", True), ("fresh", True)], ["Old reply.", "Fresh reply."])
        helper.speak = {"Old reply.": old, "Fresh reply.": fresh}.__getitem__
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect()
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        await audible(ws)

        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "playback.stop", "turn": 1})
        await send(ws, "session.hold", held=True)
        await send(ws, "session.hold", held=False)
        await send(ws, "conversation.item.truncate", turn=1, played_samples=0)
        await self.quiet(ws)

        await send(ws, "input_audio_buffer.append", start=1920, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 2})
        samples, done = await audible(ws)
        self.assertEqual((samples, done["turn"], done["status"]), (960, 2, "completed"))
        self.assertEqual([messages[-1]["content"] for messages in helper.read], ["first", "fresh"])

    async def test_cancel_of_a_previous_turn_leaves_the_next_turns_synthesis_live(self):
        old, pending = PendingSound(7680, ready=True), PendingSound()
        helper = Script([("first", True)], ['Old reply.\ncreate_task(title="Example")', "New reply."])
        helper.speak = {"Old reply.": old, "New reply.": pending}.__getitem__
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect([TOOL])
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 1})
        call = None
        while (message := await receive(ws))["type"] != "response.done":
            if message["type"] == "response.function_call_arguments.done":
                call = message["call_id"]
        self.assertIsNotNone(call)
        await send(ws, "conversation.item.create", item={"type": "function_call_output", "call_id": call, "output": '{"status":"filed"}'})
        self.assertEqual(await receive(ws), {"type": "response.created", "turn": 2})
        await asyncio.wait_for(pending.started.wait(), 2)

        await send(ws, "response.cancel", turn=1)
        await self.quiet(ws)
        pending.release.set()
        samples, done = await audible(ws)
        self.assertEqual((samples, done["turn"], done["status"]), (960, 2, "completed"))
        self.assertFalse(pending.stopped)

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
