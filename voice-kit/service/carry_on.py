"""The app stops a reply for any loud sound, so a cough ends it. If the user said nothing, voice says the rest.

The app goes by loudness alone: two blocks of 40 ms above .045, and more while voice is louder. So a stop with no such sound just before it
was made on screen, and that one counts.
"""
import re, time

JUST = .7     # Seconds from that sound until the app's stop arrives here.
WAIT = 1.0    # Seconds after the noise in which words would have come, if it had been any.
LONGEST = 8.0 # If the noise goes on for so many seconds, the reply is dropped.
TIMES = 3     # For one request. Where it is loud all the time, the reply would never end.
PART = re.compile(r"(?<=[,:;])\s")


def rest(text, heard):
    """What to say again of a sentence: from the beginning of the part in which it was cut off. The cough may have covered the last word heard."""
    if heard == text: return ""
    sure = len(heard.rpartition(" ")[0])
    return text[max((part.end() for part in PART.finditer(text) if part.start() <= sure), default=0):]


class CarryOn:
    """The part of the Dory mode that goes on after a noise."""

    def begin_carrying_on(self): self.left_off = None   # What a noise cut off: (its request, {sentence: what was heard of it}, when).

    def by_noise(self):
        """Was it a sound in the room that made the app stop the reply?"""
        return time.monotonic() - self.hearing.noise_at < JUST and not self.hearing.closed

    async def keep_in_mind(self, r, keeping):
        """`keeping` writes down what was heard, and returns it."""
        heard = await keeping
        if r is self.current: self.left_off = r, heard, time.monotonic()

    def carry_on(self):
        """Called while nobody says anything. True if voice goes on, or may do so in a moment."""
        if not self.left_off: return False
        r, heard, since = self.left_off
        if time.monotonic() - self.hearing.noise_at - self.hearing.late() < WAIT: return time.monotonic() - since < LONGEST
        self.left_off = None
        if r is not self.current or r.carried >= TIMES or not self.goes_on(r, heard): return False
        r.carried += 1
        self.note("carried_on", times=r.carried, again=not r.finished)
        return True

    def goes_on(self, r, heard):
        if r.finished or r.only_waits and self.line.keeps: return self.say_rest(r, heard)
        if r.by_app or any(call.change and call.request is r for call in self.memory.calls): return False   # What came of a change is said anyway.
        self.ask_again(r)
        return True

    def say_rest(self, r, heard):
        left = [(saying, again) for saying, words in heard.items() if (again := rest(saying.text, words))]
        for saying, again in left:
            reply, saying.text = saying.message, saying.text[:-len(again)].rstrip()
            more = self.say(r, again, reply)
            if not reply: continue
            reply.sayings.insert(reply.sayings.index(saying) + 1, more)
            if self.memory.index(reply.message) is None: self.memory.messages.append(reply.message)
            reply.put()
        return bool(left)

    def ask_again(self, r):
        """It was still being worked on. An older bridge has dropped what was being looked up."""
        words = r.message["content"]
        self.forget(r)
        if not self.line.keeps: self.spare = {}
        r.message, r.runs = self.memory.request(words), 0
        r.task = self.start(self.work(r))
