"""What the bridge makes of the start of speech that voice reports, after an update and after lost sound: `python -m unittest test_recovery`."""
import unittest

from stand_ins import LOUD, SOFT, Conversation

BLOCK = 40           # Milliseconds in LOUD and in SOFT.
CLEARLY_AFTER = 1000 # Milliseconds after a loss from which the bridge takes speech to have begun without it.


class Bridge:
    """Two rules of Build's bridge. A call is `unprompted` where the user hasn't spoken since the last update, and `incomplete` where a part of
    what they said may have been lost. The page refuses changes in both cases."""

    def __init__(self):
        self.calls, self.updated, self.unprompted = [], False, False
        self.lost_at, self.half_heard, self.told, self.began = None, False, False, None

    def lose(self, at):
        self.lost_at, self.half_heard, self.told = at, self.began is not None, False

    def clean(self, start): return start is not None and start >= self.lost_at + CLEARLY_AFTER

    def to_app(self, m):
        match m["type"]:
            case "input_audio_buffer.speech_started": self.speech(m["audio_start_ms"])
            case "response.output_item.added" if m["item"]["type"] == "message": self.turn()
            case "response.function_call_arguments.done": self.call(m["name"])

    def speech(self, at):
        self.updated = False
        self.began = at if self.began is None else min(self.began, at)
        if self.lost_at is not None: self.half_heard |= not self.clean(at)

    def turn(self):
        began, self.began = self.began, None
        self.unprompted = self.updated
        if self.lost_at is not None and self.clean(began) and (self.told or not self.half_heard): self.lost_at = None

    def call(self, name):
        incomplete = self.lost_at is not None
        self.told |= incomplete
        self.calls.append((name, {why for why, so in (("unprompted", self.unprompted), ("incomplete", incomplete)) if so}))


class Recovery(Conversation):
    async def asyncSetUp(self):
        self.bridge, self.position = Bridge(), 0
        await super().asyncSetUp()
        self.replies |= {"Delete": "I've asked.", "An update": 'read("Paper Mill", "messages")', "Tell Paper Mill": 'send("Paper Mill", "Run the tests.")',
                         "Result of": "Fine."}

    async def to_app(self, m):
        self.bridge.to_app(m)
        await super().to_app(m)

    async def sound(self, milliseconds, block=LOUD):
        for _ in range(milliseconds // BLOCK): await self.mode.from_app(block)
        self.position += milliseconds // BLOCK * BLOCK

    async def quiet(self, milliseconds): await self.sound(milliseconds, SOFT)

    async def words(self, words):
        """The words arrive, and all that comes of them is waited for."""
        self.helpers.listener(words, True)
        await self.until(lambda: self.count("answered") > self.asked)
        self.asked += 1

    def lose(self): self.bridge.lose(self.position)
    def sent(self): return [why for name, why in self.bridge.calls if name == "send_instruction"]
    def starts(self): return [m["audio_start_ms"] for m in self.app if m["type"] == "input_audio_buffer.speech_started"]


class AfterAnUpdate(Recovery):
    async def update(self):
        self.bridge.updated = True
        await self.mode.from_app({"type": "conversation.item.create", "item": {"type": "message", "content": [{"type": "input_text", "text": "Paper Mill has finished."}]}})
        await self.mode.from_app({"type": "response.create"})
        await self.until(lambda: self.count("answered") > self.asked)
        self.asked += 1

    async def test_its_own_calls_stay_unprompted_and_the_users_next_request_does_not(self):
        await self.update()
        own = [why for name, why in self.bridge.calls if name == "recent_messages"]
        self.assertEqual((own, self.starts()), ([{"unprompted"}], []))
        await self.quiet(2000)
        await self.sound(1200)
        await self.words("Tell Paper Mill to run the tests.")
        self.assertEqual((self.sent(), len(self.starts())), ([set()], 1))


class AfterALoss(Recovery):
    """"Don't tell Paper Mill to run the tests" loses its first word."""

    async def request(self, before=1600):
        await self.sound(before)
        await self.words("Tell Paper Mill to run the tests.")

    async def test_the_words_that_come_late_do_not_hide_it(self):
        await self.quiet(3000)
        self.lose()
        lost_at = self.position
        await self.request()
        self.assertLess(self.starts()[0], lost_at + CLEARLY_AFTER)
        self.assertEqual(self.sent(), [{"incomplete"}])

    async def test_nor_does_a_short_stop_after_the_lost_word(self):
        await self.quiet(3000)
        self.lose()
        await self.sound(120)
        await self.quiet(600)
        await self.request()
        self.assertEqual(self.sent(), [{"incomplete"}])

    async def test_nor_does_a_slow_computer(self):
        await self.quiet(3000)
        self.lose()
        await self.sound(1600)
        await self.quiet(2400)
        self.helpers.behind = 2.9
        await self.words("Tell Paper Mill to run the tests.")
        self.assertEqual(self.sent(), [{"incomplete"}])

    async def test_nor_does_a_microphone_that_is_very_quiet(self):
        await self.quiet(3000)
        self.lose()
        await self.quiet(1600)
        await self.words("Tell Paper Mill to run the tests.")
        self.assertEqual(self.sent(), [{"incomplete"}])

    async def test_the_same_request_said_again_is_whole(self):
        await self.quiet(3000)
        self.lose()
        await self.request()
        await self.quiet(1400)
        await self.request()
        self.assertEqual(self.sent(), [{"incomplete"}, set()])

    async def test_where_it_is_never_quiet_a_later_request_is_whole_as_well(self):
        await self.sound(8000)
        self.lose()
        await self.request()
        await self.sound(4000)
        await self.request()
        self.assertEqual(self.sent(), [{"incomplete"}, set()])

    async def test_a_loss_in_a_silence_costs_nothing(self):
        self.lose()
        await self.quiet(1200)
        await self.request()
        self.assertEqual(self.sent(), [set()])


if __name__ == "__main__": unittest.main()
