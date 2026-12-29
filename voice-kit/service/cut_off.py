"""Do the user's words stop in the middle? Only when that is clear: otherwise they are a request."""
import dataclasses, re

from build_side import letters

WHO = r"(?!(?:me|us|for|about|if|whether|what|how)\b)(?:(?:the|my|an?) )?[\w#'-]+(?: [\w#'-]+)*?"
# What people say before what they want.
LEAD = r"(?:(?:and|so|now|then|okay|ok|well|yes|no|please|just|can you|could you|would you|will you|i want you to|i'd like you to|go ahead and) )*"
A_NOTE = r"(?:a |an? new |another )?(?:message|note)"

HESITATION = re.compile(r"(?: (?:um+|uh+|er+|erm))+$")
# Something always follows these. "Plan A" is a name.
OPEN_ENDED = re.compile(r"(?:.* )?(?:the|an|my|our|your|every|and|or|but|because|i'm|(?:i'm|we're) going to|i'll|we're|we'll|(?<!plan )(?<!option )(?<!version )(?<!phase )(?<!part )(?<!team )(?<!group )a)")
# A message or a name was still to come.
# Whom a message is for, without any of the message itself.
NOT_A_NAME = r"(?:that|is|was|are|were|it|it's|they|them|he|him|she|her|i|you|we|me|us|what|how|why|when|where|by|about|so|thanks|thank|sorry)"
NAMED = rf"(?:(?:it|them|him|her)|(?!{NOT_A_NAME}\b)[\w#'-]+(?: (?!{NOT_A_NAME}\b)[\w#'-]+)*)"
NO_MESSAGE_YET = re.compile(rf"(?:.* )?(?:(?:tell|ask|message) {NAMED} (?:to|that|if|whether)|let {WHO} know"
                            rf"|(?:{A_NOTE} to {WHO}|(?:send|write|leave) {WHO} {A_NOTE}) (?:that|saying|asking|to say)|(?:task|issue|bug|project) (?:called|named|titled))")
TELL = re.compile(rf"{LEAD}(?:tell|ask) (?P<told>{WHO})")
THEM = {"it", "him", "her", "them"}
# These end a question ("what is it for") and what describes something ("the one I sent it to", "the page I asked for"). Anywhere else something follows.
PREPOSITION = re.compile(r"(?P<before>.*) (?:to|with|of|from|for)")
MAY_END = re.compile(r".*\b(?:what|what's|who|who's|whom|whose|which|where|where's|how|why)\b.*|.*\b(?:one|agent|task|project|page|thing|that) (?:that )?(?:i|we|you|they|he|she)\b.*|.* (?!need)\w+(?:ing|ed)")

# What isn't the rest of any sentence: a question, or a word that drops what was begun.
ANEW = re.compile(r"(?:(?:what|who|which|where|when|how|why)(?:'s|'re| is| are| do| does| did| was| were| has| have)|(?:is|are|do|does|did|can|could|would) (?:i|you|it|we|they|there|that|this|the|my|any\w*|some\w*)"
                  r"|(?:never ?mind|cancel|wait|no|nope|sorry|actually|forget)\b|stop$)(?: .*|$)")


@dataclasses.dataclass
class Before:
    """What the user said last, if it wasn't used. More words that come soon are the rest of the same sentence."""
    words: str = ""
    at: float = 0.0
    cut: bool = False     # They broke off in the middle. So what begins like a new sentence is one.
    aside: bool = False   # Only words like "okay", which belong to nothing that voice says after them.

    def goes_on(self, words): return bool(words and self.words) and not (self.cut and begins_anew(self.words, words))

    def then(self, words, at, aside=False):
        both = " ".join(filter(None, (self.words, words)))
        return Before(both, at, self.cut and not words, aside and (self.aside or not self.words))

    def without(self, last):
        """`last`: words at the end that weren't the user's after all."""
        return dataclasses.replace(self, words=self.words.removesuffix(last).rstrip()) if last else self

    def ends_in(self, last, now):
        """The last word is written differently `now`."""
        words = self.words.split()
        return dataclasses.replace(self, words=" ".join([*words[:-1], now])) if words[-1:] == [last] != [now] else self


def in_line(words):
    """The words without the marks between them."""
    return " ".join(re.findall(r"[\w#'-]+", words.replace("’", "'")))


def begins_anew(before, words):
    """Do these words start again, rather than finish the sentence that broke off?"""
    before, words = in_line(before).lower().split(), in_line(words).lower().split()
    return before[:2] == words[:2] or bool(ANEW.match(" ".join(words)))


def cut_off(words, agents=()):
    """`agents`: the names of those that Build has listed. "Tell Mira" lacks its message, but "tell Mira thanks" doesn't."""
    line = HESITATION.sub("", in_line(words).lower())
    told = TELL.fullmatch(line)
    if told and (told["told"] in THEM or letters(told["told"]) in map(letters, agents)): return True
    if OPEN_ENDED.fullmatch(line) or NO_MESSAGE_YET.fullmatch(line): return True
    ends = PREPOSITION.fullmatch(line)
    return bool(ends) and not MAY_END.fullmatch(ends["before"])
