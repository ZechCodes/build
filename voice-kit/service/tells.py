"""Where the user asks for a message in what they say, and who each one is for: "Tell Mira to stop", and "If the pump is done, tell Mira to stop".

Nobody named in the condition is meant by it. The words come from speech, so the comma before "tell" may be missing.
"""
import re
from typing import NamedTuple

# "Tell Mira to go on" says who and what, so it is a message and never something to look up.
WHAT = (r"(?:to|that|if|whether|about|what|when|why|how|where|who|which|we|i|i'm|it|it's|they|there|he|she|this|please|not|(?<!\bon )(?<!\bin )(?<!\bat )(?<!\bfor )the)"
        r" [\w#]")
WHO = r"(?!(?:me|us|for|about|if|whether|what|how)\b)(?:(?:the|my|an?) )?[\w#'-]+(?: [\w#'-]+)*?"
LEAD = r"(?:(?:and|so|now|then|okay|ok|well|yes|no|please|just|can you|could you|would you|will you|i want you to|i'd like you to|go ahead and) )*"
A_NOTE = r"(?:a |an? new |another )?(?:message|note)"
SAYING = r"(?:that|saying|to say|asking|telling (?:it|him|her|them)) [\w#]"
ASKING = (rf"(?:(?:tell|ask|message) (?P<told>{WHO}) {WHAT}|let (?P<let>{WHO}) know [\w#]"
          rf"|(?:send|write|leave) (?:{A_NOTE} to (?P<to>{WHO})|(?P<sent>{WHO}) {A_NOTE}) {SAYING})")
MESSAGE = re.compile(LEAD + ASKING, re.I)
AND_TELL = re.compile(rf"\b(?:and|then|also) (?:(?:then|also|please) )*(?:tell|ask|message) (?P<told>{WHO}) {WHAT}", re.I)

ASKS = re.compile(rf"\b{ASKING}", re.I)
VERB = re.compile(r"\b(?:tell|ask|message|let|send|write|leave)\b", re.I)
ONLY_WHO = re.compile(r"(?:tell|ask|message) (?P<told>(?!(?:me|us|to|if|that|for|about)\b)(?:the |my )?[\w#'-]+(?: (?!(?:instead|to|that|if|whether|about|when|please|not)\b)[\w#'-]+){0,3})"
                      r"(?: instead)?", re.I)      # "Ask Mira instead."
# "When did Mira ask Bob to stop?" is a question.
CONDITION = re.compile(r"\b(?:if|unless|once|whenever|after|until|before|while|since|because|now that|as (?:soon|long) as|in case|provided|assuming|otherwise|else"
                       r"|when(?! (?:is|are|was|were|did|does|do|has|have|had|will|would|can|could|should|am)\b))\b", re.I)
# What may stand between the condition and "tell".
BEFORE_IT = re.compile(rf"\b(?:(?:and|but|or|also|otherwise|else|instead|maybe|if (?:not|so|yes|no|it is|it isn't|it's not|it does|it doesn't|they are|they aren't))\s+|{LEAD[3:-2]})+$", re.I)
# "If the agents ask", "when you tell", "if I didn't ask": none of these is the user asking for a message.
NOT_ASKING = re.compile(r"(?:\b(?:i|you|we|they|he|she|it|who|to|not|never|did|do|does|will|would|can|could|should|shall|must|may|might|the|an?|this|that|my|your|its|their|agents|robots)|n't|'ll|'d) $", re.I)
ENDS = re.compile(r"[,.;:?!–—]")


class Tell(NamedTuple):
    who: str        # As the user says it: "Mira", "it", "every agent on the footer".
    before: str     # What was said before it, conditions and all, but no other message.
    text: str       # From "tell" on, as far as the next.
    after: str      # What follows who it is for.
    depends: bool   # Has a condition been given before it?


class Line(NamedTuple):
    """The words alone, where each begins in what was said, and which begin a part of it."""
    words: str
    said: str
    places: dict
    parts: tuple

    def there(self, at): return self.places.get(at, len(self.said))


def in_line(words): return " ".join(re.findall(r"[\w#'-]+", words.replace("’", "'")))


def given(found): return next(filter(None, found.groupdict().values()), "") if found else ""


def line_of(said):
    said, words, places, parts, end = said.replace("’", "'"), "", {}, [], None
    for word in re.finditer(r"[\w#'-]+", said):
        words += " " if words else ""
        places[len(words)] = word.start()
        if end is None or ENDS.search(said[end:word.start()]): parts.append(len(words))
        words, end = words + word[0], word.end()
    return Line(words, said, places, tuple(parts))


def begins(line, at, first):
    """Where the request that has its "tell" here begins; None if this isn't one."""
    lead = BEFORE_IT.search(line.words, 0, at)
    if lead or at in line.parts: return lead.start() if lead else at
    waits = first and CONDITION.search(line.words, 0, at) and not NOT_ASKING.search(line.words, 0, at)
    return at if waits else None


def asked_at(line, at):
    """Who the message asked for here is for."""
    end = next((part for part in line.parts if part > at), len(line.words) + 1)
    found = ONLY_WHO.fullmatch(line.words[at:end - 1])
    return (found["told"], at + found.end("told")) if found else next(((given(one), one.end(one.lastgroup)) for one in [ASKS.match(line.words, at)] if one), None)


def tells(said):
    """Every message that is asked for."""
    line, found, reached = line_of(said), [], 0
    for verb in VERB.finditer(line.words):
        begin = begins(line, verb.start(), not found) if verb.start() >= reached else None
        who = asked_at(line, verb.start()) if begin is not None else None
        if who:
            found.append((begin, verb.start(), *who))
            reached = who[1]
    if not found: return []
    ends = [*(begin for begin, *_ in found[1:]), len(line.words) + 1]
    starts = [0, *(end for *_, end in found[:-1])]
    return [Tell(who, line.said[line.there(start):line.there(begin)], line.said[line.there(at):line.there(end)], line.words[after:end].strip(), bool(CONDITION.search(line.words, 0, at)))
            for (begin, at, who, after), start, end in zip(found, starts, ends, strict=True)]


def depending(said):
    """Every message that is asked for, if that isn't what the words begin with or one of them waits for something: "If the pump is done, tell Mira to stop"."""
    found = tells(said)
    return found if any(one.depends for one in found) or found and not MESSAGE.match(in_line(said)) and not AND_TELL.search(in_line(said)) else []
