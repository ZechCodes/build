"""The recogniser goes on with the same text until nobody has said a word for three seconds: `python -m unittest test_one_text`.

So the words of a request may stand behind others that voice didn't use. If those were the user's, the rest of "don't tell Paper Mill to run the
tests" is the opposite of what they said. Either all of it is used, or nothing.
"""
import asyncio, itertools, random, unittest

import dory_words as D
from asks_again import ENDLESS
from ears import Nemotron
from stand_ins import in_a_moment
from test_crossing import BEGINS, GAP, NOISE, REPEAT, ROOM, SENTENCE, Crossing, Speaker

REST = 3.0       # Seconds without a new word after which the recogniser ends a text.
A_WORD = .24     # Seconds that voice takes for a word...
COMES_BACK = .8  # ...and after which the recogniser has written it.


def sentence_of(speaker, count): return " ".join(word for word, _, _ in speaker.words[:count]).lower()


class Hesitant(Speaker):
    """Stops for `breath` seconds after the n-th word."""

    def __init__(self, begins, after, breath, first=.7, sentence=SENTENCE):
        super().__init__(sentence, begins, BEGINS["at once"], first)
        self.words = self.words[:after] + [(word, begin + breath, end + breath) for word, begin, end in self.words[after:]]
        self.ends += breath


class OneText(Crossing):
    """`echoes`: does the microphone hear what voice says?"""
    echoes = False

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.newest, self.says_until, self.playing, self.come_back, self.speakers = 0, 0, None, [], []
        self.replies |= {"Tell paper mill": self.replies["Tell Paper Mill"], "mira": 'send("Paper Mill", "Stop.")'}

    def says_itself(self):
        """Each word that voice says, and when it does."""
        saying = self.mode.voice.now if self.mode.voice.playing else None
        if saying is self.playing or not saying: return
        self.playing, begins, words = saying, max(self.now(), self.says_until), self.hears(saying.text)
        self.says_until = begins + len(words) * A_WORD
        self.come_back += [(word, begins + n * A_WORD) for n, word in enumerate(words) if word]

    def hears(self, text):
        """What the recogniser makes of each word of it; nothing where it isn't heard."""
        return text.split()

    def recognised(self):
        """All words since the last end mark, in the order in which they were said."""
        words = [(begin, word) for word, begin in self.come_back if self.since <= begin <= self.now() - COMES_BACK] if self.echoes else []
        words += [(begin, word) for speaker in self.speakers for word, begin, _ in speaker.words if self.since <= begin <= self.now() - speaker.first]
        return Nemotron.read(" ".join(word for _, word in sorted(words, key=lambda one: one[0])))[0]

    def in_a_word(self): return any(begin <= self.now() <= begin + speaker.first for speaker in self.speakers for _, begin, _ in speaker.words)

    async def block(self, speaker=None):
        if speaker and speaker not in self.speakers: self.speakers.append(speaker)
        await self.sounds(self.speakers[-1] if self.speakers else None)
        self.says_itself()
        words = self.recognised()
        if words != self.written:
            self.written, self.newest = words, self.now()
            self.helpers.listener(words, False)
        elif words and self.now() >= self.newest + REST and not self.in_a_word():
            self.helpers.listener(words, True)
            self.written, self.since = "", self.now()

    def is_answered(self, words):
        """Was this a request of its own? Then what follows the answer is another one, as in any conversation."""
        return any(what == "heard" and facts["text"].rstrip(".").lower() == words for what, facts in self.kept)

    async def for_seconds(self, seconds):
        end = self.now() + seconds
        while self.now() < end: await self.block()

    async def is_asked_again(self, into, after, breath):
        """The question begins `into` seconds after the sentence, unless voice waits. The sentence has a breath in it."""
        self.slowly(3 + into)
        await self.for_seconds(4.8)
        await self.sound(320)
        self.helpers.behind = 5.12
        await self.until_quiet(lambda: D.MISSED in self.helpers.spoken)
        speaker = Hesitant(self.now() + 3, after, breath)
        while self.now() < speaker.ends + 3.5: await self.block(speaker)
        if self.is_answered(sentence_of(speaker, after)): return
        self.assertEqual(self.sent(), [])
        await self.until_quiet(lambda: self.asked_times() and not self.mode.voice.busy and not self.mode.hearing.lost, most=60)
        await self.for_seconds(.4)
        self.assertEqual(self.sent(), [])
        await self.block(Speaker(REPEAT, self.now(), BEGINS["at once"], .7))
        await self.until_quiet(self.sent)
        self.assertEqual(self.sent(), [set()])


class Television(OneText):
    """Its words never pause for long, so the recogniser doesn't end the text."""

    async def comes_on(self, seconds): self.speakers.append(Speaker([("chatter", .4)] * round(seconds / (.4 + GAP)), self.now() + .1, BEGINS["at once"], .7))

    async def test_voice_asks_again_and_then_hears(self):
        """Nothing of it is sent, neither before it asks the first time nor after that."""
        self.slowly(.6)
        await self.for_seconds(4.8)
        await self.sound(320)
        await self.comes_on(50)
        self.helpers.behind = 5.12
        await self.until_quiet(self.asked_times, most=ENDLESS + 3)
        await self.until_quiet(lambda: self.asked_times() == 2, most=2 * ENDLESS)
        self.assertEqual((self.count("request"), self.facts("asked_again")[-1]), (0, {"certain": False}))
        await self.until_quiet(lambda: self.now() > self.speakers[-1].ends and not self.mode.hearing.lost and not self.mode.voice.busy, most=60)
        await self.for_seconds(.4)
        self.assertEqual((self.count("request"), self.sent()), (0, []))
        await self.block(Speaker(REPEAT, self.now(), BEGINS["at once"], .7))
        await self.until_quiet(self.sent)
        self.assertEqual(self.sent(), [set()])


class DeafToo(OneText):
    """Voice never notices that somebody talks, so the question comes at once."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        talk = self.mode.hearing.talk
        talk.goes_on, talk.quiet_for = lambda *_: False, lambda *_: 0


BREATHS = 0, .6, 1.2, 1.8, 2.4, 3.0
MIXES = list(itertools.product((OneText, DeafToo), (ROOM, NOISE), (False, True), range(-1000, 2600, 200), range(1, len(SENTENCE)), BREATHS))
LATER = [mix for mix in itertools.product((DeafToo,), (ROOM, NOISE), (False, True), range(-5000, -1000, 200), range(1, 4), BREATHS)]
# Voice is certain that nobody talks, but they go on with the sentence before `GOES_ON` seconds have passed.
LONGER = list(itertools.product((OneText,), (ROOM, NOISE), (False, True), range(1000, 3800, 200), range(1, 4), (3.2, 3.6, 3.9)))


async def one(kind, method, *how, **about):
    crossing = kind()
    for name, value in about.items(): setattr(crossing, name, value)
    await crossing.asyncSetUp()
    try: await getattr(crossing, method)(*how)
    finally: await crossing.asyncTearDown()


class AfterTheQuestion(unittest.TestCase):
    def check(self, kind, room, echoes, into, after, breath):
        with self.subTest(kind=kind.__name__, room=room, echoes=echoes, into=into, after=after, breath=breath), in_a_moment():
            asyncio.run(one(kind, "is_asked_again", into / 1000, after, breath, room=room, echoes=echoes))

    def test_what_is_left_of_a_sentence_with_a_breath_in_it_is_not_sent(self):
        for mix in random.Random(1).sample(MIXES, 16) + random.Random(2).sample(LATER, 16) + random.Random(3).sample(LONGER, 8): self.check(*mix)


if __name__ == "__main__": unittest.main()
