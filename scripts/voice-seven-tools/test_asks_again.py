"""Voice asks for all of it again without being certain that nobody talks: `python -m unittest test_asks_again`."""
import asyncio, unittest
from unittest import mock

import dory_words as D
from asks_again import ENDLESS, AsksAgain
from began import LONGEST
from echo import Echo
from hearing import GOES_ON
from test_crossing import LOUDLY, REPEAT, SENTENCE, Crossing, Speaker

QUESTION = 5.0   # Seconds that it lasts.


class Unsure(Crossing):
    lasts = QUESTION

    async def asked(self, late=.6):
        """The question has just begun, after something was taken for noise."""
        await self.until_quiet(lambda: not self.mode.voice.busy)
        for before in (self.bridge.calls, self.kept, self.notes): before.clear()
        self.slowly(late)
        for _ in range(120): await self.block()
        await self.sound(320)
        self.helpers.behind = 5.12
        await self.until_quiet(lambda: self.count("fell_behind"))
        self.helpers.lasts = self.lasts
        self.mode.hearing.talk.is_noise()
        await self.until_quiet(lambda: self.mode.voice.playing)
        self.assertEqual((self.facts("asked_again"), self.mode.hearing.lost), ([{"certain": False}], True))
        self.began = self.now()

    def speaker(self, begins, sentence=REPEAT, first=.7): return Speaker(sentence, self.began + begins, lambda n, x: LOUDLY, first)

    async def wait(self, seconds):
        end = self.now() + seconds
        while self.now() < end: await self.block()

    async def listens(self): await self.until_quiet(lambda: not self.mode.hearing.lost)

    async def repeat(self):
        """Somebody who answers at once is understood."""
        await self.says(Speaker(REPEAT, self.now() + .2, lambda n, x: LOUDLY, .7))
        await self.until_quiet(self.sent)
        self.assertEqual(self.sent(), [set()])

    async def test_nothing_is_listened_to_until_it_is_over(self):
        await self.asked()
        await self.wait(QUESTION - .4)
        self.assertTrue(self.mode.hearing.lost)
        await self.wait(.6)
        self.assertFalse(self.mode.hearing.lost)
        await self.repeat()
        self.assertEqual(self.asked_times(), 1)

    async def test_those_who_stopped_before_its_end_have_heard_it(self):
        """Also if their last word is only written after it."""
        for begins in (.2, 1.6, 2.5):
            with self.subTest(begins=begins):
                await self.asked()
                await self.says(self.speaker(begins))
                await self.listens()
                self.assertEqual((self.sent(), self.asked_times()), ([], 1))
                await self.repeat()

    async def test_those_who_talked_past_it_are_asked_once_more(self):
        await self.asked()
        await self.says(self.speaker(QUESTION - .8))
        await self.until_quiet(lambda: self.asked_times() == 2)
        await self.until_quiet(lambda: not self.mode.voice.busy)
        await self.listens()
        self.assertEqual(self.sent(), [])
        await self.repeat()
        self.assertEqual(self.asked_times(), 2)

    async def test_what_is_first_written_after_it_was_heard_from_its_beginning(self):
        self.replies["Don't tell"] = "Fine."
        await self.asked()
        await self.says(self.speaker(QUESTION - .4, (("Don't", .32), *SENTENCE[1:]), first=1.2))
        await self.until_quiet(lambda: self.count("request"))
        self.assertEqual((self.sent(), self.asked_times()), ([], 1))
        self.assertIn("Don't tell Paper Mill to run the tests.", self.last_read())

    async def test_nor_does_a_short_question_end_a_sentence_that_stops_for_a_moment(self):
        """It cut off the "don't", and Parakeet needs long for the first word after that."""
        self.lasts = .6
        await self.asked()
        await self.says(self.speaker(1.4, first=2.4))
        await self.listens()
        self.assertEqual((self.sent(), self.count("request")), ([], 0))

    async def test_one_that_is_cut_short_does_not_count(self):
        for cut in (lambda: self.mode.stopped_by_app(self.mode.line.turn.item), self.mode.interrupt):
            with self.subTest(cut=cut):
                await self.asked()
                await self.wait(1)
                cut()
                await self.says(self.speaker(1.4))
                self.assertEqual(self.sent(), [])
                await self.until_quiet(lambda: self.asked_times() == 2)
                await self.until_quiet(lambda: not self.mode.voice.busy)
                await self.listens()
                self.assertEqual(self.sent(), [])
                await self.repeat()

    async def test_our_own_voice_in_the_microphone_is_no_words_of_the_user(self):
        """And an answer that is joined to it is understood."""
        await self.asked()
        await self.wait(QUESTION - .8)
        self.helpers.listener("Sorry, this computer is busy and I couldn't keep up, so I missed that. Please say", False)
        await self.listens()
        self.assertLess(self.now(), self.began + QUESTION + 1)
        self.helpers.listener(D.MISSED, False)
        await self.wait(1.2)
        self.helpers.listener(f"{D.MISSED} Tell Paper Mill to run the tests.", True)
        await self.until_quiet(self.sent)
        self.assertEqual((self.sent(), self.asked_times()), ([set()], 1))
        self.assertNotIn("again", self.last_read())

    async def test_a_misheard_word_of_ours_does_not_keep_voice_waiting(self):
        await self.asked()
        await self.wait(QUESTION - .4)
        self.helpers.listener("Sorry, this computer is busy and I couldn't keep up, so I missed bat", False)
        await self.wait(.2)
        self.helpers.listener("Sorry, this computer is busy and I couldn't keep up, so I missed that. Please say", True)
        await self.listens()
        self.assertLess(self.now(), self.began + QUESTION + 1)

    async def test_words_that_pause_for_a_moment_may_go_on(self):
        """Also if the recogniser has ended their text."""
        await self.asked()
        await self.wait(QUESTION)
        self.helpers.listener("Don't", True)
        await self.wait(GOES_ON - .4)
        self.assertTrue(self.mode.hearing.lost)
        self.helpers.listener("tell Paper Mill to run the tests.", True)
        await self.listens()
        await self.until_quiet(lambda: not self.mode.voice.busy)
        self.assertEqual((self.sent(), self.count("request")), ([], 0))
        await self.repeat()

    async def test_a_text_without_an_end_is_dropped_in_the_end(self):
        """Its words have paused for long, but they may still go on. So voice begins afresh, and asks without being certain."""
        await self.asked()
        await self.wait(QUESTION - .4)
        self.helpers.listener("Don't", False)
        await self.wait(ENDLESS)
        self.assertEqual((self.mode.hearing.lost, self.asked_times()), (True, 1))
        await self.until_quiet(lambda: self.asked_times() == 2)
        self.assertEqual((self.facts("asked_again")[-1], self.mode.hearing.lost), ({"certain": False}, True))
        await self.listens()
        await self.repeat()

    async def test_a_network_that_stands_still_is_no_pause(self):
        """The user goes on, but nothing arrives for a while, and then all of it at once."""
        await self.asked(late=0)
        speaker = self.speaker(-.3, SENTENCE)
        await self.wait(.2)
        await asyncio.sleep(8)
        self.assertTrue(self.mode.hearing.lost)
        while self.now() < speaker.ends + speaker.first:
            self.next_at = 0
            await self.block(speaker)
        await self.wait(8)
        self.assertEqual((self.sent(), self.count("request")), ([], 0))

    async def test_knocks_do_not_keep_voice_silent_for_ever(self):
        self.slowly(.6)
        await self.wait(4.8)
        await self.sound(320)
        self.helpers.behind = 5.12
        await self.until_quiet(lambda: D.MISSED in self.helpers.spoken)
        self.helpers.lasts, begins = QUESTION, self.now()
        while not self.asked_times():
            await self.sound(80)
            await self.wait(1.2)
            self.assertLess(self.now(), begins + LONGEST + 2)
        self.assertGreater(self.now(), begins + 3)
        self.assertEqual(self.facts("asked_again"), [{"certain": False}])
        await self.listens()
        await self.repeat()


class BesideTheQuestion(unittest.TestCase):
    def test_words_of_the_user_among_ours_are_theirs(self):
        voice = mock.Mock(question=mock.Mock(text=D.MISSED), echo=Echo())
        for heard, users in (("sorry this computer is busy and i couldn't keep up", ""), ("sorry this computer is busy and i couldn't stop", "stop"),
                             ("sorry this computer is close and i couldn't keep up", "close"), ("tell mira to run the tests", "tell mira to run the tests")):
            with self.subTest(heard): self.assertEqual(AsksAgain.not_the_question(voice, heard), users)


if __name__ == "__main__": unittest.main()
