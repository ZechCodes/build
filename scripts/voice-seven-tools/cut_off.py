"""Do the user's words stop in the middle? Only when that is clear: otherwise they are a request."""
import re

from build_side import letters
from whom import A_NOTE, LEAD, WHO, in_line

HESITATION = re.compile(r"(?: (?:um+|uh+|er+|erm))+$")
# Something always follows these. "Plan A" is a name.
OPEN_ENDED = re.compile(r"(?:.* )?(?:the|an|my|our|your|every|and|or|but|because|i'm|i'll|we're|we'll|(?<!plan )(?<!option )(?<!version )(?<!phase )(?<!part )(?<!team )(?<!group )a)")
# A message or a name was still to come.
NO_MESSAGE_YET = re.compile(rf"(?:.* )?(?:(?:tell|ask|message) {WHO} (?:to|that|if|whether)|let {WHO} know"
                            rf"|(?:{A_NOTE} to {WHO}|(?:send|write|leave) {WHO} {A_NOTE}) (?:that|saying|asking|to say)|(?:task|issue|bug|project) (?:called|named|titled))")
TELL = re.compile(rf"{LEAD}(?:tell|ask) (?P<told>{WHO})")
THEM = {"it", "him", "her", "them"}
# These end a question ("what is it for") and what describes something ("the one I sent it to", "the page I asked for"). Anywhere else something follows.
PREPOSITION = re.compile(r"(?P<before>.*) (?:to|with|of|from|for)")
MAY_END = re.compile(r".*\b(?:what|what's|who|who's|whom|whose|which|where|where's|how|why)\b.*|.*\b(?:one|agent|task|project|page|thing|that) (?:that )?(?:i|we|you|they|he|she)\b.*|.* (?!need)\w+(?:ing|ed)")


def cut_off(words, agents=()):
    """`agents`: the names of those that Build has listed. "Tell Mira" lacks its message, but "tell Mira thanks" doesn't."""
    line = HESITATION.sub("", in_line(words).lower())
    told = TELL.fullmatch(line)
    if told and (told["told"] in THEM or letters(told["told"]) in map(letters, agents)): return True
    if OPEN_ENDED.fullmatch(line) or NO_MESSAGE_YET.fullmatch(line): return True
    ends = PREPOSITION.fullmatch(line)
    return bool(ends) and not MAY_END.fullmatch(ends["before"])
