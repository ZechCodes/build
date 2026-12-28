"""Stand-ins for the bridge, Parakeet, Dory and the speech model, for the tests of the Dory mode."""
import asyncio, base64, contextlib, json, selectors, time, unittest
from unittest import mock

import chime
import dory_mode as M
import echo as E
import hearing as H
import line as L
import voice as V
from dory_helpers import ASIDE, MAIN
from near import SOUND, loudness
from prompts import STANDARD

MAP = {"devices": [{"name": "Workshop", "environments": [{"name": "Orchard", "projects": ["Pear", "Plum"]}]},
                   {"name": "Attic", "environments": [{"name": "Loft", "projects": ["Quince"]}]}]}
TOOLS = ["list_devices", "list_environments", "list_projects", "list_workspaces", "list_agents", "find_tasks", "list_requests", "status", "read_task",
         "read_review", "recent_messages", "navigate", "open_request", "send_instruction", "create_task", "answer_request", "submit_verdict", "get_context", "change_task_status"]
LOUD = {"type": "input_audio_buffer.append", "audio": base64.b64encode(b"\x00\x20" * 960).decode()}
SOFT = {"type": "input_audio_buffer.append", "audio": base64.b64encode(b"\x40\x00" * 960).decode()}  # .04 s of a quiet room.
MUTED = {"type": "input_audio_buffer.append", "audio": base64.b64encode(bytes(19_200)).decode()}
QUICK = {H: {"STILL": .03, "STILL_WORDS": .3, "PAUSE": .05, "SURE": .12, "QUIET": .3, "QUIET_WORDS": .4, "SETTLED": .08, "GOES_ON": 5.0},
         M: {"TICK": .01, "NUDGE": .4, "NUDGE_SENT": .05, "NUDGE_AGAIN": 5.0, "LOOKUP": 1.0}, L: {"AHEAD": .05}, E: {"LATEST": .5, "PLAYS": .1, "AT_ONCE": .1, "A_WORD": .05}, V: {"PACE": 48, "QUICK": 80, "LEAD": 0}}
NOTHING_OPEN = {"status": "looked_up", "project": None, "workspace": None, "task": None, "agent": None, "in_front": "both", "chat_panel": None, "workspace_area": None, "questions_on_screen": []}
AGENT = {"id": "agent-1", "name": "Paper Mill", "project": "Pear", "device": "Workshop", "status": "working"}


class Clock(selectors.DefaultSelector):
    """Nobody has to wait: when there is nothing to do, the clock is put forward."""
    now = 1000.0

    def select(self, timeout=None):
        ready = super().select(0)
        if not ready: self.now += max(1e-6, timeout or 0)   # A real clock never stands still either.
        return ready


@contextlib.contextmanager
def in_a_moment():
    """A conversation of a minute takes a moment, though every time limit is as long as it really is."""
    clock = Clock()
    with mock.patch("time.monotonic", lambda: clock.now), mock.patch("asyncio.events.new_event_loop", lambda: asyncio.SelectorEventLoop(clock)): yield


class Sound:
    """A sentence that lasts `seconds`."""
    needed = 0
    first = 0   # Seconds until there is any.

    def __init__(self, seconds): self.samples, self.left, self.stopped = 0, seconds, False
    def stop(self): self.stopped = True
    async def __aiter__(self):
        if self.first: await asyncio.sleep(self.first)
        while self.left > 0 and not self.stopped:
            self.left -= .04
            self.samples += 960
            yield b"\x01\x10" * 960


class Helpers:
    """Dory answers with what the test has written down for the last thing it reads."""
    behind, heard, starts = 0, 0, 0
    span, still = 0, 3.0   # Seconds, as in `ears.py`: since it last began to listen, and of silence.
    waited = property(lambda self: self.behind)

    def __init__(self, profile=STANDARD):
        self.replies, self.read, self.forms, self.asides, self.spoken, self.up = {}, [], [], [], [], True
        self.chosen, self.kept = profile, []
        self.lasts, self.thinks, self.aside_thinks, self.says_aside = .1, .01, .01, "I'm looking that up."
        self.lengths = {}   # The sentences that last longer than that.

    async def profile(self): return self.chosen
    async def remember(self, devices): self.kept.append(devices)
    def listen(self, listener): self.listener = listener
    def start_again(self): self.behind, self.heard, self.starts, self.span, self.still = 0, 0, self.starts + 1, 0, 3.0
    def leave(self): self.listener = None

    def hear(self, sound):
        seconds, loud = len(sound) / 48_000, loudness(sound) >= SOUND
        if loud and self.still >= 3: self.span = .5
        self.still = 0 if loud else self.still + seconds
        self.span += seconds

    def alive(self): return self.up

    def speak(self, text):
        self.spoken.append(text)
        return Sound(self.lengths.get(text, self.lasts))

    def favour(self, names): self.favoured = names

    async def write(self, messages, place=MAIN, longest=300, **more):
        if place == MAIN and longest > 1: self.forms.append(more.get("grammar"))
        if longest == 1: return
        last = messages[-1]["content"]
        if place == ASIDE:
            self.asides.append((messages, more))
            await asyncio.sleep(self.aside_thinks)
            yield "text", self.says_aside
            yield "done", {}
            return
        self.read.append(messages)
        await asyncio.sleep(self.thinks)
        reply = next((reply for start, reply in self.replies.items() if start in last), None)
        assert reply is not None, last  # A test that means other words proves nothing.
        for part in reply.pop(0) if isinstance(reply, list) else reply: yield "text", part
        yield "done", {"prompt_n": 5, "predicted_n": 5}


class Notes:
    def __init__(self, notes, kept): self.notes, self.kept = notes, kept
    def __call__(self, event, **facts): self.notes.append((event, facts))
    def words(self, event, **facts): self.kept.append((event, facts))


class Conversation(unittest.IsolatedAsyncioTestCase):
    """The user talks to the Dory mode. A test that fails to notice a broken rule of the bridge fails at its end."""

    async def asyncSetUp(self):
        self.before = [(module, name, getattr(module, name)) for module, values in QUICK.items() for name in values]
        for module, values in QUICK.items():
            for name, value in values.items(): setattr(module, name, value)
        self.app, self.notes, self.kept, self.answers = [], [], [], {"list_agents": {"rows": [AGENT], "total": 1}, "get_context": NOTHING_OPEN}
        self.open_turn, self.last, self.pending, self.takes, self.stops, self.withdrawn = None, 0, {}, .01, 0, []
        self.helpers = Helpers(self.profile)
        self.replies = self.helpers.replies
        self.mode = M.DoryMode(self.to_app, None, Notes(self.notes, self.kept), self.helpers)
        self.running = asyncio.create_task(self.mode.run())
        await self.until(lambda: self.app)
        understood = {"build": self.app[0]["session"].get("build")} if self.owns else {}
        await self.mode.from_app({"type": "session.update", "session": {"type": "realtime", "tools": [{"name": n} for n in TOOLS], "tool_choice": "auto", **understood}})
        await self.mode.from_app({"type": "session.update", "session": {"type": "realtime", "instructions": "theirs\n" + json.dumps(MAP, separators=(",", ":"))}})

    async def asyncTearDown(self):
        for module, name, value in self.before: setattr(module, name, value)
        ended = self.running.done() and not self.expect_end and self.running.exception()
        self.running.cancel()
        await asyncio.gather(self.running, return_exceptions=True)
        await self.mode.close()
        if ended: raise ended
        if not self.expect_end: self.assertIsNone(self.mode.failed)

    expect_end = False
    owns = False           # Does the bridge leave a program's calls to the program? An older one drops them when a reply is stopped.
    TAKEN_OFF = {"error": "interrupted"}
    withdrawal = TAKEN_OFF  # How the page says that a withdrawn call ended; None if it never says so.
    profile = STANDARD

    # The bridge: holds the order it insists on, and answers calls.
    async def to_app(self, m):
        self.app.append(m)
        kind = m["type"]
        if kind == "response.output_item.added" and m["item"]["type"] == "message":
            self.check(self.open_turn is None and m["turn"] > self.last, "a turn within a turn")
            self.open_turn = self.last = m["turn"]
        elif kind == "response.output_audio.delta": self.check(m["turn"] == self.open_turn, "sound outside its turn")
        elif kind == "response.function_call_arguments.done":
            self.check(m["turn"] == self.open_turn, "a call outside its turn")
            answer = self.answers.get(m["name"], {"rows": [], "total": 0})
            if callable(answer): answer = answer(json.loads(m["arguments"]))
            self.pending[m["call_id"]] = m["turn"]
            if answer is not None: asyncio.get_running_loop().call_later(self.takes, lambda: asyncio.ensure_future(self.answer(m["call_id"], answer)))
        elif kind == "edgeinstant.playback.stop_requested":
            self.stops += 1
            self.reply_stopped(m["turn"])
            item = f"dory-says-{m['turn']}"
            asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(self.mode.from_app(
                {"type": "conversation.item.truncate", "item_id": item, "content_index": 0, "audio_end_ms": m["played_samples"] // 24})))
        elif kind == "response.done":
            self.check(m["turn"] == self.open_turn, "an end without a beginning")
            self.open_turn = None
            if m["response"]["status"] == "cancelled": self.reply_stopped(m["turn"])
        elif kind == "edgeinstant.function_calls.cancelled": self.withdraw(m["call_ids"])

    def check(self, fine, what):
        if not fine: self.mode.failed = AssertionError(what)

    def reply_stopped(self, turn):
        if not self.owns: self.drop_calls(turn)

    def withdraw(self, calls):
        """The page takes them off the screen and says once how each of them ended."""
        self.withdrawn += [call for call in calls if call in self.pending]
        if not self.withdrawal: return
        for call in calls: asyncio.get_running_loop().call_soon(lambda call=call: asyncio.ensure_future(self.answer(call, self.withdrawal)))

    def drop_calls(self, through): self.pending = {call: turn for call, turn in self.pending.items() if turn > through}

    async def answer(self, call_id, answer):
        if self.pending.pop(call_id, None) is None: return
        await self.mode.from_app({"type": "conversation.item.create", "item": {"type": "function_call_output", "call_id": call_id, "output": json.dumps(answer)}})

    # The user
    async def hear(self, words, ended=False):
        await self.mode.from_app(LOUD)
        self.helpers.listener(words, ended)

    async def ask(self, words, most=20.0):
        """The user says something, and all that comes of it is waited for."""
        await self.hear(words, True)
        await self.until(lambda: self.count("answered") > self.asked, most)
        self.asked += 1

    asked = 0

    async def until(self, true, most=20.0):
        end = time.monotonic() + most
        while not true():
            self.assertLess(time.monotonic(), end, (self.notes, self.helpers.spoken))
            if self.running.done(): self.running.result()
            await asyncio.sleep(.005)

    def playing(self): return self.open_turn is not None and self.mode.line.turn is not None
    def count(self, event): return sum(name == event for name, _ in self.notes)
    def sounds(self):
        """What was played in each turn."""
        heard = {}
        for m in self.app:
            if m["type"] == "response.output_audio.delta": heard[m["turn"]] = heard.get(m["turn"], b"") + base64.b64decode(m["delta"])
        return list(heard.values())

    def chimes(self):
        """How often the falling notes were heard, whole and in a turn of their own."""
        self.assertEqual(self.sounds().count(chime.FALLING), self.count("chimed"))
        return self.count("chimed")

    def facts(self, event): return [facts for name, facts in self.notes if name == event]
    def fetched(self): return [(m["name"], json.loads(m["arguments"])) for m in self.app if m["type"] == "response.function_call_arguments.done"]
    def called(self):
        """What was called for a request, without what is fetched for each one."""
        return [call for call in self.fetched() if call[0] != "get_context" and not self.is_for_names(*call)]

    @staticmethod
    def is_for_names(tool, given):
        """What anybody is called: everybody who works, every project, and who has finished and may be meant."""
        return tool in ("list_agents", "list_projects") and (given == {"offset": 0} or given.get("status") == "ended" and {"query", "offset"} <= given.keys())

    def changes(self): return [name for name, _ in self.called() if name in ("send_instruction", "create_task", "answer_request", "submit_verdict", "change_task_status")]
    def last_read(self): return self.helpers.read[-1][-1]["content"]
    def remembered(self): return "\n".join(m["content"] for m in self.mode.memory.messages)
