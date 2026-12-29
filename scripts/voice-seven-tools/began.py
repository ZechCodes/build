"""When the user began to speak, as the bridge is told: never later than they really did. And whether they have paused.

After sound was lost on the way, the bridge lets a request change something only if it began clearly after that. Parakeet writes its first
word a while after the sound of it, and where it is never quiet nothing shows how long. So this is the earliest that it can have been: when
there was last sound after a silence. If that is before the loss, nothing is sent, and voice asks for all of it again.

That question must not cut a sentence in two, because the rest of "don't send it" would be a request of its own. So voice asks only after a
pause (`Talk`). If it was certainly quiet then, what comes next is new once there was another pause after it asked (`Began`). Otherwise the
user may have been talking all the time, so voice waits for their next pause and asks once more. And if the pause itself may be a wrong
guess, `asks_again.py` listens to nothing until the question is over.
"""
import collections, dataclasses, math, time

from near import SOUND

ROOM = 75     # The room is as loud as the loudest of as many blocks (3 s) in which nobody talked...
LAG = 25      # ...up to as many blocks ago (1 s), because a voice can begin slowly.
ABOVE = 1.25  # What is this many times as loud as the room may be a voice.
PAUSE = 1.0   # Seconds after the question in which there was no voice, so that nobody was talking when it began.
SOONEST = .2  # A first word is never written sooner than this after the voice begins: Nemotron takes .3 to .8 seconds, Parakeet .7 to .9...
LATEST = 2.5  # ...and hardly ever later than this. A voice that is no louder than the room is only noticed by its words.
GAP = .3      # A voice that is quiet for less than this goes on.
LATELY = 20.0 # Seconds for which it is remembered when there was a voice.
LONGEST = 6.0 # Seconds of knocks, or other sound that comes and goes without any words, after which voice asks anyway.


@dataclasses.dataclass
class Burst:
    """Something that was louder than the room, a voice or a knock, in seconds of sound. `ours`: it began while voice was talking, so it may be that."""
    begins: float
    ends: float
    ours: bool = False


class Talk:
    """Is somebody talking? Both the sound and the words show it, because Parakeet's words come late and a soft voice may be lost in the noise.
    Sound that is louder than the room counts for as long as it goes on. Without any words it is only noise, and then the room is as loud as that.
    This is a guess: the words of a voice may be late. So until the room is as quiet again as before, nothing here is certain."""

    def __init__(self):
        self.room = collections.deque(maxlen=ROOM + LAG)   # How loud each block was in which nobody talked.
        self.lately = collections.deque(maxlen=LAG)        # The same of the last blocks, whoever made the sound.
        self.since = None                                  # When somebody began to talk, in seconds of sound; None if nobody seems to.
        self.quiet_room = None                             # How loud the room was before something was taken for noise; None if it is so again.
        self.loud = False                                  # Is it louder than the room?
        self.bursts = collections.deque()                  # Voices of the last seconds, or knocks.
        self.began_at = self.rose_at = self.loud_at = self.words_at = -math.inf   # `rose_at`: when it was last as quiet as the room before that.

    def hear(self, loud, place, lasts=0.0, ours=False):
        was, self.loud = self.loud, loud > self.above(self.level())
        if not loud: return   # Exact silence comes from a mute or a filter, so it says nothing about the room.
        self.lately.append(loud)
        if self.loud:
            self.rise(place, was)
            self.remember(place, place + lasts, ours)
        else: self.fall(loud)

    def remember(self, begins, ends, ours):
        while self.bursts and self.bursts[0].ends < begins - LATELY: self.bursts.popleft()
        if self.bursts and begins < self.bursts[-1].ends + GAP: self.bursts[-1].ends = ends
        else: self.bursts.append(Burst(begins, ends, ours))

    def level(self): return max(list(self.room)[:-LAG], default=0)

    def above(self, level): return max(SOUND, ABOVE * level)

    def rise(self, place, goes_on):
        self.loud_at = now = time.monotonic()
        if self.since is None: self.since, self.began_at = place, now
        elif goes_on: return
        self.rose_at = now

    def fall(self, loud):
        self.room.append(loud)
        if self.quiet_room is not None and max(self.room) <= self.above(self.quiet_room): self.quiet_room = None

    def words(self): self.words_at = time.monotonic()

    def goes_on(self, late, quiet, no_words):
        """`late`: how many seconds later than usual words come. After `quiet` seconds without words or a voice it is over, or after `no_words`
        without words, however loud it is. What comes and goes has as long each time, but not for ever."""
        now = time.monotonic() - late
        def without_words(since): return now - max(since, self.words_at)
        if now - self.loud_at >= quiet: self.since = None
        elif self.since is not None and (without_words(self.rose_at) >= no_words or without_words(self.began_at) >= LONGEST): self.is_noise()
        return self.since is not None or now - self.words_at < quiet

    @property
    def certain(self):
        """Is no noise there that a voice could be taken for?"""
        return self.quiet_room is None

    def hides(self, loud):
        """Is the room so loud that a voice of this loudness isn't noticed?"""
        return self.above(self.level()) > loud

    def quiet_for(self, late):
        """For how many seconds nobody has talked; 0 if that isn't certain."""
        return max(0, time.monotonic() - late - max(self.loud_at, self.words_at)) if self.quiet_room is None else 0

    def over(self):
        """So far it was only our own voice."""
        self.since, self.words_at = None, -math.inf

    def is_noise(self):
        if self.quiet_room is None: self.quiet_room = self.level()
        self.room.extend([max(self.lately, default=0)] * (LAG + 1))
        self.since = None


class Began:
    def __init__(self):
        self.earliest = self.before = None   # Milliseconds: for the words since the last request was taken, and for those that were taken then.
        self.halved = False                  # May those words be the rest of something that was begun before voice asked again?
        self.asked = None                    # Milliseconds, seconds of sound that Parakeet had been given, and the time, when voice asked again.
        self.pause = PAUSE                   # Seconds after that in which there was no voice, so that nobody was in the middle of a sentence.
        self.is_over = False                 # Has all that was begun before been dropped already?
        self.over_at = -math.inf             # Milliseconds: up to where all that was said belongs to requests that are dealt with.

    @property
    def at(self): return max(1, int(self.earliest or 0))

    def words(self, earliest, place, since=None):
        """There are words. Only the first count, which came from the sound up to `place` seconds. `since`: when a voice was first heard, if it
        still is."""
        if self.earliest is not None: return
        self.halved = bool(self.asked) and not self.is_over and not self.is_new(place, since)
        self.earliest = max(earliest, self.over_at, self.asked[0] if self.asked and not self.halved else -math.inf)

    def is_new(self, place, since):
        """Did the user begin after voice asked? Words that come too soon after the voice aren't its first."""
        if since is None or place < since + SOONEST: return place >= self.asked[1] + max(LATEST, self.pause)
        return since >= self.asked[1] + self.pause

    def go_on(self):
        """They are the rest of what was taken last."""
        if self.before is not None: self.earliest = min(self.earliest, self.before)

    def take(self): self.before, self.earliest, self.halved = self.earliest, None, False

    def over(self, milliseconds):
        """All that was said until then is dealt with, so what comes next is new, however long it hasn't been quiet."""
        self.over_at = milliseconds

    def ask_again(self, milliseconds, place, pause):
        """`pause`: for how many more seconds the user may go on with what they were saying."""
        self.asked, self.is_over, self.pause = (milliseconds, place, time.monotonic()), False, max(PAUSE, pause)

    def came_late(self, place):
        """Much sound came at once, so some of it may have been said before voice asked."""
        if not self.asked: return
        milliseconds, asked, at = self.asked
        self.asked = milliseconds, asked + max(0, place - asked - (time.monotonic() - at)), at
