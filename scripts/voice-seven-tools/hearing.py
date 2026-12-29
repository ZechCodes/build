"""What the user is saying: the words Parakeet hears, and whether it is quiet."""
import dataclasses, itertools, time

from began import Began, Talk
from cut_off import Before
from far import Far, marked, users
from lag import USUAL, Arrival
from lone_no import GOES_ON, REST, UNCLEAR, Kept
from near import BLOCK, SOUND, Near, loudest, loudness
from taken import count

LOUD = .01          # Sound above this is taken as somebody talking.
NOISE = .04         # Above this the app may stop a reply. It is measured a little differently there.
STILL = .3          # It has been quiet this long, because Parakeet's words come a little after the sound...
STILL_WORDS = 1.4   # ...or without new words this long, where it is never quiet.
PAUSE = .3          # Seconds without a new word after which a request may be complete, also without Parakeet's end mark.
SURE = 1.0          # The same, before anything is said in reply.
QUIET = 1.6         # Seconds of quiet before anything is sent or changed...
QUIET_WORDS = 2.2   # ...or without new words, where it is never quiet.
SETTLED = .6        # A word can still come this long after the last one.
SECOND = 48_000     # Bytes.
MUCH = SECOND // 2   # More than this at once came late.
UNSURE = .75        # In café noise half of the misheard words score lower, and 3 of 100 right ones.
MUTED = 19_200      # Bytes of exact silence (.4 s) that mean muted, or a phone that filters the sound. A microphone can give a little of it between words.


def in_line(words): return " ".join(word.text for word in words)


class Hearing:
    def __init__(self, ears):
        self.ears, self.near, self.peak = ears, Near(), 0.0   # `peak`: how loud the last request was.
        self.far = Far(self.near)
        self.said, self.partial, self.ended = [], [], False   # The words since the last request was taken, each with whether it is from further off.
        self.before, self.resumed = Before(), Before()        # What was said last and not used, and the same once more words have come.
        self.no, self.first = None, None                      # A "don't" that Dory has been given, and what the first words since then are to it.
        self.written, self.since = (0, 0), (0, 0)             # How many words there are and where the last one was written; up to where the last two requests came.
        self.heard, self.spent = [], 0                        # Parakeet's words since its last end mark, and how many of them are taken.
        self.silent = MUTED
        self.shut = None          # Has the user muted? None where the bridge doesn't say, so that only exact silence shows it.
        self.faded = 0            # Samples of exact silence with which the last sound ended. A mute cuts it off between two blocks, so this is 0. A phone's filter doesn't.
        self.closed_at = self.was_closed = None
        self.lost = False         # Parakeet missed some of what the user may be saying, so none of it is used.
        self.unused = ""          # Those of the words since the last end mark that weren't used because of that.
        self.dropped_at = self.dropped_before = 0.0   # When the last such words came, in seconds of sound, and the last before that end mark.
        self.loud_at = self.noise_at = self.words_at = self.said_at = 0.0   # `said_at`: when the last words were said, which is before they came.
        self.bytes = self.words = 0
        self.passed = self.audible = 0   # Bytes that Parakeet was given, and up to where there was sound in them that it takes in.
        self.began, self.talk, self.arrival = Began(), Talk(), Arrival()

    @property
    def text(self): return f"{self.resumed.words} {self.fresh}" if self.goes_on else self.fresh

    @property
    def fresh(self):
        words = self.said + self.partial
        return in_line(words[users(words)])

    @property
    def others(self):
        """What was said further off, before and after that."""
        words = self.said + self.partial
        theirs = users(words)
        return in_line(words[:theirs.start] + words[theirs.stop:]) if words[theirs] != words else ""

    @property
    def unclear(self):
        """Those of the user's words that the recogniser isn't sure of. Neighbours are together."""
        words = self.said + self.partial
        runs = itertools.groupby(words[users(words)], key=lambda word: word.score < UNSURE)
        return [in_line(run) for unsure, run in runs if unsure]

    @property
    def only_far(self):
        """Is none of it the user's, as far as is known?"""
        words = self.said + self.partial
        return bool(words) and all(word.far for word in words)

    @property
    def goes_on(self):
        """Are these the rest of what was said before?"""
        return (not self.only_far or self.first == REST) and self.resumed.goes_on(self.fresh)

    def only_new(self, text):
        """`text` without what was said before."""
        return self.fresh if self.goes_on and text == self.text else text

    @property
    def milliseconds(self): return self.bytes // 48

    def on_sound(self, sound, alone=True):
        """Passes the sound on. `alone`: voice isn't talking. True when the user has just muted, or so it seems."""
        self.bytes += len(sound)
        self.arrival.came(len(sound) / SECOND)
        closed = self.falls_silent(sound)
        passed, ago = self.near.hear(sound, alone)
        self.far.hear(alone)
        loud = loudness(sound)
        for at in range(0, len(sound), BLOCK):
            block = sound[at:at + BLOCK]
            self.talk.hear(loudness(block), (self.passed + at) / SECOND, len(block) / SECOND, ours=not alone)
        self.talking()   # It must be known at once when something was only noise.
        if loud > NOISE: self.noise_at = time.monotonic()
        if self.is_talking(loud, ago): self.loud_at = time.monotonic() - (ago or 0)
        self.pass_on(passed)
        return closed

    def pass_on(self, sound):
        self.passed += len(sound)
        if loudest(sound) >= SOUND: self.audible = self.passed
        if len(sound) > MUCH:
            for asked in filter(None, (self.began, self.no)): asked.came_late(self.passed / SECOND)
        self.ears.hear(sound)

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
        self.arrival.begin_again()   # There is no sound in between.
        if open: self.open_up()
        elif not self.shut: self.shut, self.closed_at = True, time.monotonic()
        else: return False
        return not open

    def open_up(self):
        if self.shut is not None: self.shut = False
        if self.closed_at: self.was_closed, self.closed_at = time.monotonic() - self.closed_at, None

    def is_talking(self, loud, ago):
        """Is somebody talking to voice? Where it is never quiet, only a sound that is loud enough for the user counts."""
        if self.far.goes_on: return self.near.now >= self.far.below
        return bool(ago) or ago == 0 and loud > LOUD

    @property
    def closed(self): return self.silent >= MUTED if self.shut is None else self.shut

    def opened(self):
        """How long the microphone gave exact silence, once, when it gives sound again."""
        seconds, self.was_closed = self.was_closed, None
        return seconds

    def on_words(self, words, ended, scores=(), users=str):
        """The words since Parakeet's last end mark, each time they change. Those around what Parakeet missed aren't used. `users`: which of
        them aren't what voice is saying. `scores`: how sure Nemotron is of each."""
        now, before = time.monotonic(), self.fresh
        if words and words != in_line(self.heard): self.talk.words()
        self.count_again(words.split())
        self.heard = marked(words.split(), self.far.is_it(self.late()), now, self.heard, scores)
        if self.lost: self.drop(now, users(words))
        self.partial = self.heard[self.spent:]
        if self.partial and self.fresh != before: self.new_words(now)
        if ended:
            self.words += len(self.heard)
            if self.only_far or not self.partial or not self.partial[-1].far: self.ended = bool(self.text)
            self.said += self.partial
            self.heard, self.partial, self.spent, self.unused, self.dropped_before = [], [], 0, "", self.dropped_at

    def count_again(self, words):
        """The used words may be written differently now. If the last one was kept and has only now been said to its end, so is what was kept."""
        used = [word.text for word in self.heard[:self.spent]]
        self.spent = count(used, words)
        if used and self.spent == len(used): self.before = self.before.ends_in(used[-1], words[self.spent - 1])

    def drop(self, now, users):
        """A word of the user's may turn out to be a misheard one of voice's, once more of them have come."""
        self.words_at, self.spent = now, len(self.heard)
        if not users: self.dropped_at = self.dropped_before
        elif users != self.unused: self.dropped_at = self.place
        self.unused = users

    @property
    def place(self):
        """How far Parakeet has come, in seconds of sound."""
        return self.passed / SECOND - self.ears.behind

    def new_words(self, now):
        self.words_at, self.said_at, self.ended = now, now - self.late(), False
        self.began.words(self.milliseconds - 1000 * self.ears.span, self.place, self.talk.since)
        if len(self.fresh.split()) != self.written[0]: self.written = len(self.fresh.split()), self.place
        if self.no and not self.first: self.first = self.no.what_is(self.place)
        if self.only_far and not (self.no and self.first == REST): return
        before, self.before = self.before, Before()
        if self.said_at - before.at >= GOES_ON: before = Before()
        if self.no and self.first == REST: before, self.no = dataclasses.replace(before, words=f"{self.no.words} {before.words}".rstrip()), None
        if before.words:
            self.resumed = before
            self.began.go_on()

    @property
    def halved(self):
        """May these be the rest of something of which the beginning is dealt with?"""
        return self.began.halved and not self.only_far or self.first == UNCLEAR

    def ask_again(self, in_time=True):
        """Voice asks the user to say all of it again. Nothing from before this moment is used, also if its words are still to come.
        `in_time`: voice waited for a pause.
        Returns whether it is certain that nobody is talking. If not, nothing is used until `listen`."""
        quiet, place = self.talk.quiet_for(self.late()), self.passed / SECOND
        certain = in_time and quiet >= QUIET
        self.near.forget_held()
        self.ears.start_again()
        self.use()
        self.lost, self.heard, self.spent, self.unused, self.dropped_before = not certain, [], 0, "", self.dropped_at
        self.began.ask_again(self.milliseconds, place, GOES_ON - quiet)
        return certain

    def listen(self):
        """What the user may have been saying when voice asked is over."""
        self.lost, self.began.is_over = False, True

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

    def use(self):
        """A request is made of the words, or they are dropped for good."""
        self.no, self.since = None, (self.since[1], self.place)
        return self.take()

    def deal_with(self):
        """A request is done, refused or not meant for voice. Words of the next one would be here by now if it had begun clearly before this."""
        self.use()
        self.began.over(self.milliseconds - 1000 * self.ears.behind)

    def keep(self, words):
        """A request was made of these words, a "don't", and more of the same sentence may still come."""
        since = max((place for place in self.since if place < self.written[1]), default=0)
        self.no = Kept(words, self.talk, self.arrival, since, self.written[1], self.passed / SECOND)

    def answered(self, at):
        """Voice's reply is heard then, so an "okay" from before belongs to nothing that comes next."""
        if self.before.aside: self.before = Before()
        if self.no: self.no.answered(self.passed / SECOND + max(0, at - time.monotonic()), at)

    def take(self):
        """What was said is dealt with. Parakeet says the words since its last end mark again together with the next ones."""
        text, self.before, self.resumed, self.first = self.text, Before(), Before(), None
        self.said, self.partial, self.ended, self.peak = [], [], False, self.near.take()
        self.written = 0, self.written[1]
        self.spent = len(self.heard)
        self.began.take()
        return text

    def lose(self):
        """What the user is saying, and all that they say until voice asks for it again, isn't used."""
        self.use()
        self.lost = True

    def missed(self, seconds):
        """Parakeet begins again after the last seconds of sound. True when there was any that it would have taken in, however soft."""
        self.said += self.partial
        self.partial, self.heard, self.spent = [], [], 0
        if self.passed - self.audible >= (seconds + 1) * SECOND: return False
        self.lose()
        self.words_at = time.monotonic()
        return True

    # Timing. Where Parakeet is late, its words are still to come, so it has not been quiet for as long as it seems.
    def late(self): return max(0, self.ears.behind - USUAL)

    def quiet(self): return time.monotonic() - self.loud_at - self.late()

    def no_words(self): return time.monotonic() - self.words_at - self.late()

    def still(self): return self.quiet() >= STILL or self.no_words() >= STILL_WORDS

    def paused(self): return self.ended or self.still() and self.no_words() >= PAUSE

    def sure(self): return self.ended or self.still() and self.no_words() >= SURE

    def finished(self):
        """The same after a mute: some phones give pure silence in the middle of a sentence, and then the user goes on."""
        return self.quiet() >= QUIET and self.no_words() >= SETTLED or self.no_words() >= QUIET_WORDS

    def talking(self):
        """Is the user in the middle of saying something, or may they be, so that voice must not ask them anything?"""
        return self.talk.goes_on(self.late(), QUIET, QUIET_WORDS)

    def last_sound(self):
        """When the user stopped talking, as well as it is known."""
        return self.said_at if self.only_far else min(self.loud_at or self.said_at, self.said_at)
