"""A request ends where the user declined a part of it on the screen: voice says so, and asks nothing."""
from declined import was_declined
from several import how_it_went, unique, without
from withdrawal import in_a_sentence

SAID = "[The user declined something on the screen, and has been told that it wasn't done. Say nothing about it. Answer only what else they asked.]"
NO_MORE = {"error": "not_asked", "hint": "Nothing was done, because the user has just declined a part of this request. Don't ask about it."}


class TurnedDown:
    """The part of a conversation that ends a request of which the user declined something."""

    def has_declined(self, r): return any(call.request is r and was_declined(call) for call in self.memory.calls)

    def turned_down(self, r):
        """Says that it was declined. True if the request ends there: Dory only goes on if it has something else to answer."""
        ended = [call for call in self.wanted() if call.done]
        declined = [call for call in ended if was_declined(call)]
        if not declined: return False
        own = any(call.request is r for call in declined)
        said = self.how_they_ended(ended) if own else None
        if own and self.group(r): said = said or self.how_they_ended(declined)   # What was looked up was only for the messages.
        self.memory.news()
        self.say_itself(r, said or self.how_they_ended(declined))
        r.summed_up = bool(said)
        if not said: self.memory.add("user", SAID)
        return bool(said)

    def how_they_ended(self, calls):
        """A sentence for each of them, what was declined first; None if one of them is for Dory to say."""
        told = [self.how_one_ended(call) for call in sorted(calls, key=lambda call: not was_declined(call))]
        return " ".join(dict.fromkeys(told)) if all(told) else None

    def how_one_ended(self, call):
        if call.name == "send_message" and (self.group(call.request) or len(self.sends(call.request)) > 1): return self.how_messages_went(call.request)
        return self.confirmation(call) or call.sent_as and in_a_sentence(call)

    def how_messages_went(self, r):
        """Who was told, whose message was declined, and who is left. What still waits on the screen is told when it ends."""
        declined = unique(self.sent_to(call) for call in self.sends(r) if was_declined(call))
        waiting = [self.sent_to(call) for call in self.wanted_still(r) if call.name == "send_message"]
        left, more = self.left(r)
        return how_it_went(self.told(r), self.unsure(r), without(left, [*declined, *waiting]), more, declined)
