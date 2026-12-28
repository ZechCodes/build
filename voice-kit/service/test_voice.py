import asyncio, unittest
from unittest import mock

import voice as V
from gaps import Reserve
from line import BLOCK, RATE


class Made:
    """A sentence's sound that comes in pieces of a block, and what it would have needed."""

    def __init__(self, blocks, needed=0, every=0.0): self.blocks, self.needed, self.every, self.samples = blocks, needed, every, 0

    async def __aiter__(self):
        for _ in range(self.blocks):
            await asyncio.sleep(self.every)
            self.samples += BLOCK
            yield b"\1\0" * BLOCK


class Held(unittest.IsolatedAsyncioTestCase):
    async def came(self, reserve, sound, left=0.0):
        """How many blocks were made by the time each was passed on."""
        return [sound.samples // BLOCK async for _ in reserve.filled(sound, lambda: left)]

    async def test_a_reply_begins_with_a_little_in_hand(self):
        """On a busy computer the speech model is up to .14 s late now and then."""
        reserve = Reserve()
        for _ in range(3): self.assertEqual(await self.came(reserve, Made(6)), [4, 4, 4, 4, 5, 6])

    async def test_a_sentence_after_another_is_not_held(self):
        self.assertEqual(await self.came(Reserve(), Made(3), left=.3), [1, 2, 3])

    async def test_after_a_sentence_with_gaps_the_next_ones_begin_with_more_in_hand(self):
        reserve = Reserve()
        await self.came(reserve, Made(4, needed=.2))
        self.assertEqual(await self.came(reserve, Made(9)), [7] * 7 + [8, 9])

    async def test_what_is_still_playing_counts(self):
        reserve = Reserve()
        await self.came(reserve, Made(4, needed=.2))
        self.assertEqual(await self.came(reserve, Made(5), left=.2), [2, 2, 3, 4, 5])

    async def test_a_short_sentence_is_passed_on_whole(self):
        reserve = Reserve()
        await self.came(reserve, Made(4, needed=.2))
        self.assertEqual(await self.came(reserve, Made(3)), [3, 3, 3])

    async def test_no_more_than_the_longest_reserve_is_waited_for(self):
        reserve = Reserve()
        await self.came(reserve, Made(4, needed=30))
        self.assertEqual((await self.came(reserve, Made(100)))[0], round(1.5 * RATE / BLOCK + .49))

    async def test_it_is_forgotten_once_the_speech_model_keeps_up_again(self):
        reserve = Reserve()
        await self.came(reserve, Made(4, needed=.2))
        for _ in range(4): await self.came(reserve, Made(4))
        self.assertEqual(await self.came(reserve, Made(5)), [4, 4, 4, 4, 5])


class Spoken(unittest.IsolatedAsyncioTestCase):
    async def test_a_sentence_after_a_slow_one_plays_without_a_gap(self):
        """The model makes sound at two thirds of the pace at which it is heard."""
        class Line:
            turn, until = None, 0.0
            async def play(self, sound): self.turn = mock.Mock(samples=0)
            def left(self): return 0.0
        first, second = Made(2, needed=.3), Made(12, every=.002)
        voice = V.Voice(Line(), {"one": first, "two": second}.__getitem__)
        began = asyncio.get_running_loop().create_future()
        voice.say("one")
        voice.say("two", first=lambda at: began.set_result(second.samples // BLOCK))
        self.assertGreaterEqual(await asyncio.wait_for(began, 1), 7)
        await voice.close()

    async def test_a_sentence_that_is_held_makes_no_sound_until_it_may(self):
        sent, may = [], asyncio.Event()
        class Line:
            turn, until = None, 0.0
            async def play(self, sound): sent.append(sound); self.turn = mock.Mock(samples=0)
            def left(self): return 0.0
        voice = V.Voice(Line(), lambda text: Made(3))
        heard = asyncio.get_running_loop().create_future()
        voice.say("Please say it again.", first=heard.set_result, hold=may.wait)
        await asyncio.sleep(.1)
        self.assertEqual((sent, voice.busy, voice.lately), ([], True, []))
        may.set()
        await asyncio.wait_for(heard, 1)
        self.assertGreater(len(sent), 1)
        await voice.close()


class Position(unittest.TestCase):
    LIST = "On The Tower, you have Build App, Harbor Site, Quarry Maps, Tundra Backup, and Lantern Notes."

    def voice(self, share, left=2.0):
        """In the middle of a list of ten seconds."""
        turn = mock.Mock(samples=int((10 * share + left) * RATE))
        voice = V.Voice.__new__(V.Voice)
        voice.line, saying = mock.Mock(turn=turn, left=lambda: left), V.Saying(self.LIST, Made(10 * RATE // BLOCK))
        saying.sound.samples, saying.turn, saying.whole = 10 * RATE, turn, True
        voice.lately = [saying]
        return voice

    def test_long_words_take_longer_than_short_ones(self):
        voice = self.voice(.2)
        self.assertEqual(voice.lately[0].heard(voice.line.turn, 0), "")
        self.assertEqual(voice.lately[0].heard(voice.line.turn, 2 * RATE), "On The Tower, you")

    def test_an_echo_may_be_further_than_what_the_user_surely_heard(self):
        """Where we are in a sentence is only a guess, and in a long one it was a whole name behind."""
        voice = self.voice(.5)
        self.assertEqual(voice.said().split()[-1], "Site,")
        self.assertEqual(voice.maybe_said().split()[-1], "Quarry")

    def test_an_echo_may_be_further_while_the_sentence_is_still_being_made(self):
        """How long it will be is a guess then. This one was said in 5.3 s and not in 7.7, and its own echo stopped it here."""
        voice, text = self.voice(.35), "One is about picking a new logo for the Harbor Site, and the other is about deleting old snapshots for Tundra Backup."
        voice.lately[0].text, voice.lately[0].whole, voice.lately[0].sound.samples = text, False, 4 * RATE
        self.assertIn("Site, and the other is", voice.maybe_said())
        self.assertNotIn("other", voice.said())

    def test_an_echo_is_told_where_a_sentence_was_cut_off(self):
        voice = self.voice(.5)
        cut = V.Saying("And the other is", Made(1))
        cut.out, voice.lately = "And the", [cut, *voice.lately]
        self.assertTrue(voice.maybe_said().startswith("And the… On The Tower"))
        self.assertTrue(voice.said().startswith("And the On The Tower"))


if __name__ == "__main__": unittest.main()
