"""The bounded subset of Chat Completions used by the voice kit and doctor."""
import json
import re
from dataclasses import dataclass, field

PATH = "/v1/chat/completions"
MODELS = "/v1/models"
LIMIT = 256 * 1024
TEXT = 16 * 1024
ARGUMENTS = 4096
MAX_CALLS = 8
CALL_ID = re.compile(r"[\x21-\x7e]{1,128}")


class InvalidReply(Exception):
    pass


def need(condition):
    if not condition:
        raise InvalidReply()


def pairs(items):
    fields = dict(items)
    need(len(fields) == len(items))
    return fields


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def decode(data):
    def bad_constant(_):
        raise InvalidReply()

    try:
        value = json.loads(data, object_pairs_hook=pairs, parse_constant=bad_constant)
        encode(value)  # Reject invalid Unicode and non-finite numbers, including exponent overflow.
        return value
    except (ValueError, RecursionError):
        raise InvalidReply() from None


def fields(value):
    need(isinstance(value, dict))
    return value


def array(value):
    need(isinstance(value, list))
    return value


def string(value, limit):
    need(isinstance(value, str) and len(value.encode()) <= limit)
    return value


def has_model(data, model):
    models = array(fields(decode(data)).get("data"))
    return any(fields(entry).get("id") == model for entry in models)


def request(model, messages, tools, longest=700):
    body = {"model": model, "messages": messages, "stream": True, "max_tokens": longest}
    if tools:
        body["tools"] = [{"type": "function", "function": {key: value for key, value in tool.items() if key != "type"}}
                         for tool in tools]
    return body


@dataclass
class Call:
    id: str = ""
    type: str = ""
    name: str = ""
    raw: str = ""
    invalid_arguments: bool = False

    def update(self, part):
        for key, limit in (("id", 128), ("type", 8)):
            if part.get(key) is not None:
                incoming = string(part[key], limit)
                prior = getattr(self, key)
                need(not prior or incoming == prior)
                setattr(self, key, incoming)
        function = fields(part.get("function", {}))
        if (name := function.get("name")) is not None:
            self.name = string(self.name + string(name, 48), 48)
        if (arguments := function.get("arguments")) is not None:
            self.raw = string(self.raw + string(arguments, ARGUMENTS), ARGUMENTS)

    def ready(self, offered):
        need(self.type == "function" and self.name and CALL_ID.fullmatch(self.id))
        try:
            arguments = fields(decode(self.raw))
        except InvalidReply:
            self.invalid_arguments = True
            return None, ('{"error":"invalid_arguments","hint":"Arguments must be a valid JSON object. '
                          'The invalid_arguments field preserves the rejected text. No function ran."}')
        if self.name not in offered:
            return arguments, '{"error":"no_such_function","hint":"This function was not offered."}'
        return arguments, None

    def message(self):
        # Some chat servers parse argument JSON again when replaying assistant history.
        # Preserve the rejected text in a JSON object so they can render its matching error.
        arguments = encode({"invalid_arguments": self.raw}).decode() if self.invalid_arguments else self.raw
        return {"id": self.id, "type": "function", "function": {"name": self.name, "arguments": arguments}}


@dataclass
class Reply:
    offered: set
    text: str = ""
    calls: dict = field(default_factory=dict)
    reason: str | None = None

    @classmethod
    def for_tools(cls, tools):
        return cls({tool["name"] for tool in tools})

    def add(self, data, *, streamed):
        choices = array(fields(decode(data)).get("choices"))
        if streamed and not choices:
            return
        need(len(choices) == 1 and self.reason is None)
        choice = fields(choices[0])
        index = choice.get("index", 0)
        need(type(index) is int and index == 0)
        message = fields(choice.get("delta" if streamed else "message"))
        need(message.get("role", "assistant") == "assistant")
        need(message.get("function_call") is None)
        if (text := message.get("content")) is not None:
            self.text = string(self.text + string(text, TEXT), TEXT)
        calls = message.get("tool_calls")
        for position, raw in enumerate([] if calls is None else array(calls)):
            part = fields(raw)
            index = part.get("index") if streamed else position
            need(type(index) is int and 0 <= index < MAX_CALLS)
            self.calls.setdefault(index, Call()).update(part)
        self.reason = choice.get("finish_reason")
        return text

    def finish(self):
        need(self.reason in ("stop", "tool_calls", "length"))
        if not self.calls:
            need(self.reason != "tool_calls")
            return self.text, []
        need(self.reason in ("stop", "tool_calls") and set(self.calls) == set(range(len(self.calls))))
        ordered = [self.calls[index] for index in range(len(self.calls))]
        need(len({call.id for call in ordered}) == len(ordered))
        calls = []
        for call in ordered:
            arguments, error = call.ready(self.offered)
            calls.append((call.name, arguments, call, error))
        return self.text, calls


class Response:
    """Read complete JSON or SSE events, independent of the HTTP chunk boundaries."""
    def __init__(self, content_type, tools):
        self.reply = Reply.for_tools(tools)
        self.streamed = content_type.partition(";")[0].strip().lower() == "text/event-stream"
        self.received = 0
        self.data = bytearray()
        self.buffer = bytearray()
        self.done = False

    def feed(self, chunk):
        """Consume bytes and yield new text from each complete stream event."""
        self.received += len(chunk)
        need(self.received <= LIMIT)
        if not self.streamed:
            self.data.extend(chunk)
            return
        self.buffer.extend(chunk)
        if b"\n" not in chunk:
            return
        lines = self.buffer.split(b"\n")
        self.buffer = lines.pop()
        for line in lines:
            if text := self.line(line.rstrip(b"\r")):
                yield text

    def line(self, line):
        if line.startswith(b"data:"):
            need(not self.done)
            source = line[5:]
            if self.data:
                self.data.extend(b"\n")
            self.data.extend(source.removeprefix(b" "))
        elif not line and self.data:
            if self.data == b"[DONE]":
                self.done = True
                self.data.clear()
                return None
            data, self.data = self.data, bytearray()
            return self.reply.add(data, streamed=True)

    def finish(self):
        if self.streamed:
            need(not self.buffer and not self.data)
        else:
            self.reply.add(self.data, streamed=False)
        return self.reply.finish()
