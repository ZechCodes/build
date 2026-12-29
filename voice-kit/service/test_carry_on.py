"""A cough stops the reply in the app. Voice goes on with it, unless the user said something."""
import asyncio, unittest
from unittest import mock

import carry_on as C
from stand_ins import LOUD, SOFT, Conversation

LIST = "You have five projects: Pear, Plum, Quince, Cherry and Fig."
MUTE = {"type": "edgeinstant.input.gate", "open": False}


class Rest(unittest.TestCase):
    def test_begins_with_the_part_in_which_it_was_cut_off(self):
        for heard, rest in (("You have five projects: Pear, Plum, Quince,", "Quince, Cherry and Fig."), ("You have five projects: Pear, Plum, Quince, Cherry", "Cherry and Fig."),
                            ("You have five", LIST), ("", LIST), (LIST, "")):
            with self.subTest(heard): self.assertEqual(C.rest(LIST, heard), rest)

    def test_a_number_or_a_time_is_no_place_to_begin(self):
        self.assertEqual(C.rest("It began at 10:30 with 1,200 rows in it.", "It began at 10:30 with 1,200 rows"), "It began at 10:30 with 1,200 rows in it.")


class CarryOn(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        patch = mock.patch.object(C, "WAIT", .15)
        patch.start()
        self.addCleanup(patch.stop)
        self.helpers.lasts = 1.0

    async def begin_list(self, seconds=.5):
        self.replies["projects"] = LIST
        await self.hear("What projects do I have?", True)
        await self.until(self.playing)
        await asyncio.sleep(seconds)

    async def app_stops(self, *noise):
        for sound in noise: await self.mode.from_app(sound)
        await self.mode.from_app({"type": "conversation.item.truncate", "item_id": f"dory-says-{self.last}", "content_index": 0, "audio_end_ms": 300})

    async def test_after_a_cough_it_says_the_rest(self):
        await self.begin_list()
        await self.app_stops(LOUD, LOUD)
        await self.until(lambda: self.count("carried_on"))
        await self.until(lambda: not self.mode.voice.busy)
        _, names, *_, rest = self.helpers.spoken
        self.assertTrue(names.endswith(rest), rest)
        self.assertEqual([m["content"] for m in self.mode.memory.messages if m["role"] == "assistant"], [LIST])
        self.replies["Thanks a lot"] = "You're welcome."
        await self.hear("Thanks a lot, that helps.", True)
        await self.until(lambda: self.helpers.spoken[-1] == "You're welcome.")
        self.assertNotIn("interrupted", self.helpers.read[-1][-1]["content"])

    async def test_sentences_that_had_not_begun_are_said_as_well(self):
        self.replies["yourself"] = "I look things up, and I pass messages on. Ask me anything."
        await self.hear("Tell me about yourself.", True)
        await self.until(self.playing)
        await asyncio.sleep(.3)
        await self.app_stops(LOUD, LOUD)
        await self.until(lambda: self.count("carried_on") and not self.mode.voice.busy)
        self.assertEqual(self.helpers.spoken[-1], "Ask me anything.")
        self.assertEqual(self.mode.memory.messages[-1]["content"], "I look things up, and I pass messages on. Ask me anything.")

    async def test_a_hum_counts_as_a_cough(self):
        await self.begin_list()
        await self.app_stops(LOUD, LOUD)
        await self.hear("Mm-hm.", True)
        await self.until(lambda: self.count("carried_on"))

    async def test_words_stop_it(self):
        await self.begin_list()
        self.replies["Which one"] = "Pear."
        await self.app_stops(LOUD, LOUD)
        await self.hear("Which one is the oldest?", True)
        await self.until(lambda: self.helpers.spoken[-1] == "Pear.")
        await asyncio.sleep(.4)
        self.assertEqual((self.count("carried_on"), self.helpers.spoken[-2:]), (0, ["Pear, Plum, Quince, Cherry and Fig.", "Pear."]))
        self.assertIn("The user interrupted you after", self.helpers.read[-1][-1]["content"])

    async def test_words_that_come_just_as_it_goes_on_stop_it_as_well(self):
        await self.begin_list()
        self.replies["Which one"] = "Pear."
        await self.app_stops(LOUD, LOUD)
        await self.until(lambda: self.count("carried_on"))
        await self.hear("Which one is the oldest?", True)
        await self.until(lambda: self.helpers.spoken[-1] == "Pear.")
        self.assertIn("The user", self.helpers.read[-1][-1]["content"])

    async def test_it_stays_silent_after_a_stop_on_screen_or_a_mute(self):
        for noise in ((SOFT,) * 20, (LOUD, MUTE)):
            await self.begin_list()
            self.mode.hearing.noise_at = 0.0
            await self.app_stops(*noise)
            await asyncio.sleep(.5)
            self.assertEqual(self.count("carried_on"), 0)
            await self.mode.from_app(SOFT)

    async def test_it_waits_until_the_noise_is_over(self):
        await self.begin_list()
        await self.app_stops(LOUD, LOUD)
        for _ in range(10):
            await self.mode.from_app(LOUD)
            await asyncio.sleep(.04)
        self.assertEqual(self.count("carried_on"), 0)
        await self.until(lambda: self.count("carried_on"))

    async def test_in_steady_noise_it_gives_up(self):
        self.helpers.lasts = 2.0
        await self.begin_list(.1)
        for times in range(1, C.TIMES + 1):
            await self.app_stops(LOUD, LOUD)
            await self.until(lambda: self.count("carried_on") == times and self.playing())
        await self.app_stops(LOUD, LOUD)
        await asyncio.sleep(.5)
        self.assertEqual(self.count("carried_on"), C.TIMES)

    async def test_it_answers_after_all_if_none_of_it_was_heard_yet(self):
        with mock.patch.object(self.mode, "close_request"): await self.begin_list(0)
        self.assertTrue(self.mode.current.open)
        await self.app_stops(LOUD, LOUD)
        await self.until(lambda: self.count("carried_on") and not self.mode.voice.busy)

    async def test_a_lookup_that_a_cough_ended_is_begun_again(self):
        self.replies |= {"Who is working": 'Let me look.\nsearch("agent", status="working")', "Result of search": "Paper Mill is."}
        found, self.answers["list_agents"] = self.answers["list_agents"], None   # It takes longer than the cough.
        await self.hear("Who is working?", True)
        await self.until(self.playing)
        await self.until(lambda: self.pending)
        self.answers["list_agents"] = found
        await self.app_stops(LOUD, LOUD)
        await self.until(lambda: self.helpers.spoken[-1] == "Paper Mill is.")
        self.assertEqual(self.count("carried_on"), 1)
        self.assertEqual(sum("Who is working?" in m["content"] for m in self.mode.memory.messages), 1)


if __name__ == "__main__": unittest.main()
