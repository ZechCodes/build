"""A message that waits for something, "If the pump is done, tell Mira to stop": Dory has to find out whether it is so, and then sends it or says why not.

Without a word from here it often stops halfway, with "I'll tell Mira.", "Would you like me to tell Mira?" or a list of tasks, though the user has just said when they want it.
"""
import re

from dory_words import promises
from several import ASKS_WHAT, WHETHER, WHICH
from tells import tells

SETTLE = ("[Nothing has been sent. The user wants the message sent if what they said is so, and doesn't want to be asked. If a result above shows that it is so, call send now."
          " If a result shows that it isn't, send nothing and say that in one short sentence. If no result shows it yet, look it up now.]")
LOOKS = re.compile(r"\b(?:let me|I['’]ll|I will|I(?:['’]m| am) going to) (?:also |now |just |first |then |quickly |go )*(?:check|search|look|find|see)\b", re.I)
LISTS = re.compile(r"^(?:there are|there['’]re|i (?:see|found|have)|you have) (?:\d+|two|three|four|five|six|seven|eight|nine|ten) (?:other |more )?(?:tasks|agents|requests|things)\b|\bfirst few\b", re.I)    # Read out, but nobody asked for a list.


def waiting(said): return [one for one in tells(said) if one.depends]


class Settles:
    """The part of a conversation that sees such a request through."""

    def unsettled(self, r, sentence):
        """Does this leave it open whether the message goes out? Dory is told so once."""
        if r.corrected or r.sends or r.back or r.by_app: return False
        if ASKS_WHAT.search(sentence): return any(one.after for one in waiting(r.text))
        asks = sentence.endswith("?") and WHETHER.search(sentence) and not WHICH.search(sentence)
        return bool((asks or promises(sentence) or LISTS.search(sentence)) and waiting(r.text))

    def not_claimed(self, r):
        """What Dory hears when it says that somebody was told and nobody was; None if it has only to do it. It may have said so without looking whether it is so."""
        return SETTLE if waiting(r.text) and not self.did_change(r) else None

    def stops_short(self, r, reply):
        """Is "Let me check." the last that is said?"""
        last = reply.sayings[-1].text if reply.sayings else ""
        return bool(LOOKS.search(last)) and not (r.corrected or r.sends or r.back or r.by_app) and bool(waiting(r.text))
