"""python -m unittest test_talk"""

from itertools import product
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, call, patch

from cases import PROJECT_AGENT
import talk
from talk import ModelWanted, Talk, Typed
from test_world import two_devices


class Line:
    async def type(self, text):
        self.typed = text


class TypedTest(unittest.IsolatedAsyncioTestCase):
    async def test_types_what_a_person_would_have_written(self):
        asking = Typed(Line())
        await asking.ask(None, "Send ... this agent hello.")
        self.assertEqual(asking.line.typed, "Send this agent hello.")

    def test_leaves_out_what_only_speech_can_try(self):
        asking = Typed(Line())
        self.assertTrue(asking.can({"turns": [{"say": "Hello.", "nothing": True}]}))
        self.assertFalse(asking.can({"turns": [{"say": "What's waiting?"}, {"say": "Say yes.", "answer": {}}]}))
        self.assertFalse(asking.can({"turns": [{"say": "List them.", "interrupt": "Stop."}]}))


class Asking:
    clear_from = 0

    def moved(self):
        """Nothing here waits for a page that opened."""

    async def ask(self, _app, _text):
        return talk.now()


class LateApp:
    """Still shows the last page and chat the first time it is looked at after another page opened."""

    def __init__(self, first):
        self.shown = self.late = first
        self.offers = False

    async def do(self, command, **address):
        if command == "open":
            self.late, self.shown = self.shown, showing(address["hash"].split("/")[2])
        if command != "state":
            return None
        now, self.late = self.late, self.shown
        return {**now, "live": True, "speakers": None, "asking": None, "offered": self.offers}


def showing(device):
    return {"hash": f"#/device/{device}/project/proj-1", "chat": f"{device}:agent-{device}:1"}


class Exchange:
    reply, calls, busy, last_at = "Which one?", [], False, 0

    def reacted_after(self, _moment):
        return True

    def sound_after(self, _moment):
        return None


class QuestionTest(unittest.IsolatedAsyncioTestCase):
    async def answered(self, **question):
        app = SimpleNamespace(do=AsyncMock())
        said = await Talk(app, None, None, None, None, None).decide(question)
        return said["confirmed"], app.do.await_args

    async def test_a_confirmation_is_pressed_whatever_its_button_says(self):
        for label in ("Send message", "Create task", "Send answer"):
            with self.subTest(label):
                self.assertEqual(await self.answered(confirms=True, choices=[label]), (True, call("press", choice=0)))

    async def test_a_list_of_places_is_closed_even_with_one_place_in_it(self):
        self.assertEqual(await self.answered(confirms=False, choices=["Relay fixer"]), (False, call("dismiss")))


class OpenedTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.addCleanup(setattr, talk, "SETTLED_SECONDS", talk.SETTLED_SECONDS)
        talk.SETTLED_SECONDS = 0
        self.world = two_devices()
        self.world.read = self.nothing_happened
        self.app = LateApp(showing("goblin"))
        line = SimpleNamespace(events=[], given=[], since=lambda _mark: Exchange())
        self.talk = Talk(self.app, line, self.world, Asking(), lambda: False, lambda _turn: None)

    async def nothing_happened(self):
        return {"tasks": {}, "messages": {}, "settled": {}}

    async def effects(self, **turn):
        await self.talk.run({"turns": [{"say": "Send this agent hello.", **turn}]})
        return self.talk.turns[-1]["effects"]

    async def test_a_page_the_suite_turned_to_is_not_put_down_to_voice(self):
        a_chat = {"project": "Harbor Site", "agent": PROJECT_AGENT}
        a_page_that_brings_its_chat = {"project": "Harbor Site"}
        for when, target in product(("show", "show_after_speech"), (a_chat, a_page_that_brings_its_chat)):
            with self.subTest(when, target=target):
                self.app.shown = self.app.late = showing("goblin")
                self.assertEqual(await self.effects(**{when: target}), [])

    async def test_each_turn_tells_whether_an_answer_was_offered(self):
        for self.app.offers in (True, False):
            await self.talk.run({"turns": [{"say": "Hello."}]})
        self.assertEqual([turn["offered"] for turn in self.talk.turns], [True, False])

    async def test_a_page_that_opened_by_itself_is(self):
        self.talk.asking.ask = self.voice_opens_a_page
        self.assertEqual(await self.effects(), [{"kind": "open", "project": "Harbor Site", "agent": PROJECT_AGENT}])

    async def test_a_voice_that_never_spoke_did_not_stop_when_told(self):
        self.addCleanup(setattr, talk, "LONGEST_SECONDS", talk.LONGEST_SECONDS)
        talk.LONGEST_SECONDS = 0.1
        await self.talk.run({"turns": []})
        self.assertIsNone((await self.talk.turn({"say": "List them.", "interrupt": "Stop."}))["talked_on"])

    async def test_waits_after_a_page_opened_because_no_speech_says_when_the_request_began(self):
        self.addCleanup(setattr, talk, "MOVED_SECONDS", talk.MOVED_SECONDS)
        talk.MOVED_SECONDS = 0.5
        for turn, waits in [({"show": {"project": "Harbor Site"}}, True), ({}, False)]:
            with self.subTest(waits=waits):
                self.talk.asking, began = Typed(Line()), time.monotonic()
                with patch.object(self.talk, "settle", self.nothing_happened_since):
                    await self.effects(**turn)
                self.assertEqual(time.monotonic() - began >= 0.5, waits)

    async def nothing_happened_since(self, _ended):
        """Voice says nothing more."""

    async def voice_opens_a_page(self, _app, _text):
        await self.app.do("open", hash=showing("beast")["hash"])
        return talk.now()


SENT = {"kind": "send", "project": "Harbor Site", "agent": PROJECT_AGENT, "text": "Hello."}


class BrokenOffTest(unittest.IsolatedAsyncioTestCase):
    """Whatever stops a case, what voice did before it was stopped is read from the account."""

    def setUp(self):
        self.addCleanup(setattr, talk, "SETTLED_SECONDS", talk.SETTLED_SECONDS)
        talk.SETTLED_SECONDS = 0
        self.changes = 0
        world = two_devices()
        world.read, world.effects = self.read, self.effects
        line = SimpleNamespace(events=[], given=["a fact"], since=lambda _mark: Exchange())
        self.wanted = False
        self.talk = Talk(LateApp(showing("goblin")), line, world, Asking(), lambda: self.wanted, lambda _turn: None)

    async def read(self):
        return self.changes

    async def effects(self, before, after):
        return [SENT] * (after - before)

    async def acts(self, _app, _text):
        self.changes += 1
        return talk.now()

    async def acts_as_somebody_starts_voice(self, app, text):
        self.wanted = True
        return await self.acts(app, text)

    async def test_an_action_somebody_else_interrupted_is_still_seen(self):
        self.talk.asking.ask = self.acts_as_somebody_starts_voice
        with self.assertRaises(ModelWanted):
            await self.talk.run({"turns": [{"say": "Hello."}]})
        await self.talk.finish()
        [turn] = self.talk.turns
        self.assertEqual((turn["effects"], turn["reply"], turn["received"], turn["broken_off"]), ([SENT], "Which one?", ["a fact"], True))
        self.assertTrue(self.talk.changed)

    async def test_nothing_is_typed_once_somebody_else_has_the_model(self):
        """They may start while a typed request waits because a page has just opened."""
        self.addCleanup(setattr, talk, "MOVED_SECONDS", talk.MOVED_SECONDS)
        for talk.MOVED_SECONDS, looks in [(30, 3), (0, 0)]:
            with self.subTest(looks=looks):
                self.talk.asking, taken = Typed(Line()), iter([False] * looks)
                self.talk.wanted_elsewhere = lambda left=taken: next(left, True)
                with self.assertRaises(ModelWanted):
                    await self.talk.run({"turns": [{"say": "Hello.", "show": {"project": "Harbor Site"}}]})
                self.assertFalse(hasattr(self.talk.asking.line, "typed"))

    async def test_turns_before_the_one_that_broke_off_are_kept(self):
        await self.talk.run({"turns": [{"say": "Hello."}]})
        self.wanted = True
        with self.assertRaises(ModelWanted):
            await self.talk.run({"turns": [{"say": "Hello again."}]})
        await self.talk.finish()
        self.assertEqual(["broken_off" in turn for turn in self.talk.turns], [False, True])
        self.assertFalse(self.talk.changed)

    async def test_what_voice_did_after_it_was_last_looked_at_belongs_to_the_last_turn(self):
        await self.talk.run({"turns": [{"say": "Hello."}]})
        self.changes += 1
        await self.talk.finish()
        self.assertEqual([turn["effects"] for turn in self.talk.turns], [[SENT]])

    async def test_nothing_is_read_when_voice_never_started(self):
        await self.talk.finish()
        self.assertEqual(self.talk.turns, [])


if __name__ == "__main__":
    unittest.main()
