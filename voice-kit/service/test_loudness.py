"""How loud sound is, and how loud the user was: `python -m unittest test_loudness`."""
import unittest

from loudness import BLOCK, SMOOTH, Loudest, loudest, loudness
from stand_ins import silence, tone


class Loudness(unittest.TestCase):
    def test_of_a_tone_and_of_silence(self):
        one, = tone(.05, .04)
        for measured in (loudness, loudest): self.assertAlmostEqual(measured(one), .05, delta=.005)
        self.assertEqual([measured(sound) for measured in (loudness, loudest) for sound in (b"", bytes(BLOCK))], [0, 0, 0, 0])

    def test_the_loudest_block_counts(self): self.assertAlmostEqual(loudest(b"".join([*silence(1), *tone(.05, .04), *silence(1)])), .05, delta=.005)


class TheUser(unittest.TestCase):
    def setUp(self): self.loudest = Loudest()

    def hear(self, *louds):
        for loud in louds: self.loudest.hear(loud)
        return self.loudest.peak

    def test_a_click_is_no_voice(self): self.assertEqual(self.hear(*[.01] * SMOOTH, .9, .9, *[.01] * SMOOTH), .01)

    def test_the_peak_stays_until_the_request_is_taken(self):
        self.assertEqual(self.hear(*[.1] * SMOOTH, *[.02] * SMOOTH), .1)
        self.loudest.begin_again()
        self.assertEqual(self.hear(*[.02] * SMOOTH), .02)


if __name__ == "__main__": unittest.main()
