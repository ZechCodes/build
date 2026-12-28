"""How far Parakeet is behind the user, and what to do when a busy computer leaves it too far behind. And how late the sound itself comes."""
import collections, math, time

from helpers import CAUGHT_UP

USUAL = .5       # Parakeet is this many seconds behind when all is well.
BEHIND = 5.0     # Sound older than this is of no use any more, so it is dropped.
PATIENCE = 10.0  # Seconds that it has for that, before the conversation ends.
GAP = 1.5        # The bridge gives no sound that is later than this. So the microphone gave none for a while.
REMEMBERED = 60  # Seconds for which it is known how soon sound can come.
TOO_FAR = "Parakeet can't keep up"


class Lag:
    def __init__(self, helpers):
        self.helpers, self.worst, self.losses, self.lost_at = helpers, 0.0, 0, None

    def lost(self):
        """Drops what waits when that has become too much. Returns how many seconds of sound were dropped now."""
        behind, dropped = self.helpers.waited, self.helpers.behind
        self.worst = max(self.worst, behind)
        if behind > BEHIND:
            if self.lost_at is None: self.lost_at, self.losses = time.monotonic(), self.losses + 1
            self.helpers.start_again()
        elif self.lost_at and behind <= CAUGHT_UP and self.helpers.heard: self.lost_at = None
        if self.lost_at and time.monotonic() - self.lost_at > PATIENCE: raise RuntimeError(TOO_FAR)
        return dropped if behind > BEHIND else 0


class Arrival:
    """How soon the microphone's sound comes. What is on its way can't be seen, but once some came sooner, all that came before was late."""

    def __init__(self):
        self.seconds = 0.0                 # Of sound, in all.
        self.leads = collections.deque()   # When some came, and how far the sound was ahead of the clock then: only those that no later one beats.

    def came(self, seconds):
        self.seconds += seconds
        now, lead = time.monotonic(), self.lead
        if self.leads and lead < self.soonest - GAP: self.leads.clear()
        while self.leads and self.leads[-1][1] <= lead: self.leads.pop()
        self.leads.append((now, lead))
        while self.leads[0][0] < now - REMEMBERED: self.leads.popleft()

    @property
    def lead(self): return self.seconds - time.monotonic()

    def late(self, lead):
        """How many seconds of sound were on their way when it was only so far ahead, as far as is known by now."""
        return max(0, self.soonest - lead)

    @property
    def soonest(self): return self.leads[0][1] if self.leads else -math.inf

    def begin_again(self): self.leads.clear()
