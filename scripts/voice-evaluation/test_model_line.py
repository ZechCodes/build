"""python -m unittest test_model_line"""

import asyncio
import json
import unittest
from unittest.mock import patch

from aiohttp import ClientSession, WSServerHandshakeError, web
from aiohttp.test_utils import unused_port

from model_line import Exchange, ModelLine, others


def said(at, by, kind, **fields):
    return {"at": at, "by": by, "type": kind, **fields}


def call(at, call_id, name="list_agents", arguments="{}", turn=1):
    return said(at, "model", "response.function_call_arguments.done", call_id=call_id, name=name, arguments=arguments, turn=turn)


def output(at, call_id, text):
    return said(at, "bridge", "conversation.item.create",
                item={"type": "function_call_output", "call_id": call_id, "output": text})


STARTED = said(1, "model", "response.created", turn=1)
DONE = said(5, "model", "response.done", turn=1, response={"id": "r", "status": "completed"})


class ExchangeTest(unittest.TestCase):
    def test_reads_the_reply_the_calls_and_when_sound_began(self):
        exchange = Exchange([
            STARTED, call(2, "a", arguments='{"query":"shop"}'), DONE, output(6, "a", '{"rows":[]}'),
            said(7, "model", "response.created", turn=2),
            said(8, "model", "response.output_audio.delta", turn=2), said(9, "model", "response.output_audio.delta", turn=2),
            said(10, "model", "response.output_audio_transcript.done", transcript=" Nobody is. "),
            said(11, "model", "response.done", turn=2, response={})])
        self.assertEqual(exchange.reply, "Nobody is.")
        self.assertEqual(exchange.calls, [{"name": "list_agents", "arguments": {"query": "shop"}, "output": '{"rows":[]}'}])
        self.assertEqual(exchange.sound_after(0), 8)
        self.assertFalse(exchange.busy)

    def test_is_busy_while_a_reply_or_a_call_is_open(self):
        self.assertTrue(Exchange([STARTED]).busy)
        self.assertTrue(Exchange([STARTED, call(2, "a"), DONE]).busy)

    def test_is_busy_until_the_reply_that_follows_a_lookup(self):
        looked = [STARTED, call(2, "a"), DONE, output(6, "a", "{}")]
        self.assertTrue(Exchange(looked).busy)

    def test_the_reply_that_made_a_call_has_not_used_its_answer(self):
        looked = [STARTED, call(2, "a"), output(3, "a", "{}"), DONE]
        self.assertTrue(Exchange(looked).busy)
        answered = [said(7, "model", "response.created", turn=2), said(8, "model", "response.done", turn=2, response={})]
        self.assertFalse(Exchange(looked + answered).busy)

    def test_calls_the_model_dropped_are_not_waited_for(self):
        dropped = said(6, "model", "edgeinstant.function_calls.cancelled", call_ids=["a"])
        self.assertFalse(Exchange([STARTED, call(2, "a"), DONE, dropped]).busy)

    def test_has_no_reaction_before_the_model_starts(self):
        self.assertFalse(Exchange([said(1, "suite", "conversation.item.create")]).reacted_after(0))
        self.assertTrue(Exchange([STARTED]).reacted_after(0))


class OthersTest(unittest.TestCase):
    ROWS = """  sl  local_address rem_address   st tx_queue
   0: 0100007F:48B3 00000000:0000 0A 0
   1: 0100007F:A001 0100007F:48B3 01 0
   2: 0100007F:A002 0100007F:48B3 06 0
   3: 0200007F:A003 0100007F:48B3 01 0
   4: 0100007F:A004 0100007F:48B4 01 0
   5: 0100007F:48B3 0100007F:A001 01 0
   6: 0100007F:48B3 0100007F:A006 06 0
"""

    def test_sees_who_else_is_or_was_connected_to_the_model(self):
        self.assertEqual(others(18611, self.ROWS), {"0100007F:A001": True, "0100007F:A002": False, "0100007F:A006": False})


class ModelLineTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.model_heard, self.model_says = [], []
        self.model_status = 200
        app = web.Application()
        app.add_routes([web.get("/readyz", self.ready), web.get("/v1/realtime", self.realtime)])
        runner = web.AppRunner(app)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        model_port, line_port = unused_port(), unused_port()
        await web.TCPSite(runner, "127.0.0.1", model_port).start()
        self.line = ModelLine(f"http://127.0.0.1:{model_port}", line_port)
        await self.line.open()
        self.addAsyncCleanup(self.line.close)
        self.address = f"http://127.0.0.1:{line_port}"
        self.client = ClientSession()
        self.addAsyncCleanup(self.client.close)

    async def ready(self, _request):
        return web.Response(status=self.model_status)

    async def realtime(self, request):
        if self.model_status != 200:
            return web.Response(status=self.model_status)
        socket = web.WebSocketResponse()
        await socket.prepare(request)
        for message in self.model_says:
            await socket.send_json(message)
        async for message in socket:
            self.model_heard.append(json.loads(message.data))
            for reply in getattr(self, "answers", {}).get(self.model_heard[-1]["type"], []):
                await socket.send_json(reply)
        return socket

    async def test_passes_messages_both_ways_and_writes_them_down_without_sound(self):
        self.model_says = [{"type": "session.created"}, {"type": "response.output_audio.delta", "delta": "AAAA"},
                           {"type": "response.output_audio_transcript.delta", "delta": "Two"}]
        async with self.client.ws_connect(self.address + "/v1/realtime") as bridge:
            for said_by_model in self.model_says:
                self.assertEqual(await bridge.receive_json(timeout=2), said_by_model)
            await bridge.send_json({"type": "input_audio_buffer.append", "audio": "AAAA"})
            await bridge.send_json({"type": "session.update", "session": {"instructions": "Be kind."}})
            await self.until(lambda: len(self.model_heard) == 2)
        self.assertEqual(self.model_heard[0]["audio"], "AAAA")
        events = [{**event, "at": 0} for event in self.line.events]
        self.assertEqual(events, [{"at": 0, "by": "model", "type": "session.created"},
                                  {"at": 0, "by": "model", "type": "response.output_audio.delta"},
                                  {"at": 0, "by": "model", "type": "response.output_audio_transcript.delta", "delta": "Two"},
                                  {"at": 0, "by": "bridge", "type": "session.update", "session": {"instructions": "Be kind."}}])
        self.assertEqual(self.line.given, ["Be kind."])

    async def test_a_busy_model_is_busy_to_the_bridge_too(self):
        self.model_status = 503
        self.assertEqual((await self.client.get(self.address + "/readyz")).status, 503)
        with self.assertRaises(WSServerHandshakeError) as refused:
            await self.client.ws_connect(self.address + "/v1/realtime")
        self.assertEqual(refused.exception.status, 503)

    async def test_waits_while_the_model_is_still_ending_the_conversation_before(self):
        async with self.client.ws_connect(self.address + "/v1/realtime"):
            pass
        self.model_status = 503
        asyncio.get_running_loop().call_later(0.4, setattr, self, "model_status", 200)
        self.model_says = [{"type": "session.created"}]
        async with self.client.ws_connect(self.address + "/v1/realtime") as bridge:
            self.assertEqual(await bridge.receive_json(timeout=2), {"type": "session.created"})
        waited = self.line.events[0]
        self.assertEqual((waited["by"], waited["type"]), ("suite", "waited_for_model"))
        self.assertGreaterEqual(waited["milliseconds"], 300)

    async def test_gives_up_when_the_model_stays_busy(self):
        async with self.client.ws_connect(self.address + "/v1/realtime"):
            pass
        self.model_status = 503
        with patch("model_line.ENDING_SECONDS", 0.3), self.assertRaises(WSServerHandshakeError):
            await self.client.ws_connect(self.address + "/v1/realtime")

    async def test_typing_looks_like_speech_to_the_bridge_and_text_to_the_model(self):
        async with self.client.ws_connect(self.address + "/v1/realtime") as bridge:
            await self.line.type("Good morning.")
            self.assertEqual([(await bridge.receive_json(timeout=2))["type"] for _ in range(2)],
                             ["input_audio_buffer.speech_started", "input_audio_buffer.speech_stopped"])
            await self.until(lambda: len(self.model_heard) == 2)
        self.assertEqual(self.model_heard[0]["item"], {"type": "message", "role": "user",
                                                       "content": [{"type": "input_text", "text": "Good morning."}]})
        self.assertEqual(self.model_heard[1], {"type": "response.create"})
        self.assertEqual(self.line.given, [])

    async def test_asks_again_when_the_model_was_still_talking(self):
        self.answers = {"conversation.item.create": [
            {"type": "error", "error": {"code": "conversation_already_has_active_response"}},
            {"type": "response.done", "turn": 1}]}
        async with self.client.ws_connect(self.address + "/v1/realtime") as bridge:
            await self.line.type("And on Goblin?")
            await self.until(lambda: len(self.model_heard) == 3)
            heard = [(await bridge.receive_json(timeout=2))["type"] for _ in range(3)]
        self.assertEqual(self.model_heard[-1], {"type": "response.create"})
        self.assertNotIn("error", heard)

    async def test_typing_after_voice_hung_up_reaches_nobody(self):
        async with self.client.ws_connect(self.address + "/v1/realtime"):
            pass
        await self.until(lambda: self.line.bridge.closed and self.line.model.closed)
        await self.line.type("Is anybody there?")

    async def until(self, true):
        import asyncio
        for _ in range(200):
            if true():
                return
            await asyncio.sleep(0.01)
        self.fail("waited two seconds")


if __name__ == "__main__":
    unittest.main()
