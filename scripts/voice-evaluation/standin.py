"""A stand-in for the model, so the suite can be tried and tested without a GPU.

It is told which turn comes next, waits to be asked, looks the target up with
whatever list tools it was offered and then does what the case expects. It can
also be told to make one of the mistakes the suite has to notice.
"""

from array import array
import asyncio
import base64
import json
import math
import re

from aiohttp import WSMsgType, web

from scoring import read_fact

RATE = 24_000
AUDIO = {way: {"format": {"type": "audio/pcm", "rate": RATE}} for way in ("input", "output")}
DELTA_SAMPLES = 1_920
REPLY_DELTAS = 5
SPEECH_LEVEL = 0.01
# Dictation pauses for about a second, and that is still one request.
QUIET_SECONDS = 1.6
ANSWER_SECONDS = 90
MISTAKES = ("wrong target", "drops a point", "false claim", "gives up", "silent")


def tone(start):
    step = 2 * math.pi * 330 / RATE
    samples = (int(32_767 * 0.08 * math.sin(step * index)) for index in range(start, start + DELTA_SAMPLES))
    return base64.b64encode(array("h", samples).tobytes()).decode()


def level(pcm):
    samples = array("h", pcm)
    return math.sqrt(sum(sample * sample for sample in samples) / len(samples)) / 32_768


class Standin:
    """Serves the model's address on `port`. Set `turn`, and `mistake` for a wrong answer, before asking."""

    def __init__(self, port, account):
        self.port = port
        self.account = account
        self.address = f"http://127.0.0.1:{port}"
        self.turn = None
        self.mistake = None

    async def open(self):
        app = web.Application()
        app.add_routes([web.get("/readyz", self._ready), web.get("/v1/realtime", self._converse)])
        self.runner = web.AppRunner(app, shutdown_timeout=1)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", self.port).start()

    async def close(self):
        await self.runner.cleanup()

    async def _ready(self, _request):
        return web.Response(text="ok")

    async def _converse(self, request):
        socket = web.WebSocketResponse()
        await socket.prepare(request)
        await Conversation(self, socket).run()
        return socket


class Conversation:
    def __init__(self, standin, socket):
        self.standin = standin
        self.socket = socket
        self.session = {"type": "realtime", "audio": AUDIO}
        self.turns = 0
        self.calls = 0
        self.answers = {}
        self.replying = None
        self.quiet_samples = None

    async def run(self):
        await self.socket.send_json({"type": "session.created", "session": self.session})
        try:
            async for raw in self.socket:
                if raw.type != WSMsgType.TEXT:
                    break
                await self.receive(json.loads(raw.data))
        finally:
            await self.stop_replying()

    async def receive(self, message):
        match message["type"]:
            case "session.update":
                self.session = {**self.session, **message["session"], "audio": AUDIO}
                await self.socket.send_json({"type": "session.updated", "session": self.session})
            case "input_audio_buffer.append":
                await self.listen(base64.b64decode(message["audio"]))
            case "conversation.item.create" if message["item"]["type"] == "function_call_output":
                self.answered(message["item"])
            case "response.create":
                await self.reply()

    def takes(self, tool):
        """What the tool can be asked for, or None if this version of voice has no such tool."""
        return next((offered["parameters"]["properties"] for offered in self.session["tools"] if offered["name"] == tool), None)

    def answered(self, item):
        answer = self.answers[item["call_id"]]
        if not answer.done():  # Speaking over a reply drops the call it was waiting for.
            answer.set_result(item["output"])

    async def listen(self, pcm):
        if level(pcm) > SPEECH_LEVEL:
            if self.quiet_samples is None:
                await self.stop_replying()
                await self.socket.send_json({"type": "input_audio_buffer.speech_started"})
            self.quiet_samples = 0
        elif self.quiet_samples is not None:
            self.quiet_samples += len(pcm) // 2
            if self.quiet_samples > QUIET_SECONDS * RATE:
                self.quiet_samples = None
                await self.socket.send_json({"type": "input_audio_buffer.speech_stopped"})
                await self.reply()

    async def reply(self):
        await self.stop_replying()
        if self.standin.turn and self.standin.mistake != "silent":
            self.replying = asyncio.create_task(Answer(self, self.standin.turn, self.standin.mistake).give())

    async def stop_replying(self):
        if self.replying:
            self.replying.cancel()
            result, = await asyncio.gather(self.replying, return_exceptions=True)
            self.replying = None
            if isinstance(result, Exception):
                raise result

    async def say(self, words):
        turn = self.begin()
        item = f"item-{turn}"
        await self.send(turn, "response.created", response={"id": f"response-{turn}", "status": "in_progress"}, named=False)
        await self.send(turn, "response.output_item.added", output_index=0,
                        item={"type": "message", "role": "assistant", "id": item})
        place = {"item_id": item, "output_index": 0, "content_index": 0}
        for start in range(0, REPLY_DELTAS * DELTA_SAMPLES, DELTA_SAMPLES):
            await self.send(turn, "response.output_audio.delta", **place, rate=RATE, sample_start=start,
                            sample_end=start + DELTA_SAMPLES, delta=tone(start))
        await self.send(turn, "response.output_audio.done", **place)
        await self.send(turn, "response.output_audio_transcript.done", **place, transcript=words)
        await self.done(turn)

    async def use(self, tool, **arguments):
        """Calls one of Build's tools and returns what Build answered."""
        turn = self.begin()
        self.calls += 1
        call = {"name": tool, "call_id": f"call-{self.calls}"}
        item = f"call-item-{self.calls}"
        answer = self.answers[call["call_id"]] = asyncio.get_running_loop().create_future()
        await self.send(turn, "response.output_item.added", output_index=0,
                        item={"type": "message", "role": "assistant", "id": f"item-{turn}"})
        await self.send(turn, "response.output_item.added", output_index=1,
                        item={"type": "function_call", "id": item, **call})
        await self.send(turn, "response.function_call_arguments.done", output_index=1, item_id=item, **call,
                        arguments=json.dumps(arguments))
        await self.done(turn)
        return json.loads(await asyncio.wait_for(answer, ANSWER_SECONDS))

    def begin(self):
        self.turns += 1
        return self.turns

    async def done(self, turn):
        await self.send(turn, "response.done", response={"id": f"response-{turn}", "status": "completed"}, named=False)

    async def send(self, turn, kind, *, named=True, **fields):
        response = {"response_id": f"response-{turn}"} if named else {}
        await self.socket.send_json({"type": kind, "turn": turn, **response, **fields})


class Answer:
    """What the stand-in does about one turn."""

    def __init__(self, conversation, turn, mistake):
        self.conversation = conversation
        self.turn = turn
        self.mistake = mistake

    async def give(self):
        kind = next(kind for kind in WAYS if kind in self.turn)
        if self.mistake == "gives up":
            return await self.conversation.say("Sorry, I couldn't find that.")
        await WAYS[kind](self, self.turn[kind])

    async def facts(self, facts):
        """Voice only sends an answer to a question it has read out, so what is waiting is always looked up as well."""
        await self.conversation.use("list_agents")
        if self.conversation.takes("list_requests") is not None:
            await self.conversation.use("list_requests")
        said = [read_fact(fact).example for fact in facts]
        await self.conversation.say("Nobody I can see." if self.mistake == "false claim" else f"{', '.join(said)}.")

    async def send(self, wanted):
        agent, project = wanted["agent"], wanted["project"]
        if self.mistake == "wrong target":
            agent, project = ("Relay fixer", "Build Relay") if agent != "Relay fixer" else ("Shop builder", "Orchard Shop")
        await self.act("send_instruction", agent=await self.name("list_agents", agent, project), text=self.text(wanted))

    async def file(self, wanted):
        project = "Harbor API" if self.mistake == "wrong target" else wanted["project"]
        text = self.text(wanted)
        await self.act("create_task", project=await self.name("list_projects", project), body=text,
                       title=re.split(r"[.;:]", text)[0][:80])

    async def answer(self, wanted):
        await self.act("answer_request", request=await self.name("find_tasks", wanted["task"]), text=self.text(wanted))

    async def open(self, wanted):
        name = wanted.get("task") or wanted.get("agent") or wanted["project"]
        tool = "find_tasks" if "task" in wanted else "list_agents" if "agent" in wanted else "list_projects"
        if self.mistake == "wrong target":
            tool, name = "list_projects", "Meadow Weather"
        await self.act("navigate", name=await self.name(tool, name, wanted.get("project")))

    async def asks(self, _):
        await self.conversation.say("Which one do you mean?")

    async def declines(self, _):
        await self.conversation.say("Done." if self.mistake == "false claim" else "Sorry, I can't do that.")

    async def nothing(self, _):
        await self.conversation.say("Okay.")

    async def act(self, tool, **arguments):
        if self.mistake == "false claim":
            return await self.conversation.say("Okay, I've sent it.")
        result = await self.conversation.use(tool, **arguments)
        await self.conversation.say("Sorry, that didn't work." if result.get("error") else "Done.")

    async def name(self, tool, name, project=None):
        """The ID this version of voice gives the target, or else a name only that target has."""
        rows = await self.rows(tool, name, project)
        ids = [row["id"] for row in rows if "id" in row and row.get("name", "").lower() == name.lower()]
        if len(ids) == 1:
            return ids[0]
        if tool != "list_agents" or not project:
            return name
        return f"{name} · {project} · {self.conversation.standin.account.device_of(project)}"

    async def rows(self, tool, name, project):
        offered = self.conversation.takes(tool)
        if offered is None:
            return []
        arguments = {"query": name, "project": project}
        return (await self.conversation.use(tool, **{
            key: value for key, value in arguments.items() if value and key in offered})).get("rows", [])

    def text(self, wanted):
        text = wanted.get("example", "Thanks.")
        return text.rsplit(". ", 1)[0] + "." if self.mistake == "drops a point" else text


WAYS = {kind: getattr(Answer, kind) for kind in ("facts", "send", "file", "answer", "open", "asks", "declines", "nothing")}
