"""When the user began to speak, at the earliest: `python -m unittest test_began`."""
import unittest
from unittest import mock

import hearing as H
from began import Began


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
        self.assertEqual(self.began.at, 500, "These may have been on their way.")
        self.began.take()
        self.began.words(500, 9)
        self.assertEqual(self.began.at, 8000)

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


if __name__ == "__main__": unittest.main()
