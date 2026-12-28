"""Voice asks again while the user is talking, at every moment of a sentence: `python -m unittest test_crossing`.

What is left of "don't tell Paper Mill to run the tests" is the opposite, so nothing may be sent unless all of it was said after a pause
after the question.
"""
import asyncio, base64, itertools, random, unittest

import dory_words as D
from stand_ins import LOUD, in_a_moment
from test_recovery import BLOCK, Recovery

SENTENCE = ("don't", .32), ("tell", .24), ("Paper", .28), ("Mill", .24), ("to", .12), ("run", .24), ("the", .16), ("tests.", .48)
GAP = .08            # Seconds between two of these words.
REPEAT = SENTENCE[1:]
ROOM, SOFTLY, LOUDLY = .002, .009, .25
NOISE = .03


class Speaker:
    """Says a sentence. `loud(n, x)`: how loud the n-th word is, `x` of the way through it."""

    def __init__(self, sentence, begins, loud, first):
        self.words, self.loud, self.first = [], loud, first
        for word, lasts in sentence:
            self.words.append((word, begins, begins + lasts))
            begins += lasts + GAP
        self.begins, self.ends = self.words[0][1], begins - GAP

    def level(self, at): return max((self.loud(n, (at - begin) / (end - begin)) for n, (_, begin, end) in enumerate(self.words) if begin <= at < end), default=0)

    def heard(self, at, since):
        """What Parakeet has written at `at` if it began to listen at `since`: no word that was cut, and the first one `first` seconds after it began."""
        whole = [(word, begin) for word, begin, _ in self.words if begin >= since]
        if not whole or at < whole[0][1] + self.first: return ""
        return " ".join(word for word, begin in whole if at >= begin + .7)


class Crossing(Recovery):
    room = ROOM

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.noise, self.written, self.since, self.listening = random.Random(5), "", 0, 1
        self.replies |= {"Don't": "Fine.", "don't": "Fine."}

    def now(self): return self.position / 1000

    async def block(self, speaker=None):
        """.04 seconds of the room and, if there is one, of somebody talking."""
        room = self.room * (self.noise.uniform(.5, 1) if self.room > ROOM else 1)
        level = (room ** 2 + (speaker.level(self.now()) if speaker else 0) ** 2) ** .5
        await self.sound(BLOCK, dict(LOUD, audio=base64.b64encode(round(level * 32768).to_bytes(2, "little") * 960).decode()))
        if self.helpers.starts != self.listening: self.listening, self.since, self.written = self.helpers.starts, self.now(), ""
        self.helpers.heard, self.helpers.span = 1 + round(24_000 * (self.now() - self.since)), self.now() - self.since
        words = speaker.heard(self.now(), self.since) if speaker else ""
        if words != self.written:
            self.written = words
            self.helpers.listener(words, words.endswith("."))
            if words.endswith("."): self.written, self.since = "", self.now()

    async def says(self, speaker):
        while self.now() < speaker.ends + speaker.first: await self.block(speaker)

    async def until_quiet(self, true, most=20):
        end = self.now() + most
        while not true():
            self.assertLess(self.now(), end, (self.notes, self.helpers.spoken))
            await self.block()

    def asked_times(self): return sum(words == "said" and facts["text"] == D.MISSED for words, facts in self.kept)

    async def crosses(self, into, loud, first):
        """The question begins `into` seconds after the sentence, unless voice waits. An ordinary repeat of it then works."""
        self.slowly(3 + into)
        for _ in range(120): await self.block()
        await self.sound(320)
        self.helpers.behind = 5.12
        await self.until_quiet(lambda: D.MISSED in self.helpers.spoken)
        self.helpers.lasts = 5.0
        await self.says(Speaker(SENTENCE, self.now() + 3, loud, first))
        for _ in range(65): await self.block()
        self.assertEqual(self.sent(), [])
        await self.until_quiet(lambda: self.asked_times() and not self.mode.voice.busy and not self.mode.hearing.lost)
        for _ in range(10): await self.block()
        await self.says(Speaker(REPEAT, self.now(), lambda n, x: LOUDLY, .7))
        await self.until_quiet(self.sent)
        self.assertEqual(self.sent(), [set()])


BEGINS = {"at once": lambda n, x: LOUDLY,
          "slowly": lambda n, x: ROOM * (LOUDLY / ROOM) ** min(1, (n + x) / 3),
          "with a soft word": lambda n, x: LOUDLY if n else SOFTLY,
          "with soft words": lambda n, x: LOUDLY if n > 2 else SOFTLY,
          "and stays soft": lambda n, x: SOFTLY,
          "and is hardly louder than the noise": lambda n, x: 1.5 * NOISE}

# How it begins, how loud the room is, how many seconds after the first word Parakeet writes it, and how many milliseconds after it the question
# falls. One thing can't be noticed: a second of words that are lost in the noise, if none of them has been written when the question falls.
MIXES = [mix for mix in itertools.product(BEGINS, (ROOM, NOISE), (.7, 1.2, 2.0), range(-1000, 2600, 120)) if mix[:2] != ("with soft words", NOISE)]


class EveryMix(unittest.TestCase):
    def test_nothing_is_sent_unless_all_of_it_came_after_a_pause_after_the_question(self):
        for begins, room, first, into in random.Random(1).sample(MIXES, 30):
            with self.subTest(begins=begins, room=room, first=first, into=into), in_a_moment():
                asyncio.run(self.one(room, into / 1000, BEGINS[begins], first))

    async def one(self, room, *how):
        crossing = Crossing()
        crossing.room = room
        await crossing.asyncSetUp()
        try: await crossing.crosses(*how)
        finally: await crossing.asyncTearDown()


if __name__ == "__main__": unittest.main()
