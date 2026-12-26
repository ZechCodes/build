"""Sound without gaps: whole blocks for the bridge, and a count of what came too late."""
import time

from line import BLOCK, PIECE


async def whole(pieces):
    """The same sound in whole blocks, with silence after the last. The bridge plays one block every 40 ms, so a short one leaves a gap."""
    size, most, rest = BLOCK * 2, PIECE * 2, b""
    async for piece in pieces:
        rest += piece
        while len(rest) >= size:
            some = min(most, len(rest) // size * size)
            yield rest[:some]
            rest = rest[some:]
    if rest: yield rest.ljust(size, b"\0")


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
