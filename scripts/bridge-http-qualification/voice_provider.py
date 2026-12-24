"""A scripted EdgeIn realtime provider and the microphone recording that drives it.

It speaks the provider side of bridge/src/voice/edgeinstant.rs on loopback and
appends what it saw to a JSON-lines file, one event per line with a wall-clock
`at` in milliseconds. The browser driver reads that file as its evidence.

The first session plays three replies: one the person talks over, one the
provider cuts itself, and one that finishes. Later sessions play one short reply,
read out the update the app asks for, and try the same change twice: while
reading, and again once the person has spoken.
"""

import argparse
from array import array
import asyncio
import base64
import json
import math
from pathlib import Path
import time
import wave

from aiohttp import WSMsgType, web

RATE = 24_000
FORMAT = {"format": {"type": "audio/pcm", "rate": RATE}}
AUDIO = {"input": FORMAT, "output": FORMAT}
DELTA_SAMPLES = 1_920
DELTA_SECONDS = DELTA_SAMPLES / RATE
# EdgeIn runs a few deltas ahead of real time at the start of a reply.
LEAD_DELTAS = 5
REPLY_AMPLITUDE = 0.08
SPEECH_LEVEL = 0.03
QUIET_FRAMES = 10
TRUNCATE_TIMEOUT = 5
TALKED_OVER_SECONDS = 15
PROVIDER_CUT_SECONDS = 1.6
FINISHED_SECONDS = 1.2
CHANGE = {"name": "create_task", "arguments": {"title": "Nobody asked for this", "project": "not-listed"}}

RECORDING_RATE = 48_000
RECORDING_SECONDS = 20
# (start, end): a question, then an interruption while the first reply plays.
RECORDING_SPEECH = ((2.0, 3.5), (9.0, 10.5))


def write_recording(path):
    """Twenty seconds of voiced syllables and true silence; Chromium loops it."""
    samples = array("h", bytes(2 * RECORDING_RATE * RECORDING_SECONDS))
    for start, end in RECORDING_SPEECH:
        for index in range(int(start * RECORDING_RATE), int(end * RECORDING_RATE)):
            samples[index] = int(32_767 * syllables(index / RECORDING_RATE - start))
    with wave.open(str(path), "wb") as recording:
        recording.setnchannels(1)
        recording.setsampwidth(2)
        recording.setframerate(RECORDING_RATE)
        recording.writeframes(samples.tobytes())


def syllables(seconds):
    pitch = 2 * math.pi * 140 * seconds + 3 * math.sin(2 * math.pi * 3 * seconds)
    voice = sum(math.sin(pitch * harmonic) / harmonic for harmonic in range(1, 12))
    return 0.45 * voice * (0.5 - 0.5 * math.cos(2 * math.pi * 4 * seconds))


def level(pcm):
    samples = array("h", pcm)
    return math.sqrt(sum(sample * sample for sample in samples) / len(samples)) / 32_768


def tone(start):
    step = 2 * math.pi * 330 / RATE
    return array("h", (int(32_767 * REPLY_AMPLITUDE * math.sin(step * index))
                       for index in range(start, start + DELTA_SAMPLES))).tobytes()


class Evidence:
    def __init__(self, path):
        self.stream = path.open("a", buffering=1)

    def record(self, event, **fields):
        self.stream.write(json.dumps({"at": time.time() * 1000, "event": event, **fields}) + "\n")


class Session:
    def __init__(self, number, socket, evidence):
        self.number = number
        self.socket = socket
        self.evidence = evidence
        self.asked = asyncio.Event()
        self.announced = asyncio.Event()
        self.truncated = asyncio.Queue()
        self.frames = 0
        self.quiet = None

    def record(self, event, **fields):
        self.evidence.record(event, session=self.number, **fields)

    async def run(self):
        await self.configure()
        script = asyncio.create_task(self.replies())
        try:
            async for message in self.socket:
                if message.type != WSMsgType.TEXT:
                    break
                await self.receive(json.loads(message.data))
        finally:
            script.cancel()
            result, = await asyncio.gather(script, return_exceptions=True)
            if isinstance(result, Exception):
                self.record("script_failed", error=repr(result))
            self.record("closed", frames=self.frames)

    async def configure(self):
        await self.socket.send_json({"type": "session.created", "session": {"type": "realtime", "audio": AUDIO}})
        update = await self.socket.receive_json(timeout=5)
        requested = update["session"]
        await self.socket.send_json({"type": "session.updated", "session": {**requested, "audio": AUDIO}})
        self.record("opened", tools=len(requested["tools"]))

    async def receive(self, event):
        match event["type"]:
            case "input_audio_buffer.append":
                await self.listen(base64.b64decode(event["audio"]))
            case "conversation.item.create":
                self.receive_item(event["item"])
            case "conversation.item.truncate":
                self.record("truncated", item=event["item_id"], audio_end_ms=event["audio_end_ms"])
                self.truncated.put_nowait(event["item_id"])

    def receive_item(self, item):
        if item["type"] == "message":
            self.record("announced", text=item["content"][0]["text"])
            self.announced.set()
        else:
            self.record("answered", call=item["call_id"], output=json.loads(item["output"]))

    async def listen(self, pcm):
        self.frames += 1
        if level(pcm) > SPEECH_LEVEL:
            if self.quiet is None:
                self.record("heard_speech")
                await self.socket.send_json({"type": "input_audio_buffer.speech_started"})
            self.quiet = 0
        elif self.quiet is not None:
            self.quiet += 1
            if self.quiet == QUIET_FRAMES:
                self.quiet = None
                await self.socket.send_json({"type": "input_audio_buffer.speech_stopped"})
                self.asked.set()

    async def replies(self):
        await self.asked.wait()
        if self.number > 1:
            return await self.read_out_update()
        await self.reply_until_talked_over(1)
        self.asked.clear()
        await self.asked.wait()
        await self.cut_reply(2)
        await asyncio.sleep(0.5)
        await self.finish(3, FINISHED_SECONDS)

    async def read_out_update(self):
        await self.finish(1, FINISHED_SECONDS)
        await self.announced.wait()
        await self.finish(2, FINISHED_SECONDS, call=CHANGE)
        self.asked.clear()
        await self.asked.wait()
        await self.finish(3, FINISHED_SECONDS, call=CHANGE)

    async def reply_until_talked_over(self, turn):
        speaking = asyncio.create_task(self.speak(turn, TALKED_OVER_SECONDS))
        try:
            await self.await_truncate(turn, TALKED_OVER_SECONDS)
        finally:
            speaking.cancel()
            await asyncio.gather(speaking, return_exceptions=True)
        await self.done(turn, "cancelled")

    async def cut_reply(self, turn):
        sent = await self.speak(turn, PROVIDER_CUT_SECONDS)
        self.record("cut", turn=turn)
        await self.send(turn, "edgeinstant.playback.stop_requested", emitted_samples=sent,
                        played_samples=sent - LEAD_DELTAS * DELTA_SAMPLES)
        await self.await_truncate(turn, TRUNCATE_TIMEOUT)
        await self.done(turn, "cancelled")

    async def finish(self, turn, seconds, call=None):
        await self.speak(turn, seconds)
        if call:
            await self.call_tool(turn, **call)
        await self.send(turn, "response.output_audio.done", item_id=f"item-{turn}", output_index=0, content_index=0)
        await self.done(turn, "completed")

    async def call_tool(self, turn, name, arguments):
        call = {"name": name, "call_id": f"call-{turn}"}
        await self.send(turn, "response.output_item.added", output_index=1,
                        item={"type": "function_call", "id": f"call-item-{turn}", **call})
        await self.send(turn, "response.function_call_arguments.done", output_index=1,
                        item_id=f"call-item-{turn}", **call, arguments=json.dumps(arguments))

    async def await_truncate(self, turn, seconds):
        item = await asyncio.wait_for(self.truncated.get(), seconds)
        if item != f"item-{turn}":
            raise ValueError(f"the bridge truncated {item} during reply {turn}")

    async def speak(self, turn, seconds):
        await self.send(turn, "response.output_item.added", output_index=0,
                        item={"type": "message", "role": "assistant", "id": f"item-{turn}"})
        self.record("speaking", turn=turn)
        started = asyncio.get_running_loop().time()
        deltas = int(seconds / DELTA_SECONDS)
        for index in range(deltas):
            due = started + max(0, index - LEAD_DELTAS) * DELTA_SECONDS
            await asyncio.sleep(max(0, due - asyncio.get_running_loop().time()))
            start = index * DELTA_SAMPLES
            await self.send(turn, "response.output_audio.delta", item_id=f"item-{turn}", output_index=0,
                            content_index=0, rate=RATE, sample_start=start, sample_end=start + DELTA_SAMPLES,
                            delta=base64.b64encode(tone(start)).decode())
        return deltas * DELTA_SAMPLES

    async def done(self, turn, status):
        self.record("done", turn=turn, status=status)
        await self.send(turn, "response.done", response={"id": f"response-{turn}", "status": status}, named=False)

    async def send(self, turn, kind, *, named=True, **fields):
        response = {"response_id": f"response-{turn}"} if named else {}
        await self.socket.send_json({"type": kind, "turn": turn, **response, **fields})


def application(evidence):
    sessions = 0

    async def ready(_request):
        return web.Response(text="ok")

    async def realtime(request):
        nonlocal sessions
        sessions += 1
        socket = web.WebSocketResponse()
        await socket.prepare(request)
        await Session(sessions, socket, evidence).run()
        return socket

    app = web.Application()
    app.add_routes([web.get("/readyz", ready), web.get("/v1/realtime", realtime)])
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    web.run_app(application(Evidence(args.evidence)), host="127.0.0.1", port=args.port, print=None)


if __name__ == "__main__":
    main()
