"""When the user began to speak, at the earliest: `python -m unittest test_began`."""
import unittest
from unittest import mock

import hearing as H
from began import ONSET, RISING, Began, Onset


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

    def test_what_comes_clearly_after_voice_asked_again_is_new(self):
        self.began.ask_again(8000, 8)
        self.began.words(500, 8.9)
        self.assertEqual((self.began.at, self.began.too_soon), (500, True), "These may have been on their way.")
        self.began.take()
        self.began.words(500, 9)
        self.assertEqual((self.began.at, self.began.too_soon), (8000, False))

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

    def test_nor_is_the_rest_of_what_came_too_soon_any_newer(self):
        self.began.ask_again(8000, 8)
        self.began.words(8000, 8.5)
        self.began.take()
        self.began.words(11_000, 12)
        self.assertFalse(self.began.too_soon)
        self.began.go_on()
        self.assertTrue(self.began.too_soon)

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
        def hear(seconds): hearing.on_sound(b"\x00\x20" * round(seconds * 24_000))
        def say(words):
            hearing.on_words(words, True)
            hearing.take()
            return hearing.began.before
        hear(.04)
        hearing.ask_again()
        hear(3)
        self.assertLess(say("tell mira to stop"), 0)
        for _ in range(26): hear(.04)
        self.assertEqual(say("tell mira to stop"), 40)


class OnsetTest(unittest.TestCase):
    """Blocks of .04 s, given by how loud they are."""

    def heard(self, *louds, late=0):
        """At which blocks a voice may have begun a moment ago."""
        onset, found = Onset(), []
        with mock.patch("began.time.monotonic") as clock:
            for block, loud in enumerate(louds):
                clock.return_value = 100 + block * .04
                onset.hear(loud)
                if onset.lately(late): found.append(block)
        return found

    def test_a_voice_counts_for_a_second(self):
        found = self.heard(*[.002] * 50, *[.1] * 100)
        self.assertEqual((found[0], len(found)), (50, round(ONSET / .04) + RISING))

    def test_so_does_one_over_noise_and_one_that_begins_softly(self):
        self.assertEqual(self.heard(*[.03] * 50, *[.1] * 5)[0], 50)
        self.assertEqual(self.heard(*[.002] * 50, .0035, .006, .012, .025)[0], 51)

    def test_words_that_come_late_leave_it_as_much_longer(self):
        self.assertEqual(len(self.heard(*[.002] * 50, *[.1] * 100, late=1)) - len(self.heard(*[.002] * 50, *[.1] * 100)), 25)

    def test_steady_noise_and_a_quiet_room_never_do(self):
        self.assertEqual(self.heard(*[.1, .07, .12, .09] * 100), [])
        self.assertEqual(self.heard(*[.001, .0004, .0029, .001] * 100), [])


if __name__ == "__main__": unittest.main()
