"""A message for several agents: "Tell every working agent in Nightjar to stop."

Dory sends them one at a time and likes to stop after the first, or to say that it told them all. So it is told who is left, and at the
end voice says who was told and who wasn't, by what Build answered. Nobody is added: Dory still picks each one from what it looked up.
"""
import re
from typing import NamedTuple

import whom
from build_side import NOUNS, identity, letters
from dory_words import claims, counted, promises
from which import in_speech
from withdrawal import is_unsure, was_done

GROUP = re.compile(rf"\b(?:all|every\w*|each|both|others|rest|robots|(?:{NOUNS})s)\b(?!')", re.I)
ONLY_ONE = re.compile(r"\b(?:one|any\w*|some\w*|either|whichever|who|whoever)\b", re.I)
EVERYONE = re.compile(r"\b(?:all|every\w*|each|both|them)\b", re.I)
BUSY, IDLE = re.compile(r"\b(?:working|busy|running|active)\b", re.I), re.compile(r"\b(?:idle|free|inactive|sleeping)\b", re.I)
DEPENDS = re.compile(r"\b(?:if|when|unless|while|who\w*|that|which|ones?)\b", re.I)
WHETHER, WHICH = re.compile(r"\b(?:should|shall|may|can) I\b|\b(?:would you like|do you want) me to\b", re.I), re.compile(r"\b(?:which|who\w*|what|or)\b", re.I)
WHICH_ONE = re.compile(r"\bwhich (?:one|of them|agent|robot)s?\b|\b(?:all|each|every\w*)\b.*\bor (?:just|only)\b", re.I)   # "All of them, or just one?"
# "What should I say?" and "What would you like them to know?", but not "What should I do?".
ASKS_WHAT = re.compile(r"\bwhat (?:[a-z]+ )?(?:(?:should|shall|can|could|may|(?:would|do) you (?:like|want)|you want|you'd like|to)\b[\w' -]{0,30}?\b(?:say|tell|send|ask|write|pass on)"
                       r"|(?:should|(?:would|do) you (?:like|want)) (?:it|them|they|each|all)\b[\w' ]{0,20}?\b(?:do|know|hear))\b|\bwhat(?:'s| is| should be) (?:the|your) message\b(?! (?:about|from))", re.I)
NARROWER = re.compile(r"\b(?:on|with|about|for|by|who\w*|that|which|having|doing)\b", re.I)     # "The agents on the payment page": the list may hold more than those.
TOLD = re.compile(r"\b(?:told|asked|informed|notified|messaged|let|(?:sent|passed|forwarded)\b.*? to)\b(.*?)(?=\b(?:that|to|if|about|know|with|for)\b|$)")    # Whom, in "I've told them to stop."
THE_END = ("declined", "denied", "interrupted", "request_limit")   # After these nobody else is told.
MOST_NAMES = 5      # More than that are counted.
SHORTLY = 1.0       # How long to wait for what Build says of the others, once it has answered one.


class Agent(NamedTuple):
    name: str
    project: str = ""

    def is_one(self, other): return letters(self.name) == letters(other.name) and (not self.project or not other.project or self.project == other.project)


def group(words, side):
    """The words that say which agents a message is for, if they are several and none has been named; None otherwise."""
    line = whom.in_line(words)
    first = whom.MESSAGE.match(line)
    phrases = [whom.given(first), *(whom.given(also) for also in whom.AND_TELL.finditer(line, first.end() if first else 0))]
    several = next((phrase for phrase in phrases if GROUP.search(phrase) and not ONLY_ONE.search(phrase)), None)
    return None if whom.named(words, side) else several


def who_for(words):
    """The request without what it is they should do, if that is clear. "Tell every robot to save their work" is not about those at work."""
    who, to, what = words.rpartition(" to ")
    return who if to and not DEPENDS.search(what) else words


def says_told(sentence, name):
    """Is this one of those the sentence says were told? In "I've told Mira that Bob is done" Bob isn't."""
    name = whom.in_line(in_speech(name)).lower()
    return bool(name) and any(re.search(rf"\b{re.escape(name)}\b(?!')", who) for who in TOLD.findall(whom.in_line(sentence).lower()))


def listed(agents, word="and"):
    names = [in_speech(agent.name) for agent in agents]
    return f" {word} ".join(filter(None, (", ".join(names[:-1]), names[-1])))


def unique(agents):
    kept = []
    for agent in agents:
        if not any(agent.is_one(one) for one in kept): kept.append(agent)
    return kept


def without(agents, others): return [agent for agent in agents if not any(agent.is_one(one) for one in others)]


def how_it_went(told, unsure, left, more=0, declined=()):
    """`more`: how many others there are that Dory hasn't seen."""
    if not told and not unsure and not declined: return "I haven't sent that to anyone yet."
    parts = [f"I've sent that to {listed(told) if len(told) <= MOST_NAMES else counted(len(told), 'agent')}."] if told else []
    if unsure: parts.append(f"I'm not sure whether it reached {listed(unsure, 'or')}.")
    if declined: parts.append(f"You declined the message to {listed(declined)}.")
    if left: parts.append(f"I haven't told {listed(left, 'or') if len(left) + more <= MOST_NAMES else counted(len(left) + more, 'other')}.")
    return " ".join(parts)


class Several:
    """The part of a conversation that keeps count of who was told."""

    def group(self, r): return None if r.by_app else group(r.text, self.side)

    def who_for(self, r): return who_for(r.text) if self.group(r) else r.text

    def sends(self, r): return [call for call in self.memory.calls if call.request is r and call.name == "send_message" and call.done and call.outcome]

    @staticmethod
    def sent_to(call):
        to = call.outcome.get("sent_to") or {}
        return Agent(to.get("agent") or str(call.arguments.get("agent", "")), to.get("project") or "")

    def told(self, r): return unique(self.sent_to(call) for call in self.sends(r) if was_done(call))

    def unsure(self, r): return without(unique(self.sent_to(call) for call in self.sends(r) if is_unsure(call.outcome) or call.outcome.get("error") == "not_known"), self.told(r))

    def not_sent(self, r): return without(unique(self.sent_to(call) for call in self.sends(r) if not was_done(call)), [*self.told(r), *self.unsure(r)])

    def did_change(self, r):
        """Has Build done something for this request, or had it been done before?"""
        return any(call.request is r and call.change and call.outcome and (was_done(call) or call.outcome.get("error") == "already_done") for call in self.memory.calls)

    def lists(self, r):
        """What Build answered when Dory looked up agents for this request."""
        return [call for call in self.memory.calls if call.request is r and call.name == "search" and call.outcome and call.arguments.get("kind") == "agent" and "rows" in call.outcome]

    def of_the_list(self, call, answer):
        """The ID of the one that is meant, where Build knows two agents with a name. "Tell everyone in Lantern to stop" says in which project."""
        r = call.request
        lists = self.lists(r) if call.name == "send_message" and answer.get("error") == "ambiguous" and self.group(r) else []
        place = str(lists[-1].arguments.get("place", "")) if lists else ""
        if not place or not whom.shares_a_word(place, r.text) and not (r.screen and r.screen.points_at_place(r.text)): return None
        found, name = lists[-1].outcome, letters(str(call.arguments["agent"]))
        where = lambda row: (letters(row["name"]), *((row.get(key) or found.get(key)) for key in ("project", "device")))
        listed = [where(row) for row in found["rows"]]
        same = [row["id"] for row in answer.get("choices") or [] if letters(row["name"]) == name and where(row) in listed]
        return same[0] if len(same) == 1 else None

    def found(self, r):
        """The agents in the last list that Dory looked up for this request, and how many more there are."""
        lists = self.lists(r)
        asked = lambda call: {key: value for key, value in call.arguments.items() if key != "offset"}
        parts = [call.outcome for call in lists if asked(call) == asked(lists[-1])]
        rows = [(row, Agent(row["name"], row.get("project") or part.get("project") or "")) for part in parts for row in part["rows"]]
        more = max((part.get("total") or 0 for part in parts), default=0) - len(unique(agent for _, agent in rows))
        return unique(agent for row, agent in rows if self.is_meant(r, row)), max(0, more)

    def is_meant(self, r, row):
        which, status = self.who_for(r), str(row.get("status", "")).lower()
        if not status: return True
        return not (BUSY.search(which) and status == "idle" or IDLE.search(which) and status == "working")

    def left(self, r):
        """Those of the list that nothing was sent to. Only for a message to several."""
        if not self.group(r): return self.not_sent(r), 0
        found, more = self.found(r)
        return without(unique([*found, *self.not_sent(r)]), [*self.told(r), *self.unsure(r)]), more

    def remind(self, r):
        """Dory is told who is left, each time that somebody was told."""
        told = self.told(r)
        if len(told) <= r.reminded or not self.group(r) or self.wanted(): return
        who = self.not_told_yet(r)
        if not who: return
        r.reminded = len(told)
        self.memory.add("user", f"[{who} If there is none, say in one short sentence who was told.]")

    def nobody_told(self, r):
        """What Dory hears when it has sent nothing, once it has seen who they are; None before that."""
        who = self.group(r) and self.not_told_yet(r)
        return who and f"[Nothing has been sent yet. {who}{'' if NARROWER.search(self.group(r)) else " Don't ask whether to."}]"

    def has_said_what(self, r):
        """What Dory hears when it has asked for a message that the user has given."""
        who = self.group(r) and self.not_told_yet(r) or "Call send now. If you don't know who it is for, look it up or ask."
        return f"[Nothing has been sent yet. The user has already said what the message is, so don't ask for it. {who}]"

    def asks_for_message(self, r, sentence):
        """Does it ask "What should I say?" though the user has said it? If Dory asks once more, it may."""
        return bool(ASKS_WHAT.search(sentence)) and not (r.corrected or r.sends or r.back or r.by_app) and whom.says_what(r.text)

    def waits(self, r, reply, sentence):
        """Must it be clear first that no question comes after it? Between "I'll tell both of them." and "What should I say?" nobody was told."""
        return bool(reply.waiting) or promises(sentence) and not r.sends

    def without_promises(self, r, reply):
        reply.waiting = [sentence for sentence in reply.waiting if not promises(sentence)]
        self.say_waiting(r, reply)

    def say_waiting(self, r, reply):
        waiting, reply.waiting = reply.waiting, []
        reply.sayings += [self.say(r, sentence, reply) for sentence in waiting]

    def asks_for_nothing(self, r, sentence):
        """Does it ask "Should I send that to each of them?" or "Which one?" though the user has just said that it's for all of them?"""
        if r.corrected or self.sends(r) or not sentence.endswith("?"): return False
        if not WHICH_ONE.search(sentence) and (WHICH.search(sentence) or not WHETHER.search(sentence)): return False
        who = self.group(r)
        return bool(who and not NARROWER.search(who) and self.not_told_yet(r))

    def not_told_yet(self, r):
        left, more = self.left(r)
        names = ", ".join(one.name for one in left) + (f" and {more} more, which you can search for" if more else "")
        return names and f"The user asked for several. Not told yet: {names}. Call send now for each of them that the user means."

    def told_all(self, r):
        """Everybody in the list was told, or it can't go on. Then that is said, without asking Dory again."""
        if not self.group(r) or self.wanted_still(r) or not self.told(r): return False
        found, _ = self.found(r)
        left, more = self.left(r)
        ends = any(call.outcome.get("error") in THE_END for call in self.sends(r))
        if not ends and (not found or left or more): return False
        self.memory.news()
        self.say_itself(r, how_it_went(self.told(r), self.unsure(r), left, more))
        r.summed_up = True
        return True

    def wanted_still(self, r): return [call for call in self.wanted() if call.request is r and not call.done]

    def more_than_true(self, r, sentence):
        """Does it say that somebody was told who wasn't, though others were?"""
        if not claims(sentence) or not self.sends(r): return False
        left, more = self.left(r)
        known = [Agent(name) for id_, name in self.side.names.items() if identity(id_) == "agent"]
        others = without(known, [*self.told(r), *self.unsure(r)])
        return any(says_told(sentence, one.name) for one in others) or bool((left or more) and EVERYONE.search(sentence)) or any(letters(one.name) in letters(sentence) for one in left)

    def sum_up(self, r):
        """What Dory has left out, once it has finished: said if it said nothing after sending, or doesn't name those who are left."""
        if r.summed_up: return
        told, (left, more) = self.told(r), self.left(r)
        said = " ".join(saying.text for saying in r.replies[-1].sayings) if r.replies else ""
        if said.endswith("?") or not told and not self.unsure(r): return
        if said and not (self.group(r) and (left or more)) or said and left and not more and all(letters(one.name) in letters(said) for one in left): return
        self.say_itself(r, how_it_went(told, self.unsure(r), left, more))
