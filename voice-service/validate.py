# SPDX-License-Identifier: Apache-2.0
"""Support for the offline examples. No sockets, clock, permissions or model."""

import json
import re
from base64 import b64decode, b64encode
from dataclasses import dataclass, field
from hashlib import sha256


class ContractError(ValueError):
    def __init__(self, kind, reason):
        super().__init__(reason)
        self.kind = kind
        self.step = None


def require(condition, reason, kind="ordering"):
    if not condition:
        raise ContractError(kind, reason)


def shape(condition, reason):
    require(condition, reason, "structural")


def unique_object(pairs):
    value = {}
    for key, member in pairs:
        shape(key not in value, "duplicate JSON key")
        value[key] = member
    return value


def invalid_number(_value):
    raise ContractError("structural", "non-JSON number")


def parse(text):
    return json.loads(
        text, object_pairs_hook=unique_object, parse_constant=invalid_number
    )


def read_json(path):
    return parse(path.read_text(encoding="utf-8"))


def compact(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def bytes_in(text):
    return len(text.encode("utf-8"))


def equal(left, right):
    # Python container equality conflates booleans and integers.
    return json.dumps(left, sort_keys=True) == json.dumps(right, sort_keys=True)


def escaped_size(value):
    return bytes_in(compact(value).replace("<", r"\u003c"))


# This runner handles the subset used by these two schemas. Authors can use
# any Draft 2020-12 validator and apply the remaining rules from README.md.
TYPES = {"object": dict, "array": list, "string": str, "integer": int, "boolean": bool}


def object_matches(value, schema, definitions):
    props = schema.get("properties", {})
    extra = schema.get("additionalProperties", True)
    names = schema.get("propertyNames", True)
    return (
        len(value) <= schema.get("maxProperties", len(value))
        and all(key in value for key in schema.get("required", []))
        and all(
            matches(key, names, definitions)
            and matches(member, props.get(key, extra), definitions)
            for key, member in value.items()
        )
    )


def array_matches(value, schema, definitions):
    contains = schema.get("contains")
    return (
        schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", len(value))
        and (
            not schema.get("uniqueItems") or len(set(map(compact, value))) == len(value)
        )
        and (
            contains is None
            or any(matches(item, contains, definitions) for item in value)
        )
        and all(matches(item, schema.get("items", True), definitions) for item in value)
    )


def local_matches(value, schema, definitions):
    if "type" in schema and type(value) is not TYPES[schema["type"]]:
        return False
    if isinstance(value, dict):
        return object_matches(value, schema, definitions)
    if isinstance(value, list):
        return array_matches(value, schema, definitions)
    if isinstance(value, str):
        return (
            schema.get("minLength", 0)
            <= len(value)
            <= schema.get("maxLength", len(value))
            and re.search(schema.get("pattern", ""), value) is not None
        )
    if type(value) is int:
        return schema.get("minimum", value) <= value <= schema.get("maximum", value)
    return True


def matches(value, schema, definitions):
    if isinstance(schema, bool):
        return schema
    if "$ref" in schema:
        return matches(
            value, definitions[schema["$ref"].removeprefix("#/$defs/")], definitions
        )
    if "const" in schema and not equal(value, schema["const"]):
        return False
    if "enum" in schema and not any(equal(value, option) for option in schema["enum"]):
        return False
    if (
        "oneOf" in schema
        and sum(matches(value, branch, definitions) for branch in schema["oneOf"]) != 1
    ):
        return False
    if "if" in schema:
        branch = "then" if matches(value, schema["if"], definitions) else "else"
        return matches(value, schema.get(branch, True), definitions)
    return local_matches(value, schema, definitions) and all(
        matches(value, rule, definitions) for rule in schema.get("allOf", [])
    )


def samples(encoded):
    raw = b64decode(encoded, validate=True)
    shape(
        len(raw) % 2 == 0 and b64encode(raw).decode("ascii") == encoded,
        "noncanonical PCM",
    )
    return len(raw) // 2


def tool_sizes(tools):
    definitions = [
        {key: value for key, value in tool.items() if key != "type"} for tool in tools
    ]
    shape(bytes_in(compact(definitions)) <= 12 * 1024, "tool catalogue too large")
    shape(len({tool["name"] for tool in tools}) == len(tools), "duplicate tool name")
    for tool in tools:
        parameters = tool["parameters"]
        shape(
            set(parameters["required"]) <= parameters["properties"].keys(),
            "unknown required property",
        )
        texts = [
            tool["description"],
            *(
                entry["description"]
                for entry in parameters["properties"].values()
                if "description" in entry
            ),
        ]
        shape(
            all(text.strip() and bytes_in(text) <= 256 for text in texts),
            "invalid description",
        )


def message_size(event):
    kind = event["type"]
    if kind == "input_audio_buffer.append":
        shape(samples(event["audio"]) == 960, "input block size")
    elif kind == "response.output_audio.delta":
        shape(1 <= samples(event["delta"]) <= 1920, "output block size")
    elif kind.startswith("session.updat"):
        tool_sizes(event["tools"])
    elif kind == "response.function_call_arguments.done":
        shape(
            bytes_in(compact(event["arguments"])) <= 4096, "argument object too large"
        )
    elif kind == "conversation.item.create":
        output = event["item"]["output"]
        shape(bytes_in(output) <= 4096 and "<" not in output, "invalid result encoding")
        parse(output)
    elif kind == "announcement":
        shape(bytes_in(event["text"]) <= 512, "announcement too large")
    elif kind == "session.context":
        context_size(event)


def context_size(event):
    names = []
    for device in event["devices"]:
        names.extend([device["name"], *device.get("projects", [])])
        for environment in device["environments"]:
            names.extend([environment["name"], *environment["projects"]])
    shape(all(bytes_in(name) <= 64 for name in names), "context name too large")
    body = {key: event[key] for key in ("devices", "complete")}
    shape(escaped_size(body) <= 2048, "context too large")


@dataclass
class Response:
    emitted: int = 0
    done: bool = False
    cut: bool = False
    short: bool = False
    retired: bool = False
    calls: set = field(default_factory=set)
    reply_sizes: list = field(default_factory=list)


class Trace:
    def __init__(self):
        self.setup = []
        self.features = set()
        self.tool_names = set()
        self.gate = None
        self.input_at = 0
        self.floor = 0
        self.speech = None
        self.context = False
        self.held = False
        self.turn = 0
        self.responses = {}
        self.calls = {}
        self.pending = set()
        self.forwarded = []
        self.overflow_turns = []
        self.closed = False

    def negotiate(self, event):
        kinds = ("session.created", "session.update", "session.updated")
        kind = event["type"]
        require(kind == kinds[len(self.setup)], "setup sequence")
        if kind == "session.update":
            self.features = set(event["features"])
            require(
                self.features <= set(self.setup[0]["features"]),
                "selection was not offered",
            )
            self.tool_names = {tool["name"] for tool in event["tools"]}
        if kind == "session.updated":
            keys = ("version", "features", "tools", "debug_id")
            setup, echo = (
                {key: side[key] for key in keys if key in side}
                for side in (self.setup[1], event)
            )
            require(equal(setup, echo), "setup echo changed")
        self.setup.append(event)

    def accept(self, event):
        require(not self.closed, "event after terminal error")
        if event["type"] == "error" and "turn" not in event:
            self.closed = True
        elif len(self.setup) < 3:
            self.negotiate(event)
        else:
            kind = event["type"]
            require(kind in HANDLERS, "repeated setup")
            require(
                self.gate is not None or kind in {"input.gate", "session.context"},
                "first gate missing",
            )
            HANDLERS[kind](self, event)

    def set_gate(self, event):
        opened = event["open"]
        require(self.gate is not opened, "repeated input gate")
        if opened:
            self.floor = self.input_at
            self.speech = None
        self.gate = opened

    def append(self, event):
        require(
            self.gate is True and event["start"] == self.input_at,
            "input gate or sample offset",
        )
        self.input_at += 960
        require(self.input_at <= 2**53 - 1, "input counter exhausted")

    def gap(self, event):
        require(self.gate is True and self.input_at == event["at"], "gap position")
        self.floor = self.input_at
        self.speech = None

    def speech_start(self, event):
        start = event["start"]
        if start < self.floor:
            return
        require(
            self.speech is None and start < self.input_at, "speech start out of range"
        )
        self.speech = start

    def speech_end(self, event):
        end = event["end"]
        if end <= self.floor:
            return
        require(
            self.speech is not None and self.speech < end <= self.input_at,
            "speech stop out of range",
        )
        self.floor = end
        self.speech = None

    def create(self, event):
        turn = event["turn"]
        require(
            not self.held and turn > self.turn and (self.turn != 0 or turn == 1),
            "invalid new turn",
        )
        require(
            self.turn == 0 or self.responses[self.turn].done,
            "previous turn did not end",
        )
        self.responses[turn] = Response()
        self.turn = turn

    def response(self, event):
        require(event["turn"] in self.responses, "unknown turn")
        return self.responses[event["turn"]]

    def active(self, event):
        response = self.response(event)
        require(event["turn"] == self.turn and not response.done, "inactive response")
        return response

    def delta(self, event):
        response = self.active(event)
        count = samples(event["delta"])
        require(
            not response.short and response.emitted == event["start"],
            "output sample offset",
        )
        response.short = count not in (960, 1920)
        response.emitted += count
        require(response.emitted <= 2**53 - 1, "output counter exhausted")
        if not (response.cut or response.retired):
            self.forwarded.append((event["turn"], event["start"]))

    def done(self, event):
        response = self.active(event)
        response.done = True

    def stop(self, event):
        self.response(event)

    def truncate(self, event):
        response = self.response(event)
        require(
            not response.cut and event["played_samples"] <= response.emitted,
            "invalid cut prefix",
        )
        response.cut = True

    def hold(self, event):
        require(event["held"] != self.held, "repeated Hold state")
        self.held = event["held"]
        if self.held:
            for turn in {self.calls[call_id] for call_id in self.pending} | {self.turn}:
                if turn in self.responses:
                    self.responses[turn].retired = True

    def retire(self, event):
        self.response(event).retired = True

    def overflow(self, event):
        turn = event["turn"]
        response = self.response(event)
        require(
            "tools" in self.features and response.calls,
            "round error outside tool round",
        )
        if response.retired or turn != self.turn:
            return
        response.done = True
        response.retired = True
        self.overflow_turns.append(turn)

    def call(self, event):
        response = self.active(event)
        call_id = event["call_id"]
        require(
            "tools" in self.features and event["name"] in self.tool_names,
            "tool was not offered",
        )
        require(
            call_id not in self.calls and len(self.calls) < 1024,
            "duplicate or excessive call ID",
        )
        require(len(response.calls) < 8 and len(self.pending) < 8, "call capacity")
        response.calls.add(call_id)
        self.calls[call_id] = event["turn"]
        self.pending.add(call_id)

    def result(self, event):
        item = event["item"]
        call_id = item["call_id"]
        require(call_id in self.calls, "result for an unknown call ID")
        if call_id not in self.pending:
            return
        self.pending.remove(call_id)
        response = self.responses[self.calls[call_id]]
        response.reply_sizes.append(bytes_in(item["output"]))
        room = sum(response.reply_sizes) + 32 * (len(response.reply_sizes) - 1)
        require(room <= 4096, "result room exceeded")

    def withdraw(self, event):
        self.response(event)
        require("tools" in self.features, "withdrawal without tools")
        require(
            all(
                self.calls.get(call_id) == event["turn"]
                for call_id in event["call_ids"]
            ),
            "withdrawal for another turn",
        )

    def receive_context(self, _event):
        require(
            "context" in self.features and not self.context and self.gate is None,
            "context placement",
        )
        self.context = True

    def announcement(self, _event):
        require("announcements" in self.features, "announcements were not selected")


HANDLERS = {
    "input.gate": Trace.set_gate,
    "input_audio_buffer.append": Trace.append,
    "input.gap": Trace.gap,
    "input_audio_buffer.speech_started": Trace.speech_start,
    "input_audio_buffer.speech_stopped": Trace.speech_end,
    "response.created": Trace.create,
    "response.output_audio.delta": Trace.delta,
    "response.done": Trace.done,
    "playback.stop": Trace.stop,
    "conversation.item.truncate": Trace.truncate,
    "session.hold": Trace.hold,
    "response.cancel": Trace.retire,
    "response.function_call_arguments.done": Trace.call,
    "conversation.item.create": Trace.result,
    "tools.cancel": Trace.withdraw,
    "session.context": Trace.receive_context,
    "announcement": Trace.announcement,
    "error": Trace.overflow,
}


class Contract:
    def __init__(self, messages, readiness, fixtures):
        self.messages = messages
        self.ready = readiness
        self.fixtures = fixtures
        self.vectors = fixtures["vectors"]

    def readiness(self, status, body):
        definitions = self.ready["$defs"]
        key = {200: "available", 503: "unavailable"}.get(status)
        require(
            key and matches(body, definitions[key], definitions),
            "readiness reply",
            "protocol",
        )
        require(bytes_in(compact(body)) <= 1024, "readiness body too large", "protocol")
        require(
            status != 200 or 1 in body["versions"], "no common version", "incompatible"
        )

    def event(self, step):
        if "raw" in step:
            text = step["raw"]
            value = parse(text)
        else:
            value = dict(step["event"])
            if "pcm" in step:
                pcm = self.fixtures["pcm"][step["pcm"]]
                raw = pcm["value"].to_bytes(2, "little", signed=True) * pcm["samples"]
                field_name = (
                    "audio" if value["type"] == "input_audio_buffer.append" else "delta"
                )
                value[field_name] = b64encode(raw).decode("ascii")
            text = compact(value)
        definitions = self.messages["$defs"]
        shape(bytes_in(text) <= 32768, "message too large")
        shape(
            matches(value, definitions[step["from"]], definitions),
            "message shape or direction",
        )
        message_size(value)
        return value

    def trace(self, steps, setup=None):
        state = Trace()
        prefix = self.fixtures["setups"][setup] if setup else []
        for index, step in enumerate([*prefix, *steps], start=-len(prefix)):
            try:
                state.accept(self.event(step))
            except ContractError as error:
                error.step = index
                raise
            except (ValueError, OverflowError, RecursionError) as cause:
                error = ContractError("structural", "invalid JSON or encoding")
                error.step = index
                raise error from cause
        return state


def load(root):
    return Contract(
        *(
            read_json(root / name)
            for name in (
                "messages.schema.json",
                "readiness.schema.json",
                "vectors.json",
            )
        )
    )


def verify_manifest(root):
    manifest = read_json(root / "manifest.json")
    checksums = manifest["sha256"]
    files = {
        path.relative_to(root).as_posix() for path in root.iterdir() if path.is_file()
    }
    require(files - {"manifest.json"} == checksums.keys(), "manifest file list")
    require(
        manifest["protocol_major"] == 1 and manifest["version"] == "1.0.0",
        "manifest version",
    )
    for name, expected in checksums.items():
        require(
            sha256((root / name).read_bytes()).hexdigest() == expected,
            f"checksum mismatch in {name}",
        )
