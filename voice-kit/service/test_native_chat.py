"""Native Chat Completions through the real v1 listener with replaceable speech helpers."""
import asyncio
import base64
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from aiohttp import ClientOSError, web
from native_chat import Client
from native_profile import Profiles
from serve import helpers_for
from test_v1 import BLOCK, TOOL, Listener, Script, audible, receive, send
from v1_native import Native
from v1_wire import PROTOCOL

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
        if isinstance(output, web.Response):
            return output
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        for item in output:
            if item is None:
                self.started.set()
                await self.release.wait()
                continue
            data = item if isinstance(item, bytes) else ("data: " + json.dumps(item) + "\r\n\r\n").encode()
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

    async def speak(self, ws, start=0, *, played=0):
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=start, audio=BLOCK)
        await send(ws, "input.gate", open=False)
        incoming = await receive(ws)
        if incoming["type"] == "playback.stop":
            await send(ws, "conversation.item.truncate", turn=incoming["turn"], played_samples=played)
            incoming = await receive(ws)
        self.assertEqual(incoming["type"], "response.created")

    async def test_fragmented_interleaved_calls_and_real_results(self):
        backend, helper, ws = await self.setup_chat([
            event({"tool_calls": [fragment(0, id="reused", name="create_", arguments='{"title":')]}),
            event({"tool_calls": [fragment(1, id="second", name="send_instruction", arguments='{"title":"B'),
                                  fragment(0, name="task", arguments='"A"}')]}),
            event({"tool_calls": [fragment(1, arguments='"}'),
                                  fragment(2, id="rejected", name="no_such_tool", arguments="{}")]}),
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
        self.assertEqual("".join(helper.spoken), SPEECH)
        self.assertEqual(backend.requests[0]["tools"][0], {
            "type": "function", "function": {k: v for k, v in TOOL.items() if k != "type"}})
        assistant, a, b, local = backend.requests[1]["messages"][-4:]
        self.assertEqual([call["id"] for call in assistant["tool_calls"]], ["reused", "second", "rejected"])
        self.assertEqual([a, b], [{"role": "tool", "tool_call_id": id, "content": out}
                                  for id, out in zip(("reused", "second"), RESULTS)])
        self.assertEqual((local["role"], local["tool_call_id"], json.loads(local["content"])["error"]),
                         ("tool", "rejected", "no_such_function"))
        await self.speak(ws, 960)
        third = await receive(ws)
        self.assertEqual(third["arguments"], {"title": "C"})
        self.assertEqual(len({m["call_id"] for m in (first, second, third)}), 3)

    async def test_text_only_over_loopback(self):
        backend, helper, ws = await self.setup_chat(completed({"content": SPEECH}), socket=False, tools=False)
        await self.speak(ws)
        self.assertGreater((await audible(ws))[0], 0)
        self.assertEqual("".join(helper.spoken), SPEECH)
        self.assertNotIn("tools", backend.requests[0])

    async def test_bridge_can_negotiate_the_readiness_offer_with_or_without_tools(self):
        for enabled, expected in ((True, ["tools", "context", "announcements"]), (False, ["announcements"])):
            with self.subTest(tools=enabled):
                backend = Backend([completed({"content": SPEECH})])
                address = await backend.start(self)
                settings = {"chat_adapter": "openai", "chat": address, "model": "fixture",
                            "voice": "alba", "profile": None, "chat_tools": enabled}
                native = helpers_for(settings, lambda *args: None)
                self.addAsyncCleanup(native.chat.close)
                helper = NativeSpeech(native.chat, [("Sample request.", True)], tools=enabled)
                helper.session_features = native.session_features
                listener = await Listener(self, [helper]).start()
                async with listener.http.get("/readyz") as response:
                    self.assertEqual(response.status, 200)
                    readiness = await response.json()

                ws = await listener.http.ws_connect("/v1/realtime", protocols=[PROTOCOL])
                self.addAsyncCleanup(ws.close)
                created = await receive(ws)
                self.assertEqual(readiness, {"versions": [1], "features": expected})
                self.assertEqual(created["features"], readiness["features"])

                # The bridge has a create_task schema, with no get_context schema.
                selected = [feature for feature in readiness["features"] if feature != "context"]
                tools = [TOOL] if "tools" in selected else []
                await send(ws, "session.update", version=1, features=selected, tools=tools)
                self.assertEqual(await receive(ws), {"type": "session.updated", "version": 1,
                                                     "features": selected, "tools": tools})
                await self.speak(ws)
                self.assertGreater((await audible(ws))[0], 0)
                self.assertEqual("".join(helper.spoken), SPEECH)
                self.assertEqual("tools" in backend.requests[0], enabled)

    async def test_bad_calls_return_matched_results_without_reaching_build(self):
        broken = r'{"title":"a \"quote\" and a \\ path"'
        valid = '{"title":"Sample"}'
        fresh_call = {"id": "valid", "type": "function",
                      "function": {"name": "create_task", "arguments": valid}}
        backend, helper, ws = await self.setup_chat([
            event({"tool_calls": [fragment(0, id="unknown", name="no_such_tool", arguments="{}"),
                                  fragment(1, id="broken", name="create_task", arguments=broken)]}),
            event({}, "tool_calls"),
        ], completed({"tool_calls": [fresh_call]}, "tool_calls"),
            completed({"content": "I received the tool results."}))
        await self.speak(ws)
        proposal = await receive(ws)
        self.assertEqual(proposal["type"], "response.function_call_arguments.done")
        self.assertEqual(proposal["turn"], 1)
        self.assertEqual(proposal["arguments"], {"title": "Sample"})
        self.assertEqual(await receive(ws), {"type": "response.done", "turn": 1, "status": "completed"})
        await send(ws, "conversation.item.create", item={
            "type": "function_call_output", "call_id": proposal["call_id"], "output": RESULTS[0]})
        self.assertEqual((await receive(ws))["type"], "response.created")
        self.assertGreater((await audible(ws))[0], 0)

        assistant, *errors = backend.requests[1]["messages"][-3:]
        self.assertEqual([item["id"] for item in assistant["tool_calls"]], ["unknown", "broken"])
        self.assertEqual(json.loads(assistant["tool_calls"][1]["function"]["arguments"]),
                         {"invalid_arguments": broken})
        self.assertEqual([(item["role"], item["tool_call_id"]) for item in errors],
                         [("tool", "unknown"), ("tool", "broken")])
        self.assertEqual([json.loads(item["content"])["error"] for item in errors],
                         ["no_such_function", "invalid_arguments"])
        assistant, result = backend.requests[2]["messages"][-2:]
        self.assertEqual(assistant["tool_calls"], [fresh_call])
        self.assertEqual(result, {"role": "tool", "tool_call_id": "valid", "content": RESULTS[0]})
        self.assertEqual(helper.spoken, ["I received the tool results."])

    async def test_rejected_calls_use_the_existing_round_limit(self):
        from v1_session import ROUNDS_PER_REQUEST

        call = {"id": "unknown", "type": "function", "function": {"name": "no_such_tool", "arguments": "{}"}}
        rejected = completed({"tool_calls": [call]}, "tool_calls")
        backend, _, ws = await self.setup_chat(*[rejected] * ROUNDS_PER_REQUEST, completed({"content": "Fresh answer."}),
                                               words=(("Sample request.", True), ("Next request.", True)))
        await self.speak(ws)
        self.assertEqual(await receive(ws), {"type": "response.done", "turn": 1, "status": "completed"})
        with self.assertRaises(TimeoutError):
            await receive(ws, .12)
        self.assertEqual(len(backend.requests), ROUNDS_PER_REQUEST)
        await self.speak(ws, 960)
        self.assertGreater((await audible(ws))[0], 0)

    async def test_local_retry_keeps_both_spoken_replies_on_the_open_turn(self):
        call = {"id": "bad", "type": "function", "function": {"name": "no_such_tool", "arguments": "{}"}}
        backend, helper, ws = await self.setup_chat(
            completed({"content": "I will check.", "tool_calls": [call]}, "tool_calls"),
            completed({"content": "That function is unavailable."}),
            completed({"content": "Fresh answer."}),
            words=(("Sample request.", True), ("Next request.", True)))
        await self.speak(ws)
        samples, done = await audible(ws)
        self.assertEqual(done, {"type": "response.done", "turn": 1, "status": "completed"})
        self.assertEqual(helper.spoken, ["I will check.", "That function is unavailable."])
        self.assertGreater(samples, 0)
        await self.speak(ws, 960, played=samples)
        await audible(ws)
        history = backend.requests[2]["messages"]
        self.assertEqual(history[-4]["content"], "I will check.")
        self.assertEqual(history[-3]["tool_call_id"], "bad")
        self.assertEqual(history[-2]["content"], "That function is unavailable.")

    async def test_local_retry_overflow_cancels_only_the_reply(self):
        large = json.dumps({"title": "x" * 1600})
        bad = {"id": "bad", "type": "function", "function": {"name": "no_such_tool", "arguments": large}}
        with patch("v1_native.CONTEXT", 1600):
            backend, _, ws = await self.setup_chat(completed({"tool_calls": [bad]}, "tool_calls"),
                completed({"content": "Fresh answer."}), words=(("Sample request.", True), ("Next request.", True)))
            await self.speak(ws)
            self.assertEqual(await receive(ws), {"type": "response.done", "turn": 1, "status": "cancelled"})
            self.assertEqual(len(backend.requests), 1)
            await self.speak(ws, 960)
            self.assertGreater((await audible(ws))[0], 0)

    async def test_complete_json_accepts_a_tool_call_with_stop(self):
        call = {"id": "valid", "type": "function", "function": {"name": "create_task", "arguments": '{"title":"Sample"}'}}
        _, _, ws = await self.setup_chat(completed({"tool_calls": [call]}, "stop"))
        await self.speak(ws)
        proposal = await receive(ws)
        self.assertEqual(proposal["type"], "response.function_call_arguments.done")
        self.assertEqual(proposal["arguments"], {"title": "Sample"})
        self.assertEqual((await receive(ws))["status"], "completed")

    async def test_speech_starts_before_the_last_chunk_and_calls_wait(self):
        backend, helper, ws = await self.setup_chat([
            event({"content": "The first sentence."}),
            event({"tool_calls": [fragment(0, id="valid", name="create_task", arguments='{"title":"Sample"}')]}),
            None,
            event({"content": "  The last sentence."}),
            event({}, "stop"),
        ], completed({"content": "The action was declined."}))
        await self.speak(ws)
        await asyncio.wait_for(backend.started.wait(), 1)
        first = await receive(ws, 1)
        self.assertEqual(first["type"], "response.output_audio.delta")
        emitted = len(base64.b64decode(first["delta"])) // 2
        with self.assertRaises(TimeoutError):
            while True:
                frame = await receive(ws, .10)
                self.assertEqual(frame["type"], "response.output_audio.delta")
                self.assertEqual(frame["start"], emitted)
                emitted += len(base64.b64decode(frame["delta"])) // 2
        self.assertEqual(helper.spoken, ["The first sentence."])
        backend.release.set()

        incoming = await receive(ws)
        while incoming["type"] == "response.output_audio.delta":
            self.assertEqual(incoming["start"], emitted)
            emitted += len(base64.b64decode(incoming["delta"])) // 2
            incoming = await receive(ws)
        self.assertEqual(incoming["type"], "response.function_call_arguments.done")
        await audible(ws, emitted)
        await send(ws, "conversation.item.create", item={
            "type": "function_call_output", "call_id": incoming["call_id"], "output": RESULTS[0]})
        self.assertEqual((await receive(ws))["type"], "response.created")
        await audible(ws)
        self.assertEqual(backend.requests[1]["messages"][-2]["content"],
                         "The first sentence.  The last sentence.")

    async def test_failed_stream_keeps_the_same_socket_after_speech(self):
        for ending in ([], [b"data: invalid JSON\n\n"]):
            with self.subTest(ending=ending):
                backend, helper, ws = await self.setup_chat([
                    event({"content": "First sentence. Unfinished"}),
                    event({"tool_calls": [fragment(0, id="abandoned", name="create_task", arguments='{"title":')]}),
                    None, *ending,
                ], completed({"content": "Fresh answer."}),
                    words=(("Sample request.", True), ("Next request.", True)))
                await self.speak(ws)
                try:
                    first = await receive(ws, 1)
                    self.assertEqual(first["type"], "response.output_audio.delta")
                finally:
                    backend.release.set()
                emitted = len(base64.b64decode(first["delta"])) // 2
                rest, done = await audible(ws, emitted)
                self.assertEqual(done["status"], "cancelled")
                await self.speak(ws, 960, played=emitted + rest)
                self.assertGreater((await audible(ws))[0], 0)
                self.assertEqual(helper.spoken, ["First sentence.", "Fresh answer."])
                self.assertEqual(backend.requests[-1]["messages"][-2]["content"], "First sentence.")
                self.assertFalse(any("tool_calls" in message for message in backend.requests[-1]["messages"]))

    async def test_bad_json_http_failure_and_timeout_leave_the_socket_open(self):
        for failed in (web.Response(text="{", content_type="application/json"), web.Response(status=500), [None]):
            with self.subTest(failed=failed), patch("native_chat.REPLY_TIMEOUT", .40):
                backend, _, ws = await self.setup_chat(failed, completed({"content": "Fresh answer."}),
                    words=(("Sample request.", True), ("Next request.", True)))
                await self.speak(ws)
                try:
                    done = await receive(ws, 1)
                    self.assertEqual((done["type"], done["status"]), ("response.done", "cancelled"))
                finally:
                    backend.release.set()
                await self.speak(ws, 960)
                self.assertGreater((await audible(ws))[0], 0)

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


class ChatProtocol(unittest.TestCase):
    def complete(self, payload, tools=(TOOL,)):
        from chat_protocol import Response
        response = Response("application/json", tools)
        list(response.feed(json.dumps(payload).encode()))
        return response.finish()

    def test_malformed_complete_batches_are_rejected(self):
        from chat_protocol import InvalidReply

        valid = {"id": "first", "type": "function", "function": {"name": "create_task", "arguments": "{}"}}
        cases = [
            completed({"tool_calls": [valid, valid]}, "tool_calls"),
            completed({"tool_calls": [valid]}, "length"),
            completed({"role": "user", "tool_calls": [valid]}, "tool_calls"),
            *(completed({"tool_calls": [{**valid, "function": {**valid["function"], **overrides}}]}, "tool_calls")
              for overrides in ({"arguments": " " * 4097}, {"name": False})),
        ]
        for payload in cases:
            with self.subTest(payload=str(payload)[:140]), self.assertRaises(InvalidReply):
                self.complete(payload)

    def test_stream_requires_explicit_completion_and_bounded_body(self):
        from chat_protocol import LIMIT, InvalidReply, Response

        stream = Response("text/event-stream", [TOOL])
        list(stream.feed(b'data: {"choices":[{"index":0,"delta":{"content":"Partial"}}]}\n\n'))
        with self.assertRaises(InvalidReply):
            stream.finish()
        with self.assertRaises(InvalidReply):
            list(stream.feed(b" " * LIMIT))

    def test_false_argument_fragment_cannot_hide_after_complete_arguments(self):
        from chat_protocol import InvalidReply, Reply
        reply = Reply.for_tools([TOOL])
        reply.add(json.dumps(event({"tool_calls": [fragment(0, id="one", name="create_task", arguments="{}")]})),
                  streamed=True)
        with self.assertRaises(InvalidReply):
            reply.add(json.dumps(event({"tool_calls": [fragment(0, arguments=False)]})), streamed=True)


class NativeHistory(unittest.TestCase):
    def test_trimming_keeps_complete_exchanges_and_omits_pending_calls(self):
        from chat_protocol import encode
        from v1_native import CONTEXT, History

        history = History("Rules")
        call = {"id": "id", "type": "function", "function": {"name": "create_task", "arguments": "{}"}}
        for turn in range(30):
            history.add("user", f"{turn} " + "a" * 2000)
            history.add("assistant", "")["tool_calls"] = [call]
            if turn != 28:
                history.add("tool", '{"error":"declined"}')["tool_call_id"] = "id"
        messages = history.to_send()
        self.assertLessEqual(len(encode(messages)), CONTEXT)
        self.assertTrue(messages[-3]["content"].startswith("29 "))
        self.assertLess(len(messages), 90)
        for at, message in enumerate(messages):
            if "tool_calls" in message:
                self.assertEqual(messages[at + 1]["tool_call_id"], "id")
            if message["role"] == "tool":
                self.assertIn("tool_calls", messages[at - 1])


class NativeProfiles(unittest.IsolatedAsyncioTestCase):
    async def test_none_and_private_file_last_good_and_unsafe_replacements(self):
        from native_profile import STANDARD

        notes = []
        self.assertEqual(await Profiles(None, notes.append).current(), STANDARD)
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "rules.json"
            file.write_text('{"format":1,"instructions":"Brief, please."}')
            file.chmod(0o600)
            profiles = Profiles(file, notes.append)
            self.assertEqual(await profiles.current(), "Brief, please.")
            self.assertTrue(profiles.own)
            file.chmod(0o644)
            self.assertEqual(await profiles.current(), "Brief, please.")
            self.assertFalse(profiles.own)
            link = file.with_name("link")
            link.symlink_to(file)
            self.assertEqual(await Profiles(link, notes.append).current(), STANDARD)
            file.chmod(0o600)
            file.write_text('{"format":1,"instructions":"a","instructions":"b"}')
            self.assertEqual(await profiles.current(), "Brief, please.")
            self.assertEqual(notes, ["profile_refused"] * 3)


class NativeIsolation(unittest.IsolatedAsyncioTestCase):
    async def test_native_start_and_profiles_do_not_import_dory(self):
        import sys

        # Execute in a clean interpreter so the legacy tests cannot hide an import.
        source = """
import asyncio
import sys
from types import SimpleNamespace

sys.path.insert(0, sys.argv[1])

class BlockDory:
    def find_spec(self, fullname, path=None, target=None):
        if fullname.startswith("dory_") or fullname in ("plain_mode", "v1_plain", "prompts", "prompt_folder"):
            raise AssertionError("unexpected Dory import: " + fullname)

sys.meta_path.insert(0, BlockDory())
from serve import helpers_for
from v1_session import Conversation

async def main():
    settings = {"chat_adapter": "openai", "chat": {"port": 18742}, "model": "fixture",
                "voice": "alba", "profile": None, "chat_tools": False}
    helpers = helpers_for(settings, lambda *a, **k: None)
    wire = SimpleNamespace(send=None)
    model = await Conversation(wire, helpers, lambda *a, **k: None).choose_model([])
    assert model.memory.to_send()[0]["role"] == "system"
    assert helpers.session_features == ("announcements",)

asyncio.run(main())
"""
        process = await asyncio.create_subprocess_exec(sys.executable, "-I", "-B", "-c", source,
                                                       str(Path(__file__).resolve().parent),
                                                       stderr=asyncio.subprocess.PIPE)
        _, stderr = await process.communicate()
        self.assertEqual(process.returncode, 0, stderr.decode())

    async def test_unsafe_socket_cannot_receive_conversation_body(self):
        from chat_socket import UnsafeSocket

        backend = Backend([completed({"content": "Reply."})])
        address = await backend.start(self)
        client = Client(address, "fixture")
        self.addAsyncCleanup(client.close)
        Path(address["socket"]).parent.chmod(0o755)
        self.assertFalse(await client.available())
        with self.assertRaises(ClientOSError) as error:
            async for _ in client.stream([{"role": "user", "content": "Sample request."}], []):
                pass
        self.assertIsInstance(error.exception.__cause__, UnsafeSocket)
        self.assertEqual(backend.requests, [])


    async def test_redirect_does_not_forward_conversation_body(self):
        from chat_protocol import InvalidReply

        class Redirect(Backend):
            async def send(self, request):
                self.requests.append(request.path)
                if len(self.requests) == 1:
                    raise web.HTTPTemporaryRedirect("/v1/chat/completions")
                return web.json_response(completed({"content": "Unexpected reply."}))

        backend = Redirect([])
        client = Client(await backend.start(self, socket=False), "fixture")
        self.addAsyncCleanup(client.close)
        with self.assertRaises(InvalidReply):
            async for _ in client.stream([{"role": "user", "content": "Sample request."}], []):
                pass
        self.assertEqual(backend.requests, ["/v1/chat/completions"])
