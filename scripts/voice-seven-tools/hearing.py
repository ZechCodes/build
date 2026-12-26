"""What the user is saying: the words Parakeet hears, and whether it is quiet."""
import array, time

from lag import USUAL

LOUD = .01          # Sound above this is taken as somebody talking.
STILL = .3          # It has been quiet this long, because Parakeet's words come a little after the sound...
STILL_WORDS = 1.4   # ...or without new words this long, where it is never quiet.
PAUSE = .3          # Seconds without a new word after which a request may be complete, also without Parakeet's end mark.
SURE = 1.0          # The same, before anything is said in reply.
QUIET = 1.6         # Seconds of quiet before anything is sent or changed...
QUIET_WORDS = 2.2   # ...or without new words, where it is never quiet.
SETTLED = .6        # A word can still come this long after the last one.
SECOND = 48_000     # Bytes.
MUTED = 19_200      # Bytes of exact silence (.4 s) that mean muted. A microphone can give a little of it between words.
DEAF = 1.0          # Words that come this long after muting were said before it, even if the microphone is open again.


class Hearing:
    def __init__(self, ears):
        self.ears = ears
        self.said, self.partial, self.ended = [], "", False   # Since the last request was taken.
        self.heard, self.spent = "", 0                        # Parakeet's words since its last end mark, and how many of them are taken.
        self.silent, self.deaf_until = MUTED, 0.0
        self.faded = 0            # Samples of exact silence with which the last sound ended. A mute cuts it off between two blocks, so this is 0. A phone's filter doesn't.
        self.closed_at = self.was_closed = None
        self.rest = 0             # Bytes of quiet that the open microphone has given since the last sound.
        self.unfinished = False   # Muted before it was quiet for long enough to know that the user had finished. What was being said isn't used.
        self.lost = False         # Parakeet missed some of what the user may be saying, so none of it is used.
        self.loud_at = self.words_at = 0.0
        self.bytes = self.words = 0

    @property
    def text(self): return " ".join(filter(None, [*self.said, self.partial]))

    @property
    def milliseconds(self): return self.bytes // 48

    def on_sound(self, sound):
        """Passes the sound on. True when the user has just muted."""
        closed = False
        self.bytes += len(sound)
        if any(sound):
            samples = array.array("h", sound)[::4]
            self.rest += len(sound) + (self.silent if self.silent < MUTED else 0)
            self.silent, self.faded = 0, (len(sound) - len(sound.rstrip(b"\0"))) // 2
            if self.closed_at: self.was_closed, self.closed_at = time.monotonic() - self.closed_at, None
            if (sum(x * x for x in samples) / len(samples)) ** .5 / 32768 > LOUD:
                self.loud_at, self.rest, self.unfinished = time.monotonic(), 0, False
        elif self.silent < MUTED:
            self.silent += len(sound)
            closed = self.silent >= MUTED
            self.unfinished = closed and self.rest < QUIET * SECOND
            if closed: self.closed_at = time.monotonic() - MUTED / SECOND
            if self.unfinished:
                self.take()
                self.deaf_until = time.monotonic() + DEAF
        self.ears.hear(sound)
        return closed

    def opened(self):
        """How long the microphone gave exact silence, once, when it gives sound again."""
        seconds, self.was_closed = self.was_closed, None
        return seconds

    def on_words(self, words, ended):
        """The words since Parakeet's last end mark, each time they change. Returns those that aren't used because they were said before a mute, or around what Parakeet missed."""
        now, self.heard, dropped = time.monotonic(), words, ""
        if self.lost: self.words_at = now
        if self.lost or self.unfinished or now - self.late() < self.deaf_until: dropped, self.spent = " ".join(words.split()[self.spent:]), len(words.split())
        fresh = " ".join(words.split()[self.spent:])
        if fresh and fresh != self.partial: self.words_at, self.ended = now, False
        self.partial = fresh
        if ended:
            self.words += len(words.split())
            if fresh: self.said.append(fresh)
            self.partial, self.ended = "", bool(self.text)
            self.heard, self.spent = "", 0
        return dropped

    def take(self):
        """What was said is dealt with. Parakeet says the words since its last end mark again together with the next ones."""
        text = self.text
        self.said, self.partial, self.ended = [], "", False
        self.spent = len(self.heard.split())
        return text

    def missed(self, seconds):
        """Parakeet begins again after the last seconds of sound. True when the user may have said something in them."""
        self.partial, self.heard, self.spent = "", "", 0
        if self.quiet() > seconds + 1: return False
        self.lost, self.said, self.ended, self.words_at = True, [], False, time.monotonic()
        return True

    # Timing. Where Parakeet is late, its words are still to come, so it has not been quiet for as long as it seems.
    def late(self): return max(0, self.ears.behind - USUAL)

    def quiet(self): return time.monotonic() - self.loud_at - self.late()

    def no_words(self): return time.monotonic() - self.words_at - self.late()

    def still(self): return self.quiet() >= STILL or self.no_words() >= STILL_WORDS

    def paused(self): return self.ended or self.still() and self.no_words() >= PAUSE

    def sure(self): return self.ended or self.still() and self.no_words() >= SURE

    def finished(self):
        """Pure silence may turn out to be a mute, and then it doesn't count."""
        silent = 0 if self.silent >= MUTED else self.silent / SECOND
        return self.quiet() - silent >= QUIET and self.no_words() >= SETTLED or self.no_words() - silent >= QUIET_WORDS

    def last_sound(self):
        """When the user stopped talking, as well as it is known."""
        return min(self.loud_at or self.words_at, self.words_at)
