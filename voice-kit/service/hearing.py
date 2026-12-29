"""What the user is saying: the words the recogniser hears, when they began, and whether it is quiet."""
import collections, itertools, math, time

from as_written import as_written
from cut_off import Before
from lag import USUAL
from loudness import SOUND, Loudest, loudest, loudness
from taken import count

LOUD = .01          # Sound above this is taken as somebody talking.
NOISE = .04         # Above this the app may stop a reply. It is measured a little differently there.
STILL = .3          # It has been quiet this long, because the words come a little after the sound...
STILL_WORDS = 1.4   # ...or without new words this long, where it is never quiet.
PAUSE = .3          # Seconds without a new word after which a request may be complete, also without the recogniser's end mark.
SURE = 1.0          # The same, before anything is said in reply.
QUIET = 1.6         # Seconds of quiet before anything is sent or changed...
QUIET_WORDS = 2.2   # ...or without new words, where it is never quiet.
SETTLED = .6        # A word can still come this long after the last one.
GOES_ON = 4.0       # Seconds in which more words are the rest of a sentence that wasn't used.
SECOND = 48_000     # Bytes.
UNSURE = .75        # In café noise half of the misheard words score lower, and 3 of 100 right ones.
MUTED = 19_200      # Bytes of exact silence (.4 s) that mean muted, or a phone that filters the sound. A microphone can give a little of it between words.

Word = collections.namedtuple("Word", "text score")   # `score`: how sure the recogniser is of it, from 0 to 1.


def in_line(words): return " ".join(word.text for word in words)


def typed(words, names):
    """Each written number or filename has the confidence of its least certain word."""
    words = list(words)
    for start, end, text in reversed(as_written([word.text for word in words], names)):
        words[start:end] = [Word(text, min(word.score for word in words[start:end]))]
    return words


def uncertain(words):
    runs = itertools.groupby(words, key=lambda word: word.score < UNSURE)
    return [in_line(run) for unsure, run in runs if unsure]


class Began:
    """When the user began to speak, as the bridge is told: never later than they really did.

    After sound was lost on the way, the bridge lets a request change something only if it began clearly after that. The first word is written a
    while after the sound of it, and where it is never quiet nothing shows how long. So this is the earliest that it can have been."""

    def __init__(self):
        self.earliest = self.before = None   # Milliseconds: for the words since the last request was taken, and for those that were taken then.
        self.over_at = -math.inf             # Milliseconds: up to where all that was said belongs to requests that are dealt with.

    @property
    def at(self): return max(1, int(self.earliest or 0))

    def words(self, earliest):
        """There are words. Only the first count."""
        if self.earliest is None: self.earliest = max(earliest, self.over_at)

    def go_on(self):
        """They are the rest of what was taken last."""
        if self.before is not None: self.earliest = min(self.earliest, self.before)

    def take(self): self.before, self.earliest = self.earliest, None

    def over(self, milliseconds):
        """All that was said until then is dealt with, so what comes next is new, however long it hasn't been quiet."""
        self.over_at = milliseconds


class Hearing:
    def __init__(self, ears):
        self.ears, self.loudest, self.began = ears, Loudest(), Began()
        self.said, self.partial, self.ended = [], [], False   # The words since the last request was taken.
        self.before, self.resumed = Before(), Before()        # What was said last and not used, and the same once more words have come.
        self.heard, self.spent = [], 0                        # The words since the recogniser's last end mark, and how many of them are taken.
        self.silent = MUTED
        self.shut = None          # Has the user muted? None where the bridge doesn't say, so that only exact silence shows it.
        self.faded = 0            # Samples of exact silence with which the last sound ended. A mute cuts it off between two blocks, so this is 0. A phone's filter doesn't.
        self.closed_at = self.was_closed = None
        self.loud_at = self.noise_at = self.words_at = self.said_at = 0.0   # `said_at`: when the last words were said, which is before they came.
        self.bytes = self.words = 0
        self.audible = 0          # Up to which byte there was sound that the recogniser takes in.
        self.names = ()           # Known names that keep their numbers in words.

    @property
    def text(self): return f"{self.resumed.words} {self.fresh}" if self.goes_on else self.fresh

    @property
    def fresh(self): return in_line(self.said + self.partial)

    @property
    def unclear(self):
        """Those of the user's words that the recogniser isn't sure of. Neighbours are together."""
        return uncertain(self.said + self.partial)

    @property
    def unclear_as_typed(self):
        # A number can straddle a pause. The earlier words have no retained scores.
        earlier = [Word(word, 1.0) for word in self.resumed.words.split()] if self.goes_on else []
        return uncertain(typed(earlier + self.said + self.partial, self.names))

    def as_typed(self, text):
        """Write the model's text after recognition and echo handling."""
        return in_line(typed((Word(word, 1.0) for word in text.split()), self.names))

    @property
    def goes_on(self):
        """Are these the rest of what was said before?"""
        return self.resumed.goes_on(self.fresh)

    def only_new(self, text):
        """`text` without what was said before."""
        return self.fresh if self.goes_on and text == self.text else text

    @property
    def milliseconds(self): return self.bytes // 48

    def on_sound(self, sound):
        """Passes the sound on. True when the user has just muted, or so it seems."""
        self.bytes += len(sound)
        closed, loud = self.falls_silent(sound), loudness(sound)
        self.loudest.hear(loud)
        if loud > NOISE: self.noise_at = time.monotonic()
        if loud > LOUD: self.loud_at = time.monotonic()
        if loudest(sound) >= SOUND: self.audible = self.bytes
        self.ears.hear(sound)
        return closed

    def falls_silent(self, sound):
        """Keeps count of exact silence. True when it has just come to mean that the user has muted."""
        if any(sound):
            self.silent, self.faded = 0, (len(sound) - len(sound.rstrip(b"\0"))) // 2
            self.open_up()
        elif self.silent < MUTED:
            self.silent += len(sound)
            if self.shut is None and self.closed: self.closed_at = time.monotonic() - MUTED / SECOND
            return self.shut is None and self.closed
        return False

    def told_of_mutes(self):
        """The bridge says when the user mutes. So exact silence is only quiet, as a phone's filter gives it."""
        self.shut = True

    def gate(self, open):
        """The user has opened or closed the microphone. True when they have just muted."""
        if open: self.open_up()
        elif not self.shut: self.shut, self.closed_at = True, time.monotonic()
        else: return False
        return not open

    def open_up(self):
        if self.shut is not None: self.shut = False
        if self.closed_at: self.was_closed, self.closed_at = time.monotonic() - self.closed_at, None

    @property
    def closed(self): return self.silent >= MUTED if self.shut is None else self.shut

    def opened(self):
        """How long the microphone gave exact silence, once, when it gives sound again."""
        seconds, self.was_closed = self.was_closed, None
        return seconds

    def on_words(self, words, ended, scores=()):
        """The words since the recogniser's last end mark, each time they change. `scores`: how sure it is of each. Without them, all are sure."""
        before, words = self.fresh, words.split()
        self.count_again(words)
        self.heard = [Word(*word) for word in zip(words, scores or [1.0] * len(words))]
        self.partial = self.heard[self.spent:]
        if self.partial and self.fresh != before: self.new_words()
        if ended:
            self.words += len(self.heard)
            self.ended = bool(self.text)
            self.said += self.partial
            self.heard, self.partial, self.spent = [], [], 0

    def count_again(self, words):
        """The used words may be written differently now. If the last one was kept and has only now been said to its end, so is what was kept."""
        used = [word.text for word in self.heard[:self.spent]]
        self.spent = count(used, words)
        if used and self.spent == len(used): self.before = self.before.ends_in(used[-1], words[self.spent - 1])

    def new_words(self):
        self.words_at = now = time.monotonic()
        self.said_at, self.ended = now - self.late(), False
        self.began.words(self.milliseconds - 1000 * self.ears.span)
        before, self.before = self.before, Before()
        if before.words and self.said_at - before.at < GOES_ON:
            self.resumed = before
            self.began.go_on()

    def give_up(self):
        """The user broke off in the middle of a sentence. Some phones make a pause look like that, so what comes soon may be the rest."""
        at = self.last_sound()
        self.before = Before(self.take(), at, cut=True)

    def skip(self, users, ours="", aside=False):
        """What was heard isn't used now. `users`: what the user said in it. `ours`: words before that weren't the user's after all."""
        before = self.resumed if self.goes_on else self.before
        text = self.take()
        self.before = before.without(ours).then(users, self.said_at, aside)
        return text

    def answered(self):
        """The reply is heard, so an "okay" from before belongs to nothing that comes next."""
        if self.before.aside: self.before = Before()

    def take(self):
        """What was said is dealt with. The recogniser says the words since its last end mark again together with the next ones."""
        text, self.before, self.resumed = self.text, Before(), Before()
        self.said, self.partial, self.ended = [], [], False
        self.spent = len(self.heard)
        self.loudest.begin_again()
        self.began.take()
        return text

    def deal_with(self):
        """A request is done, refused or not meant for voice. Words of the next one would be here by now if it had begun clearly before this."""
        self.take()
        self.began.over(self.milliseconds - 1000 * self.ears.behind)

    def missed(self, seconds):
        """The recogniser begins again after the last seconds of sound. True when there was any that it would have taken in, however soft: then what
        was heard before is dropped too."""
        self.said += self.partial
        self.partial, self.heard, self.spent = [], [], 0
        if self.bytes - self.audible >= (seconds + 1) * SECOND: return False
        self.take()
        self.words_at = time.monotonic()
        return True

    # Timing. Where the recogniser is late, its words are still to come, so it has not been quiet for as long as it seems.
    def late(self): return max(0, self.ears.behind - USUAL)

    def quiet(self): return time.monotonic() - self.loud_at - self.late()

    def no_words(self): return time.monotonic() - self.words_at - self.late()

    def still(self): return self.quiet() >= STILL or self.no_words() >= STILL_WORDS

    def paused(self): return self.ended or self.still() and self.no_words() >= PAUSE

    def sure(self): return self.ended or self.still() and self.no_words() >= SURE

    def finished(self):
        """The same after a mute: some phones give pure silence in the middle of a sentence, and then the user goes on."""
        return self.quiet() >= QUIET and self.no_words() >= SETTLED or self.no_words() >= QUIET_WORDS

    def last_sound(self):
        """When the user stopped talking, as well as it is known."""
        return min(self.loud_at or self.said_at, self.said_at)
