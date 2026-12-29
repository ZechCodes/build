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


def create_fixture(port, evidence):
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
        case = readiness["busy" if current else "future_offers"]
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
            if await exact_setup(socket, number, record):
                speech = Speech(socket, record)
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
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535 or args.port in (18611, 18612):
        parser.error("use an isolated unprivileged port")
    web.run_app(create_fixture(args.port, Evidence(args.evidence)), host="127.0.0.1", port=args.port)
