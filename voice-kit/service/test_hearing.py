"""What the user said since their last request, and when: `python -m unittest test_hearing`."""
import unittest
from unittest import mock

import hearing as H
from loudness import BLOCK

LOW, SURE = H.UNSURE - .01, H.UNSURE


class Unclear(unittest.TestCase):
    def setUp(self): self.hearing = H.Hearing(mock.Mock(behind=0, span=0))

    def hear(self, words, *scores, ended=False): self.hearing.on_words(words, ended, scores)

    def test_words_below_the_threshold_are_unclear_and_those_next_to_each_other_are_told_together(self):
        self.hear("open task two hundred and two for mira", SURE, 1, LOW, LOW, LOW, .1, 1, 0)
        self.assertEqual(self.hearing.unclear, ["two hundred and two", "mira"])

    def test_adjacent_unclear_words_are_written_as_one_number(self):
        self.hear("open task two hundred and two for mira", SURE, 1, LOW, LOW, LOW, .1, 1, 0)
        self.assertEqual(self.hearing.unclear_as_typed, ["202", "mira"])

    def test_a_number_is_as_unclear_as_the_word_that_was_heard_worst(self):
        self.hear("open task three sixteen please", 1, 1, 1, LOW, 1)
        self.assertEqual((self.hearing.unclear_as_typed, self.hearing.as_typed(self.hearing.text)), (["316"], "open task 316 please"))
        self.hear("open index dot rs please", 1, 1, LOW, 1, 1)
        self.assertEqual((self.hearing.unclear_as_typed, self.hearing.as_typed(self.hearing.text)), (["index.rs"], "open index.rs please"))

    def test_a_number_after_a_pause_is_marked_with_its_beginning(self):
        self.hear("open task three", 1, 1, 1, ended=True)
        self.hearing.give_up()
        self.hear("sixteen", LOW)
        self.assertEqual((self.hearing.text, self.hearing.unclear_as_typed), ("open task three sixteen", ["316"]))

    def test_the_words_themselves_stay_as_they_were_said(self):
        """What was heard before, and voice's own words, are compared with them."""
        self.hear("open task three sixteen", 1, 1, 1, 1)
        self.assertEqual((self.hearing.text, self.hearing.fresh), ("open task three sixteen",) * 2)

    def test_a_name_with_a_number_stays_as_it_is(self):
        self.hearing.names = ["Studio Nineteen"]
        self.hear("ask studio nineteen", 1, 1, LOW)
        self.assertEqual((self.hearing.unclear_as_typed, self.hearing.as_typed(self.hearing.text)), (["nineteen"], "ask studio nineteen"))


    def test_nothing_is_unclear_when_all_words_are_sure_or_have_no_scores(self):
        self.hear("open task two", 1, 1, SURE)
        self.assertEqual(self.hearing.unclear, [])
        self.hear("open task two now")
        self.assertEqual(self.hearing.unclear, [])

    def test_the_last_score_of_a_word_counts(self):
        self.hear("open tax", 1, LOW)
        self.hear("open task two", 1, 1, LOW)
        self.assertEqual(self.hearing.unclear, ["two"])
        self.hear("open task two one", 1, 1, 1, 1, ended=True)
        self.assertEqual(self.hearing.unclear, [])

    def test_only_the_words_of_this_request_count(self):
        self.hear("open task two", 1, 1, LOW)
        self.hearing.take()
        self.hear("open task two who is mira", 1, 1, LOW, 1, 1, LOW)
        self.assertEqual(self.hearing.unclear, ["mira"])


class WhenItBegan(unittest.TestCase):
    """The bridge is told when the user began to speak, never later than they really did."""

    def setUp(self): self.began = H.Began()

    def test_only_the_first_words_count_until_they_are_taken(self):
        for earliest in (4000.7, 6000): self.began.words(earliest)
        self.assertEqual(self.began.at, 4000)
        self.began.take()
        self.began.words(9000)
        self.assertEqual(self.began.at, 9000)

    def test_it_is_never_before_the_conversation(self):
        self.assertEqual(self.began.at, 1)
        self.began.words(-120.5)
        self.assertEqual(self.began.at, 1)

    def test_the_rest_of_a_sentence_began_with_it(self):
        self.began.words(4000)
        self.began.take()
        self.began.words(9000)
        self.began.go_on()
        self.assertEqual(self.began.at, 4000)

    def test_the_rest_of_nothing_began_by_itself(self):
        self.began.words(9000)
        self.began.go_on()
        self.assertEqual(self.began.at, 9000)


class Mutes(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        clock = mock.patch.object(H.time, "monotonic", lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.hearing = H.Hearing(mock.Mock(behind=0, span=0))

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
                self.hearing = H.Hearing(mock.Mock(behind=0, span=0))
                self.hearing.on_words("tell mira to run the", False)
                self.now += pause
                self.hearing.give_up()
                self.assertEqual(self.hearing.text, "")
                self.hearing.on_words("tell mira to run the tests", True)
                self.assertEqual(self.hearing.text, whole)
                self.assertEqual((self.hearing.take(), self.hearing.text), (whole, ""))

    def test_what_was_skipped_begins_what_is_said_soon_after_it(self):
        for pause, whole in ((2.5, "don't tell mira to stop"), (6.0, "tell mira to stop")):
            with self.subTest(pause):
                self.hearing = H.Hearing(mock.Mock(behind=0, span=0))
                self.hearing.on_words("the shop is open don't", False)
                self.assertEqual(self.hearing.skip("don't"), "the shop is open don't")
                self.assertEqual(self.hearing.text, "")
                self.now += pause
                self.hearing.on_words("the shop is open don't tell mira to stop", True)
                self.assertEqual((self.hearing.text, self.hearing.only_new(self.hearing.text)), (whole, "tell mira to stop"))
                self.assertEqual((self.hearing.take(), self.hearing.text), (whole, ""))

    def test_the_used_words_written_differently_are_still_the_used_ones(self):
        for used, now in (("in version 1", "in version 1.2"), ("new to day", "new today"), ("new today", "new to day"), ("what is new", "what is new?")):
            with self.subTest(now):
                self.hearing = H.Hearing(mock.Mock(behind=0, span=0))
                self.hearing.on_words(used, False)
                self.hearing.take()
                self.hearing.on_words(f"{now} don't", False)
                self.hearing.on_words(f"{now} don't tell mira", True)
                self.assertEqual(self.hearing.text, "don't tell mira")

    def test_the_last_kept_word_is_said_to_its_end(self):
        self.hearing.on_words("the shop is open do", False)
        self.hearing.skip("do")
        self.hearing.on_words("the shop is open does mira know", True)
        self.assertEqual(self.hearing.text, "does mira know")

    def test_or_was_another_word(self):
        self.hearing.on_words("the shop is open do", False)
        self.hearing.skip("do")
        self.hearing.on_words("the shop is open don't tell mira", True)
        self.assertEqual(self.hearing.text, "do don't tell mira")

    def test_a_word_of_ours_does_not(self):
        self.hearing.on_words("the shop is hopen", False)
        self.hearing.skip("hopen")
        self.hearing.on_words("the shop is hopen today", False)
        self.hearing.skip("", ours="hopen")
        self.hearing.on_words("the shop is hopen today tell mira to stop", True)
        self.assertEqual(self.hearing.text, "tell mira to stop")

    def test_an_okay_belongs_to_nothing_that_voice_says_after_it(self):
        for said, whole in ((False, "okay stop there"), (True, "stop there")):
            with self.subTest(said):
                self.hearing = H.Hearing(mock.Mock(behind=0, span=0))
                self.hearing.on_words("okay", True)
                self.hearing.skip("okay", aside=True)
                if said: self.hearing.answered()
                self.hearing.on_words("stop there", True)
                self.assertEqual(self.hearing.text, whole)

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


def block(loud): return round(loud * 32768).to_bytes(2, "little") * 960


class Dropped(unittest.TestCase):
    """Which sound that Parakeet never listened to may have had words of the user's in it."""

    def setUp(self): self.hearing = H.Hearing(mock.Mock(behind=0, span=0))

    def hear(self, *parts):
        for loud, seconds in parts:
            for _ in range(round(seconds * 25)): self.hearing.on_sound(block(loud))

    def test_soft_speech_counts(self):
        self.hear((.002, 4.8), (.0078, .32))
        self.assertTrue(self.hearing.missed(5.12))

    def test_a_quiet_room_does_not(self):
        self.hear((.05, 1), (.002, 6.2))
        self.assertFalse(self.hearing.missed(5.12))

    def test_nor_does_what_was_listened_to(self):
        self.hear((.05, 1), (.002, 5))
        self.assertTrue(self.hearing.missed(5.12))
        self.hear((.002, 1.3))
        self.assertFalse(self.hearing.missed(5.12))

    def test_words_that_were_heard_before_a_quiet_stretch_are_kept(self):
        self.hear((.05, 1), (.002, 6.2))
        self.hearing.on_words("don't", False)
        self.assertFalse(self.hearing.missed(5.12))
        self.hearing.on_words("tell mira to stop", True)
        self.assertEqual(self.hearing.text, "don't tell mira to stop")


if __name__ == "__main__": unittest.main()
