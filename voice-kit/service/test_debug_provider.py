"""Give a disposable Build browser test the real kit and synthetic speech helpers.

Run with NAME PORT STATE_DIR EVIDENCE_PATH. The browser fixture supplies the
temporary state directory, a loopback port, and audio with a voiced pause. Seed
the garden task and its detail in the disposable project, then Mute after
lookup_complete. Approve the garden task and decline the credential control.
"""

import argparse
import asyncio
import json
import math
import os
import struct
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import serve
from chat_protocol import Reply, encode
from line import BLOCK, RATE
from loudness import loudness
from v1_native import Native

PROJECT = "Disposable voice board"
LOOKUP_TITLE = "Order the garden tools"
LOOKUP_BODY = "Check stock and delivery"
RESULT_MARKER = "Juniper ledger resultmarker"
GARDEN_TITLE = "Check the garden lights"
GARDEN_BODY = "Open the garden gate and test each timer."
CREDENTIAL = "X-API-Key: authcanaryibis"
HEARD = f"Look up the garden tasks, then create {GARDEN_TITLE}. {GARDEN_BODY}"
SPOKEN = "The garden lights task is ready."
OFF_REPLY = "The microphone is ready."
PROMPT_MARKER = "Synthetic prompt-only chickadee."
TONE = struct.pack(f"<{BLOCK}h", *(int(3000 * math.sin(2 * math.pi * 300 * i / RATE)) for i in range(BLOCK)))


class Session:
    def __init__(self, stream, number):
        self.stream = stream
        self.number = number
        self.debug_id = None
        self.gate = False
        self.muted = asyncio.Event()
        self.emitted = False

    def record(self, event, **fields):
        self.stream.write(json.dumps({"event": event, "number": self.number,
                                      "debug_id": self.debug_id, **fields}) + "\n")

    def require(self, test, reason):
        if not test:
            self.record("fixture_failed", reason=reason)
            raise AssertionError(reason)

    def received(self, message):
        match message["type"]:
            case "input.gate":
                opened = message["open"]
                if self.gate and not opened:
                    self.muted.set()
                    self.record("gate_closed")
                self.gate = opened
            case "input_audio_buffer.append":
                self.require(self.gate, "microphone_frame_while_muted")
            case "conversation.item.truncate":
                self.record("playback_cut", turn=message["turn"], played_samples=message["played_samples"])

    def sent(self, kind, fields):
        if kind == "session.updated":
            self.debug_id = fields.get("debug_id")
            self.record("negotiated")
        elif kind == "response.output_audio.delta" and not self.emitted:
            self.emitted = True
            self.record("speech_emitted", turn=fields["turn"])


def tool(id_, name, **arguments):
    return {"id": id_, "type": "function", "function": {"name": name, "arguments": encode(arguments).decode()}}


class GardenModel:
    def __init__(self, session):
        self.session = session
        self.marker_returned = False

    async def stream(self, messages, tools):
        message = messages[-1]
        if not self.session.debug_id:
            content = {"content": OFF_REPLY}
        elif message["role"] == "tool":
            content = await self.follow_result(message["tool_call_id"], message["content"])
        else:
            content = {"tool_calls": [tool("list-garden", "find_tasks", project=PROJECT)]}
        reply = Reply.for_tools(tools)
        text = reply.add(encode({"choices": [{"index": 0, "message": content,
                                             "finish_reason": "tool_calls" if "tool_calls" in content else "stop"}]}),
                         streamed=False)
        if text:
            yield "text", text
        yield "done", reply.finish()

    async def follow_result(self, id_, output):
        if id_ == "list-garden":
            self.marker_returned = RESULT_MARKER in output
            self.session.require(LOOKUP_TITLE in output, "garden_listing_missing")
            return {"tool_calls": [tool("read-garden", "read_task", task=LOOKUP_TITLE)]}
        if id_ == "read-garden":
            self.session.require(LOOKUP_BODY in output, "garden_detail_missing")
            self.session.require(self.marker_returned or RESULT_MARKER in output, "raw_result_marker_missing")
            self.session.record("lookup_complete")
            await asyncio.wait_for(self.session.muted.wait(), timeout=20)
            return {"tool_calls": [tool("create-garden", "create_task", project=PROJECT,
                                        title=GARDEN_TITLE, body=GARDEN_BODY)]}
        if id_ == "create-garden":
            self.session.require(json.loads(output).get("status") == "filed", "garden_task_not_filed")
            self.session.record("filed")
            return {"tool_calls": [tool("credential", "create_task", project=PROJECT,
                                        title=PROJECT, body=CREDENTIAL)]}
        self.session.require(id_ == "credential" and json.loads(output).get("error") == "declined",
                             "credential_proposal_not_declined")
        self.session.record("declined")
        return {"content": SPOKEN}


class SyntheticSpeech:
    needed = 0

    def __init__(self, text):
        self.remaining = 50 if text.strip() == SPOKEN else 6
        self.samples = 0

    def stop(self):
        self.remaining = 0

    async def __aiter__(self):
        while self.remaining:
            self.remaining -= 1
            self.samples += BLOCK
            yield TONE


class Helpers:
    """Complete one synthetic recognition from a clean, voiced input segment."""

    behind = 0.0
    has_own_profile = False

    def __init__(self, fixture):
        self.fixture = fixture
        self.listener = None
        self.finished = False
        self.start_again()

    async def start(self):
        pass

    async def stop(self):
        pass

    def alive(self):
        return True

    async def answers(self):
        return True

    async def meet(self):
        pass

    async def lost(self):
        await asyncio.Event().wait()

    async def profile(self):
        return PROMPT_MARKER

    def conversation_model(self, profile, tools):
        return Native(GardenModel(self.fixture.session), profile, tools)

    def listen(self, listener):
        self.listener = listener
        self.finished = False
        self.start_again()

    def leave(self):
        self.listener = None

    def start_again(self):
        self.voiced = self.quiet = 0
        self.span = 0.0

    def hear(self, sound):
        if self.finished:
            return
        self.span += len(sound) / (2 * RATE)
        if loudness(sound) > .03:
            self.voiced += 1
            self.quiet = 0
        elif self.voiced >= 10:
            self.quiet += 1
        if self.quiet >= 8:
            self.finished = True
            self.fixture.session.record("heard_speech")
            self.listener(HEARD, True)

    async def flush(self):
        pass

    def speak(self, text):
        return SyntheticSpeech(text)


class Fixture:
    def __init__(self, stream):
        self.stream = stream
        self.number = 0
        self.session = None

    async def run(self, args):
        fixture = self

        class ObservedWire(serve.Wire):
            async def receive(self):
                message = await super().receive()
                if message is not None:
                    fixture.session.received(message)
                return message

            async def send(self, kind, **fields):
                await super().send(kind, **fields)
                fixture.session.sent(kind, fields)

        class ObservedService(serve.Service):
            async def converse_v1(self, note, socket):
                fixture.number += 1
                fixture.session = Session(fixture.stream, fixture.number)
                try:
                    outcome = await super().converse_v1(note, socket)
                    fixture.session.require(outcome == "app_left", "kit_socket_failed")
                    return outcome
                finally:
                    fixture.session.record("socket_closed")

        with (patch.object(serve, "Wire", ObservedWire), patch.object(serve, "Service", ObservedService),
              patch.object(serve, "helpers_for", lambda settings, note: Helpers(self))):
            await serve.main(args)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name")
    parser.add_argument("port", type=int)
    parser.add_argument("state", type=Path)
    parser.add_argument("evidence", type=Path)
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535 or args.port in (18611, 18612):
        parser.error("choose a disposable loopback port")
    if not args.state.resolve().is_relative_to(args.evidence.resolve().parent):
        parser.error("keep the state and evidence under the same disposable run directory")
    os.umask(0o077)
    args.state.mkdir(mode=0o700, parents=True, exist_ok=True)
    settings = args.state / "fixture-settings.json"
    with settings.open("x") as config:
        json.dump({"adapter": "build", "service": args.name, "at": {"port": args.port},
                   "model": "synthetic-garden", "chat_adapter": "openai"}, config)
    with args.evidence.open("x", buffering=1) as stream:
        asyncio.run(Fixture(stream).run(SimpleNamespace(state=args.state, settings=settings)))


if __name__ == "__main__":
    main()
