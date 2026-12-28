"""Says one sentence after another, and knows how much of each was heard."""
import asyncio, time

from chime import Chime
from gaps import Gaps, Reserve, waits, whole
from line import BLOCK, RATE
from transcript import words_of

PACE = 15  # Characters said in a second, for a sentence whose sound isn't finished yet.
LEAD = 2   # Blocks of silence before a reply. The app plays the first block as soon as it has it, so what is late falls into these, and the speech model gets ahead.
SOON = .5  # Seconds by which that guess, and the time at which a word is played, may be out.
QUICK = 25 # The most. Our own echo is looked for in what this may have reached: one that was looked for too early stopped the reply.
FAR = 1.0  # The same for our own echo. In a list of ten seconds the guess was up to .75 s behind.


class Saying:
    def __init__(self, text, sound, message=None, gate=None, first=None, hold=None):
        self.text, self.sound, self.message, self.gate, self.first, self.hold = text, sound, message, gate, first, hold
        self.turn, self.at, self.whole = None, 0, False
        self.request = None   # What the user asked that this belongs to.
        self.out = None       # What was played of it before it was cut off.
        self.dropped = False  # It is out of date, and had no sound yet.

    def heard(self, turn, samples, pace=PACE):
        """The words of this sentence that were heard when `samples` of `turn` were."""
        if self.turn is not turn: return self.text if self.whole else ""
        length = self.sound.samples if self.whole else max(self.sound.samples, len(self.text) / pace * RATE)
        share = (samples - self.at) / length if length else 1
        if share > .97: return self.text
        reached = max(0, int(share * len(self.text)))
        return self.text if reached >= len(self.text) else self.text[:reached + 1].rpartition(" ")[0]


class Voice:
    def __init__(self, line, speak, note=lambda event, **facts: None):
        self.line, self.speak, self.note, self.words = line, speak, note, words_of(note)
        self.gaps = Gaps()     # In this turn's sound.
        self.reserve = Reserve()
        self.waiting, self.now, self.lately = [], None, []   # `lately`: what this turn has said, newest last.
        self.news, self.ended_at = asyncio.Event(), 0.0
        self.chiming = False   # What is playing is only a chime, which isn't speech: it has no echo, can't be interrupted and isn't remembered.
        self.talking = asyncio.create_task(self.talk())

    @property
    def playing(self): return self.line.turn is not None and not self.chiming

    @property
    def busy(self): return bool(self.line.turn or self.waiting or self.now)

    def maybe_said(self):
        """What an echo may have of what was said. A sentence that was cut off ends in "…", so the next one is known to begin there."""
        return self.said(within=FAR, pace=QUICK, cut="…")

    def said(self, last=False, within=SOON, pace=PACE, cut=""):
        """What has been said lately, up to the words that are being played. `last`: only for the last request that got a reply."""
        turn, played = self.line.turn, self.so_far(within)
        def words(saying):
            if saying.out is not None and not last: return saying.out and saying.out + cut
            return saying.heard(turn, played, pace) if turn else saying.text
        return " ".join(words(saying) for saying in self.lately if not last or saying.request is self.lately[-1].request)

    def so_far(self, within=SOON):
        """How many samples of this turn have been played, or will be `within` so many seconds."""
        return self.line.turn and self.line.turn.samples - max(0.0, self.line.left() - within) * RATE

    @property
    def to_say(self): return any(saying.text for saying in (self.now, *self.waiting) if saying)

    def say(self, text, message=None, gate=None, first=None, hold=None):
        """`gate()` is waited for before the sentence begins, and `hold()` once more when its first sound is there and would go out.
        `first(at)` is called when that goes out, to be heard at `at`."""
        saying = Saying(text, self.speak(text), message, gate, first, hold)
        self.waiting.append(saying)
        self.news.set()
        return saying

    def drop(self, saying):
        """It isn't said after all, unless it has begun. Returns whether that was in time."""
        saying.dropped = saying not in self.lately
        return saying.dropped

    def chime(self, sound):
        """Before anything that is still to be said."""
        self.waiting.insert(0, Saying("", Chime(sound)))
        self.news.set()

    async def talk(self):
        while True:
            while not self.waiting:
                self.news.clear()
                try: await asyncio.wait_for(self.news.wait(), max(.01, self.line.left()) if self.line.turn else None)
                except asyncio.TimeoutError:
                    if not self.line.left(): await self.end_turn()
            self.now = self.waiting.pop(0)
            await self.play(self.now)
            self.now = None

    async def play(self, saying):
        if saying.gate and not self.line.turn: await saying.gate()
        async for piece, waited in waits(whole(self.reserve.filled(saying.sound, self.line.left) if saying.text else saying.sound)):
            if saying.hold and saying not in self.lately: await saying.hold()
            if saying.dropped: return saying.sound.stop()
            if saying.text and not self.line.turn: await self.line.play(bytes(LEAD * BLOCK * 2))
            self.chiming = not saying.text and (self.chiming or not self.line.turn)
            begins = saying.text and saying not in self.lately
            if begins:
                self.lately = [*self.lately[-8:], saying]
                self.words("said", text=saying.text)
            self.gaps.piece(self.line.until - time.monotonic(), waited, not begins)
            await self.line.play(piece)
            if begins:
                saying.turn, saying.at = self.line.turn, self.line.turn.samples - len(piece) // 2
                if saying.first: saying.first(self.line.until - len(piece) / 2 / RATE)
        saying.whole = True

    def played(self):
        """The turn is over."""
        gaps, self.gaps = self.gaps, Gaps()
        if gaps.pieces and not self.chiming: self.note("played", **gaps.facts())

    async def end_turn(self):
        self.played()
        if not self.chiming: self.ended_at = time.monotonic()
        self.chiming = False
        await self.line.finish()

    def interrupt(self, by_app=False):
        """Stops at once and drops the rest. Returns a coroutine for [(saying, words heard)] of what was cut short or never begun."""
        turn, cut = self.line.turn, [s for s in (self.now, *self.waiting) if s]
        cut = [s for s in self.lately if s.turn is turn and turn and s not in cut] + cut
        self.talking.cancel()
        self.played()
        for saying in cut:
            saying.sound.stop()
            saying.out = saying.heard(turn, self.so_far()) if turn else ""
        self.waiting, self.now, self.ended_at, self.chiming = [], None, time.monotonic(), False
        stopped = self.line.stop(by_app)
        self.talking = asyncio.create_task(self.talk())
        async def told():
            samples = await stopped
            return [(saying, saying.heard(turn, samples)) for saying in cut]
        return told()

    async def close(self):
        self.talking.cancel()
        await asyncio.gather(self.talking, return_exceptions=True)
