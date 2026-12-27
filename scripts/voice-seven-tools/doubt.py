"""A message that may not be the user's: voice has just asked what it should say, and what came was much quieter than they usually are.

After a question any words count as the answer, so a TV could have its own sent. Such a message is read back, and only a yes sends it. That
costs a user who talks quietly one more question, and it is asked only once.
"""
import re

import whom
from build_side import letters
from dory_calls import written
from dory_memory import plain
from on_screen import HERE, THIS
from own_words import theirs
from which import in_speech

YES = re.compile(r"(?:(?:yes|yeah|yep|yup|sure|right|correct|exactly|okay|ok|please|do|go ahead|of course|that's (?:right|it)|(?:send|tell) (?:it|that|them|him|her)|thanks|thank you)\b\W*)+", re.I)
NO = re.compile(r"(?:no|nope|nah)\b\W*(?:(?:thanks|thank you|please|don't|do not|it wasn't|that wasn't(?: me)?)\b\W*)*", re.I)
NOT_YOU = "I didn't send anything, because I couldn't tell if that was you."


class Doubted:
    """The message that is read back. `call`: the one that Dory made for it."""

    def __init__(self, call, agent): self.call, self.agent, self.message = call, agent, str(call.arguments["message"])

    def was_read(self, _): return False

    def aloud(self): return f"Should I tell {in_speech(self.agent)}: {self.message.rstrip(' .')}?"


class Doubt:
    """The part of a conversation that doubts whether it was the user."""

    def begin_doubting(self): self.doubted = None

    def by_loudness(self, r, call):
        """What may be a TV isn't sent. It is read back instead."""
        if call.name != "send_message" or call.instead or not self.may_not_be_theirs(r, call): return
        r.to_ask = self.doubted = Doubted(call, self.agent_aloud(r, call))
        call.instead = plain({"error": "not_asked", "hint": f"Nothing was sent, because the user may not have said that. Ask them: {self.doubted.aloud()}"})
        self.note("read_back", loudness=round(self.how_loud(r), 3), usual=round(self.hearing.near.usual or r.loud_before, 3))

    def may_not_be_theirs(self, r, call):
        """Is it a much quieter answer, that neither names the agent nor only says who the message before was for?"""
        if not r.answers or not self.is_quiet(r) or letters(self.agent_aloud(r, call)) in letters(r.text): return False
        return not theirs(str(call.arguments.get("message", "")), r.before)

    def how_loud(self, r): return r.peak or self.hearing.near.peak

    def is_quiet(self, r): return self.hearing.near.is_quieter(self.how_loud(r), r.loud_before)

    def loud_until(self, old):
        """How loud the user was up to that request. One that may not have been theirs doesn't count."""
        return old.loud_before if old.open or self.is_quiet(old) else old.peak

    def agent_aloud(self, r, call):
        name, row = self.name_in(call), r.screen and r.screen.rows.get("agent")
        return row["name"] if row and (HERE.fullmatch(name) or THIS.fullmatch(name)) else name

    def after_reading_back(self, r):
        """A yes sends it. Other words are dealt with as always, unless they are as quiet: then it isn't asked again."""
        call = self.doubted and self.doubted.call
        if not call or not r.answers or not self.just_before(call): return None
        if YES.fullmatch(r.text): return self.call_for(r, written(call.name, {"agent": self.doubted.agent, "message": self.doubted.message}), call.arguments)
        if NO.fullmatch(r.text): return self.say_itself(r, "Okay, I won't.")
        return self.say_itself(r, NOT_YOU) if self.is_quiet(r) and not whom.is_message(r.text) else None
