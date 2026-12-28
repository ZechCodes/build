"""When the user began to speak, at the earliest: `python -m unittest test_began`."""
import math, unittest
from unittest import mock

import hearing as H
from began import LATEST, PAUSE, Began, Talk


class BeganTest(unittest.TestCase):
    def setUp(self): self.began = Began()

    def test_the_first_words_count_until_they_are_taken(self):
        self.began.words(4000, 6)
        self.began.words(9000, 11)
        self.assertEqual(self.began.at, 4000)
        self.began.take()
        self.began.words(9000, 11)
        self.assertEqual(self.began.at, 9000)

    def test_the_bridge_takes_nought_for_unknown(self):
        self.began.words(-120.5, 2)
        self.assertEqual(self.began.at, 1)

    def halved(self, place, since=None, noise_until=-math.inf):
        """`place`: the first words. `since`: a voice. Both in seconds after voice asked, like `noise_until`."""
        self.began.take()
        self.began.words(500, 8 + place, since and 8 + since, 8 + noise_until)
        self.assertEqual(self.began.at, 500 if self.began.halved else 8000)
        return self.began.halved

    def test_what_comes_after_a_pause_after_voice_asked_is_new(self):
        self.began.ask_again(8000, 8)
        for since, halved in ((-3, True), (.1, True), (PAUSE - .04, True), (PAUSE, False)): self.assertEqual(self.halved(since + .7, since), halved, since)

    def test_words_that_no_voice_came_before_are_only_new_much_later(self):
        self.began.ask_again(8000, 8)
        self.assertEqual([self.halved(LATEST - .04), self.halved(LATEST), self.halved(LATEST - .04, LATEST - .3)], [True, False, True])

    def test_so_are_those_after_noise_that_may_have_been_a_voice(self):
        self.began.ask_again(8000, 8)
        self.assertEqual([self.halved(4, None, 2), self.halved(4.5, None, 2)], [True, False])
        self.began.take()
        self.began.ask_again(8000, 8, sure=False)
        self.assertEqual([self.halved(LATEST + .6, LATEST - .04), self.halved(LATEST + .7, LATEST)], [True, False])

    def test_silence_since_then_counts_as_well(self):
        self.began.ask_again(8000, 8)
        self.began.words(12_000, 14)
        self.assertEqual(self.began.at, 12_000)

    def test_the_rest_of_a_sentence_began_with_it(self):
        self.began.words(4000, 6)
        self.began.take()
        self.began.words(9000, 11)
        self.began.go_on()
        self.assertEqual(self.began.at, 4000)

    def test_what_was_held_back_before_voice_asked_is_not_heard_afterwards(self):
        ears = mock.Mock(behind=0, span=9)
        hearing = H.Hearing(ears)
        hearing.near.kept = [b"\x00\x20" * 960] * 5
        hearing.ask_again()
        ears.start_again.assert_called_once()
        self.assertEqual(hearing.near.kept, [])

    def test_sound_that_came_late_may_be_from_before_voice_asked(self):
        ears = mock.Mock(behind=0, span=9)
        hearing = H.Hearing(ears)
        def hear(seconds, loud=b"\x00\x20"): hearing.on_sound(loud * round(seconds * 24_000))
        def say(words):
            hearing.on_words(words, True)
            hearing.take()
            return hearing.began.before
        hear(.04)
        hearing.ask_again()
        hear(3)
        self.assertLess(say("tell mira to stop"), 0)
        hearing.talk.over()
        for _ in range(60): hear(.04, bytes(2))
        self.assertLess(say("tell mira to stop"), 0)
        for _ in range(4): hear(.04, bytes(2))
        self.assertEqual(say("tell mira to stop"), 40)


class TalkTest(unittest.TestCase):
    """Blocks of .04 s, given by how loud they are."""

    def talks(self, *louds, late=0, words=()):
        """At which blocks somebody seems to talk. `words`: at which of them there are new ones."""
        talk, found = Talk(), []
        with mock.patch("began.time.monotonic") as clock:
            for block, loud in enumerate(louds):
                clock.return_value = 100 + block * .04
                talk.hear(loud, block * .04)
                if block in words: talk.words()
                if talk.goes_on(late, H.QUIET, H.QUIET_WORDS, block * .04): found.append(block)
        return found

    ROOM = [.002] * 200

    def lasts(self, seconds, begins, *louds, **how):
        """From this block on for as long as this, and never again."""
        found = self.talks(*louds, **how)
        self.assertEqual(found, list(range(begins, begins + len(found))))
        self.assertAlmostEqual(len(found) * .04, seconds, delta=.05)

    def test_a_voice_counts_until_it_pauses(self): self.lasts(1.2 + H.QUIET, 200, *self.ROOM, *[.1] * 30, *self.ROOM, words=[220])
    def test_and_as_long_as_there_are_words(self): self.lasts(8 + H.QUIET, 200, *self.ROOM, *[.1] * 200, *self.ROOM, words=range(230, 400, 40))
    def test_without_any_it_is_noise(self): self.lasts(H.QUIET_WORDS, 200, *self.ROOM, *[.1, .07, .12, .09] * 100)
    def test_unless_they_come_late(self): self.lasts(H.QUIET_WORDS + 1, 200, *self.ROOM, *[.1] * 400, late=1)
    def test_words_that_are_no_louder_than_the_room_count_as_well(self): self.lasts(H.QUIET, 50, *self.ROOM, words=[50])

    def test_so_do_a_voice_over_noise_and_one_that_begins_softly(self):
        self.assertEqual(self.talks(*[.03] * 200, *[.04] * 5)[-5:], list(range(200, 205)))
        self.assertEqual(self.talks(*self.ROOM, .0035, .006, .012, .025), [200, 201, 202, 203])

    def test_a_knock_leaves_the_room_as_it_was(self):
        self.assertEqual(self.talks(*self.ROOM, *[.2] * 20, *[.002] * 60, *[.02] * 5)[-5:], list(range(280, 285)))

    def test_exact_silence_does_not_show_how_loud_the_room_is(self):
        self.lasts(H.QUIET_WORDS, 0, *[.03] * 200, *[0] * 200, *[.03] * 5)


if __name__ == "__main__": unittest.main()
