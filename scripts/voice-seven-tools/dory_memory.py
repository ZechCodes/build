"""The conversation as Dory reads it. What is already there changes as little as possible, so Dory needs to read only what is new."""
import json

from declined import DECLINED, NO_MORE
from prompts import STANDARD

CHANGING = {"send_message", "create_task", "answer_request", "submit_verdict"}


def plain(value): return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class Call:
    """One call of a tool. It runs on its own, and Dory is told the result when it is there."""

    def __init__(self, called, name, arguments, request, message):
        self.called = called
        self.name, self.arguments, self.request, self.message = name, arguments, request, message
        self.change, self.sent_at, self.wanted = name in CHANGING, None, True
        self.sent_as, self.withdrawn = None, False   # The tool of Build that made the change, and whether it was taken off the screen.
        self.declined = False                     # The user has declined something that it asked of Build.
        self.outcome = {}                         # What Build answered. Empty while the call still waits, so it can be read at any time.
        self.task, self.instead = None, None      # `instead`: the result of a call that was given up.
        self.line = ""                            # What the memory says was called.
        self.by_code = False                      # The user's words say it so plainly that Dory needn't write it.
        self.whole = False                        # The user wants all of this list, not only the first few.
        self.passed = False                       # It fitted several things, and the user has gone on to something else since.
        self.started, self.told = None, None      # Where the memory says that the call has begun, and what came of it.

    def hears(self, answer):
        """What Build has just answered."""
        if (answer or {}).get("error") == "declined": self.declined = self.request.declined = True

    def over(self):
        """Why nothing more goes to Build for it; None while it may."""
        if self.withdrawn: return {"error": "interrupted"}
        if self.declined: return DECLINED
        return NO_MORE if self.request.declined else None

    @property
    def key(self): return self.name, plain(self.arguments), self.whole

    @property
    def done(self): return self.instead is not None or self.task is not None and self.task.done()

    @property
    def result(self): return self.instead if self.instead is not None else self.task.result()

    def give_up(self, instead):
        if self.done: return
        self.instead = instead
        if self.task: self.task.cancel()


class Memory:
    def __init__(self):
        self.messages, self.calls, self.requests, self.aside = [], [], [], ""
        self.begin(STANDARD)

    def begin(self, profile, devices=""):
        """What comes before the conversation and stays there: the profile's rules, the user's devices, and the examples."""
        self.profile, self.always = profile, [{"role": "system", "content": profile.rules + devices}, *profile.shown]

    def to_send(self): return [*self.always, *self.messages]

    def to_warm_up(self):
        """The same with something short after it: for Dory to read before it is needed."""
        return [*self.to_send(), {"role": "user", "content": "Hello."}]

    def to_send_before(self, message):
        """All of it up to a message that is still being written."""
        return [*self.always, *self.messages[:self.index(message)]]

    def add(self, role, content):
        if role == "user" and self.aside: content, self.aside = f"{self.profile.note('while-working', aside=self.aside)}\n{content}", ""
        self.messages.append({"role": role, "content": content})
        return self.messages[-1]

    def request(self, content):
        self.requests.append(self.add("user", content))
        return self.requests[-1]

    def index(self, message): return next((i for i, m in enumerate(self.messages) if m is message), None)

    def remove(self, message):
        at = self.index(message)
        if at is not None: del self.messages[at]

    def news(self, speaking=False):
        """Writes down what became of the calls, and returns those. If somebody else is about to speak, also which of them have only begun."""
        ended = [call for call in self.pending() if call.done]
        for call in self.calls:
            if call.told: continue
            if call.done:
                moved_on = "" if call.wanted else self.profile.added("moved-on")
                call.told = self.add("user", f"[Result of {call.called}: {call.result}{moved_on}]")
            elif speaking and not call.started: call.started = self.add("user", self.profile.note("started", called=call.called))
        return ended

    def told_since(self, message):
        """Has Dory read what came of a call since this message, whoever asked for it?"""
        later = {id(m) for m in self.messages[self.index(message):]}
        return any(id(call.told) in later for call in self.calls)

    def pending(self): return [call for call in self.calls if not call.told]

    def rewind(self, message):
        """Forgets everything from a message on. Returns the calls made since."""
        at = self.index(message)
        if at is None: return []
        gone = {id(m) for m in self.messages[at:]}
        del self.messages[at:]
        self.requests = [m for m in self.requests if id(m) not in gone]
        since = [call for call in self.calls if id(call.message) in gone]
        self.calls = [call for call in self.calls if call not in since]
        for call in self.calls:
            if id(call.told) in gone: call.told = None
            if id(call.started) in gone: call.started = None
        return since

    def trim(self):
        """Forgets the oldest requests of a long conversation, and keeps half of what fits, but no call that is still running."""
        size = lambda messages: sum(len(m["content"]) for m in messages)
        if size(self.messages) <= self.profile.room or self.pending(): return
        starts = [i for i in map(self.index, self.requests) if i is not None]
        at = next((i for i in starts if size(self.messages[i:]) <= self.profile.room / 2), starts[-1] if starts else 0)
        del self.messages[:at]
        self.requests = [m for m in self.requests if self.index(m) is not None]
        self.calls = []
