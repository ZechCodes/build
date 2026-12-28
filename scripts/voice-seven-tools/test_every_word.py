"""Every word that the user says gets to Dory, in order, or voice asks for all of it again: `python -m unittest test_every_word`.

Each of their words is one that nobody else says, so the test needs to know nothing about how voice tells them from its own. A request that
begins behind a missing word may be the opposite of what they said.
"""
import asyncio, itertools, random, unittest

import dory_words as D
from build_side import folded
from ears import Nemotron
from stand_ins import in_a_moment
from test_beside_echo import REPLIES, BesideEcho, Paced, spoken
from test_one_text import A_WORD, BEGINS, COMES_BACK, OneText, Speaker
from unclear import BOTH_TALKED

FIRST = "don't", "never", "please don't", "do not", "not", "wait", "close"
REST = "paint", "Juniper's", "walnuts", "purple", "yesterday."
GAPS = 0, .5, 1.5, 3
AFTER, AROUND, BETWEEN = "after ours", "around the rest of ours", "between two of ours"


def said_by(speaker): return [folded(word).strip(".") for word, _, _ in speaker.words]


class Marked(OneText):
    """`utterances`: the words of each sentence of the user's."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.utterances = []

    def given(self):
        """The words of all requests that voice remembers, as Dory was given them."""
        return [folded(m["content"]).replace(".", " ").split() for m in self.mode.memory.messages if m["role"] == "user"]

    def check_words(self):
        words = [word for request in self.given() for word in request]
        for utterance in self.utterances:
            at, missing = -1, [word for word in utterance if word not in words]
            if missing: self.assertTrue(self.is_asked(), f"{missing} is missing, and nobody was asked: {self.requests()}")
            used = [word for word in utterance if word in words]
            self.assertEqual(used, utterance[:len(used)], f"the beginning is missing: {self.requests()}")
            for word in used:
                self.assertIn(word, words[at + 1:], f"not in order: {self.requests()}")
                at = words.index(word, at + 1)

    def is_asked(self): return any(what == "said" and facts["text"] in (D.MISSED, D.MISSED_THE_BEGINNING, BOTH_TALKED) for what, facts in self.kept)

    def requests(self): return [facts["text"] for what, facts in self.kept if what == "heard"]


class BesideOurs(Marked, BesideEcho):
    """The user's words are after an echo that stops anywhere, or around the rest of it, or between two of our words."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.goes_on_at, self.later = float("inf"), 0

    def recognised(self):
        """Words that the user says together are written together."""
        words = [(begin + (self.later if begin > self.goes_on_at else 0), COMES_BACK, word) for word, begin in self.come_back]
        words += [(begin, speaker.first, word) for speaker in self.speakers for word, begin, _ in speaker.words]
        return Nemotron.read(" ".join(word for begin, takes, word in sorted(words) if self.since <= begin <= self.now() - takes))[0]

    async def is_told(self, reply, heard, wrong, first, where, gap):
        """`heard`: how many of our words come back. `wrong`: which of them is misheard, and as what."""
        self.reply, self.span, self.wrong = reply, (0, heard), dict([wrong] if wrong else [])
        self.replies |= {"What is new": reply, "": "Fine."}
        for _ in range(100): await self.block()
        asks = Speaker(spoken("What", "is", "new?"), self.now(), BEGINS["at once"], .7)
        while not self.mode.voice.playing: await self.block(asks)
        ends, middle = (self.now() + words * A_WORD + .1 for words in (heard, heard // 2))
        begin, rest = ((first.split(), REST) if where != BETWEEN else ([*first.split(), *REST], ()))
        begins = Speaker(spoken(*begin), ends if where == AFTER else middle, BEGINS["at once"], .7)
        if where != AFTER: self.goes_on_at, self.later, ends = middle, begins.ends - middle, ends + begins.ends - middle
        self.utterances.append([folded(word).strip(".") for word in (*begin, *rest)])
        await self.says(begins)
        if rest: await self.says(Speaker(spoken(*rest), max(self.now(), ends, begins.ends + gap), BEGINS["at once"], .7))
        await self.for_seconds(9)
        self.check_words()


# What the recogniser has written, and what it makes of it later.
WRITTEN = (("What is new in version 1", "What is new in version 1.2"), ("What is new", "What is new?"), ("What is new to day", "What is new today"),
           ("What is new today", "What is new to day"), ("What is new for pa", "What is new for paper"), ("What is new in two", "What is new in 2"),
           ("What is new in plum sink", "What is new in plums sync"), ("What is new with that", "What is new with hats"), ("What is new for no", "What is new for notes"),
           ("What is new", "What is knew"), ("What is new for the bee", "What is new for Phoebe"), ("What is new for one", "What is new for a while"))
SENDS = [(old.replace("What is new", "Tell Paper Mill what is new"), new.replace("What is", "Tell Paper Mill what is")) for old, new in WRITTEN]


class WrittenAnew(Marked):
    """The recogniser writes the last words of a request differently, with the next ones of the user's behind them."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.helpers.lengths, self.anew = Paced(), None
        self.replies = self.helpers.replies
        self.replies.clear()
        self.replies |= {"Tell Paper Mill what": 'send("Paper Mill", "What is new?")', "Result of": "Fine.", "What is": "Mira is done with the landing page.", "": "Fine."}

    def recognised(self):
        words = " ".join(word for speaker in self.speakers for word, begin, _ in speaker.words if self.since <= begin <= self.now() - speaker.first)
        return words.replace(*self.anew, 1) if self.anew else words

    def writes_anew(self, how, first, already):
        """`already`: how many of the next words it has written."""
        self.anew = how
        words = spoken(*first.split(), *REST)
        speaker = Speaker(words, self.now() - .7 - (already - 1) * .32 - .01, BEGINS["at once"], .7)
        self.utterances.append([folded(word).strip(".") for word, _ in words])
        self.speakers.append(speaker)
        self.written, self.newest = self.recognised(), self.now()
        self.mode.on_words(self.written, False)

    def just_before(self, name, *what):
        """Before the method of that name does anything."""
        method, todo = getattr(self.mode, name), [what]
        def first(*args, **more):
            if todo: self.writes_anew(*todo.pop())
            return method(*args, **more)
        setattr(self.mode, name, first)
        return lambda: not todo

    async def is_told(self, how, first, already, moment):
        """`moment`: the method before which it happens, or how many seconds after the words."""
        done = self.just_before(moment, how, first, already) if isinstance(moment, str) else None
        for _ in range(100): await self.block()
        asks = Speaker(spoken(*how[0].split()), self.now(), BEGINS["at once"], .7)
        await self.says(asks)
        if done: await self.until_quiet(done)
        else:
            await self.for_seconds(moment)
            self.writes_anew(how, first, already)
        await self.for_seconds(9)
        self.check_words()


def cut_off():
    """Echoes that stop after every word, with each word misheard in turn."""
    for reply in REPLIES:
        words = reply.split()
        for heard in range(1, len(words) + 1):
            yield reply, heard, None
            for n in range(heard):
                for wrong in ("wobble", words[n].strip(".,")[:-1] + "x"): yield reply, heard, (n, wrong)


# Between two of our words only those that change what the user wants are never taken for a misheard one of ours. "Close" is none of them.
PLACES = [(first, where, gap) for first in FIRST for where in (AFTER, AROUND, BETWEEN) for gap in GAPS if first != "close" or where == AFTER]
ECHOES = [(BesideOurs, *echo, *place) for echo in cut_off() for place in PLACES]
MOMENTS = "sounded", 0, .3, .6, .9, 1.2, 1.5, 2, 2.5
REWRITTEN = [(WrittenAnew, *mix) for asked, moments in ((WRITTEN, MOMENTS), (SENDS, ("call", *MOMENTS))) for mix in itertools.product(asked, FIRST, range(4), moments)]


async def one(kind, *mix):
    talk = kind()
    await talk.asyncSetUp()
    try: await talk.is_told(*mix)
    finally: await talk.asyncTearDown()


class EveryWord(unittest.TestCase):
    def check(self, mixes):
        for mix in mixes:
            with self.subTest(mix=mix[1:]), in_a_moment(): asyncio.run(one(*mix))

    def test_beside_an_echo(self): self.check(random.Random(1).sample(ECHOES, 30))

    def test_behind_words_that_are_written_anew(self): self.check(random.Random(1).sample(REWRITTEN, 30))


if __name__ == "__main__": unittest.main()
