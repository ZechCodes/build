"""Do the user's words stop in the middle? Only when that is clear: otherwise they are a request."""
import re

from build_side import letters
from tells import A_NOTE, LEAD, WHO, in_line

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
