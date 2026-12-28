"""Parakeet listens, Dory thinks, a speech model talks. EdgeIn isn't involved.

Only words start a turn. Dory begins at the first short pause; more words before anything has been heard extend the request, and Dory
begins again. What sends or changes something waits until the user has been quiet for a while. Words during a reply stop it, unless
they are only "mm-hm" or the reply itself, and Dory is told how much of it was heard.

Tools run on their own. Dory is told what came of each, and the user can go on talking meanwhile. When nothing has been heard for a while,
Dory is asked in its second place to say what it is doing, while the first one works on. What Build confirms, such as an opened page,
is said without asking Dory again.
"""
import asyncio, base64, functools, json, math, time

import chime
import dory_words as D
import hearing as H
import raw_text
import status_change
import whom
import wording as W
from asks_again import AsksAgain
from build_side import CHANGES, Side, letters, only_row, places, unknown
from by_ear import Known
from carry_on import CarryOn
from chosen import Chosen
from cut_off import Before, cut_off
from dory_helpers import ASIDE, MAIN
from doubt import Doubt
from dory_calls import Pieces, names_given, parse, refusal, written
from dory_memory import Call, Memory, plain
from echo import Echo
from hearing import Hearing
from lag import Lag
from line import Line
from listing import Listing
from lone_no import is_lone, joined
from no_choice import NoChoice, question_in
from notes import words_of
from own_words import speaks_of, theirs
from overheard import LeavesAlone
from pointing import Pointing
from settles import SETTLE, Settles
from several import SHORTLY, Several
from split_number import JoinsNumbers
from status_change import StatusChange
from status_told import CLAIM, PROMISE, named_task, part_of
from status_words import asks
from taken import goes_on, new_in
from unclear import BOTH_TALKED, Unclear
from voice import Saying, Voice
from withdrawal import TAKEN_OFF, TakesBack, how_it_ended, in_a_sentence, is_unsure
from which import about, called, in_speech, picked, question, undecided
from who_has import WhoHas

TICK = .04
NUDGE = 1.3         # Seconds of silence after the end of a request before Dory is asked to say something, which is heard at about two...
NUDGE_SENT = .3     # ...or after something was sent, if Build hasn't confirmed it by then...
NUDGE_AGAIN = 20.0  # ...and before it is asked again.
LONG_LIST = 700     # How much Dory may write when it names all of a list.
SAME_BREATH = 2000  # Milliseconds between what was taken for our own voice and words that may go on with it.
RUNS = 8            # How often Dory may go on in one request.
LOOKUP = 15.0       # Longest wait for a lookup.
CHANGE = 300.0      # The user may have to approve on screen first.
TRIES = 3           # How often a lookup is tried when the user talks over it.
LATELY = 30.0       # How long an agent that was spoken of is still the one that is meant.
QUESTION = 20.0     # How long a short answer still belongs to a question.
WORDS_COME = 1.5    # When sound isn't followed by words within this time, it is noise.

ONE_SENTENCE = 'root ::= "I\'m " [^().?!\\n]+ "."'  # So it can neither call a tool nor say that something is done.
MOMENT = "One moment."    # Said instead, if Dory names something from its examples, says again what it said last time, or says that a change is up to the user.
STILL_WRONG = {"unsent": "I haven't sent that. Who is it for?", "claimed": "I couldn't do that.", "raw": D.STUCK, "asked_for_id": "Which one do you mean? Tell me its name, and the project or device it is in."}
NOBODY_YET = "I haven't sent that to anyone yet. Who should I tell first?"
NOT_YET, NOT_FINISHED = "I haven't sent that yet. Should I?", "Sorry, I couldn't finish that."
NO_MESSAGE = plain({"error": "incomplete", "hint": "Nothing was sent, because the user has not said what the message should say. Ask them."})
A_MESSAGE = plain({"error": "not_looked_up", "hint": "Nothing was looked up, because the user wants a message sent. Call send with who it is for and what they said."})
CUT_OFF = "Nothing was sent or changed, because the user's words stop in the middle. Ask them for the rest."
SAID = "Said."
NOT_READABLE = "[Your last reply could not be read, and the user heard nothing. Write it again: plain words for the user, or a call on one line.]"
WENT_ON = plain({"error": "not_done", "hint": "Nothing was sent or changed, because the user went on talking. Call it again if they still want it."})


# The argument of each tool that says which thing it is for.
OF_AN_AGENT = ("read", "open", "send_message", "change_status")   # They may be about an agent.
NAMED = {"search": "place", "read": "name", "open": "name", "send_message": "agent", "create_task": "project", "answer_request": "name", "submit_verdict": "task", "change_status": "agent"}


def named_by(call):
    """The argument that the answer of Build is about. A change of status may be for an agent, a project or a task."""
    return part_of(call.outcome or {}) if call.name == status_change.TOOL else NAMED[call.name]


def about_an_agent(call):
    """Did it read about one agent, or send it something?"""
    found = call.outcome or {}
    return call.name == "send_message" and "error" not in found and call.done or call.name == "read" and bool("messages" in found or only_row(found, "agent-"))


class Request:
    """What the user said, and how it is being dealt with."""

    def __init__(self, raw="", text="", by_app=False, own=""):
        self.raw, self.text, self.by_app, self.own = raw, text, by_app, own   # `own`: `raw` without our own voice.
        self.kept = ""               # What the user said right before or after our own voice since then.
        self.alike = []              # The agents that it may be for, if the name was misheard and fits several.
        self.before = ""             # What the user said before that.
        self.answers = False         # The last thing said was a question.
        self.open = not by_app       # More words still belong to it.
        self.stale = False           # More words have come.
        self.not_all_heard = False   # Parakeet missed some of it, so nothing is sent or changed for it.
        self.in_part = False         # Some of its sound was lost on the way, so the user is asked for all of it again.
        self.back = bool(W.TAKEN_BACK.search(own))
        self.message, self.prefix, self.task, self.aside = None, "", None, None
        self.meanwhile = None        # What is said while they wait: `aside` is Dory writing it.
        self.spoken_at = time.monotonic()
        self.heard_at, self.nudges = None, 0
        self.answering = False       # Dory is writing a sentence that will be said.
        self.changed, self.corrected = set(), None   # `changed`: the changes that were asked of Build. `corrected`: What was wrong with Dory's reply, if it had to write another.
        self.named = False           # Dory could write only the message, because the user said who it is for.
        self.unsettled = None        # The change that was asked for before, if these words don't settle which one it is for.
        self.sends = False           # Dory has tried to send a message.
        self.far = False             # All of it came from further off than the user. `earlier`: the request before, and what a noise had cut off then.
        self.earlier = self.left_off = None
        self.clear, self.did = True, False   # The words ask for something, and something was done or looked up for them.
        self.peak, self.loud_before = 0.0, 0.0   # How loud they were, and those before.
        self.tried = False           # Dory has called something other than `say`, readable or not.
        self.screen, self.said, self.just_said = None, "", ""   # What was on screen, and what voice had just said.
        self.withdrawn, self.over = [], False   # What these words took off the screen, and whether they were said over a reply.
        self.news = []               # What has just ended, when that is why voice speaks.
        self.only_waits = False      # All that is left is what waits for the user's approval.
        self.which = None            # The question to ask about a number that was heard in two halves, or about who has a task.
        self.unchosen = None         # The request that a "yes" couldn't settle, because voice had asked which one.
        self.has_task = None         # The agent that was only named by its task.
        self.named_task = False      # Voice has said which task it takes that to be.
        self.to_ask = None           # The question to read out before an answer to it can count.
        self.refused = set()         # The calls that Dory was told it can't make.
        self.reminded = 0            # How many had been told when Dory was last reminded of the others.
        self.heard = ""              # The words as they were heard: only figures and capitals are put right. Nothing else may change a task's status.
        self.cleaned = self.whole = self.front = ""   # The same without what may be our own voice, and with what was taken for it right before them: `front`.
        self.checked = False         # Build has said every name that there is.
        self.put_together = ()       # A number that was heard in two halves, and the whole one.
        self.told_by_code = False    # Code has said what came of it.
        self.wants = None            # The change of status that they ask for.
        self.meant = None            # What that meant when it was decided or asked about, and whose names are in it.
        self.asked = self.completes = None   # What voice had asked about a change, and the request that this answer completes.
        self.runs, self.calls, self.says, self.read, self.written = 0, 0, 0, 0, 0
        self.finished = False        # Nothing is left to do but to say the rest.
        self.carried = 0             # How often it went on after a noise.
        self.replies, self.took, self.doing = [], {"dory": 0.0, "tool": 0.0}, None

    def now_doing(self, what):
        """Keeps count of what the silence is spent on."""
        now = time.monotonic()
        if self.doing and not self.heard_at: self.took[self.doing[0]] += now - self.doing[1]
        self.doing = what and (what, now)

    @property
    def working(self): return bool(self.task and not self.task.done())


class Reply:
    """What Dory wrote: sentences and calls. `held`: what is wrong with each sentence that isn't said. `ours`: Dory didn't write it. `raw`: how often it wrote what is for no one's ears.
    `waiting`: what is only said once it's clear that no question comes after it."""

    def __init__(self, message): self.message, self.sayings, self.lines, self.held, self.ours, self.raw, self.waiting = message, [], [], [], False, 0, []

    def put(self, words=None):
        """Writes it down: what was said, or only the words of it that were heard."""
        said = " ".join(filter(None, (saying.text for saying in self.sayings))) if words is None else words
        self.message["content"] = "\n".join(filter(None, (said, *self.lines)))
        return self.message["content"]


def in_words(result):
    """What was found, as it is. What Build calls a change that was made is put in words."""
    return " ".join(filter(None, [W.DONE.get(result.get("status")) if "error" not in result else None, plain(D.for_dory(result))]))


class DoryMode(AsksAgain, Pointing, Chosen, Doubt, Listing, CarryOn, TakesBack, LeavesAlone, JoinsNumbers, WhoHas, NoChoice, Several, StatusChange, Settles):
    def __init__(self, to_app, _, note, helpers):
        self.note, self.words, self.helpers = note, words_of(note), helpers
        self.line, self.memory, self.hearing = Line(to_app), Memory(), Hearing(helpers)
        self.lag = Lag(helpers)
        self.voice = Voice(self.line, helpers.speak, note)
        self.begin_pointing()
        self.begin_choosing()
        self.begin_doubting()
        self.begin_carrying_on()
        self.begin_taking_back()
        self.session, self.side, self.names, self.offered = {}, Side(None), [], set()
        self.known = Known(self.line.call, self.note)
        self.current, self.writing, self.cutting, self.reading = None, None, None, None
        self.last_aside = None   # What was said last while the user waited.
        self.prefix, self.held, self.talking, self.hesitated = "", "", False, None   # What `may_go_on` waits with, and the user's part of it.
        self.unclear = Unclear()
        self.thrown = "", -math.inf   # The last words that were taken for our own voice, and when they ended.
        self.echo = Echo()
        self.began_at, self.ready = time.monotonic(), None   # `ready`: when Parakeet first took in sound.
        self.instructed = False # Dory's profile is chosen, once in a conversation.
        self.greeted = False    # The user knows that they can talk.
        self.came_of = None     # What became of the words before this mute.
        self.update, self.updates, self.spare = "", [], {}
        self.refused_at = -math.inf  # When the page last let a request go no further.
        self.begin_asking_again()
        self.tasks, self.failed = set(), None
        helpers.listen(self.on_words)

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
        r = self.current
        if not (r and r.open and r.raw == self.hearing.text): self.throw_away(self.hearing.fresh, "conversation_ended")
        if self.hearing.closed_at: self.opened(time.monotonic() - self.hearing.closed_at)
        self.note("listened", words=self.hearing.words, behind=round(self.lag.worst, 1), losses=self.lag.losses,
                  **self.hearing.near.facts())
        tasks = list(self.tasks)
        for task in tasks: task.cancel()
        await asyncio.gather(*tasks, self.voice.close(), return_exceptions=True)

    # From the bridge
    async def from_app(self, message):
        kind = message.get("type")
        if kind == "input_audio_buffer.append":
            self.microphone(self.hearing.on_sound(base64.b64decode(message["audio"]), alone=not self.voice.playing))
        elif kind == "edgeinstant.input.gate": self.microphone(self.hearing.gate(message["open"]))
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
            self.names = [place["name"] for place in self.known.places]
            self.helpers.favour(self.known.names)
            devices = D.tree(session["instructions"])
            if not self.instructed: await self.choose_profile()
            described = D.described(devices) if devices is not None else ""
            self.memory.begin(self.memory.profile, described)
            if described: self.start(self.warm_up(described))
        self.session = {**self.session, **session}
        await self.line.settings(self.session)

    def microphone(self, muted):
        if muted: self.muted()
        if seconds := self.hearing.opened(): self.opened(seconds)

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
        """Dory reads its instructions in both places before anyone has said anything. After a restart it can do so before the conversation."""
        await self.read_ahead(MAIN)
        await self.read_ahead(ASIDE)
        await self.helpers.remember(devices)

    async def read_ahead(self, place):
        """Dory reads the conversation so far, so that it has less to read when it is needed."""
        async for _ in self.helpers.write(self.memory.to_warm_up(), place, 1): pass

    def take_item(self, item):
        if item.get("type") == "function_call_output": return self.line.answered(item)
        if self.told_already(): return
        self.update = " ".join(part.get("text", "") for part in item.get("content", []))

    # The user has muted or let go of the button. Where the bridge doesn't say so, exact silence means it, which can also be a phone's filter. All of it is just quiet.
    def muted(self):
        self.came_of = "nothing"
        self.note("muted", quiet=round(min(99, self.hearing.quiet()), 2), faded=self.hearing.faded, playing=self.voice.playing)

    def opened(self, seconds):
        r = self.current
        waiting = self.hearing.text or r and r.open
        self.note("opened", seconds=round(seconds, 2), came_of="went_on" if waiting else self.came_of)

    def cut_off(self, r): return cut_off(r.text, self.side.names.values())

    def drop_cut_off(self, r):
        """The user muted in the middle of a phrase and didn't go on, so there is nothing to do."""
        self.note("cut_off", words=len(r.text.split()))
        self.throw_away(r.text, "cut_off")
        self.came_of = "cut_off"
        self.drop(r)
        self.hearing.give_up()
        if chime.CUT_OFF: self.play_notes(chime.FALLING, "chimed")

    def drop(self, r):
        self.stop_work()
        self.forget(r)
        self.prefix, self.current = r.prefix, None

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

    def on_words(self, words, ended): self.hearing.on_words(words, ended, self.not_the_question)

    def stopped_by_app(self, item):
        """The user stopped the reply on screen, or the app doesn't let this request go on. A loud sound does it as well."""
        if self.line.refuse(item): return self.refused()
        noise = self.by_noise()
        self.note("stopped_by_app", noise=noise)
        if self.line.keeps and not noise: self.line.settle(item)
        if self.line.turn and self.line.turn.item == item: return self.interrupt(by_app=True, noise=noise)
        if not self.line.keeps or not noise: return self.stop_all(dropped=not self.line.keeps)
        if self.voice.busy: self.interrupt(by_app=True, noise=True)

    def refused(self):
        """Voice says itself that it didn't work. The page has a sentence for it too, which is only needed if something had been done."""
        self.note("request_limit")
        if self.current and not self.current.changed: self.refused_at = time.monotonic()

    def told_already(self):
        """Is this the page's sentence about the request that it has just refused?"""
        since, self.refused_at = time.monotonic() - self.refused_at, -math.inf
        return since < 1

    def stop_all(self, dropped):
        """`dropped`: the bridge has forgotten all calls."""
        if self.voice.busy: self.interrupt(why="app")
        self.stop_work()
        if dropped: self.line.drop()
        self.unwanted(None)
        self.give_up_changes()
        self.start(self.line.release())

    def give_up_changes(self):
        for call in self.memory.calls:
            if not call.change or call.sent_at: continue
            if not call.done: self.words("given_up", line=call.line)
            call.give_up(WENT_ON)

    # Listening
    def asked(self):
        """Was the last thing said a question, just now?"""
        return self.asking() and self.spoke_lately()

    def spoke_lately(self): return time.monotonic() - self.voice.ended_at < QUESTION

    def asking(self): return bool(self.last_question())

    def last_question(self):
        """The question that the last reply ended with."""
        said = self.voice.lately
        return question_in([saying for saying in said if saying.request is said[-1].request])

    def is_echo(self, text):
        """Is it our own voice?"""
        return self.echo.is_it(text, self.voice.maybe_said(), self.since_voice())

    def since_voice(self): return None if self.voice.playing else max(0.0, self.hearing.last_sound() - self.voice.ended_at)

    def may_answer(self, text): return self.asking() and len(D.folded(text)) < 3   # "Green" is in the question too.

    def new_words(self):
        """What was heard. Our own words after a request that is being dealt with don't count as more of it."""
        text, r = self.hearing.text, self.current
        more = goes_on(text, r.raw) if r and r.open and not r.stale else ""
        if not more or self.may_answer(more) or not self.is_echo(more): return text
        if self.for_status(r): return text   # An "except" that sounds like ours may be the user's.
        if self.hearing.paused():
            r.raw = text
            self.ignore("echo", more, r)
        return r.raw

    def without_echo(self, raw, old):
        """The user's words in this, if some of it is our own voice."""
        before, *owns = self.hesitated or ((old.raw, old.own, old.kept) if old and old.open else ("",))
        if self.hesitated and raw == before: return owns[0]
        more = goes_on(raw, before) if before else ""
        own = self.echo.without(more or raw, self.voice.maybe_said(), self.since_voice())
        return " ".join(filter(None, (*owns, own))) if more else own

    def ignore(self, why, text=None, r=None):
        """`text`: our own voice after the request `r`, or a word that was said over a reply. Words of the user's among them are kept for what
        they say next."""
        heard = self.hearing.fresh if text is None else text
        users, ours = self.from_echo(heard) if why == "echo" else (heard if why == "aside" else "", "")
        if why == "echo": self.thrown = f"{self.just_thrown(self.hearing.milliseconds)} {heard}", self.hearing.milliseconds
        if r: r.kept = Before(r.kept).without(ours).then(users, 0).words
        else: self.hearing.skip(users, ours, why == "aside")
        self.note("not_taken", why=why, words=len(heard.split()), kept=len(users.split()))
        self.over = False
        self.throw_away(heard, why)

    def just_thrown(self, at):
        """What was taken for our own voice right before that."""
        words, until = self.thrown
        return words if at - until < SAME_BREATH else ""

    def from_echo(self, text):
        """What the user said right before or after it, and those words after the last one that were ours."""
        spoken = self.voice.maybe_said()
        ours = self.echo.misheard(text, spoken)
        self.echo.came(text, spoken)
        self.hearing.talk.over()
        return self.echo.users(text, spoken), ours

    def throw_away(self, text, why):
        """Writes down what was heard and not used."""
        if text: self.words("thrown_away", why=why, text=text)

    def step(self):
        if seconds := self.lag.lost(): self.missed(seconds)
        if self.hearing.lost: self.see_to_question()
        if not self.greeted: self.greet()
        text, r = self.for_us(self.new_words()), self.current
        if self.is_halved(text): return self.ask_once_more(text)
        self.tell_talking("" if self.hearing.only_far else text)
        if text and self.voice.playing and not (r and r.open and text == r.raw): return self.talked_over(text)
        if r and r.open and not r.stale and text != r.raw:
            r.stale = True
            self.stop_work()
        if text and self.hearing.paused() and not (r and r.open and not r.stale): return self.consider(text)
        if r and r.open and not r.stale and self.hearing.closed and self.hearing.finished() and self.cut_off(r): return self.drop_cut_off(r)
        if not self.voice.busy and not self.hearing.lost: self.when_silent(text)
        self.nudge()

    def tell_talking(self, text):
        """The app is told when the user talks, so it knows what they asked for themselves."""
        r, new = self.current, self.hearing.only_new(text)
        talking = bool(text) and not (r and r.open and r.raw == text) and not D.ASIDE.fullmatch(new) and not self.is_echo(new)
        if talking == self.talking: return
        if talking and not (r and r.open): self.look()
        self.talking, at = talking, self.hearing.began.at if talking else max(1, self.hearing.milliseconds - 500)
        self.start(self.line.tell({"type": f"input_audio_buffer.speech_{'started' if talking else 'stopped'}", f"audio_{'start' if talking else 'end'}_ms": at}))

    def talked_over(self, text):
        paused, text = self.hearing.paused(), self.hearing.only_new(text)
        if self.is_echo(text): return self.ignore("echo") if paused and not self.may_answer(text) else None
        if D.ASIDE.fullmatch(text):
            if paused: self.held = self.hearing.skip(text, aside=True)
            return
        # One word may be the beginning of another or a misheard one of ours, so it is given a moment.
        if not paused and self.echo.may_be_one(text, self.voice.maybe_said()): return
        if len(D.folded(text)) > 1 or paused or self.hearing.no_words() > .3:
            self.over = True
            self.interrupt()

    def consider(self, text):
        if self.cutting and not self.cutting.done(): return
        new = self.hearing.only_new(text)
        if self.is_echo(new): return self.ignore("echo")
        short = D.HUMS.fullmatch(new) or D.ASIDE.fullmatch(new) and "thank" not in new.lower()
        if short and not self.asked(): return self.ignore("aside") if self.hearing.sure() else None
        if not self.may_go_on(text): self.begin(text)

    def may_go_on(self, text):
        """The user said only "don't". Where it answers nothing, the rest of it is waited for."""
        own = self.without_echo(text, self.current)
        waits = self.hearing.no_words() < H.GOES_ON and not self.may_be_told_no() and is_lone(own)
        if waits: self.hesitated = text, own   # Later it is harder to tell which words are ours.
        return waits

    def may_be_told_no(self):
        """Has voice asked something, or is it doing anything?"""
        return self.asked() or bool(self.current and self.current.working) or any(call.change for call in self.memory.pending())

    def when_silent(self, text):
        """Voice says nothing. The words may still be the last ones, if a noise stopped the reply before any of it was heard."""
        if not text: self.when_quiet()
        elif self.current and self.current.open and text == self.current.raw: self.carry_on()

    def when_quiet(self):
        if self.carry_on(): return
        if self.held:
            held, self.held = self.held, ""
            if self.asked(): return self.begin(held)
            self.ignore("aside", held)
        if self.current and self.current.working: return
        if self.updates: self.begin_for_app(self.memory.profile.note("update", update=self.updates.pop(0)))
        elif any(call.change and call.done and call.wanted for call in self.memory.pending()): self.begin_for_app(None)

    def interrupt(self, by_app=False, why="user", noise=False):
        """Stops talking. What was heard of it stays in the memory."""
        told = self.voice.interrupt(by_app)
        self.stop_work()
        self.note("interrupted", by_app=by_app)
        keeping = self.keep_heard(told, "app" if by_app else why)
        self.cutting = self.start(self.keep_in_mind(self.current, keeping) if noise and self.current else keeping)

    async def keep_heard(self, told, why):
        heard = dict(await told)
        for saying, words in heard.items():
            if words != saying.text: self.words("stopped", why=why, muted=bool(self.hearing.closed), text=saying.text, heard=words)
        for reply in {id(s.message): s.message for s in heard if isinstance(s.message, Reply)}.values():
            if not reply.put(" ".join(filter(None, (heard.get(s, s.text) for s in reply.sayings)))): self.memory.remove(reply.message)
        if any(words != saying.text for saying, words in heard.items()):
            last = " ".join(" ".join(heard.values()).split()[-6:])
            self.prefix = (self.memory.profile.note("interrupted", last=last) if last else self.memory.profile.note("unheard")) + " "
        return heard

    # Requests
    def begin(self, raw):
        old = self.current
        own, self.hesitated = self.without_echo(raw, old), None
        names = [*self.names, *self.side.names.values()]
        words, alike = self.known.put_right(D.heard(joined(own, names), self.names), self.last_question() if self.asked() else "")
        r = Request(raw, whom.in_usual_words(words, self.side), own=own)
        r.front = old.front if old and old.open else self.just_thrown(self.hearing.began.at)
        r.heard, r.cleaned, r.whole = (W.tidy(joined(words)) for words in (raw, own, f"{r.front} {raw}".strip()))
        r.alike, r.far = alike, self.hearing.only_far
        r.earlier, r.left_off = old.earlier if old and old.open else old, self.left_off
        r.spoken_at, r.prefix = self.hearing.last_sound(), self.prefix
        self.note("request", words=len(own.split()), ours=len(raw.split()) - len(own.split()), why="end_mark" if self.hearing.ended else "pause", again=bool(old and old.open), taken_back=r.back, resumed=self.hearing.goes_on,
                  loudness=round(self.hearing.near.peak, 3), far=len(own.split()) if r.far else len(self.hearing.others.split()))
        self.words("heard", heard=raw, own=own if own != raw else None, names=words if words != own else None, text=r.text, alike=[row["name"] for row in alike] or None, others=self.hearing.others or None)
        self.stop_work()
        self.give_up_changes()
        self.take_back_for(r, old)
        if old and old.open:
            r.prefix = old.prefix
            self.forget(old)
        else:
            self.spare = {}
            if not self.looked: self.look()
        self.looked = False
        if r.back: self.unwanted(None)
        self.memory.trim()
        self.memory.news(speaking=True)
        r.message = self.memory.request(r.prefix + r.text)
        r.answers = self.asked() or bool(old and (old.unchosen or old.in_part and old.answers) and self.spoke_lately())
        if old: r.before, r.loud_before = old.before if old.open else (old.unchosen or old).text, self.loud_until(old)
        self.unclear.begin(r)
        self.prefix, self.held, self.current, self.left_off = "", "", r, None
        r.task = self.start(self.work(r))

    def begin_for_app(self, text):
        r = self.current = Request(by_app=True)
        r.news = self.memory.news(speaking=bool(text))
        if text:
            r.message = self.memory.request(text)
            self.words("given", text=text)
        r.task = self.start(self.work(r))

    def forget(self, r):
        """The request goes on, so it is as if Dory hadn't begun. Lookups that it asks for again are used."""
        self.memory.aside = ""
        self.spare = {call.key: call for call in self.memory.rewind(r.message) if not call.change}

    def unwanted(self, but):
        """What was looked up for earlier requests needn't be said any more."""
        for call in self.memory.pending():
            if call.request is not but and not call.change: call.wanted = False

    def stop_work(self):
        r, reply = self.current, self.writing
        for task in (r.task, r.aside, self.reading) if r else ():
            if task: task.cancel()
        self.writing = None
        if reply:
            reply.lines = []
            if not reply.put(): self.memory.remove(reply.message)
        if self.voice.to_say and not self.voice.playing: self.cutting = self.start(self.keep_heard(self.voice.interrupt(), "went_on"))

    def close_request(self, r):
        """Something has been heard or sent, so the next words are a new request."""
        if r.open:
            r.open, self.came_of = False, "dealt_with"
            users = " ".join(filter(None, (r.kept, new_in(self.hearing.text, r.raw))))   # What came just now isn't in the request.
            self.hearing.take()
            r.peak = self.hearing.peak
            if is_lone(r.own): self.hearing.keep(r.own)
            if users: self.hearing.skip(users)

    async def work(self, r):
        try:
            if not r.by_app:
                await self.show(r)
                await self.settle(r)
                await self.join_number(r)
                await self.find_agent(r)
                await self.know_names(r)
                self.words("given", text=r.message["content"])
            while r.runs < RUNS + len(self.told(r)):
                r.runs += 1
                self.memory.news()
                self.remind(r)
                reply, calls = self.by_itself(r) or await self.write(r)
                if self.stuck(r, calls) or self.ask_first(r, reply, calls): break
                if self.correct(r, reply, calls) or calls and all(call.name == "say" for call in calls): continue
                if calls: self.unwanted(r)
                if not calls and not self.wanted(): break
                await self.wait_for_news(r)
                if self.ask_for_all(r) or self.told_all(r) or self.confirm(r, calls): break
            else: self.say(r, NOT_FINISHED)
            self.end_for_status(r)
            if self.is_left_alone(r): return self.leave_alone(r)
            self.sum_up(r)
            r.finished = True
            while self.voice.busy or self.hearing.lost: await asyncio.sleep(TICK)
            await self.line.release()
            self.reading = self.start(self.read_ahead(ASIDE))
        finally: self.report(r)

    def ask_for_all(self, r):
        """Nothing was done, because sound was lost shortly before these words or in them. The user is asked for all of it again, and what was
        heard is forgotten: a "yes" to that must not send half of what they said."""
        calls = [call for call in self.memory.calls if call.request is r]
        errors = [(call.outcome or {}).get("error") for call in calls]
        if "part_not_heard" not in errors or any(call.change and not error for call, error in zip(calls, errors)): return False
        self.forget(r)
        r.in_part, r.told_by_code, r.text = True, True, r.before
        if self.is_left_alone(r): return True
        self.words("by_code", text=D.HEARD_IN_PART)
        self.close_request(r)
        self.ask_for_it(D.HEARD_IN_PART, r)
        return True

    def stuck(self, r, calls):
        """Dory writes a call again that was refused. It would go on like that, and the user would hear nothing for long."""
        refused = [call for call in calls if call.instead not in (None, SAID)]
        for call in refused:
            if call.arguments is None: self.note("unreadable", tool=call.name, arguments=names_given(call.line))
            else: self.note("refused", tool=call.name)
        again = bool(refused) and len(refused) == len(calls) and all(call.line in r.refused for call in refused)
        r.refused |= {call.line for call in refused}
        if again and not self.for_status(r): self.say(r, D.STUCK)
        return again

    def by_itself(self, r):
        """The user only asked for silence, to open one thing by its name, or said which one they mean, so Dory needn't be asked."""
        if D.only_stop(r.text): return self.go_quiet(r)
        if r.runs > 1: return self.open_as_well(r)
        if r.by_app: return self.tell_news(r)
        if sent := self.after_reading_back(r): return sent
        if r.back: return self.take_back(r)
        if self.unclear.only_a_rest(r): return self.say_itself(r, BOTH_TALKED)
        return self.answer_for_status(r) or self.about_screen(r) or self.still_which(r) or self.make_sense_of(r) or self.at_once(r)

    def at_once(self, r):
        """One call that is clear from the words."""
        if done := self.change_statuses(r): return done
        if asked := self.which_number(r): return asked
        if wanted := D.to_open(r.text): return self.call_for(r, f"open({', '.join(map(json.dumps, wanted.values()))})")
        if asked := whom.asked_about(r.text, self.side): return self.call_for(r, written("read", asked))
        if wanted := whom.asked_to_find(r.text): return self.call_for(r, written("search", wanted))
        return self.open_by_place(r) or self.send_there(r) or self.finish_with(r) or self.find_again(r) or self.same_agent(r)

    def take_back(self, r):
        """What they asked for isn't done. What was done just before can't be undone."""
        if ended := self.okay(r) or self.statuses_before(): return self.say_itself(r, ended)
        last = self.last_change(r)
        if last and self.just_before(last): return self.say_itself(r, D.TOO_LATE.get(last.name, "It was already done."))
        return self.say_itself(r, "Okay, I won't." if D.wants_change(r.text) else "Okay.")

    def open_as_well(self, r):
        """ "Tell Mira to stop and open the chart": Dory sends the first half and forgets the other. If it sent both, Mira is to open it."""
        wanted, sent = D.also_to_open(r.text), self.memory.calls and self.memory.calls[-1]
        if not wanted or not sent or sent.request is not r or sent.name != "send_message" or letters(wanted["name"]) in letters(sent.arguments["message"]): return None
        done = self.confirmation(sent)
        if not done or "error" in sent.outcome: return None
        reply, _ = self.say_itself(r, self.and_no_change(r, [sent], done))
        call = self.call(r, reply, f"open({', '.join(map(json.dumps, wanted.values()))})")
        reply.put()
        return reply, [call]

    def call_for(self, r, line, exactly=None):
        """A call that Dory need not write."""
        self.words("by_code", text=line)
        reply = self.new_reply(r)
        call = self.call(r, reply, line, exactly)
        reply.put()
        return reply, [call]

    def open_by_place(self, r):
        """ "The second one" is the second of what was found last."""
        found = next((call.outcome["rows"] for call in reversed(self.memory.calls) if call.outcome and call.outcome.get("rows")), [])
        row = D.by_place(r.text, found)
        return self.call_for(r, written("open", {"name": row["name"]}), {"name": row["id"]}) if row else None

    def send_there(self, r):
        """ "No, on Laptop" right after something was sent to The Tower: the same message is for the agent on Laptop."""
        last, named = self.last_change(r), D.elsewhere(r.text)
        sent = last and last.name == "send_message" and self.just_before(last) and last.outcome.get("sent_to")
        if sent and self.is_the_one(named, sent): return self.say_itself(r, f"Yes, it went to {in_speech(sent['agent'])}" + (f" on {sent['device']}." if sent.get("device") else "."))
        device = self.side.known(named, "device")
        if not device or not sent: return None
        if D.ASKS.search(r.text):
            return self.say_itself(r, f"{'Yes' if device == sent.get('device') else 'No'}, it went to {in_speech(sent['agent'])} on {sent['device']}.") if sent.get("device") else None
        if device == sent.get("device"): return None
        return self.call_for(r, written("send_message", {**last.arguments, "agent": f"{sent['agent']} on {device}"}))

    def finish_with(self, r):
        """ "On Laptop" says which of several things the last call was for. It is made again for that one, but "not Laptop" never picks what is changed."""
        last = self.memory.calls and self.memory.calls[-1]
        if not last or last.name == status_change.TOOL or not last.outcome or last.outcome.get("error") != "ambiguous": return None
        choices, wanted = last.outcome.get("choices") or [], named_by(last)
        r.unsettled = last if last.change and undecided(r.text) else None
        if r.unsettled and not last.passed and question(choices) and about(choices, r.text): return self.say_itself(r, question(choices))
        last.passed = last.passed or not (picked(choices, r.text) or about(choices, r.text))
        if not r.answers or last.passed: return None
        left = picked(choices, r.text)
        if len(left) == 1:
            line = written(last.name, {**last.arguments, wanted: called(left[0], choices)})
            reply, calls = self.call_for(r, line, {**last.arguments, wanted: left[0]["id"]})
            self.keep_choice(calls[0], asked=True)
            return reply, calls
        last.outcome = {**last.outcome, "choices": left or choices}
        return self.say_itself(r, question(left)) if question(left) else None

    def find_again(self, r):
        """ "Yes", or "No, Relay fixer", after Build knew nothing by the name that something was for."""
        last = self.memory.calls and self.memory.calls[-1]
        if not last or last.name == status_change.TOOL or not r.answers or not last.outcome or last.outcome.get("error") != "no_exact_match" or last.name not in D.UNKNOWN or not self.just_before(last): return None
        wanted, offered = named_by(last), last.outcome.get("choices") or []
        meant = next((row for row in offered if whom.YES.fullmatch(r.text) or letters(row["name"]) == letters(r.text)), None) if len(offered) == 1 else None
        if last.change and whom.only_a_place(r.text, self.side): return self.say_itself(r, "I haven't sent it, because I don't know which agent you mean.")
        name = meant["name"] if meant else whom.instead(r.text, self.side)
        return self.call_for(r, written(last.name, {**last.arguments, wanted: name}), {**last.arguments, wanted: meant["id"] if meant else name}) if name else None

    def same_agent(self, r):
        """ "What did the project agent say?" is about the one just read about or sent to."""
        what, last = whom.asked_about_the_agent(r.text), self.memory.calls and self.memory.calls[-1]
        if what and "project agent" in r.text.lower() and not (last and about_an_agent(last) and self.is_of_a_project(self.name_in(last))):
            return self.call_for(r, written("read", {"name": "the project agent", "what": what}))
        if not what or not last or not self.just_before(last) or not about_an_agent(last): return None
        name, spoken = (self.side.agent_called_for(arguments[NAMED[last.name]]) for arguments in (last.arguments, parse(last.line)[2]))
        return self.call_for(r, written("read", {"name": spoken, "what": what}), {"name": name, "what": what})

    def say_itself(self, r, sentence):
        """A reply that Dory need not write."""
        self.words("by_code", text=sentence)
        reply = self.new_reply(r)
        reply.ours = r.told_by_code = True
        reply.sayings.append(self.say(r, sentence, reply))
        reply.put()
        return reply, []

    def go_quiet(self, r):
        """Dory would sooner begin again with what was stopped."""
        self.unwanted(None)
        return self.say_itself(r, self.okay(r) or "Okay.")

    def wanted(self): return [call for call in self.memory.pending() if call.wanted]

    async def wait_for_news(self, r):
        """Until every lookup is done, or a change if that is all there is."""
        r.now_doing("tool")
        while waiting := self.wanted():
            lookups = [call for call in waiting if not call.done and not call.change]
            r.only_waits = not lookups
            working = [call.task for call in waiting if not call.done]
            if not lookups and len(working) < len(waiting): return await self.wait_shortly(working)
            await asyncio.wait(working, return_when=asyncio.FIRST_COMPLETED)

    @staticmethod
    async def wait_shortly(working):
        """For the rest of several changes. Without what came of them Dory makes it up, but the user may have to approve one first."""
        if working: await asyncio.wait(working, timeout=SHORTLY)

    def confirm(self, r, calls):
        """If the request was one thing and Build says that it is done, that is said at once."""
        calls = calls or [call for call in self.wanted() if call.name == status_change.TOOL]   # Asked for earlier, and only done now.
        if len(calls) != 1 or len(self.wanted()) != 1: return False
        call = calls[0]
        if self.group(r) and self.told(r): return False
        if D.AND_MORE.search(r.text) and call.name != status_change.TOOL and call.outcome and "error" not in call.outcome: return False
        sentence = self.confirmation(call)
        if not sentence: return False
        self.memory.news()
        self.say_itself(r, self.and_no_change(r, [call], sentence))
        return True

    def confirmation(self, call): return call.done and call.outcome and D.confirmation(call.name, {**call.arguments, "for_task": self.for_task(call)}, call.outcome)

    def tell_news(self, r):
        """What was approved a while after voice asked for it."""
        if len(r.news) != 1 and not any(call.name == status_change.TOOL for call in r.news): return None
        said = [self.confirmation(call) or len(r.news) > 1 and call.sent_as and in_a_sentence(call) for call in r.news]
        return self.say_itself(r, " ".join(said)) if said and all(said) else None

    # While the user waits
    def nudge(self):
        r = self.current
        if not r or not r.working or r.far or r.stale or r.back or r.by_app or r.answering or self.voice.busy or r.aside and not r.aside.done(): return
        if self.was_refused(r) or D.SMALL_TALK.fullmatch(r.text) and not self.wanted(): return
        changes = [call for call in self.wanted() if call.change]
        if any(not call.sent_at for call in changes): return  # It is about to be sent, and waits for silence.
        now, silent_since = time.monotonic(), max(r.spoken_at, self.voice.ended_at)
        said = (r.nudges or r.heard_at) and not (changes and r.has_task and not r.named_task)
        if now - silent_since < (NUDGE_AGAIN if said else NUDGE): return
        if any(now - call.sent_at < NUDGE_SENT for call in changes): return
        r.nudges += 1
        r.aside = self.start(self.say_aside(r, bool(changes)))

    async def say_aside(self, r, changing):
        """Dory says in its second place what it is doing. It isn't said if the answer is there first."""
        begun = time.monotonic()
        text = MOMENT if self.for_status(r) else self.on_its_way(r) or await self.write_aside(r, begun)
        if text != raw_text.readable(text) or self.not_changing(text) or changing and W.UP_TO_USER.search(text): text = MOMENT
        used = text.endswith(".") and not self.voice.busy and self.voice.ended_at < begun and not self.was_refused(r)  # A short answer may be over by now.
        self.note("aside_written", seconds=time.monotonic() - begun, used=used)
        self.words("wrote_aside", used=used, text=text)
        if not used: return
        if not r.named_task and (text == self.last_aside or self.is_pretend(text)): text = MOMENT
        self.memory.aside = self.last_aside = text
        r.meanwhile = self.say(r, text)

    def not_changing(self, text):
        """Does it say that tasks are getting another status, though Build hasn't been asked for that?"""
        return bool(PROMISE.search(text)) and not any(call.sent_as == "change_task_status" for call in self.on_screen())

    def was_refused(self, r):
        """Build didn't make the last change for this request, so there is nothing to announce."""
        last = next((call for call in reversed(self.memory.calls) if call.change and call.request is r), None)
        return bool(last and last.outcome and "error" in last.outcome)

    def drop_meanwhile(self, r):
        if r.meanwhile and self.was_refused(r) and self.voice.drop(r.meanwhile): self.memory.aside = ""

    async def write_aside(self, r, begun):
        text = ""
        waiting = {"role": "user", "content": self.memory.profile.note("working", seconds=max(2, round(begun - r.spoken_at)))}
        async for kind, what in self.helpers.write([*self.memory.to_send_before(self.writing and self.writing.message), waiting], ASIDE, 30, grammar=ONE_SENTENCE):
            if self.voice.busy: break
            if kind == "text": text += what
        return text

    def is_pretend(self, text):
        """Does it name something from the examples, which neither this conversation nor the user's Build has?"""
        return self.memory.profile.is_pretend(text, " ".join([*(message["content"] for message in self.memory.messages), *self.names, *self.side.names.values()]))

    # Dory
    def new_reply(self, r):
        r.replies.append(Reply(self.memory.add("assistant", "")))
        return r.replies[-1]

    async def write(self, r):
        """Dory's next message. Its sentences are said as they are finished, and its calls begin."""
        ask, reply, pieces, calls, wrote = self.memory.to_send(), self.new_reply(r), Pieces(), [], ""
        self.writing, r.only_waits = reply, False
        r.now_doing("dory")
        def take(found):
            for kind, piece in found:
                if kind == "call":
                    self.say_waiting(r, reply)
                    calls.append(self.call(r, reply, piece))
                elif kind == "raw": reply.raw += 1
                else: self.say_reply(r, reply, piece)
        try:
            async for kind, what in self.helpers.write(ask, **self.form(r)):
                if kind == "text":
                    wrote += what
                    take(pieces.add(what))
                    if pieces.is_call(): self.say_waiting(r, reply)
                    r.answering = pieces.is_sentence() or bool(reply.waiting)
                else:
                    r.read += what.get("prompt_n", 0)
                    r.written += what.get("predicted_n", 0)
        finally: self.words("wrote", text=wrote)
        take(pieces.last())
        self.say_waiting(r, reply)
        self.writing, r.answering = None, False
        if reply.raw: self.note("raw_text", times=reply.raw)
        if not reply.put(): self.memory.remove(reply.message)
        return reply, calls

    def form(self, r):
        """When the user has said who a message is for, Dory only writes the message: it mixes up names, or says that there is no such agent."""
        names = [] if r.runs > 1 or r.back or r.by_app or self.reconsidered(r) else whom.first_named(r.text, self.side) or self.shown_names(r)
        r.named = bool(names)
        return {"grammar": whom.form(names)} if names else {"longest": LONG_LIST} if self.wants_all_now(r) else {}

    def reconsidered(self, r):
        """May the user have changed their mind while they said it? Then what Dory makes of it counts."""
        return whom.reconsidered(r.text, [name for one, name in self.side.names.items() if str(one).startswith("agent-")])

    def wants_message(self, r): return whom.is_message(r.text) and not self.reconsidered(r)

    def correct(self, r, reply, calls):
        """Dory called nothing, and what it wrote instead can't be right. It gets one more chance."""
        why = not calls and not reply.ours and not self.is_left_alone(r) and (self.unsent(r, reply) if self.for_status(r) else self.wrong(r, reply))
        if not why: return False
        if why == "asked_again": return self.leave(r, reply)
        if why in ("raw", "claimed", "unkept") and self.wanted() or why == "claimed" and self.told(r): return False   # What Build says decides.
        if why == "unkept":     # Not sent now: Dory may have the wrong agent in mind, and the user has just heard which.
            self.note("unkept")
            self.say(r, NOT_YET)
            return False
        if r.corrected:
            if why == "raw" and self.told(r): return False
            if why == "unsent" and self.group(r): self.say(r, NOBODY_YET)
            elif why in STILL_WRONG and (why in reply.held or not reply.sayings): self.say(r, STILL_WRONG[why])
            return False
        self.note("corrected", why=why)
        r.corrected = why
        own = {"raw": lambda r: NOT_READABLE, "unsent": self.nobody_told, "asked_what": self.has_said_what, "unsettled": lambda r: SETTLE, "claimed": self.not_claimed}.get(why, lambda r: None)     # Not for a profile to change.
        self.memory.add("user", own(r) or self.memory.profile.note(why.replace("_", "-")))
        return True

    def unsent(self, r, reply):
        """Nothing that Dory wrote was said, but a message was asked for. If it has asked something, it would only ask again."""
        return "unsent" if self.wants_message(r) and not (r.sends or r.back or r.corrected or "question" in reply.held or self.tried_change(r)) else None

    def leave(self, r, reply):
        """Dory would ask again, though it had to ask just before."""
        aloud = None if reply.sayings else self.unclear.instead(r)
        self.note("asked_again", quiet=not aloud)
        if aloud: reply.sayings.append(self.say(r, aloud, reply))
        else: self.close_request(r)
        reply.put()
        return False

    def wrong(self, r, reply):
        if reply.held: return reply.held[0]
        if reply.raw and not reply.sayings: return "raw"
        text = reply.message["content"]
        asks = text.endswith("?") or bool(question_in(reply.sayings))   # Another reply would only ask again.
        if self.wants_message(r) and not r.sends and not r.back and not asks: return "unsent"
        if self.left_undone(r, reply): return "unkept"
        if self.stops_short(r, reply): return "unsettled"
        if r.tried: return None
        if reply.sayings and len(reply.sayings) < 3 and W.PROMISED.search(text): return "promised"
        return "unopened" if D.OPENS.match(r.text) and not asks else None

    def left_undone(self, r, reply):
        """Does it end with "I'll tell them.", though nothing was sent? The user would think that it was."""
        return reply.sayings and not question_in(reply.sayings) and not self.did_change(r) and D.promises(reply.sayings[-1].text)

    def not_to_say(self, r, sentence):
        """Why a sentence is kept back: it says that something was done that wasn't, asks for what it was told, or gives up too early."""
        if D.WANTS_ID.search(sentence) and not D.WANTS_ID.search(r.text): return "asked_for_id"
        if self.more_than_true(r, sentence): return "claimed"
        if self.asks_for_nothing(r, sentence): return "unsent"
        if self.asks_for_message(r, sentence): return "asked_what"
        if self.unsettled(r, sentence): return "unsettled"
        if not self.did_change(r) and not r.by_app and D.claims(sentence) and (
                D.wants_change(r.text) or self.of_a_status(r, sentence) or D.is_correction(r.text) and D.OWN_CLAIM.search(sentence) and not self.was_sent(r, sentence)): return "claimed"
        if self.unclear.one_too_many(r, sentence): return "asked_again"
        if r.tried or r.corrected or r.by_app: return None
        return "gave_up" if D.GAVE_UP.search(sentence) or D.OFFERS.search(sentence) and self.side.other_project(sentence, r.text) else None

    def of_a_status(self, r, sentence):
        """Does it say that a task gets another status? This request changed none. What was changed before it may be told, unless that was the question."""
        return bool(PROMISE.search(sentence)) or bool(CLAIM.search(sentence)) and (asks(r.text) or not self.last_change(r))

    def last_change(self, r):
        """What was sent or changed last before this request; None if that didn't work."""
        last = next((call for call in reversed(self.memory.calls) if call.change and call.request is not r and call.outcome), None)
        return last if last and "error" not in last.outcome else None

    def was_sent(self, r, sentence):
        """Is the last message there where the sentence says?"""
        last = self.last_change(r)
        where = last and last.outcome.get("sent_to", {}).get("device")
        return bool(where) and self.side.gives(where, sentence)

    # Talking
    def may_speak(self, r):
        text = self.hearing.text
        if r is not self.current or r.stale or self.hearing.lost and self.hearing.talking(): return False
        if r.open: return text == r.raw and self.hearing.sure() and not (self.hearing.closed and self.cut_off(r))
        return not text or self.hearing.only_far or bool(D.ASIDE.fullmatch(text))

    def say(self, r, text, reply=None):
        if self.is_left_alone(r):
            self.words("held_back", why="far", text=text)
            return Saying("", None)
        async def gate():
            while not self.may_speak(r): await asyncio.sleep(TICK / 2)
        saying = self.voice.say(text, reply, gate, lambda heard_at: self.sounded(r, heard_at))
        saying.request = r
        return saying

    def say_reply(self, r, reply, sentence):
        sentence = D.aloud(sentence)
        if not sentence: return
        if self.for_status(r):
            if sentence.endswith("?") and not (self.asks_for_message(r, sentence) or self.asks_for_nothing(r, sentence)): reply.held.append("question")
            return self.words("held_back", why="status", text=sentence)
        given_up = next((why for why in ("gave_up", "unsent", "asked_what", "unsettled") if why in reply.held), None)  # What it says after that belongs to it.
        why = given_up or self.not_to_say(r, sentence)
        if why or sentence.endswith("?"): self.without_promises(r, reply)
        if why:
            reply.held.append(why)
            self.words("held_back", why=why, text=sentence)
        elif self.waits(r, reply, sentence): reply.waiting.append(sentence)
        else: reply.sayings.append(self.say(r, sentence, reply))

    def sounded(self, r, now):
        self.close_request(r)
        self.hearing.answered()
        if r.carried: self.prefix = ""   # They hear the rest after all.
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
        if r.by_app or r.stale or self.is_left_alone(r): return
        self.learn_loudness(r)
        self.unclear.ended(r, [saying.text for reply in r.replies for saying in reply.sayings])
        if not r.calls: self.note("no_call", **self.without_call(r))

    def without_call(self, r):
        """Why nothing was looked up or done, without any words, so that a run of such replies can be explained later."""
        said = " ".join(saying.text for reply in r.replies for saying in reply.sayings)
        wanted = {"message": self.wants_message(r), "change": D.wants_change(r.text), "opening": bool(D.OPENS.match(r.text)), "answer": r.answers, "question": r.text.endswith("?")}
        return {"wanted": next((kind for kind, so in wanted.items() if so), "other"), "asked": said.endswith("?"), "missing": bool(D.GAVE_UP.search(said)),
                "words": len(said.split()), "by_code": any(reply.ours for reply in r.replies), "corrected": r.corrected, "named": r.named, "refused": len(r.refused)}

    # Tools
    def call(self, r, reply, line, exactly=None):
        """Begins what Dory wrote. `exactly`: the arguments, when they say more than the line."""
        name, tool, arguments = parse(line)
        call = Call(name, tool, exactly or arguments, r, reply.message)
        first = not r.tried
        r.tried, r.sends = r.tried or tool != "say", r.sends or tool == "send_message"
        if arguments and not exactly:
            for put_right in (self.by_number, self.by_user, self.by_project, self.by_device, self.by_choice, self.by_place, self.as_asked, self.by_list, self.by_same_search, self.only_the_message, self.by_status, self.by_verdict): put_right(r, call)
        call.line = line if exactly or call.arguments == arguments and call.name == tool else written(call.name, status_change.shown(call.arguments) if call.name == status_change.TOOL else call.arguments)
        if arguments and not exactly:
            for put_right in (self.by_task, self.by_screen, self.by_question, self.by_words, self.by_loudness): put_right(r, call)   # The IDs aren't for Dory.
        self.memory.calls.append(call)
        reply.lines.append(call.line)
        if tool == "send_message" and arguments and self.says_nothing(r, call): call.instead = NO_MESSAGE
        if call.instead: pass
        elif arguments is None: call.instead = refusal(line)
        elif tool == "say": self.say_now(r, call)
        elif first and tool == "read" and self.wants_message(r):
            self.note("not_looked_up", tool=tool)
            call.instead = A_MESSAGE
        else:
            r.calls += 1
            spare = self.spare.pop(call.key, None)
            call.task = self.start(self.perform_with(call, spare) if spare else self.perform(call))
        self.words("called", tool=call.name, line=line, arguments=call.arguments, refused=None if call.instead == SAID else call.instead)
        return call

    @staticmethod
    def says_nothing(r, call):
        """The user has only said that they want to send a message, or who to."""
        message, agent = (str(call.arguments.get(name, "")) for name in ("message", "agent"))
        only_who = r.answers and whom.only_wants_one(r.before) and whom.only_names(r.text, agent)
        return only_who or whom.NO_MESSAGE.fullmatch(whom.in_line(r.text)) or whom.says_nothing(message, agent, r.text)

    def say_now(self, r, call):
        call.instead = SAID
        text = D.aloud(raw_text.readable(str(call.arguments.get("text", ""))))
        if text and self.for_status(r): self.words("held_back", why="status", text=text)
        elif text:
            r.says += 1
            self.say(r, text)

    @staticmethod
    def by_number(r, call):
        """A task that the user calls by its number is looked up by that, whatever else Dory remembers from before."""
        number = D.number_in(r.text)
        if number and call.name == "search": call.name, call.arguments = "read", {"name": f"#{number}", "what": "details"}

    def by_user(self, r, call):
        """The user's name for who a message is for counts, whatever Dory writes."""
        name = str(call.arguments.get("agent", ""))
        if call.name != "send_message" or not name or self.has_the_task(r, name): return
        sent = sum(one.name == "send_message" and one.request is r for one in self.memory.calls)
        message = str(call.arguments.get("message", ""))
        words = self.naming(r, name, message)
        right = whom.right_name(name, words, self.side, sent, message)
        if right != name: self.note("put_right", what="agent", refused=right is None)
        if right is None: call.instead = plain({"error": "not_asked", "hint": whom.not_them(words, self.side)})
        else: call.arguments = {**call.arguments, "agent": right}

    def naming(self, r, name, message=""):
        """The words that say who a message is for: those before, if they only asked for a message and Dory has asked what it should say."""
        asked = r.answers and whom.NO_MESSAGE.fullmatch(whom.in_line(r.before)) and not whom.named(r.text, self.side)
        if asked or r.answers and whom.still_for_them(name, r.text, r.before, self.side): return r.before
        only_who = r.answers and message and theirs(message, r.before) and not speaks_of(message, r.text)
        return whom.in_answer(r.text, name, self.side) if only_who else r.text

    @staticmethod
    def still_ambiguous(call):
        """The user has only ruled out or asked about some of those that a change may be for, so Dory mustn't pick one."""
        before = call.request.unsettled
        same = before and call.name == before.name and about(before.outcome["choices"], str((call.arguments or {}).get(named_by(before), "")))
        return before.outcome if same else None

    def by_project(self, r, call):
        """The project whose agent the user named, when Dory writes "Project agent" without one, or with one that isn't theirs."""
        key = NAMED.get(call.name)
        name = str((call.arguments or {}).get(key, ""))
        if call.name not in ("read", "send_message") or not D.PROJECT_AGENT.match(name) or self.side.project_agent(name, by_project=False): return
        if not self.reconsidered(r) and (meant := self.side.project_agent_in(r.text)): call.arguments = {**call.arguments, key: meant}

    def by_device(self, r, call):
        """A device from before doesn't decide who a message is for, unless that agent was the last thing spoken of. Build asks if it has to be known."""
        name = str(call.arguments.get("agent", ""))
        if call.name != "send_message" or not name: return
        agent, device = self.side.as_named(name, r.text, whom.is_message(r.text), not self.reconsidered(r))
        if not device or not self.just_about(r, agent, device): call.arguments = {**call.arguments, "agent": agent}

    def just_before(self, call):
        """Is it from the request before this one?"""
        return call.request.message in self.memory.requests[-2:-1]

    def just_about(self, r, agent, device):
        """Was the request before this one about that agent, and was its device spoken of?"""
        last = next((call for call in reversed(self.memory.calls) if call.request is not r), None)
        if not last or last.name not in ("read", "send_message") or time.monotonic() - self.voice.ended_at > LATELY: return False
        before, name = last.request, str((parse(last.line)[2] or {}).get(NAMED[last.name], ""))
        aloud = " ".join([before.text, *(saying.text for reply in before.replies for saying in reply.sayings)])
        same = self.side.split(self.side.project_agent(name, by_project=True) or name) == (agent, device)
        return same and self.just_before(last) and self.side.only_gives(device, aloud)

    async def perform(self, call):
        begun = time.monotonic()
        side = self.side.with_use(functools.partial(self.use, call))
        name = str((call.arguments or {}).get(NAMED.get(call.name), ""))
        side.project_alone, side.several = self.may_be_a_project(call, name), lambda name: len(self.known.meant(name)) > 1
        side.whole = call.whole
        result = self.still_ambiguous(call) or self.fits_several(call, name) or await side.do(call.name, call.arguments)
        if one := self.of_the_list(call, result): result = await side.do(call.name, {**call.arguments, "agent": one})
        if unknown(result): result = await self.by_sound(call, side, name) or self.near(call, name, result)
        self.note("tool", tool=call.name, seconds=time.monotonic() - begun, outcome=str(result.get("error", "ok")))
        self.ask_for_more(call, result)
        call.outcome = result
        if "error" not in result:
            call.request.did = True
            self.keep_choice(call)
        self.drop_meanwhile(call.request)
        self.questions.learn([result, *(result.get("rows") or []), *(result.get("requests") or [])])
        told = in_words(result)
        self.words("result", tool=call.name, line=call.line, result=told)
        return told

    def fits_several(self, call, name):
        """The user said something that sounds like several agents, so Dory mustn't pick one either."""
        alike = call.request.alike
        if call.name not in OF_AN_AGENT or letters(name) not in {letters(row["name"]) for row in alike}: return None
        return {"error": "ambiguous", "choices": alike} if question(alike) else {"error": "no_exact_match", "choices": []}

    async def by_sound(self, call, side, name):
        """What there is to read about the only agent whose name sounds like the one that Build doesn't know. Anything but reading is asked about first."""
        meant = self.known.meant(name) if call.name == "read" else []
        if len(meant) != 1: return None
        arguments = {**call.arguments, "name": meant[0]["id"]}
        result = await side.do("read", arguments)
        self.note("found_by_sound", outcome=str(result.get("error", "ok")))
        if "error" in result: return None
        call.arguments = arguments
        return {**result, "note": D.HEARD_WRONG.format(name=meant[0]["name"])}

    def near(self, call, name, result):
        """What an unknown name may have been meant for. The app adds names that are nothing like it."""
        part = part_of(result) if call.name == status_change.TOOL else ""
        if part and part != "agent": name = named_task(call.arguments) if part == "task" else str(call.arguments.get(part, ""))
        alike = self.known.meant(name) if call.name in OF_AN_AGENT and part in ("", "agent") else []
        if len(alike) > 1 and question(alike): return {"error": "ambiguous", "choices": alike}
        if alike: return {**result, "choices": alike[:1]}
        choices = result.get("choices") or []
        return {**result, "choices": list(filter(None, [whom.offer(name, choices)])) if call.name in D.UNKNOWN else whom.like(name, choices)}

    def may_be_a_project(self, call, name):
        """Is a project's name alone enough for its agent? Only if the user called the agent that, or it is the one they were just talking about."""
        r = call.request
        if whom.says_project(name, self.naming(r, name), self.side): return True
        last = next((one for one in reversed(self.memory.calls) if one.request is not r and one.name in ("read", "send_message")), None)
        about = last and str((last.arguments or {}).get(NAMED[last.name], ""))
        return bool(about) and not whom.named(r.text, self.side) and self.just_before(last) and whom.same(about, name, self.side)

    @staticmethod
    async def perform_with(call, spare):
        """The same lookup is under way or done."""
        words = await spare.task
        call.outcome = spare.outcome
        return words

    async def use(self, call, tool, arguments):
        """One of Build's own tools."""
        text = plain(arguments)
        answer = await self.ask_build(call, tool, text)
        self.words("build", tool=tool, arguments=text, answer=plain(answer))
        return answer

    async def ask_build(self, call, tool, text):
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
        if r.by_app or r.back or self.only_read_about(call): return {"error": "not_asked", "hint": "Nothing was done. Only do this when the user asks for it."}
        if self.may_be_others(r): return {"error": "not_asked", "hint": "Nothing was done, because that may have been somebody else."}
        if self.repeats(call):
            r.changed.add((tool, text))
            return {"error": "already_done", "hint": "This was already done before, and the user didn't ask for it a second time. Tell them that it was."}
        if (tool, text) in r.changed: return {"error": "already_done", "hint": "This was already done for this request. Do not do it again."}
        await self.finished(call)
        if await self.replace(r, call): await self.finished(call)
        if error := await self.names_hold(call, functools.partial(self.may_send, call)) or self.dropped(call) and TAKEN_OFF: return error
        for why, hint in (("not_heard", r.not_all_heard and D.NOT_HEARD), ("cut_off", self.cut_off(r) and CUT_OFF)):
            if not hint: continue
            self.note("not_changed", tool=tool, why=why)
            return {"error": why, "hint": hint}
        call.sent_at, call.sent_as = time.monotonic(), tool
        r.changed.add((tool, text))
        self.close_request(r)
        answer = await self.line.call(tool, text, CHANGE, change=True, owner=call)
        if is_unsure(answer): self.note("change_dropped", tool=tool)
        return how_it_ended(tool, answer)

    @staticmethod
    def may_be_others(r):
        """Only words that are taken to be the user's own answer a question or agree to something."""
        return r.far and (r.answers or not D.wants_change(r.text))

    async def finished(self, call):
        while not self.may_send(call): await asyncio.sleep(TICK)

    def may_send(self, call): return call.request.not_all_heard or self.settled(call.request) or self.dropped(call)

    def dropped(self, call):
        """One call may change several tasks. The rest of them are left alone if the user has taken it back or gone on to something else."""
        return call.withdrawn or bool(call.sent_at) and call.request is not self.current

    def repeats(self, call):
        """Exactly what was done last, though the user asked neither for a change nor for it to be done again."""
        r = call.request
        last = self.last_change(r)
        same = last and parse(last.line) == parse(call.line)
        return same and not r.answers and not D.wants_change(r.text) and not D.AGAIN.search(r.text)

    def only_read_about(self, call):
        """The user asked for no change, and Dory wants one after it has read something: that may be what it was told to do there."""
        r = call.request
        if r.answers or D.wants_change(r.text) or self.answers_question(call): return False
        return bool(r.screen and r.screen.questions) or any(one.told and one.request is r for one in self.memory.calls)

    def settled(self, r):
        """The user has finished, nothing they said is left to look at, and nothing is being said."""
        text = self.hearing.text
        return r is self.current and not r.stale and text == (r.raw if r.open else "") and self.hearing.finished() and not self.voice.busy
