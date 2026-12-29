# SPDX-License-Identifier: Apache-2.0
"""Project the shared v1 scenarios onto a service's available features."""

from dataclasses import dataclass
from itertools import takewhile

FEATURES = ("tools", "context", "announcements", "local_debug")
TOOLS = frozenset({"tools"})
DEBUG = frozenset({"local_debug"})
QUIET = {"quiet": True}
IDLE = {"idle": True}
OPTIONAL = "optional"
DELTA = "response.output_audio.delta"
CALL = "response.function_call_arguments.done"
RESULT = "conversation.item.create"
ANNOUNCEMENT = "announcement"


def event(kind, **fields):
    return {"type": kind, **fields}


def step(sender, kind, **fields):
    return {"from": sender, "event": event(kind, **fields)}


def kind(step):
    return step.get("event", {}).get("type")


def requests_debug(value):
    features = value.get("features")
    return "debug_id" in value or (
        isinstance(features, list) and "local_debug" in features
    )


def shifted(steps, change):
    return [
        {**item, "event": {**item["event"], "turn": item["event"]["turn"] + change}}
        if "turn" in item.get("event", {})
        else item
        for item in steps
    ]


@dataclass
class Case:
    name: str
    steps: list
    features: frozenset = frozenset()
    reject: dict | None = None
    special: str = ""


class Scenarios:
    def __init__(self, contract):
        self.contract = contract
        self.vectors = {item["name"]: item for item in contract.vectors}
        self.setups = contract.fixtures["setups"]
        self.tools = self.setups["tool_session"][1]["event"]["tools"]

    def setup(self, case, debug_id):
        features = case.features
        fields = {
            "version": 1,
            "features": [feature for feature in FEATURES if feature in features],
            "tools": self.tools if "tools" in features else [],
        }
        if "local_debug" in features:
            fields["debug_id"] = debug_id
        return event("session.update", **fields)

    def steps(self, name):
        return self.vectors[name]["steps"]

    def shared(self, name, features=frozenset()):
        return Case(name, self.steps(name), features)

    def finish_gate(self):
        steps = self.steps("finish_pre_mute")
        first_reply = [
            item
            for item in steps
            if kind(item) in (DELTA, "response.created", "response.done")
        ]
        close = next(
            index
            for index, item in enumerate(steps)
            if kind(item) == "input.gate" and not item["event"]["open"]
        )
        reopen = next(
            index
            for index in range(close + 1, len(steps))
            if kind(steps[index]) == "input.gate"
        )
        return Case(
            "finish_pre_mute",
            [
                *steps[:close],
                QUIET,
                *steps[close:reopen],
                QUIET,
                steps[reopen],
                QUIET,
                *steps[reopen + 1 :],
                *shifted(first_reply, 1),
            ],
        )

    def gap(self, features):
        steps = self.steps("discard_gap")
        reopen = max(
            index for index, item in enumerate(steps) if kind(item) == "input.gate"
        )
        return Case(
            "discard_gap",
            [*steps[:reopen], QUIET, steps[reopen], QUIET, *steps[reopen + 1 :]],
            features,
        )

    def hold(self, features):
        steps = []
        for item in self.steps("hold_and_cancel"):
            wire = item["event"]
            if not features and (
                kind(item) in (CALL, RESULT)
                or (kind(item) == "response.done" and wire["turn"] == 2)
            ):
                continue
            # Observe silence before release and before the first post-release input.
            if kind(item) == "session.hold" and wire["held"] is False:
                steps.extend((QUIET, item, QUIET))
            else:
                steps.append(item)
            if not features and kind(item) == "response.cancel":
                steps.extend(
                    (
                        step("service", "response.done", turn=2, status="cancelled"),
                        QUIET,
                    )
                )
            if kind(item) == RESULT and wire["item"]["call_id"] == "ended_call":
                steps.append(QUIET)
        return Case("hold_and_cancel", steps, features)

    def cuts(self):
        steps = []
        for item in self.steps("cut_during_and_after"):
            if kind(item) == "input_audio_buffer.append" and item["event"]["start"] > 0:
                steps.append(QUIET)
            steps.append(item)
        return Case("cut_during_and_after", steps)

    def options(self, features):
        name = "context_announcement_debug"
        steps = self.steps(name)
        if "context" not in features:
            steps = [item for item in steps if kind(item) != "session.context"]
        if "announcements" not in features:
            return Case(
                name,
                shifted(
                    [
                        item
                        for item in steps
                        if kind(item) != ANNOUNCEMENT and item["event"].get("turn") != 1
                    ],
                    -1,
                ),
                features,
            )
        # The intermediate marker allows either an idle response or a legal drop.
        index = next(i for i, item in enumerate(steps) if kind(item) == ANNOUNCEMENT)
        reopen = max(i for i, item in enumerate(steps) if kind(item) == "input.gate")
        return Case(
            name,
            [
                *steps[: index + 1],
                IDLE,
                *steps[index + 1 : reopen + 1],
                QUIET,
                *steps[reopen + 1 :],
            ],
            features,
        )

    def dropped_idle(self, steps):
        # Make a second announcement during the first actual response. The audible
        # branch sends the same announcement during the reply to the idle update.
        busy, *speech = steps
        assert kind(busy) == ANNOUNCEMENT
        speech = shifted(
            [item for item in speech if item.get("event", {}).get("turn") != 1], -1
        )
        return [*speech[:-1], busy, speech[-1], QUIET]

    def positives(self, offered, consent):
        yield self.shared("minimal")
        yield Case("reset", self.steps("cut_race")[:4], special="reset")
        yield self.finish_gate()
        yield self.gap(frozenset())
        yield self.cuts()
        yield self.shared("cut_race")
        yield Case("frame_boundary", self.steps("minimal"), special="frame_boundary")
        yield self.hold(frozenset())
        if offered:
            yield self.shared("options_not_selected")
        if "tools" in offered:
            yield Case("discard_gap_tools", self.gap(TOOLS).steps, TOOLS)
            yield Case("hold_and_cancel_tools", self.hold(TOOLS).steps, TOOLS)
            for name in (
                "reverse_results",
                "policy_denial",
                "withdraw_and_cut",
                "round_overflow",
                "round_overflow_after_final",
                "round_overflow_after_continuation",
            ):
                case = self.shared(name, TOOLS)
                if name in (
                    "reverse_results",
                    "round_overflow",
                    "round_overflow_after_final",
                ):
                    # Leave a receive window before the stimulus that permits a new turn.
                    boundary = (
                        "input_audio_buffer.append"
                        if name.startswith("round")
                        else RESULT
                    )
                    index = max(
                        i for i, item in enumerate(case.steps) if kind(item) == boundary
                    )
                    case.steps = [*case.steps[:index], QUIET, *case.steps[index:]]
                if name == "round_overflow_after_continuation":
                    case.steps = [
                        {**item, OPTIONAL: True} if kind(item) == "error" else item
                        for item in case.steps
                    ]
                yield case
        enabled = offered if consent else offered - DEBUG
        options = frozenset(enabled & {"context", "announcements", "local_debug"})
        if options:
            if "context" in options:
                options |= TOOLS
            yield self.options(options)
        if DEBUG <= enabled:
            yield Case("new_debug_session", self.steps("new_debug_session"), DEBUG)

    def negatives(self, offered, consent):
        for vector in self.vectors.values():
            reject = vector.get("reject")
            if not reject:
                continue
            steps = vector["steps"][: reject["step"]]
            bad = vector["steps"][reject["step"]]
            if bad["from"] != "bridge":
                continue
            if not consent and requests_debug(bad.get("event", {})):
                continue
            if (
                vector["name"] == "debug_selection_without_offer"
                and "local_debug" in offered
            ):
                continue
            features = TOOLS if vector["setup"] == "tool_session" else frozenset()
            if not features <= offered:
                continue
            special = "" if vector["setup"] else "before_echo"
            yield Case(
                vector["name"], steps if not special else [], features, bad, special
            )
        for special in ("binary_input", "invalid_utf8", "fragmented_limit"):
            yield Case(special, [], special=special)
        yield Case("setup_deadline", [], special="setup_deadline")

    def all(self, offered, consent):
        return [*self.positives(offered, consent), *self.negatives(offered, consent)]


def audio_prefix(steps):
    return list(
        takewhile(lambda item: kind(item) == DELTA and "race" not in item, steps)
    )
