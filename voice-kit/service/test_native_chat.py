"""Native Chat Completions through the real v1 listener with replaceable speech helpers."""
import asyncio
import json
import tempfile
import unittest
from pathlib import Path

from aiohttp import web

from test_v1 import BLOCK, TOOL, Listener, Script, audible, receive, send
from native_chat import Client
from native_profile import Profiles
from v1_native import Native

OTHER = {**TOOL, "name": "send_instruction"}
SPEECH = 'Literal create_task(title="Example").  Declined or uncertain.'
RESULTS = ('{"error":"declined"}', '{"status":"unknown","hint":"May have happened."}')


def completed(message, reason="stop"):
    return {"choices": [{"index": 0, "message": {"role": "assistant", **message}, "finish_reason": reason}]}


def event(delta, reason=None):
    return {"choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}


def fragment(index, *, id=None, **function):
    return {"index": index, **({"id": id, "type": "function"} if id else {}), "function": function}


class Backend:
    """Only ordinary Chat Completions requests are accepted."""
    def __init__(self, replies):
        self.replies, self.requests = iter(replies), []
        self.started, self.release = asyncio.Event(), asyncio.Event()

    async def send(self, request):
        body = await request.json()
        if set(body) - {"model", "messages", "stream", "max_tokens", "tools"} or body["model"] != "fixture":
            raise web.HTTPBadRequest()
        self.requests.append(body)
        output = next(self.replies)
        if isinstance(output, dict):
            return web.json_response(output)
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        for item in output:
            if item is None:
                self.started.set()
                await self.release.wait()
                break
            data = ("data: " + json.dumps(item) + "\r\n\r\n").encode()
            for at in range(0, len(data), 17):
                await response.write(data[at:at + 17])
        return response

    async def start(self, test, *, socket=True):
        app = web.Application()
        app.router.add_post("/v1/chat/completions", self.send)
        runner = web.AppRunner(app, shutdown_timeout=.2)
        await runner.setup()
        test.addAsyncCleanup(runner.cleanup)
        test.addCleanup(self.release.set)
        if socket:
            folder = tempfile.TemporaryDirectory()
            test.addCleanup(folder.cleanup)
            path = Path(folder.name) / "chat.sock"
            await web.UnixSite(runner, str(path)).start()
            return {"socket": str(path)}
        listener = web.TCPSite(runner, "127.0.0.1", 0)
        await listener.start()
        return {"port": listener._server.sockets[0].getsockname()[1]}


class NativeSpeech(Script):
    def __init__(self, chat, words, *, tools=True):
        super().__init__(words, [])
        self.chat = chat
        self.session_features = ("tools", "context", "announcements") if tools else ("announcements",)
        self.profiles = Profiles(None, lambda *_: None)

    async def profile(self):
        return await self.profiles.current()

    def conversation_model(self, profile, tools):
        return Native(self.chat, profile, tools)


class NativeV1(unittest.IsolatedAsyncioTestCase):
    async def setup_chat(self, *replies, socket=True, tools=True, words=(("Sample request.", True),)):
        backend = Backend(replies)
        address = await backend.start(self, socket=socket)
        client = Client(address, "fixture")
        self.addAsyncCleanup(client.close)
        helper = NativeSpeech(client, words, tools=tools)
        listener = await Listener(self, [helper]).start()
        ws = await listener.connect((TOOL, OTHER) if tools else ())
        return backend, helper, ws

    async def speak(self, ws, start=0):
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=start, audio=BLOCK)
        await send(ws, "input.gate", open=False)
        incoming = await receive(ws)
        if incoming["type"] == "playback.stop":
            await send(ws, "conversation.item.truncate", turn=incoming["turn"], played_samples=0)
            incoming = await receive(ws)
        self.assertEqual(incoming["type"], "response.created")

    async def test_fragmented_interleaved_calls_and_real_results(self):
        backend, helper, ws = await self.setup_chat([
            event({"tool_calls": [fragment(0, id="reused", name="create_", arguments='{"title":')]}),
            event({"tool_calls": [fragment(1, id="second", name="send_instruction", arguments='{"title":"B'),
                                  fragment(0, name="task", arguments='"A"}')]}),
            event({"tool_calls": [fragment(1, arguments='"}')]}),
            event({}, "tool_calls"),
        ], completed({"content": SPEECH}), completed({"content": None, "tool_calls": [
            {"id": "reused", "type": "function", "function": {"name": "create_task", "arguments": '{"title":"C"}'}},
        ]}, "tool_calls"), words=(("Sample request.", True), ("A fresh request.", True)))
        await self.speak(ws)
        first, second, done = [await receive(ws) for _ in range(3)]
        self.assertEqual([(m["name"], m["arguments"]) for m in (first, second)],
                         [("create_task", {"title": "A"}), ("send_instruction", {"title": "B"})])
        self.assertEqual(done["status"], "completed")
        for message, result in reversed(list(zip((first, second), RESULTS))):
            await send(ws, "conversation.item.create", item={
                "type": "function_call_output", "call_id": message["call_id"], "output": result})
        self.assertEqual((await receive(ws))["type"], "response.created")
        self.assertGreater((await audible(ws))[0], 0)
        self.assertEqual(helper.spoken, [SPEECH])
        self.assertEqual(backend.requests[0]["tools"][0], {
            "type": "function", "function": {k: v for k, v in TOOL.items() if k != "type"}})
        assistant, a, b = backend.requests[1]["messages"][-3:]
        self.assertEqual([call["id"] for call in assistant["tool_calls"]], ["reused", "second"])
        self.assertEqual([a, b], [{"role": "tool", "tool_call_id": id, "content": out}
                                  for id, out in zip(("reused", "second"), RESULTS)])
        await self.speak(ws, 960)
        third = await receive(ws)
        self.assertEqual(third["arguments"], {"title": "C"})
        self.assertEqual(len({m["call_id"] for m in (first, second, third)}), 3)

    async def test_text_only_over_loopback(self):
        backend, helper, ws = await self.setup_chat(completed({"content": SPEECH}), socket=False, tools=False)
        await self.speak(ws)
        self.assertGreater((await audible(ws))[0], 0)
        self.assertEqual(helper.spoken, [SPEECH])
        self.assertNotIn("tools", backend.requests[0])

    async def test_partial_batch_is_never_dispatched(self):
        _, helper, ws = await self.setup_chat([
            event({"tool_calls": [fragment(0, id="valid", name="create_task", arguments='{"title":"A"}'),
                                  fragment(1, id="partial", name="send_instruction", arguments='{"title":')]}),
            event({}, "tool_calls"),
        ])
        await self.speak(ws)
        self.assertEqual((await receive(ws))["code"], "backend_unavailable")
        self.assertEqual(helper.spoken, [])

    async def test_hold_cancels_partial_generation_and_fresh_request_works(self):
        backend, helper, ws = await self.setup_chat([
            event({"tool_calls": [fragment(0, id="old", name="create_task", arguments='{"title":')]}),
            None,
        ], completed({"content": "Fresh answer."}), words=(("Sample request.", True), ("Next request.", True)))
        await self.speak(ws)
        await asyncio.wait_for(backend.started.wait(), 1)
        await send(ws, "session.hold", held=True)
        self.assertEqual((await receive(ws))["status"], "cancelled")
        backend.release.set()
        await send(ws, "session.hold", held=False)
        await self.speak(ws, 960)
        self.assertGreater((await audible(ws))[0], 0)
        self.assertEqual(helper.spoken, ["Fresh answer."])
        self.assertFalse(any("tool_calls" in msg for msg in backend.requests[-1]["messages"]))
