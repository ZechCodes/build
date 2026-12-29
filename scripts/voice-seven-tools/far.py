"""Talk from further off than the user, such as a television or the next table in a café.

`near.py` keeps most of it from Parakeet, but only once it has gone on for long without a pause. What gets through is told apart here, word by
word. Nothing is thrown away because of it that could be a request: Dory still looks at it, and only what it would say by itself is left out.
"""
import collections, statistics

from lone_no import GOES_ON, is_lone
from near import REQUESTS, SHARE, SOUND

SECOND = 25       # Blocks.
SAID = 30         # A word comes at most this long (1.2 s) after it was said.
SOFT = .8         # Seconds for which a sentence of the user's may begin too softly.
LATEST = 10       # Seconds that Parakeet may be behind.
WINDOW = 750      # In the last half minute...
ENOUGH = 75       # ...there was as much of it (3 s). A user who only talks quietly for once is not taken for it.


class Far:
    def __init__(self, near):
        self.near = near
        self.latest = collections.deque(maxlen=LATEST * SECOND + SAID)   # How loud each block was.
        self.others = collections.deque(maxlen=WINDOW)                   # The loudest of the last second at each block while voice wasn't talking.
        self.answered = collections.deque(maxlen=REQUESTS)               # How loud the last requests were that got an answer.

    @property
    def below(self):
        """How loud it is at most. 0 while nobody knows how loud the user is. Until something was looked up or done for them, the requests that
        only got an answer have to do. A television may have made one of those, or a door that slammed, so the one in the middle counts."""
        return SHARE * (self.near.usual or statistics.median_high(self.answered or [0.0]))

    @property
    def goes_on(self): return sum(SOUND <= loud < self.below for loud in self.others) >= ENOUGH

    def was_answered(self, loud):
        if loud >= SOUND: self.answered.append(loud)

    def hear(self, alone):
        """Called for each block, after `near` has measured it."""
        self.latest.append(self.near.now)
        if alone: self.others.append(self.loudest(SECOND))

    def loudest(self, blocks): return max(list(self.latest)[-blocks:], default=0.0)

    def is_it(self, late):
        """Are the words that come now from further off? `late`: how many seconds later than usual they come."""
        return self.goes_on and self.loudest(SAID + int(late * SECOND)) < self.below


Word = collections.namedtuple("Word", "text far came score", defaults=(1.0,))   # `far`: it is from further off. `came`: when. `score`: how sure the recogniser is of it, from 0 to 1.


def marked(words, far, now, before, scores=()):
    """The words with their marks. One that was there `before` keeps its mark, and one that is only written differently now stays the user's if
    it was. The newest score counts. Without scores, all are sure."""
    old = [*before[:len(words)], *[None] * (len(words) - len(before))]
    new = [was._replace(text=word, far=was.far and (far or was.text == word)) if was else Word(word, far, now) for word, was in zip(words, old)]
    return [word._replace(score=score) for word, score in zip(new, scores or [1.0] * len(new))]


def users(words):
    """The user's part of marked words: from their first to their last one, or all if none is theirs. Whatever is in between stays, because a
    word that is missing there could turn what they said into its opposite. And so does what came just before: people often begin softly. A
    "don't" before that stays too, unless it is the end of something else."""
    theirs = [place for place, word in enumerate(words) if not word.far]
    if not theirs: return slice(None)
    first = next(place for place, word in enumerate(words) if words[theirs[0]].came - word.came <= SOFT)
    return slice(next((start for start in range(first) if is_no(words, start, first)), first), theirs[-1] + 1)


def is_no(words, start, end):
    apart = not start or words[start].came - words[start - 1].came > SOFT
    return apart and words[end].came - words[start].came < GOES_ON and is_lone(" ".join(word.text for word in words[start:end]))
