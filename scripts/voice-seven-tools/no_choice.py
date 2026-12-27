""" "Yes" to a question that it doesn't answer, such as "Which one do you mean?".

Dory then takes the first of them, and a message went to an agent that nobody had named. So the question is asked again, and after
another "yes" voice says that it hasn't done it, and why.
"""
import re

import whom
from build_side import folded
from listing import OFFERS_ALL

# Words that agree to something, but don't say to what.
AGREES = set("yes yeah yep yup sure right correct exactly okay ok please do go ahead and send tell ask it them him her that's that one now of course just the i mean".split())
WHICH = re.compile(r"\bwhich\b(?! (?:is|has|was)\b)|(?:^|[,;:] |\b(?:and|to|for|me|say|know) )whom?\b", re.I)
ONE_OF = re.compile(r"\b(?:one|any|which) of (?:these|those|them)\b", re.I)      # The names come in the next sentence.
OR = re.compile(r"[\w'-]+ or (?!not\b)[\w'-]+")
SHORTER = "Which one do you mean?"
NOT_SENT = "I haven't sent it, because I don't know which agent you mean."
NOT_DONE = "I can't do that, because I don't know which one you mean."


def question_in(sayings):
    """The question at the end of a reply. One more sentence may come after it: "Which one? There are three."."""
    return next((saying.text for saying in reversed(sayings[-2:]) if saying.text.endswith("?")), "")


def wants_choice(question, before):
    """Can't a "yes" answer it? An "or" that the user said themselves is part of what they asked for."""
    if OFFERS_ALL.search(question): return False
    return bool(WHICH.search(question) or ONE_OF.search(question)) or any(ways not in folded(before) for ways in OR.findall(folded(question)))


def only_agrees(answer):
    said = folded(answer).split()
    return bool(said) and set(said) <= AGREES


def asked_by(request):
    """The question that the replies to a request ended with."""
    return question_in([saying for reply in request.replies for saying in reply.sayings])


class NoChoice:
    """The part of a conversation that asks again when a "yes" doesn't say which one."""

    @staticmethod
    def asked_which(last):
        """Did voice ask which one, or say that it still doesn't know?"""
        if not last or last.changed: return False
        question = asked_by(last)
        return wants_choice(question, (last.unchosen or last).text) if question else bool(last.unchosen)

    def still_which(self, r):
        last = r.earlier
        if not only_agrees(r.text) or not self.asked_which(last): return None
        r.unchosen = last.unchosen or last
        self.note("not_chosen", again=bool(last.unchosen))
        if last.unchosen: return self.say_itself(r, NOT_SENT if whom.is_message(r.unchosen.text) else NOT_DONE)
        question = asked_by(last)
        return self.say_itself(r, SHORTER if ONE_OF.search(question) else question)
