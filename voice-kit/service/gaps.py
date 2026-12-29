"""Sound without gaps: whole blocks for the bridge, and a count of what came too late."""
import time
from collections import deque

from line import BLOCK, PIECE, RATE

LONGEST = 1.5   # Seconds of sound that a sentence waits for at most before it begins.
MARGIN = .08
LEAST = .16     # Seconds in hand before a reply begins. On a busy computer the speech model is that late now and then.


async def whole(pieces, *, pad=True):
    """The same sound in whole blocks, with silence after the last. The bridge plays one block every 40 ms, so a short one leaves a gap."""
    size, most, rest = BLOCK * 2, PIECE * 2, b""
    async for piece in pieces:
        rest += piece
        while len(rest) >= size:
            some = min(most, len(rest) // size * size)
            yield rest[:some]
            rest = rest[some:]
    if rest: yield rest.ljust(size, b"\0") if pad else rest


class Making:
    """How much of a sentence should have been made before it began, for it to play without a gap."""

    def __init__(self): self.began, self.made, self.needed = None, 0.0, 0.0

    def piece(self, samples, now):
        if self.began is None: self.began = now
        self.needed = max(self.needed, now - self.began - self.made)
        self.made += samples / RATE


class Reserve:
    """A reply begins with a little sound in hand. When the speech model was too slow for one of the last sentences, the next ones wait
    until enough of them is made: a pause between sentences sounds better than one within a word."""

    def __init__(self): self.lately = deque(maxlen=4)

    def enough(self):
        needed = max((sound.needed for sound in self.lately), default=0)
        return min(LONGEST, max(LEAST, needed + MARGIN))

    async def filled(self, sound, left):
        """The pieces of `sound`. `left()`: seconds that are still to be heard of what was said before."""
        enough, held, made = self.enough(), [], 0.0
        self.lately.append(sound)
        async for piece in sound:
            held.append(piece)
            made += len(piece) / 2 / RATE
            if made + left() < enough: continue
            enough = 0
            for one in held: yield one
            held = []
        for one in held: yield one


class Gaps:
    """How late the pieces of one turn were, and what was behind: the speech model or the sending."""

    def __init__(self): self.pieces, self.late, self.least = 0, [], None

    def piece(self, reserve, waited, within):
        """`reserve`: seconds of sound that were still to be heard; below 0, nothing was. `waited`: how long the speech model was waited for."""
        self.pieces += 1
        if self.pieces == 1: return
        if within: self.least = min(reserve, reserve if self.least is None else self.least)
        if reserve < 0: self.late.append((-reserve, waited > -reserve / 2, within))

    def facts(self):
        """Counts and times only."""
        count = lambda which: sum(1 for late in self.late if which(late))
        return {"pieces": self.pieces, "late": len(self.late), "worst": round(max((late for late, _, _ in self.late), default=0), 3),
                "by_speech": count(lambda late: late[1]), "within": count(lambda late: late[2]), "least": self.least and round(self.least, 3)}


async def waits(pieces):
    """Each piece, with the time for which it was waited."""
    since = time.monotonic()
    async for piece in pieces:
        yield piece, time.monotonic() - since
        since = time.monotonic()
