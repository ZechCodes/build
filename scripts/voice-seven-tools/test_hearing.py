import unittest
from unittest import mock

import hearing as H

BLOCK = 1920  # Bytes.


class Mutes(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        clock = mock.patch.object(H.time, "monotonic", lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.hearing = H.Hearing(mock.Mock(behind=0))

    def hear(self, *blocks):
        for block in blocks:
            closed = self.hearing.on_sound(block)
            self.now += .04
        return closed

    def test_a_mute_cuts_the_sound_between_two_blocks(self):
        self.assertTrue(self.hear(b"\1\1" * 960, *[bytes(BLOCK)] * 10))
        self.assertEqual(self.hearing.faded, 0)

    def test_silence_that_the_phone_gives_begins_anywhere_in_a_block(self):
        self.assertTrue(self.hear((b"\1\1" * 700).ljust(BLOCK, b"\0"), *[bytes(BLOCK)] * 10))
        self.assertEqual(self.hearing.faded, 260)

    def test_how_long_the_microphone_was_silent_is_known_once_it_gives_sound_again(self):
        self.hear(b"\1\1" * 960, *[bytes(BLOCK)] * 50)
        self.assertIsNone(self.hearing.opened())
        self.hear(b"\1\1" * 960)
        self.assertAlmostEqual(self.hearing.opened(), 2.0, delta=.05)
        self.assertIsNone(self.hearing.opened())

    def test_silence_is_no_mute_where_the_bridge_tells_of_mutes(self):
        self.hearing.told_of_mutes()
        self.hear(b"\1\1" * 960)
        self.assertFalse(self.hear(*[bytes(BLOCK)] * 50))
        self.assertFalse(self.hearing.closed)

    def test_a_mute_that_the_bridge_tells_of_counts_at_once(self):
        self.hearing.told_of_mutes()
        self.hear(b"\1\1" * 960)
        self.assertEqual((self.hearing.gate(False), self.hearing.closed), (True, True))
        self.assertFalse(self.hear(*[bytes(BLOCK)] * 50))
        self.assertIsNone(self.hearing.opened())
        self.assertFalse(self.hearing.gate(True))
        self.assertFalse(self.hearing.closed)
        self.assertAlmostEqual(self.hearing.opened(), 2.0, delta=.05)

    def test_sound_shows_that_the_microphone_is_open_whatever_was_told(self):
        self.hearing.told_of_mutes()
        self.hearing.gate(False)
        self.hear(b"\1\1" * 960)
        self.assertFalse(self.hearing.closed)

    def test_the_microphone_opening_at_the_beginning_ends_no_mute(self):
        self.hearing.told_of_mutes()
        self.assertTrue(self.hearing.closed)
        self.hearing.gate(True)
        self.assertEqual((self.hearing.closed, self.hearing.opened()), (False, None))

    def test_a_sentence_that_broke_off_is_whole_again_if_the_rest_comes_soon(self):
        for pause, whole in ((2.5, "tell mira to run the tests"), (6.0, "tests")):
            with self.subTest(pause):
                self.hearing = H.Hearing(mock.Mock(behind=0))
                self.hearing.on_words("tell mira to run the", False)
                self.now += pause
                self.hearing.give_up()
                self.assertEqual(self.hearing.text, "")
                self.hearing.on_words("tell mira to run the tests", True)
                self.assertEqual(self.hearing.text, whole)
                self.assertEqual((self.hearing.take(), self.hearing.text), (whole, ""))

    def test_the_silence_before_the_first_sound_is_no_mute(self):
        self.hear(*[bytes(BLOCK)] * 20, b"\1\1" * 960)
        self.assertIsNone(self.hearing.opened())

    def test_a_mute_ends_a_request_no_sooner_than_any_other_quiet(self):
        for quiet in (bytes(BLOCK), b"\1\0" * 960):
            self.hear(b"\0\x20" * 960)
            self.hearing.on_words("tell mira to run the tests", True)
            self.hear(*[quiet] * 38)
            self.assertFalse(self.hearing.finished())
            self.hear(*[quiet] * 3)
            self.assertTrue(self.hearing.finished())
            self.assertEqual(self.hearing.take(), "tell mira to run the tests")


if __name__ == "__main__": unittest.main()
