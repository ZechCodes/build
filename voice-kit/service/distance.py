"""Does what is said come from further away than the user usually is? It may be a television or somebody else, or the user across the room.

Dory is told, and decides what to make of it. Nothing is held back, stopped or left out because of it.
"""
import collections, statistics

from loudness import SOUND

SHARE = .35     # It is from further away below this share of the user's loudness. Almost none of their own requests are.
REQUESTS = 5    # That is how loud the last requests were that got an answer. A television may have made one, so the one in the middle counts.


class Distance:
    def __init__(self): self.answered = collections.deque(maxlen=REQUESTS)

    def is_further(self, loud): return SOUND <= loud < SHARE * statistics.median_high(self.answered or [0.0])

    def was_answered(self, loud):
        if loud >= SOUND: self.answered.append(loud)
