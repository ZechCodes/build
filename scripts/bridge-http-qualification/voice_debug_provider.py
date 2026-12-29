"""A synthetic v1 listener for the disposable private-log browser check."""

import asyncio
import base64
import json
import sys
from contextlib import suppress
from pathlib import Path
from uuid import UUID

from aiohttp import WSMsgType, web
from voice_build_provider import INPUT_SAMPLES, MAX_FRAME_BYTES, SUBPROTOCOL, speak
from voice_provider import (
    DELTA_SAMPLES,
    DELTA_SECONDS,
    SPEECH_LEVEL,
    Evidence,
    level,
    tone,
)

PROJECT = "Disposable voice board"
LOOKUP_TITLE = "Order the garden tools"
LOOKUP_BODY = "Check stock and delivery"
RESULT_ONLY = "Juniper ledger resultmarker"
DICTATED_TITLE = "Check the garden lights"
DICTATED_BODY = "Open the garden gate and test each timer."
BAD_SECRET = "X-API-Key: authcanaryibis"
PTT_TITLE = "Confirm the lavender planter"
PTT_BODY = "Check whether the rim holds water."
FEATURES = ["tools", "context", "announcements", "local_debug"]


class DebugSession:
    def __init__(self, socket, evidence, number, supports_debug):
        self.socket = socket
        self.evidence = evidence
        self.number = number
        self.supports_debug = supports_debug
        self.closed_gate = asyncio.Event()
        self.heard = asyncio.Event()
        self.quiet = asyncio.Event()
        self.results = asyncio.Queue()
        self.voiced = 0
        self.quiet_blocks = 0
        self.open = False
        self.samples = 0
        self.context = False

    def record(self, event, **details):
        self.evidence.record(event, number=self.number, **details)

    async def configure(self):
        offers = FEATURES if self.supports_debug else []
        await self.socket.send_json({"type": "session.created", "version": 1, "features": offers,
                                     "format": "pcm_s16le_24000_mono"})
        update = await self.socket.receive_json(timeout=8)
        opted_in = self.supports_debug and self.number in (2, 4)
        assert update["type"] == "session.update" and update["version"] == 1
        assert update["features"] == (offers if opted_in else [feature for feature in offers if feature != "local_debug"])
        assert ("debug_id" in update) == opted_in
        debug_id = update.get("debug_id")
        if opted_in:
            assert UUID(debug_id).version == 4
            assert {"find_tasks", "create_task"} <= {tool["name"] for tool in update["tools"]}
        await self.socket.send_json({**update, "type": "session.updated"})
        self.record("negotiated", debug_id=debug_id)

    def receive(self, event):
        match event["type"]:
            case "input.gate":
                self.open = event["open"]
                if not self.open and self.samples:
                    self.closed_gate.set()
                    self.record("gate_closed", samples=self.samples)
            case "input_audio_buffer.append":
                assert self.open and event["start"] == self.samples
                pcm = base64.b64decode(event["audio"], validate=True)
                assert len(pcm) == INPUT_SAMPLES * 2
                self.samples += INPUT_SAMPLES
                sounding = level(pcm) > SPEECH_LEVEL
                self.voiced += sounding
                if self.voiced >= 10 and not self.heard.is_set():
                    self.heard.set()
                    self.record("heard_speech")
                self.quiet_blocks = 0 if sounding else self.quiet_blocks + 1
                if self.heard.is_set() and self.quiet_blocks >= 8 and not self.quiet.is_set():
                    self.quiet.set()
                    self.record("input_ready", samples=self.samples)
            case "input.gap":
                self.voiced = 0
                self.quiet_blocks = 0
                self.heard.clear()
                self.quiet.clear()
            case "conversation.item.create":
                item = event["item"]
                assert item["type"] == "function_call_output"
                self.results.put_nowait((item["call_id"], item["output"]))
            case "session.context":
                names = [name for device in event["devices"] for name in device.get("projects", [])]
                names.extend(name for device in event["devices"] for environment in device["environments"]
                             for name in environment["projects"])
                self.context = PROJECT in names
                if self.context:
                    self.record("project_context_received")
            case "announcement" | "response.cancel" | "conversation.item.truncate" | "session.hold":
                pass
            case _:
                raise AssertionError("unexpected frame")

    async def call(self, name, call_id, arguments):
        await self.socket.send_json({"type": "response.function_call_arguments.done", "turn": 1,
                                     "name": name, "call_id": call_id, "arguments": arguments})

    async def result(self, call_id):
        actual_id, output = await asyncio.wait_for(self.results.get(), timeout=15)
        assert actual_id == call_id
        return output

    async def exercise(self):
        await asyncio.wait_for(self.quiet.wait(), timeout=25)
        assert self.context and self.open
        await self.socket.send_json({"type": "response.created", "turn": 1})
        self.record("response_started_before_mute")
        await self.call("find_tasks", "lookup_fixture", {"project": PROJECT})
        lookup = await self.result("lookup_fixture")
        assert LOOKUP_TITLE in lookup and RESULT_ONLY in lookup
        await self.call("read_task", "read_fixture", {"task": LOOKUP_TITLE})
        detail = await self.result("read_fixture")
        assert LOOKUP_TITLE in detail and LOOKUP_BODY in detail
        self.record("lookup_source_returned")
        await asyncio.wait_for(self.closed_gate.wait(), timeout=15)
        assert self.quiet.is_set() and not self.open
        await self.call("create_task", "safe_fixture", {"project": PROJECT, "title": DICTATED_TITLE, "body": DICTATED_BODY})
        safe = json.loads(await self.result("safe_fixture"))
        assert safe.get("status") == "filed"
        self.record("filed")
        await self.call("create_task", "credential_fixture", {"project": PROJECT, "title": PROJECT, "body": BAD_SECRET})
        blocked = json.loads(await self.result("credential_fixture"))
        assert blocked.get("error") == "declined"
        self.record("declined")
        # Leave the reply active so the browser can revoke consent during playback.
        self.record("speaking")
        for block in range(12):
            start = block * DELTA_SAMPLES
            await self.socket.send_json({"type": "response.output_audio.delta", "turn": 1, "start": start,
                                         "delta": base64.b64encode(tone(start)).decode("ascii")})
            await asyncio.sleep(DELTA_SECONDS)

    async def exercise_ptt(self):
        await asyncio.wait_for(self.closed_gate.wait(), timeout=30)
        assert self.heard.is_set() and not self.open
        await self.socket.send_json({"type": "response.created", "turn": 1})
        self.record("response_started_after_release")
        await self.call("create_task", "ptt_fixture", {"project": PROJECT, "title": PTT_TITLE, "body": PTT_BODY})
        result = json.loads(await self.result("ptt_fixture"))
        assert result.get("error") == "declined"
        await self.socket.send_json({"type": "response.done", "turn": 1, "status": "completed"})
        self.record("declined")

    async def speak_after_mute(self):
        await asyncio.wait_for(self.closed_gate.wait(), timeout=30)
        await speak(self.socket, self.record)

    async def run(self):
        await self.configure()
        exercise = None
        if self.supports_debug and self.number == 2:
            exercise = asyncio.create_task(self.exercise())
        if self.supports_debug and self.number == 4:
            exercise = asyncio.create_task(self.exercise_ptt())
        if not self.supports_debug:
            exercise = asyncio.create_task(self.speak_after_mute())
        try:
            async for frame in self.socket:
                assert frame.type == WSMsgType.TEXT
                self.receive(json.loads(frame.data))
                if exercise and exercise.done():
                    exercise.result()
        finally:
            if exercise:
                exercise.cancel()
                with suppress(asyncio.CancelledError):
                    await exercise


def application(name, port):
    supports_debug = name == "debuggable"
    evidence = Evidence(Path(f"{name}.jsonl"))
    current = 0
    sessions = 0

    def check_request(request):
        if "Origin" in request.headers or request.headers.getall("Host", []) != [f"127.0.0.1:{port}"]:
            raise web.HTTPForbidden()

    async def ready(request):
        check_request(request)
        if current:
            return web.json_response({"state": "busy"}, status=503)
        return web.json_response({"versions": [1], "features": FEATURES if supports_debug else []})

    async def realtime(request):
        nonlocal current, sessions
        check_request(request)
        if request.headers.getall("Sec-WebSocket-Protocol", []) != [SUBPROTOCOL]:
            raise web.HTTPBadRequest()
        if current:
            return web.json_response({"state": "busy"}, status=503)
        connection = web.WebSocketResponse(protocols=(SUBPROTOCOL,), max_msg_size=MAX_FRAME_BYTES, compress=False)
        sessions += 1
        current = sessions
        session = DebugSession(connection, evidence, current, supports_debug)
        try:
            await connection.prepare(request)
            await session.run()
        except (AssertionError, KeyError, ValueError, TimeoutError) as error:
            session.record("fixture_failed", code=type(error).__name__)
        finally:
            session.record("closed")
            current = 0
        return connection

    app = web.Application()
    app.add_routes([web.get("/readyz", ready), web.get("/v1/realtime", realtime)])
    return app


if __name__ == "__main__":
    service, value = sys.argv[1:]
    port = int(value)
    if service not in ("debuggable", "speech-only") or not 1024 <= port <= 65535 or port in (18611, 18612):
        raise SystemExit("choose a disposable service and unprivileged test port")
    web.run_app(application(service, port), host="127.0.0.1", port=port)
