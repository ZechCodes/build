"""The microphone's sound comes in frames of any size, on time, late or many at once: `python -m unittest test_uneven`.

Voice asks something, the user says "don't" and goes on just before or just after voice has answered that. How the network cuts the sound
must never decide whether the "don't" belongs to the rest. Nor must a steady delay, which can't be seen from the sound, or how late the
words are written.
"""
import asyncio, base64, collections, functools, itertools, random, time, types, unittest

from lag import REMEMBERED
from stand_ins import in_a_moment
from test_crossing import BEGINS, KNOCK, REPEAT, SENTENCE, Speaker
from test_lone_no import A_QUESTION, Hesitates
from test_recovery import BLOCK

SIZES = 20, 40, 40, 60, 100, 200, 500, 1000   # Milliseconds in a frame.
BRIDGES = SIZES[:3]                           # Build's bridge sends no larger ones.
BUNCH = 12                                    # At most as many frames come at once.
MILLISECOND = 48                              # Bytes.
WRITTEN = .3, .5, 1, 2, 3, 3.6, 3.8, 4, 4.2, 4.5   # Seconds until the words are written.
START, REOPENED, LONG_AGO = "from the start", "since the microphone was opened again", "for longer than voice remembers"


def on_time(pick): return 0, 1
def late(pick): return pick.uniform(.05, 1), 1
def bunched(pick): return 0, pick.randint(2, BUNCH)


class Line:
    """Cuts sound into frames. `ways`: how a few of them come, one way after the other: how many seconds late, and how many at once."""

    def __init__(self, seed, ways=(on_time, late, bunched), sizes=SIZES):
        self.pick, self.ways, self.sizes = random.Random(seed), ways, sizes
        self.sound, self.under_way, self.size, self.left = b"", collections.deque(), 0, 0

    def cut(self, sound, now):
        """The frames that are full now, each with when it comes."""
        self.sound += sound
        while len(self.sound) >= (size := self.size or self.next_size()):
            if not self.left: self.left, (self.wait, self.together) = self.pick.randint(1, 15), self.pick.choice(self.ways)(self.pick)
            self.under_way.append((now + self.wait, self.together, self.sound[:size]))
            self.sound, self.size, self.left = self.sound[size:], 0, self.left - 1

    def next_size(self):
        self.size = self.pick.choice(self.sizes) * MILLISECOND
        return self.size

    @property
    def waiting(self): return len(self.sound) + sum(len(frame) for _, _, frame in self.under_way)

    def come(self, now):
        """In the order in which they were sent."""
        while self.under_way and self.under_way[0][0] <= now and len(self.under_way) >= self.under_way[0][1]:
            for _ in range(self.under_way[0][1]): yield self.under_way.popleft()[2]


class Unevenly(Hesitates):
    line, answered_at = None, None   # `answered_at`: when the user hears voice's answer to the "don't".

    async def sound(self, milliseconds, block):
        if not self.line: return await super().sound(milliseconds, block)
        await asyncio.sleep(max(0, self.next_at - time.monotonic()))
        self.next_at = time.monotonic() + BLOCK / 1000
        self.position += BLOCK
        self.line.cut(base64.b64decode(block["audio"]), self.now())
        for frame in self.line.come(self.now()): await self.mode.from_app(dict(block, audio=base64.b64encode(frame).decode()))

    def reached(self): return self.now() - (self.line.waiting / MILLISECOND / 1000 if self.line else 0)

    def listens(self):
        """Notes when the answer is heard."""
        sounded = self.mode.sounded
        def noted(request, at):
            if self.answered_at is None: self.answered_at = self.now() + at - time.monotonic()
            sounded(request, at)
        self.mode.sounded = noted

    def goes_on_with(self): return Speaker(REPEAT, self.now(), BEGINS["at once"], .7)

    async def goes_on(self, line, pause=None, after=None):
        """...`pause` seconds after the "don't", or `after` seconds after the answer."""
        await self.before_it(A_QUESTION)
        self.line = line
        self.listens()
        no = Speaker(SENTENCE[:1], self.now(), BEGINS["at once"], .7)
        while self.now() < no.ends + (pause or 0) or after is not None and (self.answered_at is None or self.now() < self.answered_at + after): await self.block(no)
        rest = self.goes_on_with()
        await self.says(rest)
        await self.for_seconds(14)
        return self.answered_at is None or rest.begins < self.answered_at, "sent" if self.sent_now() else "one" if self.is_one() else "asked" if self.asked_again() else "nothing"


class Steadily(Unevenly):
    """All sound comes equally late."""
    from_when = START
    slowly, pauses, rest = None, 0, None   # `slowly`: seconds until the words of the rest are written. `pauses`: how long after the first of them.

    def goes_on_with(self):
        self.rest = super().goes_on_with()
        self.rest.words[1:] = [(word, begins + self.pauses, ends + self.pauses) for word, begins, ends in self.rest.words[1:]]
        self.rest.ends += self.pauses
        return self.rest

    def is_written(self, begins, now):
        return begins <= now - self.slowly if self.slowly and self.rest and begins >= self.rest.begins else super().is_written(begins, now)

    async def before_it(self, what):
        if self.from_when == START: self.line = self.steady
        if self.from_when == LONG_AGO:
            await self.for_seconds(2)
            self.line = self.steady
            await self.for_seconds(REMEMBERED + 2)
        await super().before_it(what)
        if self.from_when == REOPENED:
            for opened in (False, True): await self.mode.from_app({"type": "edgeinstant.input.gate", "open": opened})

    async def goes_on(self, line, **when):
        self.steady = line
        return await super().goes_on(line, **when)


def outcome(line, writes=.5, kind=Unevenly, from_when=START, how=(), **when):
    async def talk():
        it = kind()
        for name, value in dict(how, writes=writes, from_when=from_when).items(): setattr(it, name, value)
        await it.asyncSetUp()
        try: return await it.goes_on(line, **when)
        finally: await it.asyncTearDown()
    with in_a_moment(): return asyncio.run(talk())


class Heard(Unevenly):
    """The microphone hears the answer, or somebody coughs as it begins."""
    coughs = False

    def level(self, now):
        if self.answered_at is None or now < self.answered_at + .1: return 0
        return KNOCK if (now < self.answered_at + .4 if self.coughs else self.playing()) else 0

    async def sounds(self, speaker):
        level = speaker.level if speaker else lambda _: 0
        await super().sounds(types.SimpleNamespace(level=lambda now: max(level(now), self.level(now))))


class InAnyOrder(unittest.TestCase):
    def test_what_had_begun_before_the_answer_is_never_sent_without_the_dont(self):
        for seed in range(40):
            pick = random.Random(seed)
            pause, writes = pick.uniform(.1, 3), pick.choice((.28, .5, .8, 1.9))
            with self.subTest(seed=seed, pause=pause, writes=writes):
                before, found = outcome(Line(seed, sizes=SIZES if seed % 2 else BRIDGES), writes, pause=pause)
                if before: self.assertNotEqual(found, "sent")

    def test_an_ordinary_request_is_carried_out_without_a_question(self):
        """...when it comes on time, and no sooner than somebody can have heard the answer. Between larger frames, a second without sound can look
        like a pause in it."""
        for seed in range(24):
            pick = random.Random(seed)
            after, writes, sizes = pick.uniform(.7, 3), pick.choice((.28, .5, .8)), SIZES if seed % 2 else SIZES[:-1]
            with self.subTest(seed=seed, after=after, writes=writes):
                before, found = outcome(Line(seed, [on_time], sizes), writes, after=after)
                self.assertFalse(before)
                self.assertIn(found, ("sent", "nothing") if seed % 2 else ("sent",))

    def test_a_sound_as_the_answer_begins_matters_only_for_a_few_seconds(self):
        """Its words might still come."""
        for coughs, writes in itertools.product((False, True), (.3, .8)):
            with self.subTest(coughs=coughs, writes=writes):
                self.assertEqual([outcome(Line(1, [on_time], [40]), writes, kind=Heard, how={"coughs": coughs}, after=after)[1] for after in (2, 5, 8, 15)], ["asked", *["sent"] * 3])


def equally_late(delay): return Line(1, [lambda _: (max(0, delay - .00001), 1)], [40])   # Rounding must not make it a frame more.


@functools.cache
def answered_after(delay):
    """Seconds from the end of the "don't" until the user hears the answer."""
    class Waits(Steadily):
        async def goes_on(self, line, **when):
            await super().goes_on(line, **when)
            return self.answered_at - self.speakers[-2].ends
    return outcome(equally_late(delay), kind=Waits, pause=6)


class EquallyLate(unittest.TestCase):
    def test_what_had_begun_before_the_answer_is_never_sent_without_the_dont(self):
        for from_when, delay, pause in itertools.product((START, REOPENED, LONG_AGO), (.36, .4), (1.4, 1.44, 1.48, 1.52, 1.56)):
            with self.subTest(from_when, delay=delay, pause=pause):
                before, found = outcome(equally_late(delay), kind=Steadily, from_when=from_when, pause=pause)
                if before: self.assertIn(found, ("one", "asked"))

    def around_the_answer(self, delay, writes, begins, pauses=0):
        """The user goes on `begins` seconds after the answer. `nothing`: the recogniser of these tests ended its text among the words."""
        with self.subTest(delay=delay, writes=writes, begins=begins, pauses=pauses):
            before, found = outcome(equally_late(delay), kind=Steadily, how={"slowly": writes, "pauses": pauses}, pause=answered_after(delay) + begins)
            if before: self.assertNotEqual(found, "sent")
            elif begins >= .7 and not delay: self.assertEqual(found, "sent")
            return before

    def also_when_the_words_are_written_late(self, delay):
        """...and when the user pauses after the first of them."""
        for writes, begins, pauses in itertools.product(WRITTEN, (-.28, -.2, -.12, -.04), (0, .4, .9)): self.assertTrue(self.around_the_answer(delay, writes, begins, pauses))

    def test_words_written_late_without_a_delay(self): self.also_when_the_words_are_written_late(0)
    def test_words_written_late_with_a_delay(self): self.also_when_the_words_are_written_late(.36)
    def test_words_written_late_with_the_longest_delay(self): self.also_when_the_words_are_written_late(.4)

    def test_and_what_begins_after_it_is_a_request_of_its_own(self):
        for delay, writes, begins in itertools.product((0, .36, .4), WRITTEN[::3], (.3, .72, 1)): self.assertFalse(self.around_the_answer(delay, writes, begins))


if __name__ == "__main__": unittest.main()
