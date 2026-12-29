"""The user talks, Dory decides, a speech model speaks.

A turn: the user stops talking. Dory reads their words, a line about the screen and the conversation so far. What it writes is spoken, and
its calls run as it wrote them. Results go back to it until it calls nothing more. This program sees to the sound, the turns and the calls.
It never looks at whether Dory does the right thing: what Dory may do is up to Build's settings, and what it should do is in its profile.
"""
import asyncio, base64, collections, functools, re, time

import chime
import dory_words as D
import hearing as H
import wording as W
from build_side import CHANGES, Side, brief, identity, places, tidy, unknown
from by_ear import Known, task_number
from carry_on import CarryOn
from cut_off import Before, cut_off
from distance import Distance
from dory_calls import Pieces, parse, refusal
from dory_helpers import ASIDE, MAIN
from dory_memory import Call, Memory, plain
from echo import Echo
from hearing import Hearing
from lag import Lag
from line import Line
from notes import words_of
from on_screen import OnScreen
from on_screen import tidy as on_one_line
from taken import goes_on, new_in
from voice import Voice

TICK = .04          # Seconds between two looks at what the user is doing.
NUDGE = 1.3         # After so many seconds of silence Dory says what it is doing...
NUDGE_AGAIN = 20.0  # ...and again after so many.
NUDGE_SENT = .3     # Build has this long to confirm a change before that is said, because the user may have to approve it.
LONGEST = 700       # Tokens in one reply.
RUNS = 8            # Replies to one request, each after the results of the last one's calls.
LOOKUP = 15.0       # Longest wait for something that is looked up.
CHANGE = 300.0      # Longest wait for a change, which the user may have to approve.
TRIES = 3           # For a lookup that an older bridge drops when the user talks over a reply.
SHORTLY = .7        # When everything was looked up, a change from the same reply has this long to be told together with it.
TOGETHER = 4.0      # When one of several changes is done, the next one has this long. The user may be approving them one by one.
QUESTION = 20.0     # Seconds for which a "mm-hm" may answer what was asked.
WORDS_COME = 1.5    # When sound isn't followed by words within this time, it is noise.
AGENTS_COME = .5    # Longest wait for the names of the user's agents, the first time.
MOST_NAMES = 60     # Of agents that Dory is told.
SEEN = 20           # Screens and results in which the task with a number is looked for.
ON_SCREEN = re.compile(r"(?:(?:the )?(?:this|current|open)(?: task| one)?|it)", re.I)
MOST_CHOICES = 4    # That it is given for a name that Build doesn't know.

ONE_SENTENCE = 'root ::= "I\'m " [^().?!\\n]+ "."'   # What it says while something is still running can't be a call.
MISSED = "[The computer was busy, so some of what the user said was not heard.]\n"
FAR = ("[This was quieter than the user usually is. If it could be a request about Build, it is the user from further away: do it as usual. "
       "If not, it is a television or somebody else: reply with only a dash: -]\n")
NOT_SURE = "[Not sure about: {}]\n"
UNREADABLE = "[Your last reply could not be read, and the user heard nothing. Write it again: plain words for the user, or a call on a line of its own.]"
WENT_ON = "Not done, because the user began to talk first. Call it again if they still want it."
NOT_KNOWN = "Build didn't say whether this was done. It may have been."
NO_ANSWER = "Build didn't answer."
TOLD = {"declined": "declined by the user", "denied": "not allowed by Build's settings", "unavailable": "not allowed by Build's settings",
        "part_not_heard": "this one call was not done, because some sound was lost while the user spoke. Say what was done and what wasn't, and ask them to say only the rest again"}
NO_SUCH_NAME = "Nothing has exactly this name. The choices are the closest."
CHANGING = {*CHANGES, "change_task_status", "assign_task"}
PLAIN_ONLY = {"set_status": ("task", "status"), "assign": ("task", "agent")}
NAMED = {"read": "name", "open": "name", "send_message": "agent"}   # Where a call can have the name of an agent.


class Request:
    """What the user said, or what an app update said (`by_app`), and how it is being dealt with."""

    def __init__(self, raw="", said="", text="", by_app=False):
        # Raw includes echo, said excludes it, and text is what Plain reads.
        self.raw, self.said, self.text, self.by_app = raw, said, text, by_app
        self.open = not by_app       # More words still belong to it.
        self.stale = False           # More words have come.
        self.kept = ""               # What the user said right before or after our own voice since then.
        self.missed = None           # What was heard of it before a part that wasn't.
        self.message, self.prefix, self.task, self.aside = None, "", None, None
        self.spoken_at, self.heard_at, self.nudges = time.monotonic(), None, 0
        self.answering = False       # Dory is writing a sentence that will be said.
        self.only_waits = False      # All that is left is what waits for the user's approval.
        self.loudness = 0.0          # Of what the user said.
        self.waited = 0.0            # For what is on screen.
        self.finished = False        # Nothing is left to do but to say the rest.
        self.carried = 0             # How often it went on after a noise.
        self.runs = self.calls = self.read = self.written = 0

    @property
    def working(self): return bool(self.task and not self.task.done())


class Reply:
    """What Dory wrote: sentences and calls."""

    def __init__(self, message): self.message, self.sayings, self.lines, self.unreadable = message, [], [], False

    @property
    def silent(self):
        """Dory took the words for somebody else's."""
        return not (self.sayings or self.lines or self.unreadable)

    def put(self, words=None):
        """Writes it down: what was said, or only the words of it that were heard."""
        said = " ".join(filter(None, (saying.text for saying in self.sayings))) if words is None else words
        self.message["content"] = "\n".join(filter(None, (said, *self.lines)))
        return self.message["content"]


class PlainSide(Side):
    """Build's tools as Dory knows them, with assignment and status changes. Every project has its own task 1, so "#1" is the one that was last seen."""

    def __init__(self, use):
        super().__init__(use)
        self.seen = collections.deque(maxlen=SEEN)   # The tasks and requests on each screen and in each result, the last one first.

    def see(self, rows): self.seen.appendleft({row["id"]: row.get("number") for row in rows if isinstance(row, dict) and identity(row.get("id")) in ("task", "request")})

    def remembering(self, use):
        remembered = super().remembering(use)
        async def seeing(called, arguments):
            answer = await remembered(called, arguments)
            self.see([*(answer.get("rows") or []), *(answer.get("choices") or [])])
            return answer
        return seeing

    async def numbered(self, name, near):
        name = in_figures(name)
        only = re.fullmatch(r"#(\d+)", name)
        if not only: return await super().numbered(name, near)
        kinds = ("task", "request") if near else ("task",)   # A request can be read and opened, but only a task has a status and a review.
        found = next(filter(None, ([one for one, number in seen.items() if number == int(only[1]) and identity(one) in kinds] for seen in self.seen)), [])
        return found[0] if len(found) == 1 else name

    async def task(self, name):
        """The ID of a task in any project. For a change of status Build looks up a name only in the one that is open."""
        name = await self.numbered(name, False)
        return name if ON_SCREEN.fullmatch(name) or name.startswith("#") else await self.task_id(name, False) or name

    async def search(self, given, _=None):
        """A task whose title isn't what was searched for may have it as its number."""
        answer, words = await super().search(given), given.get("words", "")
        number = in_figures(words)
        if given["kind"] != "task" or answer.get("rows") or number == words: return answer
        named = await self.looked_up("status", "name", await self.numbered(number, False))
        return named if named.get("rows") or named.get("choices") else answer

    async def do(self, name, arguments, said=None):
        if name not in PLAIN_ONLY: return await super().do(name, arguments, said)
        given = tidy(arguments)
        if lacking := [one for one in PLAIN_ONLY[name] if one not in given]: return {"error": "incomplete", "hint": f"Nothing was done, because {' and '.join(lacking)} was left out."}
        task = await self.task(given["task"])
        if name == "assign": return brief(await self.with_agent("assign_task", {"task": task, "agent": given["agent"]}))
        return brief(await self.use("change_task_status", {"task": task, "to": given["status"]}))

def in_figures(name):
    """ "#212" for a number, however it was said. Any other name stays as it is."""
    number = task_number(name)
    return name if number is None else f"#{number}"


def in_words(result):
    """What came of a call, for Dory."""
    if told := TOLD.get(result.get("error")): return told
    done = W.DONE.get(result.get("status")) if "error" not in result else None
    found = D.for_dory(result)
    if unknown(result): found["hint"] = NO_SUCH_NAME
    return " ".join(filter(None, [done, plain(found)]))


class PlainMode(CarryOn):
    def __init__(self, to_app, _, note, helpers):
        self.note, self.words, self.helpers = note, words_of(note), helpers
        self.line, self.memory, self.hearing, self.distance = Line(to_app), Memory(), Hearing(helpers), Distance()
        self.lag, self.echo = Lag(helpers), Echo()
        self.voice = Voice(self.line, helpers.speak, note)
        self.screen = OnScreen(self.line.call, note)
        self.known = Known(self.line.call, note)
        self.session, self.side, self.offered = {}, PlainSide(None), set()
        self.side.several = lambda name: len(self.known.meant(name)) > 1
        self.begin_carrying_on()
        self.current, self.writing, self.cutting, self.reading, self.naming = None, None, None, None, None
        self.agents_told = None  # The message that has the agents' names, and how it says them.
        self.prefix, self.held, self.missed = "", "", None
        self.talking = self.looked = False
        self.began_at, self.ready = time.monotonic(), None   # `ready`: when Parakeet first took in sound.
        self.instructed = self.greeted = False
        self.came_of = None      # What became of the words before this mute.
        self.update, self.updates = "", []
        self.tasks, self.failed = set(), None
        helpers.listen(self.hearing.on_words)

    async def run(self):
        """Lasts as long as the conversation. Raises when something it can't do without has ended."""
        await self.line.begin(approvals=True)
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
        r = self.current
        if not (r and r.open and r.raw == self.hearing.text): self.throw_away(self.hearing.fresh, "conversation_ended")
        if self.hearing.closed_at: self.opened(time.monotonic() - self.hearing.closed_at)
        self.note("listened", words=self.hearing.words, behind=round(self.lag.worst, 1), losses=self.lag.losses)
        tasks = list(self.tasks)
        for task in tasks: task.cancel()
        await asyncio.gather(*tasks, self.voice.close(), return_exceptions=True)

    # From the bridge
    async def from_app(self, message):
        kind = message.get("type")
        if kind == "input_audio_buffer.append":
            self.microphone(self.hearing.on_sound(base64.b64decode(message["audio"])))
        elif kind == "edgeinstant.input.gate": self.microphone(self.hearing.gate(message["open"]))
        elif kind == "edgeinstant.approvals": self.line.approvals = message["waiting"]
        elif kind == "session.update": await self.set_up(message["session"])
        elif kind == "conversation.item.create": self.take_item(message["item"])
        elif kind == "response.create":
            if self.update: self.updates.append(self.update)
            self.update = ""
        elif kind == "response.cancel": self.stop_all(dropped=True)
        elif kind == "conversation.item.truncate" and self.line.truncated(message): self.stopped_by_app(message["item_id"])

    async def set_up(self, session):
        self.agree(session.pop("build", None) or {})
        if "tools" in session: self.offered = self.screen.offered = {tool["name"] for tool in session["tools"]}
        if "instructions" in session:
            self.side.learn(session["instructions"])
            self.known.places = places(session["instructions"])
            self.use_names()
            devices = D.tree(session["instructions"])
            if not self.instructed: await self.choose_profile()
            described = D.described(devices) if devices is not None else ""
            self.memory.begin(self.memory.profile, described)
            if described: self.start(self.warm_up(described))
        self.session = {**self.session, **session}
        await self.line.settings(self.session)

    def agree(self, build):
        """What the bridge knows of what this program offered."""
        if build: self.line.understood(build)
        if build.get("input_gate") is True: self.hearing.told_of_mutes()

    async def choose_profile(self):
        """Once in a conversation: a change made meanwhile is for the next one."""
        self.memory.profile = it = await self.helpers.profile()
        self.instructed = True
        self.note("profile", id=it.id, hash=it.hash, tokens=it.tokens)

    async def warm_up(self, devices):
        """Dory reads its instructions in both places before anyone has said anything."""
        await self.read_ahead(MAIN)
        await self.read_ahead(ASIDE)
        await self.helpers.remember(devices)

    async def read_ahead(self, place):
        """Dory reads the conversation so far, so that it has less to read when it is needed."""
        async for _ in self.helpers.write(self.memory.to_warm_up(), place, 1): pass

    def take_item(self, item):
        if item.get("type") == "function_call_output": return self.line.answered(item)
        self.update = " ".join(part.get("text", "") for part in item.get("content", []))

    def stopped_by_app(self, item):
        """The user stopped the reply on screen, or the app doesn't let this request go on. A loud sound stops a reply as well."""
        if self.line.refuse(item): return self.note("request_limit")
        noise = self.by_noise()
        self.note("stopped_by_app", noise=noise)
        if self.line.keeps and not noise: self.line.settle(item)
        if self.line.turn and self.line.turn.item == item: return self.interrupt(by_app=True, noise=noise)
        if not self.line.keeps or not noise: return self.stop_all(dropped=not self.line.keeps)
        if self.voice.busy: self.interrupt(by_app=True, noise=True)

    def stop_all(self, dropped):
        """Nothing more is said or begun. `dropped`: the bridge has forgotten all calls."""
        if self.voice.busy: self.interrupt()
        self.stop_work()
        if dropped: self.line.drop()
        self.give_up_changes()
        for call in self.memory.pending(): call.wanted = False
        self.start(self.line.release())

    # The microphone. Muting means that the user has finished talking.
    def microphone(self, muted):
        if muted:
            self.came_of = "nothing"
            self.note("muted", quiet=round(min(99, self.hearing.quiet()), 2), faded=self.hearing.faded, playing=self.voice.playing)
        if seconds := self.hearing.opened(): self.opened(seconds)

    def opened(self, seconds):
        waiting = self.hearing.text or self.current and self.current.open
        self.note("opened", seconds=round(seconds, 2), came_of="went_on" if waiting else self.came_of)

    def is_cut_off(self, r):
        """Did the user mute in the middle of a phrase?"""
        return r.open and self.hearing.closed and cut_off(r.said, self.side.names.values())

    def drop_cut_off(self, r):
        self.note("cut_off", words=len(r.said.split()))
        self.throw_away(r.said, "cut_off")
        self.came_of = "cut_off"
        self.drop(r)
        self.hearing.give_up()
        if chime.CUT_OFF: self.play_notes(chime.FALLING, "chimed")

    def play_notes(self, sound, event, **facts):
        self.note(event, **facts)
        self.voice.chime(sound)

    def greet(self):
        """Two rising notes, once, as soon as words are really heard. Someone who is talking already doesn't need them, but noise isn't talking."""
        if not self.helpers.heard or not self.instructed: return
        now = time.monotonic()
        self.ready = self.ready or now
        talking = bool(self.hearing.text or self.current)
        if not talking and self.hearing.quiet() < H.STILL and now - self.ready < WORDS_COME: return
        self.greeted = True
        facts = {"seconds": now - self.began_at}
        if talking or self.voice.busy: self.note("ready", notes=False, **facts)
        else: self.play_notes(chime.RISING, "ready", notes=True, **facts)

    # Listening
    def step(self):
        if seconds := self.lag.lost(): self.fell_behind(seconds)
        if not self.greeted: self.greet()
        text, r = self.new_words(), self.current
        self.tell_talking(text)
        if self.talking and self.hearing.still(): self.look_again()
        if text and self.voice.playing and not (r and r.open and text == r.raw): return self.talked_over(text)
        if r and r.open and not r.stale and text != r.raw:
            r.stale = True
            self.stop_work()
        dealt_with = r and r.open and not r.stale
        if text and self.hearing.paused() and not dealt_with: return self.consider(text)
        if dealt_with and self.hearing.finished() and self.is_cut_off(r): return self.drop_cut_off(r)
        if not self.voice.busy: self.when_silent(text)
        self.nudge()

    def fell_behind(self, seconds):
        """Parakeet came too late for some of what was said. Dory is told so, with the rest of it."""
        text, lost, r = self.hearing.text, self.hearing.missed(seconds), self.current
        self.note("fell_behind", seconds=round(seconds, 1), dropped=lost)
        if not lost: return
        self.missed = " ".join(filter(None, (self.missed, text)))
        if r and r.open: self.drop(r)

    def new_words(self):
        """What was heard. Our own words or a "mm-hm" after a request that is being dealt with don't count as more of it."""
        text, r = self.hearing.text, self.current
        more = goes_on(text, r.raw) if r and r.open and not r.stale else ""
        if not more or self.may_answer(more): return text
        hum = D.ASIDE.fullmatch(more)
        if not hum and not self.is_echo(more): return text
        if self.hearing.paused():
            r.raw = text
            if hum: self.not_taken("aside", more)
            else: self.ignore_echo(more, r)
        return r.raw

    def asked(self):
        """Was the last thing said a question, just now?"""
        return self.asking() and time.monotonic() - self.voice.ended_at < QUESTION

    def asking(self): return bool(self.voice.lately) and self.voice.lately[-1].text.endswith("?")

    def may_answer(self, text): return self.asking() and len(D.folded(text)) < 3   # "Green" is in the question too.

    def is_echo(self, text): return self.echo.is_it(text, self.voice.maybe_said(), self.since_voice())

    def since_voice(self): return None if self.voice.playing else max(0.0, self.hearing.last_sound() - self.voice.ended_at)

    def without_echo(self, raw, old):
        """The user's words in this, if some of it is our own voice."""
        more = goes_on(raw, old.raw) if old and old.open else ""
        own = self.echo.without(more or raw, self.voice.maybe_said(), self.since_voice())
        return " ".join(filter(None, (old.said, old.kept, own))) if more else own

    def ignore_echo(self, heard, r=None):
        """`r`: the request that it came after. Words of the user's around it are kept for what they say next."""
        spoken = self.voice.maybe_said()
        ours = self.echo.misheard(heard, spoken)
        self.echo.came(heard, spoken)
        users = self.echo.users(heard, spoken)
        if r: r.kept = Before(r.kept).without(ours).then(users, 0).words
        else: self.hearing.skip(users, ours)
        self.not_taken("echo", heard, kept=len(users.split()))

    def ignore_hum(self, heard):
        self.hearing.skip(heard, aside=True)
        self.not_taken("aside", heard)

    def not_taken(self, why, heard, kept=0):
        self.note("not_taken", why=why, words=len(heard.split()), kept=kept)
        self.throw_away(heard, why)

    def throw_away(self, text, why):
        """Writes down what was heard and not used."""
        if text: self.words("thrown_away", why=why, text=text)

    def tell_talking(self, text):
        """The app is told when the user talks, so it knows what they asked for themselves."""
        r, new = self.current, self.hearing.only_new(text)
        talking = bool(text) and not (r and r.open and r.raw == text) and not D.ASIDE.fullmatch(new) and not self.is_echo(new)
        if talking == self.talking: return
        if talking and not (r and r.open): self.look()
        self.talking, at = talking, self.hearing.began.at if talking else max(1, self.hearing.milliseconds - 500)
        self.start(self.line.tell({"type": f"input_audio_buffer.speech_{'started' if talking else 'stopped'}", f"audio_{'start' if talking else 'end'}_ms": at}))

    def talked_over(self, text):
        """The user talks while voice does. A "mm-hm" or voice's own echo doesn't stop it."""
        paused, text = self.hearing.paused(), self.hearing.only_new(text)
        if self.is_echo(text): return self.ignore_echo(self.hearing.fresh) if paused and not self.may_answer(text) else None
        if D.ASIDE.fullmatch(text):
            if paused: self.held = self.hearing.skip(text, aside=True)
            return
        # One word may be the beginning of another or a misheard one of ours, so it is given a moment.
        if not paused and self.echo.may_be_one(text, self.voice.maybe_said()): return
        if len(D.folded(text)) > 1 or paused or self.hearing.no_words() > .3: self.interrupt()

    def consider(self, text):
        """The user has paused."""
        if self.cutting and not self.cutting.done(): return
        new = self.hearing.only_new(text)
        if self.is_echo(new): return self.ignore_echo(self.hearing.fresh)
        if D.HUMS.fullmatch(new) and not self.asked(): return self.ignore_hum(new) if self.hearing.sure() else None
        self.begin(text)

    def when_silent(self, text):
        """Voice says nothing. The words may still be the last ones, if a noise stopped the reply before any of it was heard."""
        if not text: self.when_quiet()
        elif self.current and self.current.open and text == self.current.raw: self.carry_on()

    def when_quiet(self):
        if self.carry_on(): return
        if self.held:
            held, self.held = self.held, ""
            if self.asked(): return self.begin(held)
            self.not_taken("aside", held)
        if self.missed is not None and self.hearing.no_words() > WORDS_COME:
            missed, self.missed = self.missed, None
            return self.begin_for_app(MISSED + (f"They said: {self.hearing.as_typed(missed)}" if missed else "[Nothing else was heard.]"))
        if self.current and self.current.working: return
        if self.updates: self.begin_for_app(self.memory.profile.note("update", update=self.updates.pop(0)))
        elif self.has_news(): self.begin_for_app(None)

    def interrupt(self, by_app=False, noise=False):
        """Stops talking. What was heard of it stays in the memory."""
        told = self.voice.interrupt(by_app)
        self.stop_work()
        self.note("interrupted", by_app=by_app)
        keeping = self.keep_heard(told)
        self.cutting = self.start(self.keep_in_mind(self.current, keeping) if noise and self.current else keeping)

    async def keep_heard(self, told):
        heard = dict(await told)
        for saying, words in heard.items():
            if words != saying.text: self.words("stopped", muted=bool(self.hearing.closed), text=saying.text, heard=words)
        for reply in {id(s.message): s.message for s in heard if isinstance(s.message, Reply)}.values():
            if not reply.put(" ".join(filter(None, (heard.get(s, s.text) for s in reply.sayings)))): self.memory.remove(reply.message)
        if any(words != saying.text for saying, words in heard.items()):
            last = " ".join(" ".join(heard.values()).split()[-6:])
            self.prefix = (self.memory.profile.note("interrupted", last=last) if last else self.memory.profile.note("unheard")) + " "
        return heard

    # What Dory is told with the user's words
    def look(self):
        """At the first words of a request, so that what is on screen is known when they end."""
        self.looked = True
        if not self.screen.possible: return
        if self.screen.fetching: self.screen.fetching.cancel()
        self.screen.fetching = self.start(self.look_at_it())

    def look_again(self):
        """When the user finishes, if the first look is old by then or has failed. It is begun in the pause that a request waits for anyway."""
        if self.screen.wants_another: self.screen.fetching = self.start(self.look_at_it(again=True))


    async def look_at_it(self, again=False):
        knew = again and self.screen.now
        await self.screen.fetch(again)
        if not knew and self.screen.now and "list_agents" in self.offered: self.naming = self.start(self.learn_names())   # Not before Build lets voice look things up, or it would ask the user.
        await self.line.release()

    async def learn_names(self):
        await self.known.fetch()
        self.use_names()

    def use_names(self):
        self.hearing.names = self.known.names
        self.helpers.favour(self.hearing.names)

    async def show(self, r):
        """Puts what is on screen before the user's words, and the names of their agents."""
        begun = time.monotonic()
        screen = await self.screen.ready()
        r.waited = time.monotonic() - begun
        self.screen.add_to(r.message, self.memory.messages)
        if screen:
            self.side.names.update(screen.names)
            if self.screen.last[0] is r.message: self.side.see(screen.named)   # Not again while it is unchanged.
        if not self.known.agents and self.naming: await asyncio.wait([self.naming], timeout=AGENTS_COME)
        names = [name for row in self.known.agents if (name := on_one_line(row["name"])) and name != "Project agent"][:MOST_NAMES]
        count = f"{self.known.total} " if self.known.total else ""
        line = f"[The user's {count}agents: {', '.join(dict.fromkeys(names))}.]"
        if not names or self.agents_told and self.agents_told[1] == line and self.memory.index(self.agents_told[0]) is not None: return
        self.agents_told = r.message, line
        r.message["content"] = f"{line}\n{r.message['content']}"

    # Requests
    def begin(self, raw):
        old = self.current if self.current and self.current.open else None
        said = self.without_echo(raw, old)
        if not said: return self.ignore_echo(self.hearing.fresh)
        r = Request(raw, said, self.hearing.as_typed(said))
        r.spoken_at = self.hearing.last_sound()
        r.prefix, r.missed = (old.prefix, old.missed) if old else (self.prefix, None)
        if self.missed is not None: r.missed, self.missed = self.hearing.as_typed(self.missed), None
        r.loudness = self.hearing.loudest.peak
        far = self.distance.is_further(r.loudness)
        unclear = [words for words in self.hearing.unclear_as_typed if f" {words} " in f" {r.text} "]
        self.note("request", words=len(said.split()), ours=len(raw.split()) - len(said.split()), why="end_mark" if self.hearing.ended else "pause", again=bool(old),
                  resumed=self.hearing.goes_on, loudness=round(r.loudness, 3), far=far, unclear=len(unclear), missed=r.missed is not None)
        self.words("heard", heard=raw, text=r.text, unclear=unclear or None)
        self.stop_work()
        self.give_up_changes()
        if old: self.forget(old)
        elif not self.looked: self.look()
        self.look_again()
        self.looked = False
        self.memory.trim()
        self.memory.news(speaking=True)
        words = r.text if r.missed is None else f"{MISSED}{r.missed} … {r.text}"
        doubt = NOT_SURE.format(", ".join(f'"{words}"' for words in unclear)) if unclear else ""
        r.message = self.memory.request(f"{FAR if far else ''}{r.prefix}{doubt}{words}")
        self.prefix, self.held, self.current, self.left_off = "", "", r, None
        r.task = self.start(self.work(r))

    def begin_for_app(self, text):
        """The app has something to tell, or a result has come."""
        self.stop_work()
        r = self.current = Request(by_app=True)
        self.memory.news(speaking=bool(text))
        if text:
            r.message = self.memory.request(text)
            self.words("given", text=text)
        r.task = self.start(self.work(r))

    def drop(self, r):
        """The user didn't finish what they were saying, so there is nothing to do."""
        self.stop_work()
        self.forget(r)
        self.prefix, self.current = r.prefix, None

    def forget(self, r):
        """It is as if Dory hadn't begun."""
        self.memory.aside = ""
        for call in self.memory.rewind(r.message): call.give_up(WENT_ON)

    def give_up_changes(self):
        """What hasn't been sent when the user talks again isn't sent. Dory hears of it, and can call it again."""
        for call in self.memory.calls:
            if call.change and not call.sent_at: call.give_up(WENT_ON)

    def stop_work(self):
        r, reply = self.current, self.writing
        for task in (r.task, r.aside, self.reading) if r else ():
            if task: task.cancel()
        self.writing = None
        if reply and not reply.put(): self.memory.remove(reply.message)
        if self.voice.to_say and not self.voice.playing: self.cutting = self.start(self.keep_heard(self.voice.interrupt()))

    def close_request(self, r):
        """Something of the reply is heard or a change is sent, so the next words are a new request."""
        if not r.open: return
        r.open, self.came_of = False, "dealt_with"
        more = " ".join(filter(None, (r.kept, new_in(self.hearing.text, r.raw))))   # What came just now isn't in the request.
        if not more: return self.hearing.deal_with()
        self.hearing.take()
        self.hearing.skip(more)

    async def work(self, r):
        try:
            if not r.by_app: await self.show(r)
            while r.runs < RUNS:
                r.runs += 1
                self.memory.news(speaking=True)
                reply = await self.write(r)
                if reply.unreadable and not reply.sayings and not reply.lines: self.memory.add("user", UNREADABLE)
                elif not self.waiting_for(r): break
                await self.wait_for_news(r)
            r.finished = True
            if reply.silent: self.close_request(r)
            while self.voice.busy: await asyncio.sleep(TICK)
            await self.line.release()
            self.reading = self.start(self.read_ahead(ASIDE))
        finally:
            self.note("answered", by_app=r.by_app, runs=r.runs, calls=r.calls, nudges=r.nudges, read=r.read, written=r.written, stale=r.stale, waited=r.waited,
                      first=r.heard_at and r.heard_at - r.spoken_at)

    def waiting_for(self, r): return [call for call in self.memory.pending() if call.request is r]

    async def wait_for_news(self, r):
        """Until every lookup is done, or a change if that is all there is."""
        while running := [call for call in self.waiting_for(r) if not call.done]:
            lookups = [call.task for call in running if not call.change]
            r.only_waits, patience = not lookups, None if lookups else self.patience(self.waiting_for(r))
            if patience == 0: return
            await asyncio.wait(lookups or [call.task for call in running], timeout=patience, return_when=asyncio.FIRST_COMPLETED)

    @staticmethod
    def patience(calls):
        """How many more seconds the results so far may wait for the next one, so that they are told together. None: there are none yet."""
        done = [call for call in calls if call.done]
        if not done: return None
        if len(done) == len(calls): return 0
        latest = max(call.done_at for call in done)
        return max(0, latest + (TOGETHER if all(call.change for call in done) else SHORTLY) - time.monotonic())

    def has_news(self):
        """Has a result come that the user hasn't been told, and none that belongs to it is about to?"""
        pending = self.memory.pending()
        replies = [call.message for call in pending if call.done and call.wanted]
        return bool(replies) and not self.patience([call for call in pending if any(call.message is reply for reply in replies)])

    # Dory
    async def write(self, r):
        """Dory's next message. Its sentences are said as they are finished, and its calls begin."""
        ask, pieces, wrote = self.memory.to_send(), Pieces(), ""
        reply = self.writing = Reply(self.memory.add("assistant", ""))
        r.only_waits = False
        try:
            async for kind, what in self.helpers.write(ask, longest=LONGEST):
                if kind == "text":
                    wrote += what
                    self.take(r, reply, pieces.add(what))
                    r.answering = pieces.is_sentence()
                else:
                    r.read += what.get("prompt_n", 0)
                    r.written += what.get("predicted_n", 0)
        finally: self.words("wrote", text=wrote)
        self.take(r, reply, pieces.last())
        self.writing, r.answering = None, False
        if reply.silent: reply.message["content"] = "-"
        elif not reply.put(): self.memory.remove(reply.message)
        return reply

    def take(self, r, reply, pieces):
        for kind, piece in pieces:
            if kind == "call": self.call(r, reply, piece)
            elif kind == "raw":
                reply.unreadable = True
                self.note("raw_text")
            else: self.say_reply(r, reply, piece)

    def say_reply(self, r, reply, sentence):
        if sentence := D.aloud(sentence): reply.sayings.append(self.say(r, sentence, reply))

    def say(self, r, text, reply=None):
        async def gate():
            while not self.may_speak(r): await asyncio.sleep(TICK / 2)
        return self.voice.say(text, reply, gate, lambda heard_at: self.sounded(r, heard_at))

    def may_speak(self, r):
        """Is it quiet?"""
        text = self.hearing.text
        if r is not self.current or r.stale: return False
        if r.open: return text == r.raw and self.hearing.sure() and not self.is_cut_off(r)
        return not text or bool(D.ASIDE.fullmatch(text))

    def sounded(self, r, now):
        self.close_request(r)
        self.hearing.answered()
        if r.carried: self.prefix = ""   # They hear the rest after all.
        if not r.heard_at:
            r.heard_at = now
            self.distance.was_answered(r.loudness)
            self.note("first_sound", seconds=now - r.spoken_at, nudged=bool(r.nudges))
        self.voice.now.begun_at = now

    def nudge(self):
        """Nothing has been heard for a while, because something is still running."""
        r = self.current
        if not r or not r.working or r.finished or r.stale or r.by_app or r.answering or self.voice.busy or r.aside and not r.aside.done(): return
        now, changes = time.monotonic(), [call for call in self.waiting_for(r) if call.change and not call.done]
        if any(not call.sent_at or now - call.sent_at < NUDGE_SENT for call in changes): return   # It is about to be done.
        if now - max(r.spoken_at, self.voice.ended_at) < (NUDGE_AGAIN if r.nudges or r.heard_at else NUDGE): return
        r.nudges += 1
        r.aside = self.start(self.say_aside(r, self.approval(changes)))

    def approval(self, changes):
        """Tell Plain what Build knows about approval without changing how calls are handled."""
        asked = {self.line.asked(call) for call in changes}
        note = "working-approval" if True in asked else "working-unsure" if None in asked else ""
        return self.memory.profile.added(note) if note else ""

    async def say_aside(self, r, more):
        """Dory says in its second place what it is doing. It isn't said if the answer is there first."""
        begun, text = time.monotonic(), ""
        calls = " and ".join(call.line for call in self.waiting_for(r) if not call.done) or "nothing yet, you are still thinking about what they said"
        told = {"role": "user", "content": self.memory.profile.note("working", seconds=max(2, round(begun - r.spoken_at)), calls=calls, more=more)}
        async for kind, what in self.helpers.write([*self.memory.to_send_before(self.writing and self.writing.message), told], ASIDE, 30, grammar=ONE_SENTENCE):
            if self.voice.busy: break
            if kind == "text": text += what
        used = text.endswith(".") and not self.voice.busy and self.voice.ended_at < begun
        self.note("aside_written", seconds=time.monotonic() - begun, used=used)
        self.words("wrote_aside", used=used, text=text)
        if used:
            self.memory.aside = text
            self.say(r, text)

    # Calls
    def call(self, r, reply, line):
        """Begins what Dory wrote."""
        name, tool, arguments = parse(line)
        call = Call(name, tool, arguments, r, reply.message)
        call.line, call.done_at = line, time.monotonic()
        self.memory.calls.append(call)
        reply.lines.append(line)
        if arguments is None: call.instead = refusal(line)
        elif tool == "say":
            self.say_reply(r, reply, str(arguments.get("text", "")))
            call.instead = "Said."
        else:
            r.calls += 1
            call.task = self.start(self.perform(call))
        self.words("called", tool=name, line=line, arguments=arguments, refused=call.instead)

    async def perform(self, call):
        begun, side = time.monotonic(), self.side.with_use(functools.partial(self.use, call))
        result = await side.do(call.name, call.arguments)
        if unknown(result): result = {**result, "choices": self.closest(call, result.get("choices") or [])}
        call.done_at = time.monotonic()
        self.note("tool", tool=call.name, seconds=call.done_at - begun, outcome=str(result.get("error", "ok")))
        call.outcome, told = result, in_words(result)
        self.words("result", tool=call.name, line=call.line, result=told)
        return told

    def closest(self, call, choices):
        """The agents that sound like a name that Build doesn't know, before what Build finds close to it."""
        alike = self.known.closest(str(call.arguments[NAMED[call.name]])) if call.name in NAMED else []
        alike = [{key: row[key] for key in ("id", "name", "project", "device") if row.get(key)} for row in alike]
        return list({choice.get("id") or choice["name"]: choice for choice in [*alike, *choices]}.values())[:MOST_CHOICES]

    async def use(self, call, tool, arguments):
        """One of Build's own tools."""
        text = plain(arguments)
        answer = await self.ask_build(call, tool, text)
        self.words("build", tool=tool, arguments=text, answer=plain(answer))
        return answer

    async def ask_build(self, call, tool, text):
        if tool not in self.offered: return {"error": "unavailable"}
        if len(text.encode()) > 4096: return {"error": "invalid_arguments", "hint": "That is too long. Nothing was done."}
        if tool in CHANGING: return await self.make_change(call, tool, text)
        for _ in range(TRIES):
            answer = await self.line.call(tool, text, LOOKUP)
            if answer is None: break
            if answer.get("error") != "dropped" or not call.wanted: return answer
            self.note("lookup_dropped", tool=tool)
        return {"error": "failed", "hint": NO_ANSWER}

    async def make_change(self, call, tool, text):
        """Sends or changes something, as soon as the user has finished talking. Build asks them first if that is how it is set."""
        r = call.request
        while not self.settled(r) or self.is_behind(call): await asyncio.sleep(TICK)
        call.sent_at = time.monotonic()
        self.close_request(r)
        answer = await self.line.call(tool, text, CHANGE, change=True, owner=call)
        if answer and answer.get("error") != "dropped" and answer.get("status") != "unknown": return answer
        self.note("change_dropped", tool=tool)
        return {"error": "not_known", "hint": NOT_KNOWN}

    def is_behind(self, call):
        """Changes are made in the order in which Dory wrote them."""
        before = self.memory.calls[:self.memory.calls.index(call)] if call in self.memory.calls else []
        return any(one.change and not one.sent_at and not one.done for one in before)

    def settled(self, r):
        """The user has finished, nothing they said is left to look at, and nothing is being said."""
        waits = r is not self.current or r.stale or self.voice.busy or self.is_cut_off(r)
        return not waits and self.hearing.text == (r.raw if r.open else "") and self.hearing.finished()
