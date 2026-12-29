"""Synthetic privacy, lifecycle and persistence controls for voice v1 diagnostics."""
import asyncio
import json
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from chat_protocol import Call
from debug_filter import arguments, safe_text
from debug_log import Writer
from test_v1 import BLOCK, TOOL, Listener, Script, audible, receive, send
from v1_native import Native
from v1_wire import PROTOCOL

SESSION = "synthetic_debug_id"
HEARD = "Check my garden lights."
SPOKEN = "The garden lights are on."
TITLE = "Check the garden lights"
BODY = "Open the garden gate and test each timer."
OPERATIONS = [
    (f'create_task(title="{TITLE}", body="{BODY}")\n'
     'create_task(title="Inspect the garden", body="X-API-Key: authcanaryibis")\n'),
    SPOKEN + "\n",
]


class Filtering(unittest.TestCase):
    def test_field_by_field_and_byte_limit(self):
        kept = arguments("create_task", {
            "title": TITLE, "body": "X-API-Key: authcanaryibis", "project": "contextmarker",
        })
        self.assertEqual(kept, {"title": TITLE})
        self.assertEqual(arguments("create_task", {"body": "é" * 2100}),
                         {"body": "é" * 2000, "truncated": ["body"]})
        self.assertEqual(arguments("get_context", {"title": TITLE}), {})
        self.assertEqual(arguments("create_task", {"body": {"status": "resultmarker"}}), {})

    def test_credentials_and_payloads_are_dropped_whole(self):
        for text in (
            "Authorization: Basic shortvalue", "password smallcanary", "Cookie: bird=smallvalue",
            "X-Auth-Token: littlevalue", "X-Goog-Api-Key: tinyvalue", "https://user:pass@example.invalid",
            "ghp_marker", "glpat-marker", "xoxp-marker", "AKIAmarker", "eyJ.one.two",
            "sk-marker", "password\u200b word", '{"promptmarker":"no"}', "```promptmarker",
            "a" * 4001 + " X-API-Key: tailmarker",
        ):
            with self.subTest(text=text[:40]):
                self.assertIsNone(safe_text(text))


class BackgroundWriter(unittest.TestCase):
    def test_close_discards_queue_and_revokes_in_flight_record(self):
        entered, proceed, finished = threading.Event(), threading.Event(), threading.Event()
        records = []

        def append(_state, data, live):
            entered.set()
            proceed.wait(2)
            if live():
                records.append(data)
            finished.set()

        with patch("debug_log.debug_files.append", append):
            writer = Writer(Path("/unused"))
            session = writer.session(SESSION)
            session.record("gate", open=True)
            self.assertTrue(entered.wait(2))
            session.heard("A pending synthetic record.")
            session.close()
            proceed.set()
            self.assertTrue(finished.wait(2))
            writer.close()

        self.assertEqual(records, [])

    def test_storage_failure_is_a_fixed_code(self):
        seen = threading.Event()
        notices = []

        def note(event, **fields):
            notices.append((event, fields))
            seen.set()

        with patch("debug_log.debug_files.append", side_effect=OSError("private path and text")):
            writer = Writer(Path("/unused"), note)
            session = writer.session(SESSION)
            session.heard(HEARD)
            self.assertTrue(seen.wait(2))
            session.close()
            writer.close()
        self.assertEqual(notices, [("voice_debug_storage_unavailable", {})])


async def read_until(path, predicate):
    async with asyncio.timeout(3):
        while True:
            if path.exists():
                rows = [json.loads(line) for line in path.read_text().splitlines() if line.endswith("}")]
                if predicate(rows):
                    return rows
            await asyncio.sleep(.01)


class DebugV1(unittest.IsolatedAsyncioTestCase):
    async def start(self, script):
        state = Path(self.enterContext(TemporaryDirectory()))
        writer = Writer(state)
        self.addCleanup(writer.close)
        self.path = state / "logs" / "voice.jsonl"
        return await Listener(self, [script], debug=writer).start()

    async def test_consent_is_selection_with_an_opaque_id(self):
        listener = await self.start(Script([], []))
        async with listener.http.get("/readyz") as r:
            self.assertIn("local_debug", (await r.json())["features"])
        for fields in (
            {"features": [], "debug_id": SESSION},
            {"features": ["local_debug"]},
            {"features": ["local_debug"], "debug_id": "invalid id"},
        ):
            ws = await listener.http.ws_connect("/v1/realtime", protocols=[PROTOCOL])
            async with ws:
                await receive(ws)
                await send(ws, "session.update", version=1, tools=[], **fields)
                self.assertEqual((await receive(ws))["code"], "protocol")
        ws = await listener.connect()
        await send(ws, "input.gate", open=True)
        await ws.close()
        self.assertFalse(self.path.exists())

    async def test_pre_mute_request_safe_arguments_outcomes_and_late_zero_cut(self):
        await self.check_pre_mute_reply(final_before_release=True)

    async def test_clean_release_flush_keeps_output_without_the_heard_text(self):
        await self.check_pre_mute_reply(final_before_release=False)

    async def test_unfinalized_release_partial_has_no_diagnostic_text(self):
        await self.check_pre_mute_reply(final_before_release=False, final_in_flush=False)

    async def test_pending_input_gap_preserves_the_active_clean_request(self):
        await self.check_pre_mute_reply(final_before_release=True, gap="pending")

    async def test_active_request_gap_blocks_diagnostic_output_text(self):
        await self.check_pre_mute_reply(final_before_release=True, gap="active")

    async def check_pre_mute_reply(self, *, final_before_release, final_in_flush=True, gap=None):
        released = asyncio.Event()

        class AfterMute(Script):
            async def flush(self):
                if final_in_flush:
                    await super().flush()
                else:
                    self.listener(self.tail, False)

            async def write(self, messages, **kwargs):
                await released.wait()
                async for piece in super().write(messages, **kwargs):
                    yield piece

        tool = {**TOOL, "parameters": {**TOOL["parameters"], "properties": {
            "title": {"type": "string"}, "body": {"type": "string"},
        }}}
        script = AfterMute([(HEARD, final_before_release)], OPERATIONS)
        listener = await self.start(script)
        ws = await listener.connect([tool], features=["local_debug"], debug_id=SESSION)
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        if final_before_release:
            self.assertEqual((await receive(ws))["type"], "response.created")
        if gap == "pending":
            await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
            await send(ws, "input.gap", at=1920)
        if gap == "active":
            await send(ws, "input.gap", at=960)
        await send(ws, "input.gate", open=False)
        if not final_before_release:
            self.assertEqual((await receive(ws))["type"], "response.created")
        await read_until(self.path, lambda rows: any(r.get("open") is False for r in rows))
        script.listener("Late muted callback marker", True)
        released.set()
        for offset, status in enumerate(("filed", "declined"), 1):
            call = await receive(ws)
            self.assertEqual(call["call_id"], f"call-{offset}")
            await send(ws, "conversation.item.create", item={
                "type": "function_call_output", "call_id": call["call_id"],
                "output": json.dumps({"status": status, "content": "RAWRESULTMARKER"}),
            })
        self.assertEqual((await receive(ws))["type"], "response.done")
        response = await receive(ws)
        samples, next_event = await audible(ws)
        self.assertEqual(next_event["type"], "response.done")
        self.assertGreater(samples, 0)
        await read_until(self.path, lambda rows: any(r["event"] == "speech_sent" for r in rows))
        await send(ws, "conversation.item.truncate", turn=response["turn"], played_samples=0)
        rows = await read_until(self.path, lambda rows: any(r["event"] == "speech_cut" for r in rows))
        self.assertEqual({r["session_id"] for r in rows}, {SESSION})
        self.assertEqual([r["text"] for r in rows if r["event"] == "heard"],
                         [HEARD] if final_before_release else [])
        kept = [{"title": TITLE, "body": BODY}, {"title": "Inspect the garden"}]
        retain_output = final_in_flush and gap != "active"
        self.assertEqual([r.get("arguments") for r in rows if r["event"] == "tool_call"],
                         kept if retain_output else [None, None])
        self.assertEqual([r["outcome"] for r in rows if r["event"] == "tool_result"], ["filed", "declined"])
        sent = next(r for r in rows if r["event"] == "speech_sent")
        self.assertEqual((sent.get("text"), sent["sent_samples"]),
                         (SPOKEN if retain_output else None, samples))
        cut = next(r for r in rows if r["event"] == "speech_cut")
        self.assertEqual((cut["played_samples"], cut.get("text")), (0, None))
        self.assertNotIn("RAWRESULTMARKER", self.path.read_text())
        self.assertNotIn("authcanaryibis", self.path.read_text())
        self.assertNotIn("Late muted callback marker", self.path.read_text())

    async def test_mute_flush_and_damaged_input_do_not_save_words(self):
        script = Script([("mutespanmarker", False), ("gapspanmarker", False)], ["-"])
        listener = await self.start(script)
        ws = await listener.connect(features=["local_debug"], debug_id=SESSION)
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        await send(ws, "input.gate", open=False)
        self.assertEqual((await receive(ws))["type"], "response.created")
        self.assertEqual((await receive(ws))["type"], "response.done")
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=960, audio=BLOCK)
        await send(ws, "input.gap", at=1920)
        await send(ws, "input.gate", open=False)
        rows = await read_until(self.path, lambda rows: sum(r.get("open") is False for r in rows) == 2)
        self.assertTrue(all(r["event"] != "heard" for r in rows))
        self.assertNotIn("spanmarker", self.path.read_text())

    async def test_rejected_attempts_never_reuse_a_build_call_record(self):
        class Client:
            async def stream(self, messages, tools):
                if messages[-1]["role"] == "tool":
                    yield "done", ("", [])
                    return
                proposed = [
                    Call("wrong-tool", "function", "send_instruction", '{"text":"Try the garden timer."}'),
                    Call("malformed", "function", "create_task", '{"title": rawargumentmarker}'),
                    Call("sent", "function", "create_task", '{"title":"Check the garden lights"}'),
                ]
                offered = {tool["name"] for tool in tools}
                calls = []
                for call in proposed:
                    args, error = call.ready(offered)
                    calls.append((call.name, args, call, error))
                yield "done", ("", calls)

        class NativeScript(Script):
            def conversation_model(self, profile, tools):
                return Native(Client(), "private promptmarker", tools)

        listener = await self.start(NativeScript([(HEARD, True)], []))
        ws = await listener.connect([TOOL], features=["local_debug"], debug_id=SESSION)
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        self.assertEqual((await receive(ws))["type"], "response.created")
        proposal = await receive(ws)
        self.assertEqual(proposal["call_id"], "call-1")
        self.assertEqual((await receive(ws))["type"], "response.done")
        await send(ws, "conversation.item.create", item={
            "type": "function_call_output", "call_id": "call-1",
            "output": '{"error":"declined","context":"privateresultmarker"}',
        })
        rows = await read_until(self.path, lambda rows: any(r.get("outcome") == "declined" for r in rows))
        proposed = [r for r in rows if r["event"] == "tool_call"]
        self.assertEqual([r.get("call_id") for r in proposed], [None, None, "call-1"])
        self.assertEqual(proposed[0]["arguments"], {"text": "Try the garden timer."})
        self.assertNotIn("arguments", proposed[1])
        result = [r for r in rows if r["event"] == "tool_result"]
        self.assertEqual([r.get("call_id") for r in result], [None, None, "call-1"])
        self.assertEqual([r["outcome"] for r in result], ["no_such_function", "invalid_arguments", "declined"])
        self.assertNotIn("marker", self.path.read_text())

    async def test_reopened_gate_does_not_relabel_an_old_request(self):
        release = asyncio.Event()

        class Waiting(Script):
            async def write(self, messages, **kwargs):
                await release.wait()
                yield "text", 'create_task(title="stalegenerationmarker")\n'

        listener = await self.start(Waiting([(HEARD, True)], []))
        ws = await listener.connect([TOOL], features=["local_debug"], debug_id=SESSION)
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        self.assertEqual((await receive(ws))["type"], "response.created")
        await send(ws, "input.gate", open=False)
        await send(ws, "input.gate", open=True)
        await read_until(self.path, lambda rows: sum(r.get("open") is True for r in rows) == 2)
        release.set()
        self.assertEqual((await receive(ws))["call_id"], "call-1")
        rows = await read_until(self.path, lambda rows: any(r["event"] == "tool_call" for r in rows))
        call = next(r for r in rows if r["event"] == "tool_call")
        self.assertNotIn("arguments", call)
        self.assertNotIn("stalegenerationmarker", self.path.read_text())

    async def test_late_cut_keeps_count_but_not_text_sent_after_reopen(self):
        release = asyncio.Event()

        class Waiting(Script):
            async def write(self, messages, **kwargs):
                await release.wait()
                yield "text", "Amber finches settle.\n"

        listener = await self.start(Waiting([(HEARD, True)], []))
        ws = await listener.connect(features=["local_debug"], debug_id=SESSION)
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        response = await receive(ws)
        await send(ws, "input.gate", open=False)
        await send(ws, "input.gate", open=True)
        await read_until(self.path, lambda rows: sum(r.get("open") is True for r in rows) == 2)
        release.set()
        samples, done = await audible(ws)
        self.assertEqual(done["turn"], response["turn"])
        self.assertGreater(samples, 0)
        rows = await read_until(self.path, lambda rows: any(r["event"] == "speech_sent" for r in rows))
        self.assertNotIn("text", next(r for r in rows if r["event"] == "speech_sent"))
        await send(ws, "conversation.item.truncate", turn=response["turn"], played_samples=samples)
        rows = await read_until(self.path, lambda rows: any(r["event"] == "speech_cut" for r in rows))
        cut = next(r for r in rows if r["event"] == "speech_cut")
        self.assertEqual(cut["played_samples"], samples)
        self.assertNotIn("text", cut)

    async def test_late_cut_after_hold_keeps_the_eligible_rendered_prefix(self):
        listener = await self.start(Script([(HEARD, True)], [SPOKEN + "\n"]))
        ws = await listener.connect(features=["local_debug"], debug_id=SESSION)
        await send(ws, "input.gate", open=True)
        await send(ws, "input_audio_buffer.append", start=0, audio=BLOCK)
        response = await receive(ws)
        samples, done = await audible(ws)
        self.assertEqual(done["turn"], response["turn"])
        played = samples * 2 // 3
        self.assertGreater(played, 0)
        await send(ws, "session.hold", held=True)
        await send(ws, "conversation.item.truncate", turn=response["turn"], played_samples=played)
        rows = await read_until(self.path, lambda rows: any(r["event"] == "speech_cut" for r in rows))
        cut = next(r for r in rows if r["event"] == "speech_cut")
        self.assertEqual(cut["played_samples"], played)
        self.assertEqual(cut["text"], "The garden")
        self.assertEqual(cut["alignment"], "estimated")
