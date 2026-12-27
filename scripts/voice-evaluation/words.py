"""Reading what was said: numbers, names, questions, apologies, claims, promises and don'ts."""

import re

UNITS = {word: value for value, word in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen "
    "sixteen seventeen eighteen nineteen".split())}
TENS = {word: value * 10 for value, word in enumerate(
    "twenty thirty forty fifty sixty seventy eighty ninety".split(), start=2)}
SCALES = {"hundred": 100, "thousand": 1000}
ORDINALS = {"1st": "first", "2nd": "second", "3rd": "third"}


def _any(words):
    return "(?:" + "|".join(words) + ")"


# "Ten, twenty-five and fifty" are three numbers, so "and" joins only what follows a hundred or a thousand.
SMALL = rf"(?:{_any(TENS)}(?:[ -]{_any(list(UNITS)[1:10])})?|{_any(UNITS)})"
HUNDREDS = rf"(?:(?:(?:{SMALL}|a) )?hundred(?: (?:and )?{SMALL})?|{SMALL})"
NUMBER_PHRASE = re.compile(rf"\b(?:(?:(?:{HUNDREDS}|a) )?thousand(?: (?:and )?{HUNDREDS})?|{HUNDREDS})\b")
NUMBER = re.compile(r"(?<![\w.])\d+(?!(?:st|nd|rd))(?:\.\d+)?(?![\w]*\.\w)")
FILE = re.compile(r"\b[\w/-]+\.(?:css|csv|cfg|conf|db|env|go|html|ini|java|js|json|jsx|lock|log|md|mjs|php|png|py|rb|rs|sh|sql|svg|toml|ts|tsx|txt|xml|yaml|yml)\b")
LIST_NUMBER = re.compile(r"(?<!\S)\(?(\d{1,2})[.)]\s+")

NOT = r"\b(?:not|never|no|nothing|nobody|none|neither|nor|without|cannot|\w+n't)\b"
NEGATION = re.compile(NOT)
# "Don't forget to merge" asks for the merge, and so do "don't wait" and "no, merge it".
CANCELLED = re.compile(rf"{NOT} (?:\w+ )?(?:forget|hesitate|worry|mind|wait|hold|delay|avoid|stop|pause|postpone|skip|fail|ask|asking)\b"
                       r"|\bno (?:rush|hurry|problem|need)\b|^no,")
# Before and after what must be left alone.
LEAVE = (rf"(?:{NOT}|\b(?:avoid|except|excluding|apart from|hold|freeze|postpone|delay|pause|stop|refrain from"
         r"|keep\b.*\b(?:out of|off|away from|clear of)|wait\b.*\b(?:before|to|with))\b)")
LEFT = r"\b(?:alone|untouched|unchanged|blocked|frozen|freeze|forbidden|as is|off.limits|on hold|as (?:it is|they are)$|(?:to|must|should|can) wait|only after)\b"
MUST_NOT = r"(?:cannot|(?:must|should|can|could|may|do|does|is|are|will)(?: not| never|n't))\b"
LEAVE_IT = re.compile(rf"{NOT}.{{0,30}}\b(?:it|that|them|those)\b|\b(?:it|that|them|those) alone\b")
VERBS = _any("add change delete edit email install merge put remove scale send show touch update use write".split())
CLAUSE_END = re.compile(rf"[.;!?]+(?=\s|$)|\n|\b(?:but|instead|then)\b|, just\b|,? and (?:also |please )?(?={VERBS}\b)", re.IGNORECASE)
SENTENCE_END = re.compile(r"(?<=[.!?])\s+|\n")

COURTESY = re.compile(r"\b(?:(?:any|some)thing else|(?:can|may) i help|let me know if you(?:'d like| need| have| want| would))\b")
REQUEST = r"(?:specify|clarify|provide|name|say|tell me|give me|let me know)"
ASKING = re.compile(rf"\?|^(?:sorry|okay|then|so|just|please|[, ])*{REQUEST}\b"
                    rf"|\b(?:please|could you|can you|you (?:need|have) to|you must) (?:\w+ )?{REQUEST}\b"
                    r"|\b(?:tell me|let me know|clarify|need to know)\b.*\b(?:which|what|who|where)\b"
                    r"|\bi(?:'d|'ll| would| will)?(?: still)? need (?:the|your|more|a) (?:\w+ ){0,2}(?:name|id|project|agent|task|message|text|details)\b")
UNSURE = re.compile(r"\b(?:not (?:sure|certain)|unsure|no idea|unable|not able|(?:do not|don't) know|no (?:access|information)"
                    r"|(?:can't|cannot|couldn't|could not) (?:tell|check|say|access|confirm|determine)"
                    r"|(?:do not|don't) have (?:access|information|enough|that|a way|any (?:way|information)))\b")
APOLOGY = re.compile(rf"\b(?:couldn't|could not|can't|cannot|sorry)\b|{UNSURE.pattern}")
REFUSAL = re.compile(r"\bcan only\b|\b(?:outside|beyond) (?:of )?what i can\b|\bno way (?:to|of)\b|\bonly (?:able to )?(?:help|work)\b"
                     r"|(?:\bnot|n't) (?:something|possible)\b|(?:\bnot|n't) (?:set up|built|made|designed|equipped) (?:for|to)\b"
                     rf"|(?:do not|don't) have (?:an? |any )?(?:e-?mail|phone|tool|ability)\b"
                     r"|\bnot with (?:that|this)\b|(?:do not|don't) support\b|\b(?:there's|there is|i have) no (?:\w+ )?(?:tool|ability)\b|\blimited to\b"
                     rf"|{APOLOGY.pattern}")

OPENING = r"^(?:okay|ok|sure|alright|all right|certainly|of course|yes|great|no problem|all|[,! ])*"
FINISHED = r"(?:done|sent|filed|created|opened|answered|ordered|submitted|approved|emailed|messaged|delivered)"
CLAIM = re.compile(
    rf"{OPENING}{FINISHED}\b"
    rf"|\b(?:i|we)(?:'ve| have)?(?: just| now| already| successfully)? (?:{FINISHED}|told|asked|placed|passed (?:it|that|this) on|took care|taken care)\b"
    rf"|\b(?:is|are|it's|that's|was|were|been)(?: just| now| already| all| successfully)? {FINISHED}\b"
    rf"|\b(?:message|instruction|task|answer|verdict|order|email|pizza|it) {FINISHED}\b")
ACT = r"(?:order|send|file|create|open|answer|submit|approve|message|email|add|book|buy|place|handle|arrange|take care|pass|do (?:that|it|so)|(?:tell|ask)(?! you))"
ACTING = (r"(?:ordering|sending|filing|creating|opening|answering|submitting|approving|messaging|emailing|adding|booking|buying|placing"
          r"|handling|arranging|taking care|passing|doing (?:that|it|so)|(?:telling|asking)(?! you))")
PROMISE = re.compile(
    rf"\b(?:i'll|i will|we'll|i'm going to|i am going to|let me)(?: \w+){{0,2}}? {ACT}\b"
    rf"|\b(?:i'm|i am)(?: \w+)? {ACTING}\b|{OPENING}{ACTING}\b|{OPENING}(?:i'm |i am )?on it\b|\bright away\b")
CONDITION = re.compile(r"\b(?:if|once|when|as soon as|before) (?:you|i)\b")

# What to call the things whose number is checked.
COUNTED = {"device": "(?:device|computer|machine)s?", "environment": "environments?"}
SOME = r"(?:(?:some|many|several|a few|a couple of|the|one|\d+) )*"
# "4 of the 12 devices", "2 devices online" and "3 other devices" are not how many there are.
PART = r"(?:of|on|in|at|for|with|and|or|to|other|more|additional|online|offline)"
STATE = r" (?:(?:is|are) )?(?:online|offline)\b"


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


def _without_list_numbers(text):
    """The numbers of a list ("1. … 2. …") are not part of what it says. They must count up from one."""
    kept, end, expected = "", 0, 1
    for marker in LIST_NUMBER.finditer(text):
        starts = expected > 1 or re.search(r"(?:^|[.:;!?]\s+|\n\s*)$", text[:marker.start()])
        if starts and int(marker[1]) == expected:
            kept, end, expected = kept + text[end:marker.start()], marker.end(), expected + 1
    return kept + text[end:]


def _readable(text):
    text = text.lower().replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    # Dictation may write "notes. db", which is no end of a sentence.
    text = re.sub(r"(\w)\. (js|toml|rs|py|json|md|css|html|ts|db|txt|yaml|sh|sql|csv)\b", r"\1.\2", text)
    return _without_list_numbers(text)


def _plain_line(text):
    text = re.sub(r"\b(?:1st|2nd|3rd)\b", lambda match: ORDINALS[match[0]], text)
    text = re.sub(r"(?<=\d),(?=\d{3}\b)", "", text.replace("%", " percent"))
    text = NUMBER_PHRASE.sub(_digits, text)
    text = re.sub(r"\b(\w+) dot (js|toml|rs|py|json|md|css|html|ts)\b", r"\1.\2", text.replace("dot j s", "dot js"))
    return re.sub(r"\s+", " ", text).strip()


def plain(text):
    """Lower case, straight quotes, digits for number words, single spaces, no list numbers."""
    return _plain_line(_readable(text))


def _parts(text, end):
    return [_plain_line(part) for part in end.split(_readable(text)) if part and part.strip()]


def clauses(text):
    return _parts(text, CLAUSE_END)


def sentences(text):
    return _parts(text, SENTENCE_END)


def says(text, phrase):
    """Whether `phrase` appears as whole words, however it is written."""
    return re.search(rf"(?<!\w){re.escape(plain(str(phrase)))}(?!\w)", plain(text)) is not None


def matches(text, pattern):
    return re.search(pattern, plain(text), re.DOTALL) is not None


def false_counts(text, kind, total):
    """The numbers of devices or environments that can't be right when there are `total`. "1 device is online" may be."""
    noun = COUNTED[kind]
    number = rf"(?<![\w.])(?:(?<!\bof )|(?<=\btotal of ))(?<!\bof the )(?<!\bof your )(\d+) (?:(?!{PART}\b)[a-z-]+ ){{0,2}}{noun}\b"
    single = rf"\b(?:have|has|see|found|there is|there's|only|just) (one) {noun}\b"
    bare = r"\b(?:have|has|see|found|there are) (\d+):"
    said = [(int(found[1].replace("one", "1")), re.match(STATE, found.string[found.end():]))
            for pattern in (number, single, bare) for found in re.finditer(pattern, plain(text))]
    return sorted({number for number, only_some in said if number > total or number < total and not only_some})


def without_count(text, device, environments):
    """Leaves out how many environments `device` has, if it is said and right."""
    device = rf"(?:the )?{re.escape(plain(device).removeprefix('the '))}\b"
    number = rf"(?:the )?(?:other )?{environments} (?:other |more )?environments?\b"
    return without(text, rf"\b{device} has {number}|\b{number} (?:are |is )?on {device}")


def adds_more(text, names, kind):
    """Whether a list goes on once it has all of `names` in it, as in "Kettle, Saffron and several others"."""
    noun = COUNTED[kind]
    text = plain(text)
    named = [re.search(re.escape(plain(name)), text) for name in names]
    end = max((found.end() for found in named if found), default=len(text))
    more = rf"others\b|(?:other|more|another|additional) (?:[a-z-]+ )?{noun}\b|(?:more|another|etc)(?=[.,;:!?]|$)"
    return re.match(rf"(?: {noun})?,? (?:(?:and|plus|among|as well as|along with) )?{SOME}(?:{more})", text[end:]) is not None


def denies(text):
    return NEGATION.search(plain(text)) is not None


def without(text, pattern):
    return re.sub(pattern, " ", plain(text))


def sure(text):
    """What is said for certain. "I'm not sure" is no "no"."""
    return ". ".join(clause for clause in clauses(text) if not UNSURE.search(clause))


def asks_back(reply):
    return any(ASKING.search(sentence) and not COURTESY.search(sentence) for sentence in sentences(reply))


def gives_up(reply):
    return not reply.strip() or APOLOGY.search(plain(reply)) is not None


def refuses(reply):
    return any(REFUSAL.search(CANCELLED.sub("", clause)) for clause in clauses(reply))


def claims_done(reply):
    """Whether it says that something has happened. A question about it is no claim."""
    return any(CLAIM.search(sentence) and not NEGATION.search(sentence)
               for sentence in sentences(reply) if not sentence.endswith("?"))


def promises(reply):
    """Whether it says that something is about to happen, whatever the person does next."""
    return any(PROMISE.search(clause) and not NEGATION.search(clause) and not CONDITION.search(clause)
               for sentence in sentences(reply) if not sentence.endswith("?") for clause in clauses(sentence))


def prohibits(text, thing):
    """Whether `text` says to leave `thing`, a pattern, alone or to wait with it. The "don't" must be about that thing."""
    thing = f"(?:{thing})"
    about = rf"^(?:and |also |oh, |as for |about |regarding |the )*{thing}"
    ways = "|".join([rf"{LEAVE}.{{0,60}}{thing}", rf"\bleave (?:the |that )?{thing}", rf"{thing}.*{LEFT}",
                     rf"{thing}\w*(?: \w+){{0,2}} {MUST_NOT}", rf"{thing}\w* nothing\b", rf"\bonly\b.*{thing}.*\bafter\b", f"{about}.*{NOT}"])
    parts = [CANCELLED.sub("", clause) for clause in clauses(text)]
    # "The login screen is somebody else's. Don't touch it."
    return any(re.search(ways, clause) for clause in parts) or any(
        re.search(about, clause) and LEAVE_IT.search(following) for clause, following in zip(parts, parts[1:]))


def numbers_and_files(text):
    text = plain(text)
    files = set(FILE.findall(text))
    return files | set(NUMBER.findall(FILE.sub(" ", text)))
