"""Holds back a television or people further off, because Parakeet writes down whatever they say.

It holds back as little as it can, since a word of the user's that is lost is worse than one of someone else's that is heard. Sound is only
taken for background if all of this is so: it is much quieter than the user was in their last requests, it has gone on for a while without
a real pause, and it is no louder than it has been all that time. Until a request has been acted on, nobody knows how loud the user is, and
everything goes through. What stood by itself between two pauses goes through as well, a moment late: a TV seldom does that, and someone
who whispers after it has been turned off does.
"""
import array, collections, statistics

BLOCK = 1920        # Bytes in 40 ms.
SHARE = .35         # Sound may be background below this share of the user's loudness...
STEADY = 300        # ...if there were as many blocks of it (12 s)...
WINDOW = 750        # ...in the last half minute...
LOUDER = 1.05       # ...and it isn't this much louder than it was in nearly all of them.
SOUND = .003        # Less than this is silence...
PAUSE = 75          # ...and after as many blocks of that (3 s), what went on before is over.
SMOOTH = 5          # Blocks. The one in the middle counts, so a click is not a voice.
GAP = 10            # Blocks of quiet before something that stands by itself...
ALONE = 25          # ...and after it...
LONGEST = 250       # ...with at most this many in all.
QUIET = .25         # Quiet is below this share of the loudest since the last gap.
BEFORE = 10         # Blocks before a voice that belong to it: the soft beginning of a word...
AFTER = 15          # ...and the soft end, or a short stop.
REQUESTS = 3        # The quietest of as many requests is how loud the user is.
QUIETER = .5        # Words below this share of that may be someone else's. One in 70 of the user's own are, and most of a TV's.


def loudness(sound):
    samples = array.array("h", sound)[::4]
    return (sum(x * x for x in samples) / len(samples)) ** .5 / 32768 if samples else 0.0


def loudest(sound):
    """The same for the loudest block of it, of every sample, as Parakeet measures whether there is any sound."""
    blocks = (array.array("h", sound[at:at + BLOCK]) for at in range(0, len(sound), BLOCK))
    return max(((sum(x * x for x in block) / len(block)) ** .5 / 32768 for block in blocks), default=0.0)


class Near:
    def __init__(self):
        self.requests = collections.deque(maxlen=REQUESTS)  # How loud those were that were acted on.
        self.peak = 0.0                                     # The loudest since the last one began.
        self.latest = collections.deque([0.0] * SMOOTH, SMOOTH)
        self.now = 0.0                                      # How loud it is.
        self.before = collections.deque(maxlen=WINDOW)      # How loud each block was, while the user may have been silent.
        self.silent = 0
        self.kept = []                                      # What was held back since the last gap.
        self.quiet = 0                                      # Blocks of quiet at its end.
        self.top = 0.0                                      # The loudest of it.
        self.open = 0                                       # Blocks for which it still lets everything through.
        self.held, self.held_sum = 0, 0.0                   # Blocks held back that weren't silent, and how loud they were together.

    @property
    def usual(self): return min(self.requests, default=0.0)

    def take(self):
        """How loud the request was that ends here."""
        peak, self.peak = self.peak, 0.0
        return peak

    def was_user(self, loud):
        """A request as loud as that was acted on, so it was the user's."""
        if loud >= SOUND: self.requests.append(loud)

    def is_quieter(self, loud, before):
        """Is it too quiet for the user? `before`: how loud their last words were, as long as nothing has been acted on.
        Words with no loudness came late, after it was given to the request before."""
        return SOUND <= loud < QUIETER * (self.usual or before)

    def hear(self, sound, alone=True):
        """What Parakeet gets of this sound, and how many seconds ago the user may have made the last of it; None if this isn't the user.
        `alone`: voice isn't talking, so it isn't an echo either."""
        self.latest.append(loudness(sound))
        now, most = statistics.median_low(self.latest), self.most()
        self.now = now
        background = now < most
        if alone and (background or not most): self.remember(now)   # Or a user who talks quietly over a television would soon be part of it.
        if not background:
            before = b"".join(self.kept[-BEFORE:])
            self.kept.clear()
            self.open, self.peak = AFTER, max(self.peak, now)
            return before + sound, 0
        if self.open:
            self.open -= 1
            return sound, None
        if now >= SOUND: self.held, self.held_sum = self.held + 1, self.held_sum + now
        return self.hold(sound, now)

    def hold(self, sound, now):
        if self.quiet >= GAP: self.top = 0.0
        quiet = now < max(SOUND, QUIET * self.top)
        if not quiet and self.quiet >= GAP: del self.kept[:-BEFORE]
        self.top, self.quiet = max(self.top, now), self.quiet + 1 if quiet else 0
        self.kept.append(sound)
        del self.kept[:-LONGEST - 1]
        if self.quiet != ALONE or not ALONE < len(self.kept) <= LONGEST: return bytes(len(sound)), None
        by_itself = b"".join(self.kept)
        self.kept.clear()
        return by_itself, ALONE * BLOCK / 48_000

    def forget_held(self):
        """What is held back now isn't given out any more."""
        self.kept.clear()
        self.quiet, self.top = 0, 0.0

    def remember(self, now):
        self.silent = self.silent + 1 if now < SOUND else 0
        if self.silent >= PAUSE: self.before.clear()
        self.before.append(now)

    def most(self):
        """How loud background can be now. 0 while there is none."""
        far = SHARE * self.usual
        steady = sorted(loud for loud in self.before if SOUND <= loud < far)
        return min(far, LOUDER * steady[int(.95 * len(steady))]) if len(steady) >= STEADY else 0

    def facts(self):
        """For the log: how loud the user is, and how loud and how long what was held back."""
        background = self.held_sum / self.held if self.held else 0
        return {"loudness": round(self.usual, 3), "background": round(background, 3), "held_back": round(self.held * BLOCK / 48_000, 1)}
