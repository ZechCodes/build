# SPDX-License-Identifier: Apache-2.0
"""Observe a v1 service session and compare it with one synthetic scenario."""

from collections import deque
from time import monotonic
from uuid import uuid4

from check_cases import (
    DELTA,
    OPTIONAL,
    RESULT,
    audio_prefix,
    event,
    kind,
)
from check_cases import (
    QUIET as QUIET_STEP,
)
from check_wire import (
    MAX_MESSAGE,
    Closed,
    Unavailable,
    Violation,
    require_wire,
    stop_at,
)
from validate import (
    ContractError,
    Trace,
    compact,
    equal,
    matches,
    message_size,
    parse,
    samples,
)

CREATED = "session.created"
UPDATED = "session.updated"
SPEECH = {
    "input_audio_buffer.speech_started": "start",
    "input_audio_buffer.speech_stopped": "end",
}
QUIET = 0.18
PARSE_ERRORS = (ValueError, OverflowError, RecursionError)


def strict_json(text, field):
    try:
        value = parse(text)
        # Reject surrogate escapes and non-finite numbers, including in ignored metadata.
        compact(value).encode("utf-8")
        return value
    except PARSE_ERRORS as error:
        raise Violation(field) from error


def schema_field(value, schema, defs):
    """Return a bounded field name drawn only from the published schema."""
    if not isinstance(value, dict):
        return "type"
    for branch in schema["oneOf"]:
        rule = defs[branch["$ref"].rsplit("/", 1)[1]]
        fields = rule["properties"]
        if not matches(value.get("type"), fields["type"], defs):
            continue
        if "code" in fields and not matches(value.get("code"), fields["code"], defs):
            continue
        for key, shape in fields.items():
            if (key in value or key in rule.get("required", [])) and (
                key not in value or not matches(value[key], shape, defs)
            ):
                return key
        return "features" if value["type"].startswith("session.updat") else "type"
    return "type"


def message(contract, text, sender):
    value = strict_json(text, "frame.json")
    defs = contract.messages["$defs"]
    schema = defs[sender]
    if not matches(value, schema, defs):
        raise Violation(schema_field(value, schema, defs))
    try:
        message_size(value)
    except PARSE_ERRORS as error:
        field = {
            DELTA: "delta",
            "input_audio_buffer.append": "audio",
            "session.update": "tools",
            UPDATED: "tools",
            "response.function_call_arguments.done": "arguments",
            RESULT: "item.output",
            "session.context": "devices",
            "announcement": "text",
        }.get(value["type"], "type")
        raise Violation(field) from error
    return value


STATE_FIELDS = {
    "invalid new turn": "turn",
    "previous turn did not end": "turn",
    "unknown turn": "turn",
    "inactive response": "turn",
    "output sample offset": "start",
    "speech start out of range": "start",
    "speech stop out of range": "end",
    "tool was not offered": "name",
    "call capacity": "call_id",
    "duplicate or excessive call ID": "call_id",
    "withdrawal for another turn": "call_ids",
    "round error outside tool round": "turn",
}


class Session:
    def __init__(self, scenarios, case, ws, wait):
        self.scenarios = scenarios
        self.case = case
        self.ws = ws
        self.wait = wait
        self.trace = Trace()
        self.turns = {}
        self.call_ids = {}
        self.race_total = None
        self.first_audio = {}
        self.used_speech = set()
        self.scripted_speech = {
            (kind(item), item["event"][SPEECH[kind(item)]])
            for item in case.steps
            if kind(item) in SPEECH
        }
        self.scripted_end = max((pos for _, pos in self.scripted_speech), default=0)

    @property
    def contract(self):
        return self.scenarios.contract

    def record(self, value):
        try:
            self.trace.accept(value)
        except ContractError as error:
            raise Violation(STATE_FIELDS.get(str(error), "type")) from error

    def receive(self, deadline):
        value = message(self.contract, self.ws.receive(deadline), "service")
        if value["type"] == "error" and "turn" not in value:
            if value["code"] in ("backend_unavailable", "slow_connection"):
                raise Unavailable("code")
            raise Violation("code")
        return value

    def created(self, deadline):
        value = self.receive(deadline)
        require_wire(value["type"] == CREATED, "type")
        self.record(value)
        return value

    def setup(self, deadline):
        created = self.created(deadline)
        require_wire(self.case.features <= set(created["features"]), "features")
        try:
            self.receive(min(deadline, stop_at(0.04)))
        except TimeoutError:
            pass
        else:
            raise Violation("type")
        update = self.scenarios.setup(self.case, uuid4().hex)
        self.send(update, deadline)
        echo = self.receive(deadline)
        self.compare({**update, "type": UPDATED}, echo, extra=("debug_id",))
        self.record(echo)

    def send(self, value, deadline):
        self.record(value)
        self.ws.send(compact(value), deadline)

    def send_step(self, item):
        value = self.contract.event(item)
        if "turn" in value:
            value["turn"] = self.turns[value["turn"]]
        if value["type"] == RESULT:
            result = value["item"]
            value["item"] = {**result, "call_id": self.call_ids[result["call_id"]]}
        deadline = stop_at(self.wait)
        if (
            self.case.special == "frame_boundary"
            and value["type"] == "input_audio_buffer.append"
        ):
            self.send_boundary(value, deadline)
        else:
            self.send(value, deadline)

    def send_boundary(self, value, deadline):
        self.record(value)
        value["fixture_padding"] = ""
        pad = MAX_MESSAGE - len(compact(value).encode("utf-8"))
        value["fixture_padding"] = " " * pad
        text = compact(value).encode("utf-8")
        split = MAX_MESSAGE // 2
        self.ws.send_frame(1, text[:split], deadline, final=False)
        self.ws.send_frame(0, text[split:], deadline)

    def speech(self, value):
        field = SPEECH[value["type"]]
        mark = (value["type"], value[field])
        if self.scripted_speech and (
            value[field] < self.scripted_end or mark in self.scripted_speech
        ):
            require_wire(
                mark in self.scripted_speech and mark not in self.used_speech, field
            )
            self.used_speech.add(mark)
        self.record(value)

    def next_service(self, deadline):
        while True:
            value = self.receive(deadline)
            if value["type"] in SPEECH:
                self.speech(value)
            elif self.stale_overflow(value):
                self.record(value)
            else:
                return value

    def stale_overflow(self, value):
        if value["type"] != "error":
            return False
        turn = value["turn"]
        response = self.trace.responses.get(turn)
        return response and (response.retired or turn < self.trace.turn)

    def compare(self, expected, actual, extra=()):
        missing = object()
        for key in (*expected, *extra):
            left, right = expected.get(key, missing), actual.get(key, missing)
            if left is missing or right is missing:
                require_wire(left is right, key)
            else:
                require_wire(equal(left, right), key)

    def match(self, expected, actual):
        name = expected["type"]
        require_wire(actual["type"] == name, "type")
        if name == "response.created":
            self.record(actual)
            self.turns[expected["turn"]] = actual["turn"]
            return
        if "turn" in expected:
            expected["turn"] = self.turns[expected["turn"]]
        if "call_id" in expected:
            call_id = expected.pop("call_id")
            self.call_ids[call_id] = actual["call_id"]
        if "call_ids" in expected:
            expected["call_ids"] = [
                self.call_ids[value] for value in expected["call_ids"]
            ]
        self.compare(expected, actual)
        self.record(actual)

    def audio(self, event_value, turn):
        require_wire(event_value["type"] == DELTA, "type")
        require_wire(event_value["turn"] == turn, "turn")
        self.record(event_value)
        now = monotonic()
        first = self.first_audio.setdefault(turn, now)
        elapsed = now - first
        emitted = self.trace.responses[turn].emitted
        require_wire(emitted / 24000 <= elapsed + 0.400, "delta.pace")
        return emitted

    def grouped_audio(self, steps, crossed):
        expected = [self.contract.event(item) for item in steps]
        turn = self.turns[expected[0]["turn"]]
        count = expected[0]["start"] + sum(samples(item["delta"]) for item in expected)
        limit = count + sum(
            self.contract.fixtures["pcm"][item["pcm"]]["samples"] for item in crossed
        )
        if crossed:
            self.race_total = limit
        deadline = stop_at(self.wait)
        while True:
            emitted = self.audio(self.next_service(deadline), turn)
            require_wire(emitted <= limit, "delta.samples")
            if emitted >= count:
                return

    def quiet(self):
        deadline = stop_at(QUIET)
        try:
            value = self.next_service(deadline)
        except TimeoutError:
            return
        raise Violation("turn" if value["type"] == DELTA else "type")

    def finished(self):
        self.quiet()
        require_wire(self.trace.speech is None, "end")

    def crossed_done(self, expected, actual, deadline):
        if self.race_total is not None:
            while actual["type"] == DELTA:
                emitted = self.audio(actual, self.turns[expected["turn"]])
                require_wire(emitted <= self.race_total, "delta.samples")
                actual = self.next_service(deadline)
            self.race_total = None
        self.match(expected, actual)

    def observe_idle(self, steps):
        try:
            reply = self.next_service(stop_at(self.wait))
        except TimeoutError:
            busy = next(
                i for i, item in enumerate(steps) if kind(item) == "announcement"
            )
            return deque(self.scenarios.dropped_idle(list(steps)[busy:]))
        self.match(self.contract.event(steps.popleft()), reply)
        # The busy announcement must be discarded whether or not the idle one spoke.
        done = next(i for i, item in enumerate(steps) if kind(item) == "response.done")
        steps.insert(done + 1, QUIET_STEP)
        return steps

    def run(self):
        steps = deque(self.case.steps)
        while steps:
            item = steps.popleft()
            event_type = kind(item)
            if "quiet" in item:
                self.quiet()
            elif "idle" in item:
                steps = self.observe_idle(steps)
            elif (
                OPTIONAL in item
                or event_type in SPEECH
                or (item.get("race") and item["from"] == "service")
            ):
                continue
            elif item["from"] == "bridge":
                self.send_step(item)
            elif event_type == DELTA:
                others = audio_prefix(steps)
                for _ in others:
                    steps.popleft()
                crossed = [
                    row for row in steps if row.get("race") and row["from"] == "service"
                ]
                self.grouped_audio([item, *others], crossed)
            else:
                expected = self.contract.event(item)
                deadline = stop_at(self.wait)
                self.crossed_done(expected, self.next_service(deadline), deadline)

    def require_closed(self, deadline, code):
        terminal = False
        while True:
            try:
                text = self.ws.receive(deadline)
            except Closed as close:
                require_wire(close.code == code, "frame.close")
                return
            except EOFError as error:
                raise Violation("frame.close") from error
            require_wire(not terminal, "type")
            value = message(self.contract, text, "service")
            self.compare(event("error", code="protocol"), value, extra=())
            require_wire("turn" not in value, "turn")
            terminal = True
