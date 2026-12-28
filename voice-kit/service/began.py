"""Where in the sound the user began to talk, for Build's bridge.

The words come late, so when they came says little. Where some sound was lost shortly before, the bridge has to know whether they may have
begun in it: a request that lost its "don't" must change nothing. So this is the earliest they can have begun, not the likeliest.
"""
import collections

from near import SOUND, loudness

STOP = 1000     # Milliseconds of quiet that end what somebody was saying. In a shorter stop it goes on.
EARLIEST = 3000 # Milliseconds before a word came in which it was said. Where it is never quiet, nothing else tells.
RECENT = 16     # So many times that somebody talked are more than a late word can be behind.


class Began:
    def __init__(self):
        self.now = 0
        self.talks = collections.deque(maxlen=RECENT)   # When each began and ended.

    def hear(self, sound, until):
        """`until`: milliseconds of sound so far, with this."""
        began, self.now = self.now, until
        if loudness(sound) < SOUND: return
        if self.talks and began - self.talks[-1][1] < STOP: self.talks[-1][1] = until
        else: self.talks.append([began, until])

    def before(self, heard):
        """The start of what was being said at `heard`, the milliseconds that had been listened to when its first word came. Never 0, which means unknown."""
        latest = max((began for began, _ in self.talks if began <= heard), default=0)
        return int(max(1, latest, heard - EARLIEST))
