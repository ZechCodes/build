"""Which sound is the user's: `python -m unittest test_near`."""
import array, math, unittest
from unittest import mock

import hearing as H, near as N

SECOND = 25   # Blocks.


def tone(loudness, seconds):
    """Sound this loud."""
    one = array.array("h", (int(math.sin(i * .3) * loudness * 32768 * 2 ** .5) for i in range(960))).tobytes()
    return [one] * int(seconds * SECOND)


def silence(seconds): return [bytes(N.BLOCK)] * int(seconds * SECOND)


class Voices(unittest.TestCase):
    def setUp(self): self.near = N.Near()

    def through(self, blocks): return b"".join(self.near.hear(block)[0] for block in blocks)

    def request(self, loudness):
        """The user asks for something, and it is done."""
        self.through(tone(loudness, 2) + silence(2))
        self.near.was_user(self.near.take())

    def is_heard(self, blocks): self.assertTrue(self.through(blocks).endswith(b"".join(blocks)))

    def test_a_television_that_goes_on_behind_a_louder_user_is_held_back(self):
        self.request(.08)
        self.through(tone(.012, 13))
        self.assertFalse(any(self.through(tone(.012, 20))))

    def test_everything_goes_through_until_the_user_is_known(self):
        self.is_heard(tone(.08, 20) + tone(.012, 40))

    def test_the_user_is_heard_at_a_fifth_of_their_loudness(self):
        for loudness in (.025, .014):   # 10 and 15 dB less.
            self.request(.08)
            self.is_heard(tone(loudness, 8))
            self.through(silence(4))

    def test_the_user_is_heard_over_a_television_though_they_have_turned_away(self):
        self.request(.08)
        self.through(tone(.012, 20))
        self.is_heard(tone(.02, 4))

    def test_a_whisper_after_a_loud_television(self):
        self.request(.08)              # A sentence from the television that was taken for a request.
        self.through(tone(.08, 20) + tone(.02, 14) + silence(3))
        self.is_heard(tone(.01, 3))

    def test_a_whisper_just_after_a_television_was_turned_off(self):
        self.request(.08)
        self.through(tone(.02, 14) + silence(.6))
        whisper = b"".join(tone(.01, 2))
        self.assertNotIn(whisper, self.through(tone(.01, 2) + silence(.8)))
        self.assertIn(whisper, self.through(silence(.4)))   # A moment late.

    def test_the_soft_parts_of_a_whisper_are_no_pauses(self):
        self.request(.08)
        self.through(tone(.05, 14) + silence(.6))   # Loud enough for a whole whisper to be quiet beside it.
        whisper = (tone(.02, .2) + tone(.006, .5)) * 4
        self.assertIn(b"".join(whisper), self.through(whisper + silence(1.2)))

    def test_a_user_who_has_become_quieter_sets_the_new_loudness(self):
        for loudness in (.08, .08, .02): self.request(loudness)
        self.assertAlmostEqual(self.near.usual, .02, delta=.002)

    def test_the_soft_beginning_and_end_of_a_word_belong_to_it(self):
        self.request(.08)
        self.through(tone(.012, 20))
        word = tone(.01, .16) + tone(.08, .4) + tone(.01, .2)
        self.assertTrue(self.through(word).endswith(b"".join(word)))

    def test_voice_itself_is_no_background(self):
        self.request(.08)
        for block in tone(.012, 20): self.near.hear(block, alone=False)
        self.is_heard(tone(.012, 2))

    def test_what_is_held_back_can_be_forgotten(self):
        for forgotten in (False, True):
            with self.subTest(forgotten=forgotten):
                self.near = N.Near()
                self.request(.08)
                self.through(tone(.012, 20))
                if forgotten: self.near.forget_held()
                theirs = tone(.012, 1)[0]
                self.assertEqual(theirs in self.through(tone(.08, 1)), not forgotten)

    def test_what_was_held_back_is_counted_for_the_log(self):
        self.request(.08)
        self.through(tone(.012, 17))
        facts = self.near.facts()
        self.assertAlmostEqual(facts["loudness"], .08, delta=.01)
        self.assertAlmostEqual(facts["background"], .012, delta=.002)
        self.assertAlmostEqual(facts["held_back"], 4.4, delta=.3)


class Quiet(unittest.TestCase):
    def test_the_user_has_finished_while_a_quieter_voice_goes_on(self):
        now = 100.0
        ears = mock.Mock(behind=0, span=0)
        with mock.patch.object(H.time, "monotonic", lambda: now):
            hearing = H.Hearing(ears)
            def hear(blocks):
                nonlocal now
                for block in blocks:
                    hearing.on_sound(block)
                    now += .04
            hear(tone(.08, 2))
            hearing.take()
            hearing.near.was_user(hearing.peak)
            hear(tone(.015, 14) + tone(.08, 2) + tone(.015, 3))
            self.assertGreater(hearing.quiet(), 1.6)
        self.assertFalse(any(ears.hear.call_args.args[0]))


class NotMeasured(unittest.TestCase):
    """When Parakeet is behind, the words of a request come after its loudness was given to the one before."""
    def test_words_without_loudness_are_the_users(self):
        near = N.Near()
        near.was_user(.1)
        self.assertEqual((near.is_quieter(.0004, 0), near.is_quieter(.02, 0)), (False, True))

    def test_they_say_nothing_about_how_loud_the_user_is(self):
        near = N.Near()
        for loud in (.1, .0004): near.was_user(loud)
        self.assertEqual(near.usual, .1)


if __name__ == "__main__": unittest.main()
