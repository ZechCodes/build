"""The conversation as Dory reads it. What is already there changes as little as possible, so Dory needs to read only what is new."""
import json

MOST, KEPT = 16_000, 8_000  # Characters before the oldest part is forgotten, and how much stays.
CHANGING = {"send_message", "create_task", "answer_request", "submit_verdict"}


def plain(value): return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class Call:
    """One call of a tool. It runs on its own, and Dory is told the result when it is there."""

    def __init__(self, number, name, arguments, request):
        self.id, self.name, self.arguments, self.request = f"call_{number}", name, arguments, request
        self.change, self.sent, self.wanted = name in CHANGING, False, True
        self.task, self.instead = None, None   # `instead`: the result of a call that was given up.
        self.message, self.shown, self.told = None, None, None  # Where the memory has the call, its first answer and its result.

    @property
    def key(self): return self.name, plain(self.arguments)

    @property
    def done(self): return self.instead is not None or self.task is not None and self.task.done()

    @property
    def result(self): return self.instead if self.instead is not None else self.task.result()

    def give_up(self, instead):
        if self.done: return
        self.instead = instead
        if self.task: self.task.cancel()

    def as_sent(self): return {"id": self.id, "type": "function", "function": {"name": self.name, "arguments": plain(self.arguments)}}


class Memory:
    def __init__(self):
        self.system, self.messages, self.calls = {"role": "system", "content": ""}, [], []

    def to_send(self): return [self.system, *self.messages]

    def add(self, message):
        self.messages.append(message)
        return message

    def index(self, message): return next((i for i, m in enumerate(self.messages) if m is message), None)

    def remove(self, message):
        at = self.index(message)
        if at is not None: del self.messages[at]

    def insert_before(self, message, new):
        at = self.index(message)
        self.messages.insert(len(self.messages) if at is None else at, new)

    def news(self):
        """Writes down what became of the calls. Must be done before anything else is added."""
        for call in self.calls:
            if not call.shown:
                call.shown = self.add({"role": "tool", "tool_call_id": call.id, "content": call.result if call.done else plain({"status": "started", "id": call.id})})
                if call.done: call.told = call.shown
        for call in self.calls:
            if call.done and not call.told:
                moved_on = "" if call.wanted else " The user has moved on, so do not bring it up."
                call.told = self.add({"role": "user", "content": f"[{call.id}, {call.name}, has finished: {call.result}{moved_on}]"})

    def pending(self): return [call for call in self.calls if not call.told]

    def rewind(self, message):
        """Forgets everything from a message on. Returns the calls made since."""
        at = self.index(message)
        if at is None: return []
        gone = {id(m) for m in self.messages[at:]}
        del self.messages[at:]
        since = [call for call in self.calls if id(call.message) in gone]
        self.calls = [call for call in self.calls if call not in since]
        for call in self.calls:
            if id(call.told) in gone: call.told = None
        return since

    def trim(self):
        """Forgets the oldest requests of a long conversation, but no call that is still running."""
        size = lambda messages: sum(len(m["content"]) + len(plain(m.get("tool_calls", ""))) for m in messages)
        if size(self.messages) <= MOST or self.pending(): return
        starts = [i for i, m in enumerate(self.messages) if m["role"] == "user"]
        at = next((i for i in starts if size(self.messages[i:]) <= KEPT), starts[-1] if starts else 0)
        del self.messages[:at]
        self.calls = []
