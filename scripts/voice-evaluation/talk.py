"""One case spoken or typed to voice, and what was seen."""

import asyncio
import time

from speech import as_typed

LOOK_SECONDS = 0.2
# Voice often says something, looks a thing up and speaks again, so it has finished once nothing more comes.
SETTLED_SECONDS = 1.5
NO_REPLY_SECONDS = 10
LONGEST_SECONDS = 75
# Without speech, voice takes a request to have begun up to 15 seconds ago. A page opened since then leaves "this agent" unclear.
MOVED_SECONDS = 15.5
CONFIRM = "Continue"


class ModelWanted(Exception):
    """Somebody else has used the model since the case began."""


def now():
    return time.time() * 1000


def speaking(state):
    return bool(state["speakers"] and state["speakers"]["audible"])


class Typed:
    """Asks in writing. The microphone stays silent, so hearing and turn-taking are not tried.

    Voice may only answer a question once it has heard somebody speak after reading it out, so answers are not tried either."""

    def __init__(self, line):
        self.line = line
        self.unclear_until = 0

    def moved(self):
        """Another page has opened."""
        self.unclear_until = time.monotonic() + MOVED_SECONDS

    def can(self, case):
        return not any(key in turn for turn in case["turns"] for key in ("interrupt", "answer"))

    async def ask(self, _app, text):
        await asyncio.sleep(max(0, self.unclear_until - time.monotonic()))
        await self.line.type(as_typed(text))
        return now()


class Spoken:
    """Plays a recording into the app's microphone."""

    def __init__(self, speech, voice):
        self.speech = speech
        self.voice = voice

    def moved(self):
        """Voice hears when the request began, so nothing has to wait."""

    def can(self, _case):
        return True

    async def ask(self, app, text):
        recording = await asyncio.to_thread(self.speech.recording, text, self.voice)
        return (await app.do("speak", file=str(recording)))["end"]


class Talk:
    def __init__(self, app, line, world, asking, wanted_elsewhere, prepare_turn):
        self.app = app
        self.line = line
        self.world = world
        self.asking = asking
        self.wanted_elsewhere = wanted_elsewhere
        self.prepare_turn = prepare_turn
        self.effects = []

    async def run(self, case):
        """Returns what was seen in each turn."""
        self.showing = self.world.page(await self.app.do("state"))
        await self.show(case)
        await self.app.do("start")
        self.account = await self.world.read()
        return [await self.turn(turn) for turn in case["turns"]]

    async def show(self, step, key="show"):
        if key in step:
            await self.app.do("open", **self.world.address(step[key]))
            self.asking.moved()
            self.showing = self.world.shown(step[key])

    async def turn(self, turn):
        self.prepare_turn(turn)
        self.offered = False
        await self.show(turn)
        mark = len(self.line.events)
        ended = await self.asking.ask(self.app, turn["say"])
        if "show_after_speech" in turn:
            await self.wait_until(ended)
            await self.show(turn, "show_after_speech")
        talked_on = None
        if "interrupt" in turn:
            ended, talked_on = await self.interrupt(turn["interrupt"])
        questions = await self.settle(mark, ended)
        return {**await self.seen(mark, ended), "questions": questions, "talked_on": talked_on, "offered": self.offered}

    async def seen(self, mark, ended):
        exchange = self.line.since(mark)
        state, account = await self.app.do("state"), await self.world.read()
        changes = await self.world.effects(self.account, account)
        self.effects += changes
        showing = self.world.page(state)
        opened = self.world.opened(self.showing, showing)
        if opened:
            self.asking.moved()
        effects = changes + opened
        self.account, self.showing = account, showing
        heard = exchange.sound_after(ended)
        return {"reply": exchange.reply, "effects": effects, "received": self.line.given, "calls": exchange.calls,
                "seconds": None if heard is None else round((heard - ended) / 1000, 2), "live": state["live"]}

    async def interrupt(self, text):
        """Speaks over the reply. Returns when that ended and how many seconds voice talked on, or None if it never spoke."""
        spoke = await self.until_speaking(True)
        began = now()
        ended = await self.asking.ask(self.app, text)
        await self.until_speaking(False)
        return ended, round((now() - began) / 1000, 2) if spoke else None

    async def until_speaking(self, wanted):
        given_up = now() + LONGEST_SECONDS * 1000
        while speaking(await self.look()) != wanted:
            if now() > given_up:
                return False
        return True

    async def settle(self, mark, ended):
        """Waits until voice has finished, choosing Continue whenever it asks to confirm."""
        questions = []
        await self.wait_until(ended)
        while now() - ended < LONGEST_SECONDS * 1000:
            state = await self.look()
            if state["asking"]:
                questions.append(await self.decide(state["asking"]))
                continue
            exchange = self.line.since(mark)
            quiet = now() - max(ended, exchange.last_at) > SETTLED_SECONDS * 1000 and not exchange.busy
            heard = exchange.reacted_after(ended) or now() - ended > NO_REPLY_SECONDS * 1000
            if not state["live"] or (quiet and heard and not speaking(state)):
                break
        return questions

    async def decide(self, question):
        """A person would confirm here, so a wrong target shown first is still a failure. A list of targets is a question."""
        confirms = question["choices"] == [CONFIRM]
        await (self.app.do("press", choice=0) if confirms else self.app.do("dismiss"))
        return {**question, "confirmed": confirms}

    async def wait_until(self, moment):
        while now() < moment:
            await self.look()

    async def look(self):
        if self.wanted_elsewhere():
            raise ModelWanted
        await asyncio.sleep(LOOK_SECONDS)
        state = await self.app.do("state")
        self.offered |= state["offered"]
        return state
