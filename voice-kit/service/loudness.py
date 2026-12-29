"""How loud sound is, from 0 to 1."""
import array, collections, statistics

BLOCK = 1920   # Bytes in 40 ms.
SOUND = .003   # Less than this is silence.
SMOOTH = 5     # Blocks. The one in the middle counts, so a click is not a voice.


def loudness(sound):
    samples = array.array("h", sound)[::4]
    return (sum(x * x for x in samples) / len(samples)) ** .5 / 32768 if samples else 0.0


def loudest(sound):
    """The same for the loudest block of it, of every sample, as Parakeet measures whether there is any sound."""
    blocks = (array.array("h", sound[at:at + BLOCK]) for at in range(0, len(sound), BLOCK))
    return max(((sum(x * x for x in block) / len(block)) ** .5 / 32768 for block in blocks), default=0.0)


class Loudest:
    """How loud the loudest was that the user said since their last request was taken."""

    def __init__(self): self.peak, self.latest = 0.0, collections.deque([0.0] * SMOOTH, SMOOTH)

    def hear(self, loud):
        self.latest.append(loud)
        self.peak = max(self.peak, statistics.median_low(self.latest))

    def begin_again(self): self.peak = 0.0
