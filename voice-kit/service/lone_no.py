"""A "don't" of which the rest may still come. What comes after it alone would be the opposite of what the user wants.

Once voice has answered it, what the user begins to say is a request of its own. But words are written long after the sound of them, so only
the sound tells whether they had begun before the answer (`Kept`). Where it doesn't, voice asks for all of it again.
"""
import re, time

from began import PAUSE, SOONEST
from cut_off import ANEW

AROUND = r"okay|ok|please|no|oh|um+|uh+|er+|erm|hmm*"
NO = r"don['’]?t|do not|never(?! mind)"
LONE = re.compile(rf"(?:(?:{AROUND})\W+)*(?:{NO})(?:\W+(?:{AROUND}|{NO}))*", re.I)
ENDS = re.compile(rf"(?P<no>{LONE.pattern})[.!?…,]* (?P<rest>.+)", re.I | re.S)
MARK = re.compile(rf"\b({NO})[.!?…,]+", re.I)
OTHERWISE = re.compile(r"(?:i|you|he|she|it|we|they|that|this)\b", re.I)   # "Don't. I'll do it."


REST, NEW, UNCLEAR = "the rest", "new", "unclear"
GOES_ON = 4.0   # Seconds after a "don't", or after the answer to it, in which there may still be words of a sentence that it begins.
SOFT = .01      # In a room where a voice as soft as this is noticed...
LONG = .6       # The sound of a "don't" is no longer than this, in seconds...
LONGER = .25    # ...and this much longer for each word around it.
TAIL = .2       # Seconds for which the sound of a "don't" may go on after it was written...
OURS = .5       # ...and that of our own voice after the "don't" has stopped it.
AT_ONCE = .2    # ...it is noticed this soon, in seconds. Elsewhere it may take a word or two (`PAUSE`).
WRITES = 4.5    # The words of a sound are written this many seconds after it began, at most.
HEARD = .6      # Nobody hears an answer and begins a new request because of it sooner than this. A steady delay can't be seen in the sound.


def is_lone(words): return bool(LONE.fullmatch(words.strip(" .,!?…")))


def joined(words, names=()):
    """The recogniser ends a text when it has been quiet for a while, also in the middle of a sentence."""
    m = ENDS.fullmatch(words)
    if not m or is_lone(m["rest"]) or ANEW.match(re.sub(r"[^\w' ]", "", m["rest"].lower())) or OTHERWISE.match(m["rest"]): return words
    rest = m["rest"] if m["rest"].startswith(tuple(names)) else m["rest"][0].lower() + m["rest"][1:]
    return f"{MARK.sub(r'\1', m['no'])} {rest}"


class Kept:
    """A "don't" that Dory has been given. All places are in seconds of sound."""

    def __init__(self, words, talk, arrival, since, written, now):
        """`since`: what came before that has been dealt with. `written`: how far the recogniser was when it wrote the last word of these. `now`:
        how far the sound is."""
        self.words, self.talk, self.arrival, self.since, self.written = words, talk, arrival, since, written
        self.ends, self.answered_at = now + GOES_ON, None   # What begins before `ends` is the rest.
        self.certain = True
        self.late = self.lead = 0   # Seconds of sound from before the answer that came only after it, at most; how far ahead the sound was then.
        self.longest = LONG + LONGER * len(re.findall(r"\w+", re.sub(NO, "", words, flags=re.I)))

    def answered(self, place, at):
        """Voice's answer is heard then."""
        if self.answered_at is not None: return
        self.lead = self.arrival.lead
        self.late = self.arrival.late(self.lead)
        self.ends, self.answered_at, self.certain = min(self.ends, place), at, self.talk.certain

    def came_late(self, place):
        """Much sound came at once."""
        if self.answered_at is not None: self.late = max(self.late, place - self.ends - (time.monotonic() - self.answered_at))

    def what_is(self, place):
        """What the first words are that the recogniser writes after these, now that it has come to `place`. Nobody can tell what was said in the
        sound that was still on its way at the answer."""
        if place < self.ends: return REST
        begun = [burst.begins - self.ends for burst in self.talk.bursts if burst.begins >= self.ends]
        after = any(begins <= place - self.ends - SOONEST for begins in begun)
        late, heard, writes = (0, 0, GOES_ON) if self.answered_at is None else (max(self.late, self.arrival.late(self.lead)), HEARD, WRITES)
        soon, over = late + max(heard, PAUSE if self.talk.hides(SOFT) else AT_ONCE), self.ends + late + writes
        if place < over + heard and any(begins < soon for begins in begun): return UNCLEAR
        if place >= over: return NEW if after or not self.more_before() else UNCLEAR
        if self.more_before(): return UNCLEAR if after else REST
        return NEW if after and self.certain and self.talk.certain else UNCLEAR

    def more_before(self):
        """Did the user, or anything else, begin again before the answer? The "don't" itself is one sound."""
        bursts = [burst for burst in self.talk.bursts if self.since < burst.begins < self.ends]
        return not all(map(self.is_no, bursts)) or sum(not burst.ours for burst in bursts) > 1

    def is_no(self, burst):
        """Can the "don't" have been all of it? It may be written a moment before its sound ends, and our own voice doesn't stop at once either."""
        if burst.ours: return burst.ends <= self.written + OURS
        return burst.ends <= min(self.written + TAIL, burst.begins + self.longest) and burst.begins <= self.written - SOONEST
