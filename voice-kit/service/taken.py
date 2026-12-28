"""Which words of a text were used already? The recogniser gives all words since its last end mark again each time, and may write them
differently then: "1" becomes "1.2", "pa" becomes "paper".

All that isn't certainly one of the used words is new. So a word is rather used twice than lost.
"""
from by_ear import flat
from echo import ANSWERS, alike, words_of


def is_same(used, words):
    """Are these the used words, joined, split, or with more of the last one?"""
    used, words = words_of(" ".join(used)), words_of(" ".join(words))
    if ANSWERS & {*words} - {*used}: return False
    used, words = flat("".join(used)), flat("".join(words))
    return words == used or bool(used) and words.startswith(used) or alike(words, used)


def count(used, words):
    """How many of the words were used."""
    same = next((n for n, (one, other) in enumerate(zip(used, words)) if one != other), min(len(used), len(words)))
    left = used[same:]
    return next((n for n in range(same, len(words) + 1) if is_same(left, words[same:n])), same)


def new_in(text, used):
    """The words that have come after the used ones."""
    words = text.split()
    return " ".join(words[count(used.split(), words):])


def goes_on(text, used):
    """The same, if none of the used ones has changed. Otherwise nothing, and all of the text has to be looked at again."""
    return text[len(used) + 1:] if text.startswith(used + " ") else ""
