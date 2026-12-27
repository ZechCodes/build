"""How often voice may ask back when nothing makes sense, as with a TV on: it asks once, then says "I didn't catch that." once, then is quiet.

A request that is clear is dealt with as always, and so is what the user says about it. When Dory itself doesn't understand a clear one, voice
says so in the same few words and doesn't ask for more. Only something that was done or answered starts it anew.
"""
import re

import dory_words as D

DIDNT_CATCH = "I didn't catch that."
BOTH_TALKED = "Sorry, we were both talking. What did you say?"
A_REST = 6    # So few words may be all that is left of a request.
ANSWERS = 2   # So many times in a row what the user says may belong to a clear request: what it should say, and who it is for.
# Dory says that it doesn't understand, or asks for just anything.
LOST = re.compile(r"\bnot sure (?:I|what|which|who)\b|\b(?:don['’]t|didn['’]t|do not|did not) (?:quite )?(?:understand|catch|follow)\b|\btell me more\b|\b(?:clarify|rephrase)\b"
                  r"|\bwhat (?:would you like|do you want|are you (?:referring|looking|trying|talking))\b[^,]*\?|\bI can (?:help|do for) you\b|\bcan I (?:help|do for you)\b", re.I)


class Unclear:
    def __init__(self): self.asked, self.answers = 0, 0

    def begin(self, r):
        r.clear = D.is_clear(r.text) or r.answers and self.answers > 0
        self.answers = ANSWERS if D.is_clear(r.text) else self.answers - 1 if r.clear else 0

    def only_a_rest(self, r):
        """Voice was talking too: these words came in right after its own, and they ask for nothing. The beginning of them was lost."""
        after_ours = r.own != r.raw and r.raw.endswith(r.own)
        return after_ours and not r.clear and not r.answers and not self.asked and len(r.own.split()) <= A_REST

    def one_too_many(self, r, sentence):
        if not self.asked or r.tried and not r.refused or r.by_app: return False
        return bool(LOST.search(sentence)) or sentence.endswith("?") and not r.clear

    def instead(self, r):
        """What is said instead of asking again; None for nothing."""
        self.asked += 1
        return DIDNT_CATCH if self.asked == 2 or D.is_clear(r.text) else None

    def ended(self, r, said):
        if r.did: self.asked = 0
        elif any(sentence.endswith("?") or LOST.search(sentence) and sentence != DIDNT_CATCH for sentence in said): self.asked += 1
