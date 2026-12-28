"""A message whose first words were lost: "Has some to Relay fixer that the relay is down."

Someone is named and so is what they should know, but nothing says what to do with it. Dory would look something up. Voice asks instead
whether that agent should be told, and only a yes sends it. Words that make sense as they are go to Dory.
"""
import re

LEAD = r"\W*(?P<lead>[\w'-]+(?: [\w'-]+){0,4}?),? (?:to|too|two|2) (?:the )?"
THAT = re.compile(r",? that\b", re.I)
# With one of these in front, it is a question, something said about a message, or something else to do. A lone "said" or "sent" is a misheard "say" or "send".
SENSE = re.compile(r"\b(?:what|who|whom|whose|which|when|where|why|how|if|because|did|does|do|is|are|am|was|were|be|been|will|would|could|can|should|may|might|must"
                   r"|i|you|we|he|she|they|it|someone|somebody|anyone|anybody|everyone|nobody|nothing|something|anything|everything|there"
                   r"|the|a|an|my|your|our|its|their|his|her|any|every|all|message|messages|note|notes|reply|replies|answer|answers|task|tasks|thing|things|one|ones"
                   r"|open|show|find|read|look|search|list|check|go|going|come|back|get|give|gave|add|move|assign|connect|link|compare|listen|listening|talk|talking|speak"
                   r"|switch|change|rename|close|belongs?|thanks|thank|according|next|close|due|similar|sounds?|seems?|looks?|not|no|don't|never|stop|cancel|forget|wait)\b"
                   r"|\w'(?:s|re|ve|ll|d|m)\b|\w \w*?\b(?:said|says|sent|told|spoke|wrote|has|had|have)\b|\b(?:has|had|have) (?:to|been|got)\b", re.I)
# "The message to Mira that failed" tells which message, not what Mira should know.
WHICH = r"(?:is|are|was|were|has|had|have|does|did|do|can|could|will|would|should|took|takes|goes|went|got|gets|says|makes|made|needs?|wants?|\w+(?:led|ped|ted|ked|sed|ned))\b"
WHAT = rf"(?P<what>(?!{WHICH})[\w#'-]+ \S.*)"


def makes_no_sense(lead): return not SENSE.search(lead)


def name_starts(words):
    """Where the name begins after words that make no sense; None if they do make sense."""
    found = re.match(LEAD, words, re.I)
    return found.end() if found and makes_no_sense(found["lead"]) else None


def message_in(words, names):
    """Which of the names is probably meant to be told something, and what; None if the words may mean anything else."""
    names = sorted(names, key=len, reverse=True)
    found = names and re.fullmatch(rf"{LEAD}(?P<name>{'|'.join(map(re.escape, names))}){THAT.pattern} {WHAT}", words, re.I | re.S)
    if not found or not makes_no_sense(found["lead"]): return None
    return next(name for name in names if name.lower() == found["name"].lower()), found["what"].rstrip(" .?!")
