"""Is what was heard our own voice, coming back through a loudspeaker? It arrives late, and Parakeet writes some of its words differently."""
import functools, re

from build_side import folded
from by_ear import sound
from needle_words import TENS, UNITS, figures

NUMBERS = (*UNITS, *TENS, "hundred", "thousand")
ANSWERS = {"no", "not", "yes", "nope", "yeah", "stop", "wait", "cancel"}  # A user begins with one of these. What is played doesn't change into it.
WRONG = .2       # This share of the words may be different, when there are at least MANY of them.
MANY = 5
OTHERS = 3       # So many different words together at the end are the user's.
LONG = 8         # So many words of ours are known, even if some are misheard and they stop in the middle of a sentence.
FEW = 2          # So few words may be an answer that repeats the question.
LATEST = 2.0     # An echo doesn't come later than this, in seconds after the voice has ended.
PLAYS = .3       # How long the voice takes for a word.
WHOLE = 4        # At least this many words of ours may be cut off from the user's.
LATE = 1.2       # The last words that were played come back within this. The user can't say them again so soon.
AT_ONCE, A_WORD = .3, .25   # Nobody answers a question sooner than this, and each word takes them this long.


def words_of(text): return figures(folded(text)).split()


def sentences(spoken): return re.split(r"(?<=[.!?:…])\s+", spoken.strip())


@functools.lru_cache(4096)
def alike(word, other):
    """Parakeet writes "sink" for "Sync" and "corey" for "Quarry"."""
    return word == other or len(sound(word)) > 1 and sound(word) == sound(other)


def compare(words, spoken, row, same):
    """After each of the words: how many differ from what was spoken up to each of its words. "Tailbills" is "tail bills"."""
    for n, word in enumerate(words, 1):
        before, row = row, [n]
        for at, other in enumerate(spoken, 1):
            joined = at > 1 and alike(word, spoken[at - 2] + other)
            row.append(min(before[at - 1] + (not same(n, word, other)), before[at] + 1, row[-1] + 1, before[at - 2] if joined else n))
        yield row


def anywhere(words, spoken):
    """The words next to the stretch of `spoken` that is most like them. The last one may only have begun."""
    return compare(words, spoken, [0] * (len(spoken) + 1), lambda n, word, other: word == other or len(words) > 1 and (alike(word, other) or n == len(words) and other.startswith(word)))


def where(words, spoken):
    """How many of the words differ from the stretch of `spoken` that is most like them, and where that ends."""
    *_, row = anywhere(words, spoken)
    wrong = min(row)
    return wrong, max(at for at, one in enumerate(row) if one == wrong)


def ends_in_others(words, spoken):
    """Someone talks over a long reply: few of all the words differ, but they come together at the end."""
    wrong = [0, *map(min, anywhere(words, spoken))]
    return any(wrong[-1] - wrong[-1 - last] >= max(OTHERS, last / 2) for last in range(OTHERS, len(words)))


def wrong_in(words, others):
    """How many of the words differ, from the first to the last."""
    *_, row = compare(words, others, list(range(len(others) + 1)), lambda n, word, other: alike(word, other))
    return row[-1]


def added(text, before):
    """The words that have come after these, if they are still the same."""
    return text[len(before) + 1:] if text.startswith(before + " ") else ""


def without_a_number(words):
    """Without the number at the end, which may only have begun: "two hundred and tw" is how "212" comes in."""
    while words and (words[-1].isdigit() or words[-1] == "and" or len(words[-1]) > 1 and any(name.startswith(words[-1]) for name in NUMBERS)): words = words[:-1]
    return words


class Echo:
    def __init__(self): self.spoken, self.until = [], 0   # What the last echo was of, and how far it got.

    def is_it(self, text, spoken, since=None):
        """`since`: how long ago the voice ended; None while it is playing."""
        words, said = words_of(text), words_of(spoken)
        if self.has_an_answer(words, said): return False
        return self.matches(words, said, spoken, since) or since is None and len(words) > FEW and self.matches(without_a_number(words), said, spoken, since)

    def has_an_answer(self, words, said):
        """Words that only a user says. "Lantern no" may be the beginning of "Lantern Notes", though."""
        begun = len(words) > FEW and said and said[where(words, said)[1] - 1].startswith(words[-1])
        return any(word in ANSWERS and word not in said for word in (words[:-1] if begun else words))

    def may_be_one(self, text, spoken):
        """While the voice is playing: is only the last word odd? What comes next will tell. "Eight's total" is how "agents total" came in."""
        words, before = words_of(text), text.rpartition(" ")[0]
        return len(words_of(before)) > FEW and words[-1] not in ANSWERS and self.is_it(before, spoken)

    def matches(self, words, said, spoken, since):
        if not words or not said: return False
        wrong, end = where(words, said)
        if wrong > (WRONG * len(words) if len(words) >= MANY else 0) or ends_in_others(words, said): return False
        return since is None or self.may_come(words, said, end, spoken, since)

    def may_come(self, words, said, end, spoken, since):
        """After the voice has ended, only its last words can still come in, and what repeats a question may be the answer."""
        last = sentences(spoken)[-1]
        if last.endswith("?") and end > len(said) - len(words_of(last)): in_time = end >= len(said) - 1 and since <= AT_ONCE + A_WORD * len(words)
        else: in_time = True
        if not in_time or since + (len(said) - end) * PLAYS > LATEST: return False
        if len(words) > FEW: return True
        follows = self.spoken == said and self.until == end - len(words)
        return follows or end == len(said) and not last.endswith("?")

    def without(self, text, spoken, since=None):
        """The user's own words. Whole sentences of ours that came in right before or after them are cut off, and so is the beginning of one."""
        heard, said = text.split(), words_of(spoken)
        if len(heard) <= WHOLE or not said: return text
        begins = [0]
        for sentence in sentences(spoken): begins.append(begins[-1] + len(words_of(sentence)))
        best, own = 0, text
        for n in range(WHOLE, len(heard)):
            for ours, rest, after in ((heard[:n], heard[n:], len(heard) - n), (heard[-n:], heard[:-n], 0)):
                sure = self.sureness(words_of(" ".join(ours)), said, begins, (since or 0) - PLAYS * after)
                if not after and self.are_the_last(words_of(" ".join(ours)), said, since): sure = max(sure, n)
                if sure > best: best, own = sure, " ".join(rest)
        return own

    def are_the_last(self, words, said, since):
        """The user talked over the beginning of a sentence, and only its last words were heard."""
        return since is not None and since <= LATE and len(words) >= WHOLE and any(words == said[-len(words) - more:len(said) - more] for more in range(3))

    def sureness(self, words, said, begins, late):
        """How many more words are ours than would be by chance. It has to be as one hears it: from the beginning of a sentence, or where the last echo ended."""
        if len(words) < WHOLE: return 0
        starts = [*begins[:-1], *([self.until] if self.spoken == said else [])]
        spans = [(at, end) for at in starts for end in begins if abs(end - at - len(words)) <= WRONG * len(words)]
        if len(words) > WHOLE: spans += [(at, at + len(words)) for at in starts if said[at:at + len(words)] == words]
        if len(words) >= LONG: spans += [(at, end) for at in starts if said[at:at + 1] == words[:1] for end in range(at + len(words) - 2, min(at + len(words) + 2, len(said)) + 1)]
        in_time = [(at, end) for at, end in spans if late + (len(said) - end) * PLAYS <= LATEST]
        return max((len(words) - wrong_in(words, said[at:end]) / WRONG for at, end in in_time), default=0)

    def came(self, text, spoken):
        """It was one, and its words are gone. The rest of it may follow."""
        self.spoken = words_of(spoken)
        self.until = where(words_of(text), self.spoken)[1]
