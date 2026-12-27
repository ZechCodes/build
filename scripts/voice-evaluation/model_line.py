"""The line between the bridge and the model, written down as messages pass.

The bridge connects here as if this were the model. Everything is handed on
unchanged; recordings keep the words, the calls and the times, never the sound.
"""

import asyncio
from contextlib import suppress
import json
import math
from pathlib import Path
import time

from aiohttp import ClientSession, TCPConnector, WSMsgType, WSServerHandshakeError, web

BUSY = "conversation_already_has_active_response"
ASK = {"type": "response.create"}
CONNECT_SECONDS = 5
# The model stays taken for a moment after a conversation, and the next case begins sooner than a person would.
ENDING_SECONDS = 3
RETRY_SECONDS = 0.1
BUSY_STATUS = 503
# Everything on 127.x.x.x is this machine. Calling from an address of its own tells the suite apart from the app.
SUITE_ADDRESS = "127.0.0.2"
TABLE = Path("/proc/net/tcp")
ESTABLISHED = "01"


def now():
    return time.time() * 1000


def others(port, table=None):
    """Connections to the model's port that are not the suite's, and whether each is still open.

    A closed connection stays listed for a minute, so even a refused attempt is seen.
    """
    model, found = f"0100007F:{port:04X}", {}
    for _, here, there, state, *_ in (row.split() for row in (table or TABLE.read_text()).splitlines()[1:]):
        # Whichever side closed first keeps the row.
        caller = there if here == model else here if there == model else None
        if caller and not caller.startswith(("0200007F:", "00000000:")):
            found[caller] = found.get(caller, False) or state == ESTABLISHED
    return found


class Exchange:
    """What passed on the line after one request."""

    def __init__(self, events):
        self.events = events

    def each(self, *kinds):
        return [event for event in self.events if event["type"] in kinds]

    @property
    def reply(self):
        words = [event["transcript"].strip() for event in self.each("response.output_audio_transcript.done")]
        return " ".join(filter(None, words))

    @property
    def calls(self):
        outputs = self._outputs()
        return [{"name": event["name"], "arguments": _parsed(event["arguments"]),
                 "output": outputs.get(event["call_id"], {}).get("item", {}).get("output")}
                for event in self.each("response.function_call_arguments.done")]

    def sound_after(self, moment):
        """When the first sound after `moment` left the model, or None if it stayed silent."""
        return next((event["at"] for event in self.each("response.output_audio.delta") if event["at"] >= moment), None)

    def reacted_after(self, moment):
        return any(event["at"] >= moment for event in self.each("response.created", "response.output_item.added"))

    @property
    def last_at(self):
        """When anything last passed. Checks for speech go on all the time and say nothing."""
        return max((event["at"] for event in self.events), default=0)

    @property
    def busy(self):
        """A reply is being made, a call has no answer yet, or its answer has had no reply yet."""
        return self._reply_open() or self._call_open() or self._answer_unread()

    def _outputs(self):
        items = [event for event in self.each("conversation.item.create") if event["by"] == "bridge"]
        return {event["item"]["call_id"]: event for event in items if event["item"]["type"] == "function_call_output"}

    def _reply_open(self):
        begun = {event["turn"] for event in self.each("response.created", "response.output_item.added")}
        ended = {event["turn"] for event in self.each("response.done")}
        return bool(begun - ended)

    def _call_open(self):
        dropped = {call for event in self.each("edgeinstant.function_calls.cancelled") for call in event["call_ids"]}
        called = {event["call_id"] for event in self.each("response.function_call_arguments.done")}
        return bool(called - dropped - set(self._outputs()))

    def _answer_unread(self):
        """The reply that made a call can end after its answer arrives, without having used it."""
        asked_in = {event["call_id"]: event["turn"] for event in self.each("response.function_call_arguments.done")}
        call, answered = max(((call, event["at"]) for call, event in self._outputs().items()),
                             key=lambda answer: answer[1], default=(None, 0))
        settled = self.each("edgeinstant.function_calls.cancelled") + [
            event for event in self.each("response.done") if event["turn"] != asked_in.get(call)]
        return answered > max((event["at"] for event in settled), default=0)


class ModelLine:
    """Serves the model's address to the bridge and passes everything on to the model at `upstream`."""

    def __init__(self, upstream, port):
        self.upstream = upstream
        self.port = port
        self.events = []
        self.bridge = self.model = None
        self.typed = self.refused = False
        self.ended = -math.inf

    async def open(self):
        self.client = ClientSession(connector=TCPConnector(local_addr=(SUITE_ADDRESS, 0)))
        app = web.Application()
        app.add_routes([web.get("/readyz", self._ready), web.get("/v1/realtime", self._connect)])
        self.runner = web.AppRunner(app, shutdown_timeout=1)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", self.port).start()

    async def close(self):
        await self.runner.cleanup()
        await self.client.close()

    def since(self, mark):
        return Exchange(self.events[mark:])

    @property
    def given(self):
        """Everything the model has been told in this session, apart from what the person said."""
        texts = []
        for event in self.events:
            if event["by"] == "bridge" and event["type"] == "session.update":
                texts.append(event["session"].get("instructions", ""))
            elif event["by"] == "bridge" and event["type"] == "conversation.item.create":
                texts += _texts(event["item"])
        return texts

    async def type(self, text):
        """Asks in writing. The bridge is told somebody spoke, because to the model a person just did.

        Once voice has hung up nobody hears it, as with speech."""
        self.typed = True
        content = [{"type": "input_text", "text": text}]
        with suppress(ConnectionResetError):
            for kind in ("speech_started", "speech_stopped"):
                await self._say(self.bridge, {"type": f"input_audio_buffer.{kind}"})
            await self._say(self.model, {"type": "conversation.item.create",
                                         "item": {"type": "message", "role": "user", "content": content}})
            await self._say(self.model, ASK)

    async def _say(self, socket, message):
        self._note("suite", message)
        await socket.send_json(message)

    def _note(self, by, message):
        if message["type"] == "input_audio_buffer.append":
            return
        event = {"at": now(), "by": by, **message}
        if message["type"] == "response.output_audio.delta":
            event.pop("delta", None)
        self.events.append(event)

    async def _ready(self, _request):
        async with self.client.get(self.upstream + "/readyz") as answer:
            return web.Response(status=answer.status, body=await answer.read())

    async def _connect(self, request):
        began = now()
        try:
            model = await self._reach_model()
        except WSServerHandshakeError as refused:
            return web.Response(status=refused.status)
        async with model:
            bridge = web.WebSocketResponse(max_msg_size=0)
            await bridge.prepare(request)
            self.events, self.bridge, self.model, self.typed, self.refused = [], bridge, model, False, False
            if (waited := round(now() - began)) > RETRY_SECONDS * 1000:
                self._note("suite", {"type": "waited_for_model", "milliseconds": waited})
            both = [asyncio.create_task(self._pass("bridge", bridge, model)),
                    asyncio.create_task(self._pass("model", model, bridge))]
            await asyncio.wait(both, return_when=asyncio.FIRST_COMPLETED)
            for each in both:
                each.cancel()
            await bridge.close()
        self.ended = time.monotonic()
        return bridge

    async def _reach_model(self):
        while True:
            try:
                return await asyncio.wait_for(
                    self.client.ws_connect(self.upstream + "/v1/realtime", max_msg_size=0), CONNECT_SECONDS)
            except WSServerHandshakeError as refused:
                if refused.status != BUSY_STATUS or time.monotonic() - self.ended > ENDING_SECONDS:
                    raise
            await asyncio.sleep(RETRY_SECONDS)

    async def _pass(self, by, source, target):
        async for raw in source:
            if raw.type != WSMsgType.TEXT:
                return
            message = json.loads(raw.data)
            self._note(by, message)
            if by == "model" and await self._asked_too_soon(message):
                continue
            await target.send_str(raw.data)

    async def _asked_too_soon(self, message):
        """The model keeps a typed request it was too busy for, and has to be asked again."""
        if self.typed and message["type"] == "error" and (message.get("error") or {}).get("code") == BUSY:
            self.typed, self.refused = False, True
            return True
        if message["type"] == "response.created":
            self.typed = False
        if message["type"] == "response.done" and self.refused:
            self.typed, self.refused = True, False
            await self._say(self.model, ASK)
        return False


def _texts(item):
    if item["type"] == "function_call_output":
        return [item["output"]]
    return [part.get("text", "") for part in item.get("content", [])]


def _parsed(arguments):
    try:
        return json.loads(arguments)
    except ValueError:
        return arguments
