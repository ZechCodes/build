import asyncio, unittest

import gaps as G
from line import BLOCK, PIECE


async def some(*sizes):
    for number, size in enumerate(sizes, 1): yield bytes([number]) * size * 2


class Whole(unittest.IsolatedAsyncioTestCase):
    async def test_every_piece_is_made_of_whole_blocks_and_no_sound_is_lost(self):
        for sizes in ((1433, 1920, 1920, 72), (1920, 1920), (100,), (7200,), (1, 1, 1), ()):
            sound = b"".join([piece async for piece in some(*sizes)])
            pieces = [piece async for piece in G.whole(some(*sizes))]
            for piece in pieces: self.assertTrue(len(piece) % (BLOCK * 2) == 0 and len(piece) <= PIECE * 2, sizes)
            played = b"".join(pieces)
            self.assertEqual((played[:len(sound)], played[len(sound):].strip(b"\0")), (sound, b""), sizes)
            self.assertLess(len(played) - len(sound), BLOCK * 2, sizes)

    async def test_a_block_is_passed_on_at_once(self):
        more = asyncio.Event()
        async def slow():
            yield bytes(1433 * 2)
            await more.wait()
        self.assertEqual(len(await anext(G.whole(slow()))), BLOCK * 2)


class Late(unittest.TestCase):
    def test_what_was_late_and_why(self):
        gaps = G.Gaps()
        for reserve, waited, within in ((0, 1, False), (.3, 0, True), (-.05, .06, True), (-.2, .01, True), (-.1, .1, False)): gaps.piece(reserve, waited, within)
        self.assertEqual(gaps.facts(), {"pieces": 5, "late": 3, "worst": .2, "by_speech": 2, "within": 2, "least": -.2})

    def test_a_reply_without_a_gap(self):
        gaps = G.Gaps()
        gaps.piece(0, 1, False)
        self.assertEqual(gaps.facts(), {"pieces": 1, "late": 0, "worst": 0, "by_speech": 0, "within": 0, "least": None})


class Making(unittest.TestCase):
    def needed(self, *times):
        """For pieces of 80 ms that come at these times."""
        making = G.Making()
        for at in times: making.piece(PIECE, at)
        return round(making.needed, 3)

    def test_a_sentence_that_is_made_faster_than_it_is_heard_needs_nothing(self): self.assertEqual(self.needed(5, 5.05, 5.1, 5.15), 0)
    def test_slow_all_the_way(self): self.assertEqual(self.needed(5, 5.1, 5.2, 5.3), .06)
    def test_one_long_wait_after_a_fast_beginning(self): self.assertEqual(self.needed(5, 5.05, 5.1, 5.6, 5.65), .36)


if __name__ == "__main__": unittest.main()
