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
from voice_provider import SPEECH_LEVEL, Evidence, level

PROJECT = "Disposable voice board"
ECHO = "Juniper ledger echomarker"
DICTATED = "Orchid hummingbird"
BAD_SECRET = "password=fixturesecretmark"
MUTED = "Muted lantern mutemarker"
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

    def record(self, event, **details):
        self.evidence.record(event, number=self.number, **details)

    async def configure(self):
        offers = FEATURES if self.supports_debug else []
        await self.socket.send_json({"type": "session.created", "version": 1, "features": offers,
                                     "format": "pcm_s16le_24000_mono"})
        update = await self.socket.receive_json(timeout=8)
        opted_in = self.supports_debug and self.number >= 2
        assert update["type"] == "session.update" and update["version"] == 1
        assert update["features"] == (offers if opted_in else [feature for feature in offers if feature != "local_debug"])
        assert ("debug_id" in update) == opted_in
        debug_id = update.get("debug_id")
        if opted_in:
            assert UUID(debug_id).version == 4
        if opted_in and self.number == 2:
            assert {"find_tasks", "create_task"} <= {tool["name"] for tool in update["tools"]}
        await self.socket.send_json({**update, "type": "session.updated"})
        self.record("negotiated", debug_id=debug_id)

    def receive(self, event):
        match event["type"]:
            case "input.gate":
                self.open = event["open"]
                if not self.open and self.samples:
                    self.closed_gate.set()
                    self.record("gate_closed")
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
                if self.heard.is_set() and self.quiet_blocks >= 8:
                    self.quiet.set()
            case "input.gap":
                self.voiced = 0
                self.quiet_blocks = 0
                self.heard.clear()
                self.quiet.clear()
            case "conversation.item.create":
                item = event["item"]
                assert item["type"] == "function_call_output"
                self.results.put_nowait((item["call_id"], item["output"]))
            case "session.context" | "announcement" | "response.cancel" | "conversation.item.truncate" | "session.hold":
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
        await asyncio.wait_for(self.quiet.wait(), timeout=15)
        await self.socket.send_json({"type": "response.created", "turn": 1})
        await self.call("find_tasks", "lookup_fixture", {"project": PROJECT})
        lookup = await self.result("lookup_fixture")
        assert ECHO in lookup
        self.record("echo_source_returned")
        await self.call("create_task", "safe_fixture", {"project": PROJECT, "title": DICTATED, "body": ECHO})
        safe = json.loads(await self.result("safe_fixture"))
        assert safe.get("status") == "filed"
        self.record("filed")
        await self.call("create_task", "credential_fixture", {"project": PROJECT, "title": BAD_SECRET})
        blocked = json.loads(await self.result("credential_fixture"))
        assert blocked.get("error") == "declined"
        self.record("declined")
        await asyncio.wait_for(self.closed_gate.wait(), timeout=15)
        await self.call("create_task", "muted_fixture", {"project": "Absent board", "title": MUTED})
        await self.socket.send_json({"type": "response.done", "turn": 1, "status": "completed"})
        self.record("muted_proposal_sent")
        late = json.loads(await self.result("muted_fixture"))
        assert late.get("status") != "filed"
        self.record("muted_result_received")

    async def speak_after_input(self):
        await asyncio.wait_for(self.quiet.wait(), timeout=15)
        await speak(self.socket, self.record)

    async def run(self):
        await self.configure()
        exercise = None
        if self.supports_debug and self.number == 2:
            exercise = asyncio.create_task(self.exercise())
        if not self.supports_debug:
            exercise = asyncio.create_task(self.speak_after_input())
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
