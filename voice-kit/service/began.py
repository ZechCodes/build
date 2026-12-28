"""When the user began to speak, as the bridge is told: never later than they really did.

After sound was lost on the way, the bridge lets a request change something only if it began clearly after that. Parakeet writes its first
word a while after the sound of it, and where it is never quiet nothing shows how long. So this is the earliest that it can have been: when
there was last sound after a silence. If that is before the loss, nothing is sent, and voice asks for all of it again. What comes after
that question is known to be new, because voice doesn't ask while the user talks. `Onset` tells it so before there are any words.
"""
import collections, time

from near import SOUND

CLEAR = 1.0   # Words that come this many seconds of sound after voice asked again were said after it.
ONSET = 1.0   # Parakeet writes the first word .7 to .9 seconds after the user begins.
LOUDER = 2    # A voice begins where it is this many times as loud...
BEFORE = 10   # ...as the loudest of as many blocks (.4 s)...
RISING = 3    # ...with these in between, because a word can begin softly.


class Onset:
    """Did the sound go from quiet to loud a moment ago? Then the user may have begun to talk. Steady noise alone never does."""

    def __init__(self): self.past, self.at = collections.deque(maxlen=BEFORE + RISING), -ONSET

    def hear(self, loud):
        before = list(self.past)[:-RISING]
        if before and loud > max(SOUND, LOUDER * max(before)): self.at = time.monotonic()
        self.past.append(loud)

    def lately(self, late):
        """`late`: how many seconds later than usual words come."""
        return time.monotonic() - self.at < ONSET + late


class Began:
    def __init__(self):
        self.earliest = self.before = None   # Milliseconds: for the words since the last request was taken, and for those that were taken then.
        self.too_soon = self.was_too_soon = False   # Of the same words: did they come so soon after voice asked again that they may have been begun before?
        self.asked = None                    # Milliseconds, and seconds of sound that Parakeet had been given, when voice asked again.

    @property
    def at(self): return max(1, int(self.earliest or 0))

    def words(self, earliest, place):
        """There are words. Only the first count, which came from the sound up to `place` seconds."""
        if self.earliest is not None: return
        self.too_soon = bool(self.asked) and place < self.asked[1] + CLEAR
        self.earliest = max(earliest, self.asked[0]) if self.asked and not self.too_soon else earliest

    def go_on(self):
        """They are the rest of what was taken last."""
        if self.before is not None: self.earliest = min(self.earliest, self.before)
        self.too_soon |= self.was_too_soon

    def take(self):
        self.before, self.earliest = self.earliest, None
        self.was_too_soon, self.too_soon = self.too_soon, False

    def ask_again(self, milliseconds, place): self.asked = milliseconds, place

    def came_late(self, place):
        """Much sound came at once, so what is in it may have been said before voice asked."""
        if self.asked: self.asked = self.asked[0], max(place, self.asked[1])
