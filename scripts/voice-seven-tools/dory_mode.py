"""Parakeet listens, Dory thinks, a speech model talks. EdgeIn isn't involved.

Only words start a turn. Dory begins as soon as a request seems complete; more words before anything has been heard extend it, and Dory
begins again. What sends or changes something waits until the user has been quiet for a while. Words during a reply stop it, unless
they are only "mm-hm" or the reply itself, and Dory is told how much of it was heard.

Tools run on their own. Dory is told when each has started and what came of it, and can talk meanwhile. When two seconds have passed
and nothing has been heard, Dory is asked to say what it is doing: in its second place, if it is in the middle of writing.
"""
import asyncio, base64, functools, json, time

import dory_words as D
import needle_words as W
from build_side import CHANGES, UNSURE, Side, places
from dory_helpers import ASIDE, Helpers  # noqa: F401 (the front starts the helpers)
from dory_memory import Call, Memory, plain
from hearing import Hearing
from line import Line
from voice import Voice

TICK = .04
NUDGE = 2.0         # Seconds of silence after the end of a request before Dory is asked to say something...
NUDGE_AGAIN = 20.0  # ...and before it is asked again.
RUNS = 8            # How often Dory may go on in one request.
LOOKUP = 15.0       # Longest wait for a lookup.
CHANGE = 300.0      # The user may have to approve on screen first.
TRIES = 3           # How often a lookup is tried when the user talks over it.
ECHO = 1.5          # Our own voice can still come in this long after it has ended.
QUESTION = 20.0     # How long a short answer still belongs to a question.

WORKING = "[It has been {seconds} seconds and the user has heard nothing. Say in one short sentence what you are doing.{more}]"
APPROVAL = " It may be waiting for the user to approve it on the screen."
CALL_IT = "[You said that you would do it, but called no tool. Call it now.]"
NOTHING_YET = "[Nothing has been sent or changed yet. Call the tool now, or tell the user that it was not done.]"
WENT_ON = plain({"error": "not_done", "hint": "Nothing was sent or changed, because the user went on talking. Call it again if they still want it."})


class Request:
    """What the user said, and how it is being dealt with."""

    def __init__(self, raw="", text="", by_app=False):
        self.raw, self.text, self.by_app = raw, text, by_app
        self.open = not by_app       # More words still belong to it.
        self.stale = False           # More words have come.
        self.back = bool(W.TAKEN_BACK.search(raw))
        self.message, self.prefix, self.task, self.aside = None, "", None, None
        self.spoken_at = time.monotonic()
        self.heard_at, self.nudges, self.nudge = None, 0, asyncio.Event()
        self.changed, self.corrected = set(), False
        self.runs, self.calls, self.says, self.read, self.written = 0, 0, 0, 0, 0
        self.replies, self.took, self.doing = [], {"dory": 0.0, "tool": 0.0}, None

    def now_doing(self, what):
        """Keeps count of what the silence is spent on."""
        now = time.monotonic()
        if self.doing and not self.heard_at: self.took[self.doing[0]] += now - self.doing[1]
        self.doing = what and (what, now)

    @property
    def working(self): return bool(self.task and not self.task.done())


class Reply:
    def __init__(self):
        self.message, self.sayings, self.held = {"role": "assistant", "content": ""}, [], []


def in_words(result):
    """What was found, as it is. What Build calls a change that was made is put in words."""
    return " ".join(filter(None, [W.DONE.get(result.get("status")) if "error" not in result else None, plain(result)]))


class DoryMode:
    def __init__(self, to_app, _, note, helpers):
        self.note, self.helpers = note, helpers
        self.line, self.memory, self.hearing = Line(to_app), Memory(), Hearing(helpers.hear)
        self.voice = Voice(self.line, helpers.speak)
        self.session, self.side, self.names, self.offered = {}, Side(None), [], set()
        self.current, self.writing, self.cutting = None, None, None
        self.prefix, self.held, self.talking = "", "", False
        self.update, self.updates, self.spare = "", [], {}
        self.tasks, self.failed, self.count = set(), None, 0
        helpers.listen(self.hearing.on_words)

    async def run(self):
        """Lasts as long as the conversation. Raises when something it can't do without has ended."""
        await self.line.begin()
        while True:
            await asyncio.sleep(TICK)
            if self.failed: raise self.failed
            if self.voice.talking.done(): self.voice.talking.result()
            if not self.helpers.alive(): raise RuntimeError("a helper has ended")
            self.step()

    def start(self, work):
        task = asyncio.create_task(work)
        self.tasks.add(task)
        def ended(task):
            self.tasks.discard(task)
            if not task.cancelled() and task.exception(): self.failed = self.failed or task.exception()
        task.add_done_callback(ended)
        return task

    async def close(self):
        self.helpers.leave()
        self.note("listened", words=self.hearing.words)
        tasks = list(self.tasks)
        for task in tasks: task.cancel()
        await asyncio.gather(*tasks, self.voice.close(), return_exceptions=True)

    # From the bridge
    async def from_app(self, message):
        kind = message.get("type")
        if kind == "input_audio_buffer.append":
            if self.hearing.on_sound(base64.b64decode(message["audio"])): self.cut_by_mute()
        elif kind == "session.update": await self.set_up(message["session"])
        elif kind == "conversation.item.create": self.take_item(message["item"])
        elif kind == "response.create":
            if self.update: self.updates.append(self.update)
            self.update = ""
        elif kind == "response.cancel": self.stop_all()
        elif kind == "conversation.item.truncate" and self.line.truncated(message): self.stopped_by_app(message["item_id"])

    async def set_up(self, session):
        if "tools" in session: self.offered = {tool["name"] for tool in session["tools"]}
        if "instructions" in session:
            self.side.learn(session["instructions"])
            self.names = [place["name"] for place in places(session["instructions"])]
            devices = D.tree(session["instructions"])
            self.memory.system["content"] = D.told(devices) if devices is not None else D.RULES
            if devices is not None: self.start(self.warm_up())
        self.session = {**self.session, **session}
        await self.line.settings(self.session)

    async def warm_up(self):
        """Dory reads its instructions in both places before anyone has said anything."""
        async def read(place):
            async for _ in self.helpers.write([self.memory.system, {"role": "user", "content": "Hello."}], D.TOOLS, place, 1): pass
        await read(0)
        await read(ASIDE)

    def take_item(self, item):
        if item.get("type") == "function_call_output": return self.line.answered(item)
        self.update = " ".join(part.get("text", "") for part in item.get("content", []))

    def cut_by_mute(self):
        self.note("cut_by_mute")
        r = self.current
        if r and r.open:
            self.stop_work()
            self.forget(r)
            self.current = None

    def stopped_by_app(self, item):
        """The user stopped the reply on screen, or the app doesn't let this request go on."""
        self.note("stopped_by_app")
        if self.line.turn and self.line.turn.item == item: return self.interrupt(by_app=True)
        self.stop_all()

    def stop_all(self):
        if self.voice.busy: self.interrupt()
        self.stop_work()
        self.line.drop()
        self.unwanted(None)
        for call in self.memory.calls:
            if call.change and not call.sent: call.give_up(WENT_ON)
        self.start(self.line.release())

    # Listening
    def spoken(self): return " ".join(saying.text for saying in self.voice.lately)

    def asked(self):
        """Was the last thing said a question, just now?"""
        lately = self.voice.lately
        return bool(lately) and lately[-1].text.endswith("?") and time.monotonic() - self.voice.ended_at < QUESTION

    def is_echo(self, text):
        if self.voice.playing: return D.echoes(text, self.spoken())
        return len(D.folded(text)) > 2 and time.monotonic() - self.voice.ended_at < ECHO and D.echoes(text, self.spoken())

    def ignore(self, why):
        self.note("not_taken", why=why, words=len(self.hearing.take().split()))

    def step(self):
        text, r = self.hearing.text, self.current
        self.tell_talking(text)
        if text and self.voice.playing: return self.talked_over(text)
        if r and r.open and not r.stale and text != r.raw:
            r.stale = True
            self.stop_work()
        if text and self.hearing.paused() and not (r and r.open and not r.stale): return self.consider(text)
        if not text and not self.voice.busy: self.when_quiet()
        self.nudge()

    def tell_talking(self, text):
        """The app is told when the user talks, so it knows what they asked for themselves."""
        r = self.current
        talking = bool(text) and not (r and r.open and r.raw == text) and not D.ASIDE.fullmatch(text) and not self.is_echo(text)
        if talking == self.talking: return
        self.talking, at = talking, max(1, self.hearing.milliseconds - 500)
        self.start(self.line.tell({"type": f"input_audio_buffer.speech_{'started' if talking else 'stopped'}", f"audio_{'start' if talking else 'end'}_ms": at}))

    def talked_over(self, text):
        paused = self.hearing.paused()
        if self.is_echo(text): return self.ignore("echo") if paused else None
        if D.ASIDE.fullmatch(text):
            if paused: self.held = self.hearing.take()
            return
        # One word may be the beginning of another, so it is given a moment.
        if len(D.folded(text)) > 1 or paused or self.hearing.no_words() > .3: self.interrupt()

    def consider(self, text):
        if self.cutting and not self.cutting.done(): return
        if self.is_echo(text): return self.ignore("echo")
        short = D.HUMS.fullmatch(text) or D.ASIDE.fullmatch(text) and "thank" not in text.lower()
        if short and not self.asked(): return self.ignore("aside")
        self.begin(text)

    def when_quiet(self):
        if self.held:
            held, self.held = self.held, ""
            if self.asked(): return self.begin(held)
            self.note("not_taken", why="aside", words=len(held.split()))
        if self.current and self.current.working: return
        if self.updates: self.begin_for_app(f"[An update from Build. Tell the user about it in one short sentence, and call nothing: {self.updates.pop(0)}]")
        elif any(call.change and call.done and call.wanted for call in self.memory.pending()): self.begin_for_app(None)

    def interrupt(self, by_app=False):
        """Stops talking. What was heard of it stays in the memory."""
        told = self.voice.interrupt(by_app)
        self.stop_work()
        self.note("interrupted", by_app=by_app)
        self.cutting = self.start(self.keep_heard(told))

    async def keep_heard(self, told):
        heard = dict(await told)
        for reply in {id(s.message): s.message for s in heard if isinstance(s.message, Reply)}.values():
            reply.message["content"] = " ".join(filter(None, (heard.get(s, s.text) for s in reply.sayings)))
            if not reply.message["content"] and not reply.message.get("tool_calls"): self.memory.remove(reply.message)
        if any(words != saying.text for saying, words in heard.items()):
            last = " ".join(" ".join(heard.values()).split()[-6:])
            self.prefix = f"[The user interrupted you after “{last}” and did not hear the rest.] " if last else "[The user did not hear your last reply.] "

    # Requests
    def begin(self, raw):
        r, old = Request(raw, D.heard(raw, self.names)), self.current
        r.spoken_at, r.prefix = self.hearing.last_sound(), self.prefix
        self.note("request", words=len(raw.split()), why="end_mark" if self.hearing.ended else "pause", again=bool(old and old.open), taken_back=r.back)
        self.stop_work()
        for call in self.memory.calls:
            if call.change and not call.sent: call.give_up(WENT_ON)
        if old and old.open:
            r.prefix = old.prefix
            self.forget(old)
        else: self.spare = {}
        if r.back: self.unwanted(None)
        self.memory.trim()
        self.memory.news()
        r.message = self.memory.add({"role": "user", "content": r.prefix + r.text})
        self.prefix, self.held, self.current = "", "", r
        r.task = self.start(self.work(r))

    def begin_for_app(self, text):
        r = self.current = Request(by_app=True)
        self.memory.news()
        if text: r.message = self.memory.add({"role": "user", "content": text})
        r.task = self.start(self.work(r))

    def forget(self, r):
        """The request goes on, so it is as if Dory hadn't begun. Lookups that it asks for again are used."""
        self.spare = {call.key: call for call in self.memory.rewind(r.message) if not call.change}

    def unwanted(self, but):
        """What was looked up for earlier requests needn't be said any more."""
        for call in self.memory.pending():
            if call.request is not but and not call.change: call.wanted = False

    def stop_work(self):
        r, reply = self.current, self.writing
        for task in (r.task, r.aside) if r else ():
            if task: task.cancel()
        self.writing = None
        if reply:
            reply.message["content"] = " ".join(saying.text for saying in reply.sayings)
            if not reply.sayings: self.memory.remove(reply.message)
        if self.voice.busy and not self.voice.playing: self.cutting = self.start(self.keep_heard(self.voice.interrupt()))

    def close_request(self, r):
        """Something has been heard or sent, so the next words are a new request."""
        if r.open:
            r.open = False
            self.hearing.take()

    async def work(self, r):
        try:
            while r.runs < RUNS:
                r.runs += 1
                self.memory.news()
                reply, calls = await self.write(r)
                again = self.correct(r, reply, calls)
                for call in calls: self.call(r, call)
                if again or calls and all(call.name == "say" for call in calls): continue
                if calls: self.unwanted(r)
                if not calls and not self.wanted(): break
                await self.wait_for_news(r)
            else: self.say(r, "Sorry, I couldn't finish that.")
            while self.voice.busy: await asyncio.sleep(TICK)
            await self.line.release()
        finally: self.report(r)

    def wanted(self): return [call for call in self.memory.pending() if call.wanted]

    async def wait_for_news(self, r):
        """Until every lookup is done, or a change if that is all there is, or Dory should say something."""
        r.now_doing("tool")
        while waiting := self.wanted():
            lookups = [call for call in waiting if not call.done and not call.change]
            if not lookups and any(call.done for call in waiting): return
            nudged = asyncio.ensure_future(r.nudge.wait())
            try: await asyncio.wait([nudged, *(call.task for call in waiting if not call.done)], return_when=asyncio.FIRST_COMPLETED)
            finally: nudged.cancel()
            if r.nudge.is_set():
                r.nudge.clear()
                self.memory.news()
                self.memory.add({"role": "user", "content": self.working_on(r)})
                return

    def working_on(self, r):
        changing = any(call.change and call.sent and not call.done for call in self.memory.calls)
        return WORKING.format(seconds=round(time.monotonic() - r.spoken_at), more=APPROVAL if changing else "")

    def nudge(self):
        r = self.current
        if not r or not r.working or r.stale or r.back or self.voice.busy: return
        since = time.monotonic() - max(r.spoken_at, self.voice.ended_at)
        if since < (NUDGE_AGAIN if r.nudges or r.heard_at else NUDGE): return
        if self.writing and r.aside and not r.aside.done(): return
        r.nudges += 1
        if self.writing: r.aside = self.start(self.say_aside(r, self.writing))
        else: r.nudge.set()

    async def say_aside(self, r, reply):
        """Dory is in the middle of writing, so its second place says what it is doing."""
        begun, text, said = time.monotonic(), "", {}
        before = self.memory.messages[:self.memory.index(reply.message)]
        ask = [self.memory.system, *before, {"role": "user", "content": self.working_on(r)}]
        async for kind, what in self.helpers.write(ask, D.TOOLS, ASIDE, 40):
            if kind == "text": text += what
            elif kind == "call": said[what[0]] = said.get(what[0], "") + what[2]
        text = D.aloud(D.SENTENCE.split(text.strip())[0]) or next(filter(None, map(self.sentence_in, said.values())), "")
        late = self.voice.busy or r.heard_at
        self.note("aside_written", seconds=time.monotonic() - begun, used=bool(text) and not late)
        if not text or late: return
        self.say(r, text)
        self.memory.insert_before(reply.message, {"role": "assistant", "content": text})

    # Dory
    async def write(self, r):
        """Dory's next message. Its sentences are said as they are finished."""
        reply, ask = Reply(), self.memory.to_send()
        self.memory.add(reply.message)
        self.writing = reply
        r.now_doing("dory")
        r.replies.append(reply)
        rest, parts, said = "", {}, set()
        async for kind, what in self.helpers.write(ask, D.TOOLS):
            if kind == "text":
                *whole, rest = D.SENTENCE.split(rest + what)
                for sentence in whole: self.say_reply(r, reply, sentence)
            elif kind == "call":
                number, name, arguments = what
                part = parts.setdefault(number, ["", ""])
                part[0], part[1] = part[0] + name, part[1] + arguments
                if part[0] == "say" and number not in said and (text := self.sentence_in(part[1])):
                    said.add(number)
                    r.says += 1
                    self.say(r, text)
            else:
                r.read += what.get("prompt_n", 0)
                r.written += what.get("predicted_n", 0)
        self.say_reply(r, reply, rest)
        self.writing = None
        reply.message["content"] = " ".join(saying.text for saying in reply.sayings)
        return reply, self.calls_in(r, reply, parts.values())

    @staticmethod
    def sentence_in(arguments):
        try: text = json.loads(arguments).get("text")
        except (ValueError, AttributeError): return ""
        return D.aloud(text) if isinstance(text, str) else ""

    def calls_in(self, r, reply, parts):
        calls = []
        for name, arguments in parts:
            self.count += 1
            try: given = json.loads(arguments or "{}")
            except ValueError: given = None
            calls.append(Call(self.count, name, given if isinstance(given, dict) else {}, r))
            calls[-1].message = reply.message
        if calls: reply.message["tool_calls"] = [call.as_sent() for call in calls]
        elif not reply.sayings: self.memory.remove(reply.message)
        return calls

    def correct(self, r, reply, calls):
        """Dory says that it did or will do something, but called nothing. It gets one more chance."""
        promised = not calls and not r.calls and reply.sayings and len(reply.sayings) < 3 and W.PROMISED.search(reply.message["content"])
        claimed = reply.held and not calls
        if not promised and not claimed: return False
        if r.corrected:
            if claimed: self.say(r, "I couldn't do that.")
            return False
        self.note("corrected", why="claimed" if claimed else "promised")
        r.corrected = True
        self.memory.add({"role": "user", "content": NOTHING_YET if claimed else CALL_IT})
        return True

    # Talking
    def may_speak(self, r):
        text = self.hearing.text
        if r is not self.current or r.stale: return False
        if r.open: return text == r.raw and self.hearing.sure()
        return not text or bool(D.ASIDE.fullmatch(text))

    def say(self, r, text, reply=None):
        async def gate():
            while not self.may_speak(r): await asyncio.sleep(TICK / 2)
        return self.voice.say(text, reply, gate, lambda: self.sounded(r))

    def say_reply(self, r, reply, sentence):
        sentence = D.aloud(sentence)
        if not sentence: return
        if not r.changed and not r.by_app and D.WANTS_CHANGE.search(r.text) and D.claims(sentence): reply.held.append(sentence)
        else: reply.sayings.append(self.say(r, sentence, reply))

    def sounded(self, r):
        now = time.monotonic()
        self.close_request(r)
        if not r.heard_at:
            r.now_doing(None)
            r.heard_at = now
            self.note("first_sound", seconds=now - r.spoken_at, nudged=bool(r.nudges), said=r.says > 0, dory=r.took["dory"], tool=r.took["tool"])
        self.voice.now.begun_at = now

    def report(self, r):
        answer = next((reply.sayings[0] for reply in reversed(r.replies) if reply.sayings), None)
        answered = getattr(answer, "begun_at", None)
        self.note("answered", by_app=r.by_app, runs=r.runs, calls=r.calls, says=r.says, nudges=r.nudges, read=r.read, written=r.written, stale=r.stale,
                  first=r.heard_at and r.heard_at - r.spoken_at, answer=answered and answered - r.spoken_at)

    # Tools
    def call(self, r, call):
        self.memory.calls.append(call)
        if call.name == "say":
            call.instead = "Said."
            return
        r.calls += 1
        spare = self.spare.pop(call.key, None)
        call.task = spare.task if spare else self.start(self.perform(call))

    async def perform(self, call):
        begun = time.monotonic()
        result = await self.side.with_use(functools.partial(self.use, call)).do(call.name, call.arguments)
        self.note("tool", tool=call.name, seconds=time.monotonic() - begun, outcome=str(result.get("error", "ok")))
        return in_words(result)

    async def use(self, call, tool, arguments):
        """One of Build's own tools."""
        text = plain(arguments)
        if tool not in self.offered: return {"error": "unavailable", "hint": "Build's settings do not allow this. Nothing was done."}
        if len(text.encode()) > 4096: return {"error": "invalid_arguments", "hint": "That is too long. Nothing was done."}
        if tool in CHANGES: return await self.make_change(call, tool, text)
        for _ in range(TRIES):
            answer = await self.line.call(tool, text, LOOKUP)
            if answer is None: break
            if answer.get("error") != "dropped" or not call.wanted: return answer
            self.note("lookup_dropped", tool=tool)
        return {"error": "failed", "hint": "Build didn't answer. Offer to try again."}

    async def make_change(self, call, tool, text):
        """Sends or changes something, once: only for what the user said, and only when they have finished."""
        r = call.request
        if r.by_app or r.back: return {"error": "not_asked", "hint": "Nothing was done. Only do this when the user asks for it."}
        if (tool, text) in r.changed: return {"error": "already_done", "hint": "This was already done for this request. Do not do it again."}
        while not self.settled(r): await asyncio.sleep(TICK)
        call.sent = True
        r.changed.add((tool, text))
        self.close_request(r)
        answer = await self.line.call(tool, text, CHANGE, change=True)
        if answer and answer.get("error") != "dropped": return answer
        self.note("change_dropped", tool=tool)
        what, where = UNSURE[tool]
        return {"error": "not_known", "hint": f"It is not known whether {what}. Tell the user that you're not sure, and that {where} will show it. Do not try again unless they ask."}

    def settled(self, r):
        """The user has finished, nothing they said is left to look at, and nothing is being said."""
        text = self.hearing.text
        return r is self.current and not r.stale and text == (r.raw if r.open else "") and self.hearing.finished() and not self.voice.busy
