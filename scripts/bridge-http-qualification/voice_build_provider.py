"""Controlled CPU-only v1 speech listener for the disposable app smoke test."""

import argparse
import asyncio
import base64
import json
from contextlib import suppress
from pathlib import Path

from aiohttp import WSMsgType, web
from voice_provider import (
    DELTA_SAMPLES,
    DELTA_SECONDS,
    SPEECH_LEVEL,
    Evidence,
    level,
    tone,
)

CONTRACT = Path(__file__).resolve().parents[2] / "voice-service"
SUBPROTOCOL = "build.voice.service.v1"
MAX_FRAME_BYTES = 32_768
INPUT_SAMPLES = 960


def setup_vectors():
    vectors = json.loads((CONTRACT / "vectors.json").read_text())["vectors"]
    return {vector["name"]: [step["event"] for step in vector["steps"]]
            for vector in vectors if vector["name"] in ("setup_before_media", "bad_echo")}


def tool_vectors():
    vectors = json.loads((CONTRACT / "vectors.json").read_text())
    trace = next(vector for vector in vectors["vectors"] if vector["name"] == "reverse_results")
    return vectors["setups"]["tool_session"][0]["event"], [step["event"] for step in trace["steps"]]


async def permission_setup(socket, number, record):
    offer, _ = tool_vectors()
    features = [*offer["features"], "context", "announcements", "local_debug"]
    await socket.send_json({**offer, "features": features})
    update = await socket.receive_json(timeout=5)
    assert update["features"] == ["tools", "context", "announcements"]
    assert "debug_id" not in update
    tools = [tool["name"] for tool in update["tools"]]
    assert ("create_task" in tools) == (number != 4)
    record("negotiated_permissions", features=update["features"], create="create_task" in tools)
    await socket.send_json({**update, "type": "session.updated"})


async def exact_setup(socket, number, record):
    vectors = setup_vectors()
    created, update, incorrect = vectors["bad_echo"]
    _, minimal_update, _ = vectors["setup_before_media"]
    assert update == minimal_update
    await socket.send_json(created)
    assert await socket.receive_json(timeout=2) == update
    if number == 2:
        await socket.send_json(incorrect)
        frame = await socket.receive(timeout=2)
        assert frame.type in (WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING)
        record("bad_echo_closed")
        return False
    record("setup_waiting")
    try:
        await socket.receive(timeout=0.8)
    except TimeoutError:
        record("no_early_input")
    else:
        raise AssertionError("the bridge sent input or closed before the echo")
    record("echo_sent")
    await socket.send_json({**update, "type": "session.updated"})
    record("opened")
    return True


async def speak(socket, record):
    # Separate the service's reply from the page's mute chime.
    await asyncio.sleep(0.5)
    await socket.send_json({"type": "response.created", "turn": 1})
    record("speaking")
    for block in range(8):
        start = block * DELTA_SAMPLES
        await socket.send_json({"type": "response.output_audio.delta", "turn": 1, "start": start,
                                "delta": base64.b64encode(tone(start)).decode("ascii")})
        await asyncio.sleep(DELTA_SECONDS)
    await socket.send_json({"type": "response.done", "turn": 1, "status": "completed"})
    record("done")


class Speech:
    def __init__(self, socket, record):
        self.socket = socket
        self.record = record
        self.gate = None
        self.samples = 0
        self.heard = False
        self.eligible = False
        self.reply = None

    def set_gate(self, opened):
        assert type(opened) is bool and self.gate is not opened
        self.gate = opened
        self.record("input_open" if opened else "input_closed", samples=self.samples)
        if not opened and self.eligible and self.reply is None:
            self.reply = asyncio.create_task(speak(self.socket, self.record))
        self.eligible = False

    def receive(self, event):
        match event["type"]:
            case "input.gate":
                assert set(event) == {"type", "open"}
                self.set_gate(event["open"])
            case "input_audio_buffer.append":
                assert set(event) == {"type", "start", "audio"}
                assert self.gate is True and event["start"] == self.samples
                raw = base64.b64decode(event["audio"], validate=True)
                assert len(raw) == INPUT_SAMPLES * 2
                self.samples += INPUT_SAMPLES
                if level(raw) > SPEECH_LEVEL:
                    self.eligible = True
                    if not self.heard:
                        self.heard = True
                        self.record("heard_speech")
            case "input.gap":
                assert self.gate is True and event["at"] == self.samples
                self.eligible = False
                self.record("input_gap")
            case _:
                raise AssertionError("unexpected provider event")

    async def run(self):
        try:
            async for message in self.socket:
                assert message.type == WSMsgType.TEXT
                self.receive(json.loads(message.data))
        finally:
            if self.reply:
                self.reply.cancel()
                with suppress(asyncio.CancelledError):
                    await self.reply


class Permissions(Speech):
    def __init__(self, socket, record, session, control):
        super().__init__(socket, record)
        self.session = session
        self.control = control
        self.results = asyncio.Queue()
        self.voiced = 0
        self.last_voice = None
        self.last_gap = None
        self.whole_utterance = False
        self.capture_number = 0
        self.context = False
        self.update = asyncio.Event()
        self.voice_after_proposal = 0

    def set_gate(self, opened):
        assert type(opened) is bool and self.gate is not opened
        self.gate = opened
        self.record("input_open" if opened else "input_closed", samples=self.samples)
        if not opened and self.reply is None and self.capture_number:
            if self.voiced >= 10:
                self.reply = asyncio.create_task(self.offer_call())
            else:
                self.record("capture_discarded", capture=self.capture_number)

    def observe_speech(self, event):
        if level(base64.b64decode(event["audio"], validate=True)) <= SPEECH_LEVEL:
            return
        start_of_span = self.last_voice is None or self.samples - self.last_voice >= 12_000
        if start_of_span:
            self.whole_utterance = self.last_gap is None or self.samples - self.last_gap >= 24_000
            self.voiced = 0
        self.last_voice = self.samples
        if self.reply is not None:
            self.voice_after_proposal += 1
            if self.voice_after_proposal == 7:
                self.record("followup_captured")
        elif self.whole_utterance:
            self.voiced += 1
            if self.voiced == 10:
                self.capture_number += 1
                self.record("request_captured", capture=self.capture_number)

    def receive(self, event):
        match event["type"]:
            case "session.context":
                assert self.gate is None and not self.context
                self.context = True
                self.record("context_received")
            case "input_audio_buffer.append":
                super().receive(event)
                self.observe_speech(event)
            case "input.gap":
                super().receive(event)
                self.last_gap = self.samples
                self.last_voice = None
                self.voiced = 0
            case "conversation.item.create":
                item = event["item"]
                assert item["type"] == "function_call_output"
                result = json.loads(item["output"])
                self.record("permission_result", call=item["call_id"], error=result.get("error"), status=result.get("status"))
                self.results.put_nowait(item["call_id"])
            case "announcement":
                assert event["text"] == "An agent is finished."
                self.record("announcement")
                self.update.set()
            case "conversation.item.truncate" | "response.cancel" | "session.hold":
                self.record(event["type"])
            case _:
                super().receive(event)

    async def offer_call(self):
        _, trace = tool_vectors()
        await self.socket.send_json(trace[2])
        call = trace[3]
        if self.session != 4:
            call = {**call, "name": "create_task", "call_id": "file_fixture",
                    "arguments": {"title": f"Permission case {self.session}", "project": "Voice permissions"}}
        await self.socket.send_json(call)
        await self.socket.send_json(trace[6])
        self.record("proposal_sent", capture=self.capture_number)
        if self.session == 6:
            while not self.control.exists():
                await asyncio.sleep(0.04)
            await self.socket.send_json({"type": "approval", "id": call["call_id"]})
            self.record("forged_approval_sent")
            return
        assert await asyncio.wait_for(self.results.get(), timeout=30) == call["call_id"]
        if self.session == 3:
            await self.socket.send_json(trace[8])
            await self.socket.send_json({**call, "turn": 2, "call_id": "repeat_fixture"})
            assert await asyncio.wait_for(self.results.get(), timeout=15) == "repeat_fixture"
            await self.socket.send_json({"type": "response.done", "turn": 2, "status": "completed"})
            await self.announce_and_propose(call)

    async def announce_and_propose(self, call):
        await asyncio.wait_for(self.update.wait(), timeout=20)
        await self.socket.send_json({"type": "response.created", "turn": 3})
        await self.socket.send_json({**call, "turn": 3, "call_id": "unprompted_fixture",
                                    "arguments": {**call["arguments"], "title": "Unprompted update"}})
        for block in range(6):
            start = block * DELTA_SAMPLES
            await self.socket.send_json({"type": "response.output_audio.delta", "turn": 3, "start": start,
                                        "delta": base64.b64encode(tone(start)).decode("ascii")})
            await asyncio.sleep(DELTA_SECONDS)
        await self.socket.send_json({"type": "response.done", "turn": 3, "status": "completed"})
        assert await asyncio.wait_for(self.results.get(), timeout=15) == "unprompted_fixture"


def create_fixture(port, evidence, permissions=False):
    current = 0
    sessions = 0
    host = f"127.0.0.1:{port}"
    ready_cases = json.loads((CONTRACT / "transport.json").read_text())["readiness"]
    readiness = {case["name"]: case for case in ready_cases}

    def check_request(request):
        if "Origin" in request.headers:
            raise web.HTTPForbidden()
        if request.headers.getall("Host", []) != [host] or request.query_string:
            raise web.HTTPBadRequest()

    async def ready(request):
        check_request(request)
        if not current and permissions:
            return web.json_response({"versions": [1], "features": ["tools", "context", "announcements", "local_debug"]})
        case = readiness["busy" if current else "minimal"]
        return web.json_response(case["body"], status=case["status"])

    async def realtime(request):
        nonlocal current, sessions
        check_request(request)
        if request.headers.getall("Sec-WebSocket-Protocol", []) != [SUBPROTOCOL]:
            raise web.HTTPBadRequest()
        if current:
            return web.json_response({"state": "busy"}, status=503)
        socket = web.WebSocketResponse(protocols=(SUBPROTOCOL,), max_msg_size=MAX_FRAME_BYTES, compress=False)
        sessions += 1
        current = sessions
        number = current
        speech = None

        def record(event, **fields):
            evidence.record(event, session=number, **fields)

        try:
            await socket.prepare(request)
            if permissions:
                await permission_setup(socket, number, record)
                speech = Permissions(socket, record, number, Path(evidence.stream.name).with_name("forge-approval"))
            elif await exact_setup(socket, number, record):
                speech = Speech(socket, record)
            if speech:
                await speech.run()
        except (AssertionError, KeyError, ValueError, TimeoutError) as error:
            record("script_failed", error=type(error).__name__)
        finally:
            current = 0
            record("closed", frames=speech.samples // INPUT_SAMPLES if speech else 0)
        return socket

    app = web.Application()
    app.add_routes([web.get("/readyz", ready), web.get("/v1/realtime", realtime)])
    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument("--permissions", action="store_true")
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535 or args.port in (18611, 18612):
        parser.error("use an isolated unprivileged port")
    web.run_app(create_fixture(args.port, Evidence(args.evidence), args.permissions), host="127.0.0.1", port=args.port)
