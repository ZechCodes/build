"""The microphone's sound comes in frames of any size, on time, late or many at once: `python -m unittest test_uneven`.

Voice asks something, the user says "don't" and goes on just before or just after voice has answered that. How the network cuts the sound
must never decide whether the "don't" belongs to the rest. Nor must a steady delay, which can't be seen from the sound.
"""
import asyncio, base64, collections, itertools, random, time, unittest

from lag import REMEMBERED
from stand_ins import in_a_moment
from test_crossing import BEGINS, REPEAT, SENTENCE, Speaker
from test_lone_no import A_QUESTION, Hesitates
from test_recovery import BLOCK

SIZES = 20, 40, 40, 60, 100, 200, 500, 1000   # Milliseconds in a frame.
BRIDGES = SIZES[:3]                           # Build's bridge sends no larger ones.
BUNCH = 12                                    # At most as many frames come at once.
MILLISECOND = 48                              # Bytes.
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

    async def goes_on(self, line, pause=None, after=None):
        """...`pause` seconds after the "don't", or `after` seconds after the answer."""
        await self.before_it(A_QUESTION)
        self.line = line
        self.listens()
        no = Speaker(SENTENCE[:1], self.now(), BEGINS["at once"], .7)
        while self.now() < no.ends + (pause or 0) or after is not None and (self.answered_at is None or self.now() < self.answered_at + after): await self.block(no)
        rest = Speaker(REPEAT, self.now(), BEGINS["at once"], .7)
        await self.says(rest)
        await self.for_seconds(14)
        return self.answered_at is None or rest.begins < self.answered_at, "sent" if self.sent_now() else "one" if self.is_one() else "asked" if self.asked_again() else "nothing"


class Steadily(Unevenly):
    """All sound comes equally late."""
    from_when = START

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


def outcome(line, writes=.5, kind=Unevenly, from_when=START, **when):
    async def talk():
        it = kind()
        it.writes, it.from_when = writes, from_when
        await it.asyncSetUp()
        try: return await it.goes_on(line, **when)
        finally: await it.asyncTearDown()
    with in_a_moment(): return asyncio.run(talk())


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


class EquallyLate(unittest.TestCase):
    def test_what_had_begun_before_the_answer_is_never_sent_without_the_dont(self):
        for from_when, delay, pause in itertools.product((START, REOPENED, LONG_AGO), (.36, .4), (1.4, 1.44, 1.48, 1.52, 1.56)):
            with self.subTest(from_when, delay=delay, pause=pause):
                line = Line(1, [lambda _: (delay - .00001, 1)], [40])   # Rounding must not make it a frame more.
                before, found = outcome(line, kind=Steadily, from_when=from_when, pause=pause)
                if before: self.assertIn(found, ("one", "asked"))


if __name__ == "__main__": unittest.main()
