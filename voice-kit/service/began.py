"""When the user began to speak, as the bridge is told: never later than they really did. And whether they have paused.

After sound was lost on the way, the bridge lets a request change something only if it began clearly after that. Parakeet writes its first
word a while after the sound of it, and where it is never quiet nothing shows how long. So this is the earliest that it can have been: when
there was last sound after a silence. If that is before the loss, nothing is sent, and voice asks for all of it again.

That question must not cut a sentence in two, because the rest of "don't send it" would be a request of its own. So voice asks only after a
pause (`Talk`), and what comes next is new only if there was another pause after it asked (`Began`). Otherwise the user may have been
talking all the time, so voice waits for their next pause and asks once more.
"""
import collections, math, time

from near import SOUND

ROOM = 75     # The room is as loud as the loudest of as many blocks (3 s) in which nobody talked...
LAG = 25      # ...up to as many blocks ago (1 s), because a voice can begin slowly.
ABOVE = 1.25  # What is this many times as loud as the room may be a voice.
PAUSE = 1.0   # Seconds after the question in which there was no voice, so that nobody was talking when it began.
SOONEST = .5  # Parakeet's first word comes .7 to .9 seconds after the voice begins, never sooner than this...
LATEST = 2.5  # ...and hardly ever later than this. A voice that is no louder than the room is only noticed by its words.


class Talk:
    """Is somebody talking? Both the sound and the words show it, because Parakeet's words come late and a soft voice may be lost in the noise.
    Sound that is louder than the room counts for as long as it goes on. Without any words it is only noise, and then the room is as loud as that."""

    def __init__(self):
        self.room = collections.deque(maxlen=ROOM + LAG)   # How loud each block was in which nobody talked.
        self.lately = collections.deque(maxlen=LAG)        # The same of the last blocks, whoever made the sound.
        self.since = None                                  # When that began, in seconds of sound; None if nobody seems to talk.
        self.noise_until = -math.inf                       # When it last turned out to be noise, in the same seconds.
        self.rose_at = self.loud_at = self.words_at = -math.inf

    def hear(self, loud, place):
        if not loud: return   # Exact silence comes from a mute or a filter, so it says nothing about the room.
        self.lately.append(loud)
        if loud > max(SOUND, ABOVE * max(list(self.room)[:-LAG], default=0)): self.rise(place)
        else: self.room.append(loud)

    def rise(self, place):
        self.loud_at = time.monotonic()
        if self.since is None: self.since, self.rose_at = place, self.loud_at

    def words(self): self.words_at = time.monotonic()

    def goes_on(self, late, quiet, no_words, place):
        """`late`: how many seconds later than usual words come. After `quiet` seconds without words or a voice it is over, or after `no_words`
        without words, however loud it is."""
        now = time.monotonic() - late
        if now - self.loud_at >= quiet: self.since = None
        elif self.since is not None and now - max(self.rose_at, self.words_at) >= no_words: self.is_noise(place)
        return self.since is not None or now - self.words_at < quiet

    def over(self):
        """So far it was only our own voice."""
        self.since, self.words_at = None, -math.inf

    def is_noise(self, place):
        self.room.extend([max(self.lately)] * (LAG + 1))
        self.since, self.noise_until = None, place


class Began:
    def __init__(self):
        self.earliest = self.before = None   # Milliseconds: for the words since the last request was taken, and for those that were taken then.
        self.halved = False                  # May those words be the rest of something that was begun before voice asked again?
        self.asked = None                    # Milliseconds, seconds of sound that Parakeet had been given, and the time, when voice asked again.
        self.unsure = 0                      # What began as many seconds after that may have been begun before.

    @property
    def at(self): return max(1, int(self.earliest or 0))

    def words(self, earliest, place, since=None, noise_until=-math.inf):
        """There are words. Only the first count, which came from the sound up to `place` seconds. `since`: when a voice was first heard, if it
        still is. `noise_until`: when something was last taken for noise, though these may be the late words of it."""
        if self.earliest is not None: return
        self.halved = bool(self.asked) and not self.is_new(place, since, max(self.asked[1], noise_until))
        self.earliest = max(earliest, self.asked[0]) if self.asked and not self.halved else earliest

    def is_new(self, place, since, noise_until):
        """Did the user begin after voice asked? Words that come too soon after the voice aren't its first."""
        if since is None or place < since + SOONEST: return place >= noise_until + LATEST
        return since >= self.asked[1] + self.unsure

    def go_on(self):
        """They are the rest of what was taken last."""
        if self.before is not None: self.earliest = min(self.earliest, self.before)

    def take(self): self.before, self.earliest, self.halved = self.earliest, None, False

    def ask_again(self, milliseconds, place, sure=True):
        """`sure`: was it quiet then? Noise without words may still have been the user."""
        self.asked, self.unsure = (milliseconds, place, time.monotonic()), PAUSE if sure else LATEST

    def came_late(self, place):
        """Much sound came at once, so some of it may have been said before voice asked."""
        if not self.asked: return
        milliseconds, asked, at = self.asked
        self.asked = milliseconds, asked + max(0, place - asked - (time.monotonic() - at)), at
