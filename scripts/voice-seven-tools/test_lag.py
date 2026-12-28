"""Falling behind and catching up, without Parakeet: `python -m unittest test_lag`."""
import unittest
from unittest import mock

import lag


class Helpers:
    waited = property(lambda self: self.behind)

    def __init__(self): self.behind, self.heard, self.starts = .2, 100, 0

    def start_again(self): self.behind, self.heard, self.starts = 0, 0, self.starts + 1


class LagTest(unittest.TestCase):
    def setUp(self):
        self.helpers, self.now = Helpers(), 0
        self.lag = lag.Lag(self.helpers)
        clock = mock.patch.object(lag.time, "monotonic", lambda: 100 + self.now)
        clock.start(), self.addCleanup(clock.stop)

    def at(self, now, behind=None, heard=100):
        self.now = now
        if behind is not None: self.helpers.behind, self.helpers.heard = behind, heard
        return self.lag.lost()

    def test_a_little_behind_is_only_noted(self):
        self.assertFalse(self.at(0) or self.at(1, 4.9) or self.at(2, .3))
        self.assertEqual((self.lag.worst, self.lag.losses, self.helpers.starts), (4.9, 0, 0))

    def test_too_far_behind_begins_again_and_may_happen_twice(self):
        self.assertTrue(self.at(0, 5.1))
        self.assertIsNotNone(self.lag.lost_at)
        self.assertFalse(self.at(2, .1, heard=0), "It hasn't heard any of the new sound.")
        self.assertIsNotNone(self.lag.lost_at)
        self.assertFalse(self.at(3, .4))
        self.assertIsNone(self.lag.lost_at)
        self.assertFalse(self.at(30, .2))
        self.assertTrue(self.at(40, 6))
        self.assertEqual((self.lag.losses, self.helpers.starts), (2, 2))

    def test_what_came_late_is_dropped_as_well(self):
        with mock.patch.object(Helpers, "waited", 5.5): self.assertEqual(self.at(0, 9.5), 9.5)

    def test_what_piles_up_again_before_it_has_caught_up_is_dropped_too(self):
        self.assertEqual([self.at(0, 5.1), self.at(6, 5.2)], [5.1, 5.2])
        self.assertEqual((self.lag.losses, self.helpers.starts), (1, 2))

    def test_the_conversation_ends_when_it_does_not_catch_up(self):
        self.at(0, 5.1), self.at(9.9, 3)
        with self.assertRaisesRegex(RuntimeError, "keep up"): self.at(10.1, 3)


class Arrives(unittest.TestCase):
    def setUp(self):
        self.arrival, self.now = lag.Arrival(), 100
        clock = mock.patch.object(lag.time, "monotonic", lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)

    def come(self, *frames):
        """Each after so many seconds, with so many seconds of sound."""
        for after, seconds in frames:
            self.now += after
            self.arrival.came(seconds)
        return round(self.arrival.late(self.arrival.lead), 2)

    def test_what_comes_as_it_is_spoken_is_not_late(self): self.assertEqual(self.come(*[(.04, .04)] * 50), 0)

    def test_what_has_not_come_yet_was_on_its_way(self):
        self.come(*[(.04, .04)] * 50)
        self.now += .4
        self.assertAlmostEqual(self.arrival.late(self.arrival.lead), .4)

    def test_what_stays_late_is_late(self): self.assertEqual(self.come(*[(.04, .04)] * 50, (.34, .04), *[(.04, .04)] * 500), .3)

    def test_that_all_was_late_shows_when_some_comes_sooner(self):
        self.come(*[(.04, .04)] * 50)
        lead = self.arrival.lead
        self.assertEqual(self.come(*[(0, .04)] * 10), 0)
        self.assertAlmostEqual(self.arrival.late(lead), .4)

    def test_a_long_gap_had_no_sound(self): self.assertEqual(self.come(*[(.04, .04)] * 50, (1.6, .04)), 0)
    def test_nor_did_a_lasting_one_after_a_while(self): self.assertEqual(self.come((.04, .04), (.34, .04), *[(.04, .04)] * 1510), 0)

    def test_nor_did_a_mute(self):
        self.come(*[(.04, .04)] * 50)
        self.arrival.begin_again()
        self.assertEqual(self.come((.5, .04)), 0)


if __name__ == "__main__": unittest.main()
