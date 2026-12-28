"""A television further off than the user: it is neither answered nor obeyed, and the user is still heard."""
import asyncio, base64, unittest
from unittest import mock

import hearing as H
from stand_ins import AGENT, Conversation
from test_near import silence, tone

TV, USER = tone(.012, .04)[0], tone(.08, .04)[0]
QUIETLY = tone(.02, .04)[0]


class Words(unittest.TestCase):
    """Which words are the user's."""

    def setUp(self):
        self.now = 100.0
        clock = mock.patch.object(H.time, "monotonic", lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.hearing = H.Hearing(mock.Mock(behind=0, span=0))
        self.hear(USER, 2)
        self.hearing.take()
        self.hearing.near.was_user(self.hearing.peak)

    def hear(self, sound, seconds):
        for _ in range(round(seconds * 25)):
            self.hearing.on_sound(sound)
            self.now += .04

    def says(self, sound, words, ended=False, seconds=1.4):
        self.hear(sound, seconds)
        self.hearing.on_words(words, ended)

    def test_words_of_a_television_are_known_once_it_has_gone_on_for_a_while(self):
        self.says(TV, "in other news")
        self.assertFalse(self.hearing.only_far)
        self.hearing.take()
        self.hear(TV, 6)
        self.says(TV, "in other news the mayor")
        self.assertTrue(self.hearing.only_far)
        self.assertEqual(self.hearing.text, "the mayor")

    def test_they_are_no_part_of_a_request(self):
        self.hear(TV, 7)
        self.says(TV, "and now the weather")
        self.says(USER, "and now the weather what projects")
        self.says(USER, "and now the weather what projects do I have?")
        self.assertEqual((self.hearing.text, self.hearing.only_far), ("what projects do I have?", False))
        said_at = self.hearing.words_at
        self.says(TV, "and now the weather what projects do I have? It will rain.", True)
        self.assertEqual((self.hearing.text, self.hearing.words_at), ("what projects do I have?", said_at))
        self.assertEqual(self.hearing.others, "and now the weather It will rain.")

    def test_what_is_said_between_two_words_of_the_user_stays(self):
        """Or "do not merge it" could become "do merge it"."""
        self.hear(TV, 7)
        self.says(USER, "tell mira to")
        self.says(TV, "tell mira to not")
        self.says(USER, "tell mira to not merge it")
        self.assertEqual(self.hearing.text, "tell mira to not merge it")

    def test_the_soft_beginning_of_what_the_user_says_stays(self):
        self.hear(TV, 7)
        self.says(TV, "it will rain")
        self.says(TV, "it will rain which", seconds=1)
        self.says(USER, "it will rain which tasks are in review?", True, seconds=.5)
        self.assertEqual(self.hearing.text, "which tasks are in review?")

    def test_so_does_a_dont_that_they_hesitate_after(self):
        for first, pause, text in (("don't", 2, "don't tell mira to stop"), ("don't", 5, "tell mira to stop"), ("it will rain don't", 2, "tell mira to stop")):
            with self.subTest(first=first, pause=pause):
                self.setUp()
                self.hear(TV, 7)
                self.says(TV, first)
                self.says(TV, first, seconds=pause)
                self.says(USER, f"{first} tell mira to stop")
                self.assertEqual(self.hearing.text, text)

    def test_they_are_the_rest_of_a_dont_that_was_given_to_dory(self):
        """The user may be talking softly."""
        self.hear(TV, 7)
        self.says(USER, "don't", True)
        self.hearing.use()
        self.hearing.keep("don't")
        self.says(TV, "tell mira to stop")
        self.assertEqual((self.hearing.text, self.hearing.only_far, self.hearing.goes_on), ("don't tell mira to stop", True, True))

    def test_they_are_not_the_rest_of_a_sentence_that_broke_off(self):
        self.hear(TV, 7)
        self.says(USER, "tell mira to run the")
        self.hearing.give_up()
        self.says(TV, "tell mira to run the rain tomorrow")
        self.assertEqual(self.hearing.text, "rain tomorrow")

    def test_a_word_that_is_written_differently_later_is_still_the_users(self):
        self.hear(TV, 7)
        self.says(USER, "what project")
        self.says(TV, "what projects?", True)
        self.assertEqual(self.hearing.text, "what projects?")

    def test_a_request_that_only_got_an_answer_tells_how_loud_the_user_is(self):
        near, far = self.hearing.near, self.hearing.far
        near.requests.clear()
        self.assertEqual(far.below, 0)
        for loud, usual in ((.3, .3), (.08, .3), (.08, .08), (.012, .08)):   # A door slams, the user talks twice, then the television.
            far.was_answered(loud)
            self.assertAlmostEqual(far.below, .35 * usual)
        near.was_user(.1)
        self.assertAlmostEqual(far.below, .035)

    def test_a_quiet_user_is_heard_where_nothing_else_is(self):
        self.hear(silence(.04)[0], 7)
        self.says(QUIETLY, "what projects")
        self.assertFalse(self.hearing.only_far)

    def test_typing_is_not_taken_for_talking(self):
        for sound in (TV, silence(.04)[0]) * 8: self.hear(sound, .8)
        self.assertGreater(self.hearing.quiet(), 6)


class Television(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.answers["list_projects"] = {"rows": [{"name": "Plum", "device": "Workshop"}], "total": 1}
        self.replies["projects do I have"] = 'search("project")'
        self.replies["Plum"] = "You have one, Plum."

    async def sound(self, block, seconds):
        for _ in range(round(seconds * 25)):
            await self.mode.from_app({"type": "input_audio_buffer.append", "audio": base64.b64encode(block).decode()})

    async def known(self):
        """The user has asked for something, and then a television is on for a while."""
        await self.sound(USER, 1)
        await self.ask("What projects do I have?")
        self.assertTrue(self.mode.hearing.near.usual)
        self.spoken = len(self.helpers.spoken)
        await self.sound(TV, 7)

    async def test_it_is_left_alone_after_small_talk_too(self):
        """Nothing was looked up yet, for example because Dory was given the projects before."""
        self.replies["How are you"] = "Fine, thanks."
        await self.sound(USER, 1)
        await self.ask("How are you?")
        self.assertEqual(self.mode.hearing.near.usual, 0)
        await self.sound(TV, 4)
        self.replies["weather"] = "I can't see the weather. What do you need?"
        await self.tv("And now the weather for the north.")
        await self.until(self.left_alone)

    async def says(self, words):
        await self.sound(USER, .4)
        self.helpers.listener(words, True)

    async def tv(self, words, ended=True):
        await self.sound(TV, 1.4)
        self.helpers.listener(words, ended)

    def left_alone(self): return sum(facts.get("why") == "far" for facts in self.facts("not_taken"))

    async def test_talk_that_asks_for_nothing_gets_no_reply(self):
        await self.known()
        before = self.remembered()
        self.replies["weather"] = "I can't see the weather. What do you need?"
        await self.tv("And now the weather for the north.")
        await self.until(self.left_alone)
        self.assertEqual((len(self.helpers.spoken), self.remembered()), (self.spoken, before))

    async def test_a_dont_that_was_left_alone_still_belongs_to_what_the_user_says_next(self):
        await self.known()
        self.replies |= {"Don't.": "What do you need?", "Don't tell": "Alright."}
        await self.tv("Don't.")
        await self.until(self.left_alone)
        await self.says("Tell Plum to stop.")
        await self.until(lambda: "Don't tell Plum to stop." in [facts["text"] for what, facts in self.kept if what == "heard"])

    async def test_the_user_is_answered_with_it_on(self):
        await self.known()
        self.replies["weather"] = "I can't see the weather."
        self.replies["Tell me about yourself"] = "I look things up in Build."
        await self.tv("And now the weather for the north.")
        await self.until(self.left_alone)
        await self.says("Tell me about yourself.")
        await self.until(lambda: len(self.helpers.spoken) > self.spoken)
        self.assertEqual(self.helpers.spoken[-1], "I look things up in Build.")

    async def test_a_quiet_user_still_gets_what_they_ask_for(self):
        await self.known()
        self.answers["list_agents"] = {"rows": [AGENT], "total": 1}
        self.replies["Which agents"] = 'search("agent")'
        self.replies["Paper Mill"] = "Only Paper Mill."
        await self.tv("Which agents are there?")
        await self.until(lambda: len(self.helpers.spoken) > self.spoken)
        self.assertEqual(self.helpers.spoken[-1], "Only Paper Mill.")

    async def test_it_does_not_stop_a_reply_or_end_up_in_the_next_request(self):
        await self.known()
        self.helpers.lasts = .8
        self.replies["yourself"] = "I look things up in Build."
        await self.says("Tell me about yourself.")
        await self.until(lambda: self.playing() and not self.mode.current.open)
        await self.tv("And now the weather for the north.")
        self.replies["weather"] = "I can't see the weather."
        await self.until(self.left_alone)
        self.assertEqual((self.count("interrupted"), self.stops), (0, 0))

    async def test_stop_is_obeyed_however_quiet(self):
        await self.known()
        self.helpers.lasts = 1.5
        self.replies["yourself"] = "I look things up in Build."
        await self.says("Tell me about yourself.")
        await self.until(lambda: self.playing() and not self.mode.current.open)
        await self.tv("Stop.")
        await self.until(lambda: self.count("interrupted"))

    async def test_it_does_not_take_back_a_message_that_waits_for_approval(self):
        await self.known()
        self.answers["send_instruction"] = None
        self.replies["run the tests"] = 'send("Paper Mill", "Run the tests.")'
        await self.says("Tell Paper Mill to run the tests.")
        await self.until(lambda: self.changes())
        read = len(self.helpers.read)
        self.replies["weather"] = "I can't see the weather."
        await self.tv("And now the weather for the north.")
        await asyncio.sleep(.5)
        call = next(m["call_id"] for m in self.app if m["type"] == "response.function_call_arguments.done" and m["name"] == "send_instruction")
        self.assertIn(call, self.pending)
        self.assertEqual(self.stops, 0)
        self.assertEqual(len(self.helpers.read), read)
        await self.answer(call, {"status": "queued", "sent_to": {"agent": "Paper Mill"}})
        await self.until(lambda: "sent" in self.helpers.spoken[-1].lower())

    async def test_what_it_makes_dory_look_up_does_not_count_as_how_loud_the_user_is(self):
        await self.known()
        usual = self.mode.hearing.near.usual
        for _ in range(3):
            asked = self.count("answered")
            await self.tv("What projects do I have?")
            await self.until(lambda: self.count("answered") > asked)
        self.assertEqual(self.mode.hearing.near.usual, usual)


if __name__ == "__main__": unittest.main()
