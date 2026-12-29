"""How far Parakeet is behind the user, and what to do when a busy computer leaves it too far behind."""
import time

CAUGHT_UP = 1.0  # Seconds behind at which Parakeet keeps up again.
USUAL = .5       # Parakeet is this many seconds behind when all is well.
BEHIND = 5.0     # Sound older than this is of no use any more, so it is dropped.
PATIENCE = 10.0  # Seconds that it has for that, before the conversation ends.
TOO_FAR = "Parakeet can't keep up"


class Lag:
    def __init__(self, helpers):
        self.helpers, self.worst, self.losses, self.lost_at = helpers, 0.0, 0, None

    def lost(self):
        """Drops what waits when that has become too much. Returns how many seconds of sound were dropped now."""
        behind = self.helpers.behind
        self.worst = max(self.worst, behind)
        if behind > BEHIND:
            if self.lost_at is None: self.lost_at, self.losses = time.monotonic(), self.losses + 1
            self.helpers.start_again()
        elif self.lost_at and behind <= CAUGHT_UP and self.helpers.heard: self.lost_at = None
        if self.lost_at and time.monotonic() - self.lost_at > PATIENCE: raise RuntimeError(TOO_FAR)
        return behind if behind > BEHIND else 0
