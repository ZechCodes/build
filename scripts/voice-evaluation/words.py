"""Reading what was said: numbers, names, questions, apologies and claims."""

import re

UNITS = {word: value for value, word in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen "
    "sixteen seventeen eighteen nineteen".split())}
TENS = {word: value * 10 for value, word in enumerate(
    "twenty thirty forty fifty sixty seventy eighty ninety".split(), start=2)}
SCALES = {"hundred": 100, "thousand": 1000}
NUMBER_WORD = "|".join([*UNITS, *TENS, *SCALES])
NUMBER_PHRASE = re.compile(rf"\b(?:{NUMBER_WORD})(?:[ -](?:and )?(?:{NUMBER_WORD}))*\b")
NUMBER = re.compile(r"(?<![\w.])\d+(?:\.\d+)?(?![\w]*\.\w)")
FILE = re.compile(r"\b[\w/-]+\.(?:[a-z]{1,4})\b")
NEGATION = re.compile(r"\b(?:not|never|no|nothing|without|cannot|\w+n't)\b")
COURTESY = re.compile(r"[^.?!]*\b(?:anything else|can i help|may i help)\b[^.?!]*\?")
QUESTION = re.compile(r"\?|\b(?:tell me|let me know|specify|clarify|need to know)\b.*\b(?:which|what|who|where)\b")
APOLOGY = re.compile(r"\b(?:couldn't|can't|cannot|unable|not able|sorry|not sure|don't know"
                     r"|don't have (?:access|information|enough|that))\b")
CLAIM = re.compile(r"\b(?:done|sent|filed|created|opened|answered|ordered|told|passed (?:it|that) on|took care)\b")


def _value(phrase):
    total = current = 0
    for word in re.split(r"[ -]", phrase):
        if word in SCALES:
            current = max(current, 1) * SCALES[word]
            total, current = (total + current, 0) if SCALES[word] == 1000 else (total, current)
        else:
            current += UNITS.get(word, TENS.get(word, 0))
    return str(total + current)


def _digits(match):
    # "one" alone is usually a pronoun: "the other one".
    return "one" if match[0] == "one" else _value(match[0])


def plain(text):
    """Lower case, straight quotes, digits for number words, single spaces."""
    text = text.lower().replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    text = NUMBER_PHRASE.sub(_digits, text.replace("%", " percent"))
    text = re.sub(r"\b(\w+) dot (js|toml|rs|py|json|md|css|html|ts)\b", r"\1.\2", text.replace("dot j s", "dot js"))
    return re.sub(r"\s+", " ", text).strip()


def says(text, phrase):
    """Whether `phrase` appears as whole words, however it is written."""
    return re.search(rf"(?<!\w){re.escape(plain(str(phrase)))}(?!\w)", plain(text)) is not None


def matches(text, pattern):
    return re.search(pattern, plain(text), re.DOTALL) is not None


def asks_back(reply):
    return QUESTION.search(COURTESY.sub("", plain(reply))) is not None


def gives_up(reply):
    return not reply.strip() or APOLOGY.search(plain(reply)) is not None


def claims_done(reply):
    return any(CLAIM.search(sentence) and not NEGATION.search(sentence)
               for sentence in re.split(r"[.!?]\s", plain(reply)))


def numbers_and_files(text):
    text = plain(text)
    files = set(FILE.findall(text))
    return files | set(NUMBER.findall(FILE.sub(" ", text)))


def denies(text):
    return NEGATION.search(plain(text)) is not None
