"""What voice does about talk from further off (`far.py`): it doesn't answer it, stop for it or let it into what the user said."""
import dory_words as D
from lone_no import is_lone


class LeavesAlone:
    """The part of a conversation that leaves such talk alone, unless something is to be looked up or done for it."""

    def for_us(self, text):
        """What was heard, without what was said further off while voice talks or works. That doesn't stop it, unless it is "Stop"."""
        r = self.current
        if not self.hearing.only_far or r and r.open or self.voice.playing and D.only_stop(text): return text
        return "" if self.voice.busy or r and r.working else text

    def is_left_alone(self, r): return r.far and not r.did and not r.to_ask

    def leave_alone(self, r):
        """It is as if it hadn't been heard."""
        if r.raw == self.hearing.text:
            self.ignore("far")
            if is_lone(r.own): self.hearing.keep(r.own)   # It may have been the user's, and nothing answers it.
        self.forget(r)
        r.open, self.current, self.prefix, self.left_off = False, r.earlier, r.prefix, r.left_off

    def learn_loudness(self, r):
        """Something was done for this request, or it was answered. So it was the user's, unless it sounded like someone else's."""
        if r.did and not r.far: self.hearing.near.was_user(r.peak)
        elif r.did or r.heard_at: self.hearing.far.was_answered(r.peak)
