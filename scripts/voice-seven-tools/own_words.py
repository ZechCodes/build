"""Who is meant by "I" and "you" in a message that is passed on.

Of "tell Mira that I'm going out" Dory sometimes makes "You're going out", which Mira would take to be about themself. Where the message
otherwise has the user's own words, theirs count: "I" stays the user, "it" stays a thing, and "them" for whoever the message is for
becomes "you".
"""
import difflib, re

from build_side import folded
from needle_words import figures
from questions import telling

WORD = re.compile(r"[\w#]+(?:['’-]\w+)*")
USER = ("i", "me", "my", "mine", "myself", "i'm", "i've", "i'll", "i'd", "am", "was")
READER = ("you", "you", "your", "yours", "yourself", "you're", "you've", "you'll", "you'd", "are", "were")
OTHERS = ("they", "them", "their", "theirs", "themselves", "they're", "they've", "they'll", "they'd")
TO_READER = dict(zip(OTHERS, ("you", "you", "your", "yours", "yourself", "you're", "you've", "you'll", "you'd")))
THINGS = ("it", "it's", "its")
PERSONS = {*USER[:9], *READER[:9], *OTHERS, *THINGS}
LONG = 3   # As many words in a row are the same for them to be the user's own.


def plain(word): return word.lower().replace("’", "'")


def alike(word):
    """The same for every person, so that only the rest of the words is compared."""
    word = plain(word)
    word = "*" + word.partition("'")[2] if word in PERSONS else word
    return {"*re": "*m", "*s": "*m", "are": "am", "were": "was"}.get(word, word)


def meant(said, written):
    """What should stand in place of `written`, where the user said `said`."""
    if said in USER and written in READER or said in THINGS and written in PERSONS: return said
    return TO_READER.get(said) if written in USER else None


def own_words(text, words):
    """The message with the persons as the user meant them."""
    found, theirs = list(WORD.finditer(text)), WORD.findall(words)
    same = difflib.SequenceMatcher(None, [alike(one[0]) for one in found], [alike(one) for one in theirs], autojunk=False).get_matching_blocks()
    for at, start, size in reversed(same):
        if size < LONG: continue
        for n in reversed(range(size)):
            one, said = found[at + n], theirs[start + n]
            new = meant(plain(said), plain(one[0]))
            if not new: continue
            new = said if plain(said) == new else new
            text = text[:one.start()] + (new[0].upper() + new[1:] if one[0][0].isupper() else new) + text[one.end():]
    return text


YES = re.compile(r"\b(?:yes|yeah|yep|yup|sure|okay|ok|go ahead|go for it|do it|do that|please do|right|correct|exactly|fine|of course|absolutely|definitely)\b", re.I)
NO = re.compile(r"\b(?:no|nope|nah|not|don't|do not|never|stop)\b", re.I)
RULED_OUT = re.compile(r"\bnot (?:the |a |an )?[\w'-]+", re.I)
STEM = 5   # Two words are taken for one if they begin with the same letters: "merging" and "merge".


def is_same(one, other):
    size = min(len(one), len(other))
    return one == other or size > 2 and one[:min(STEM, size)] == other[:min(STEM, size)]


def speaks_of(text, words):
    """Did the user say any of it, or agree to it?"""
    return bool(YES.search(words)) or any(is_same(one, other) for one in telling(text) for other in telling(words))


def theirs(text, words):
    """Does what is sent for the user consist of their own words? At least half of those that say something must be."""
    text, words = figures(folded(text)), figures(folded(words))
    for answer in (YES, NO):
        if re.fullmatch(rf"\W*(?:{answer.pattern})\W*", text, re.I): return bool(answer.search(words))
    written, said = telling(text), telling(RULED_OUT.sub(" ", words) if len(text.split()) <= STEM else words)
    return sum(any(is_same(one, other) for other in said) for one in written) * 2 >= len(written)
