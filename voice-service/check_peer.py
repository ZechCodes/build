# SPDX-License-Identifier: Apache-2.0
"""Disposable reference peer for voice-check. Never register it as a voice service."""

import argparse
import os
import socket
import sys
from base64 import b64decode, b64encode
from contextlib import suppress
from pathlib import Path
from threading import Lock, Thread

sys.dont_write_bytecode = True

from check_cases import DELTA, FEATURES, OPTIONAL, RESULT, Scenarios, event, kind
from check_runner import ROOT, port_number, socket_path
from check_session import CREATED, UPDATED, message, strict_json
from check_wire import (
    MAX_MESSAGE,
    READY_ROUTE,
    REALTIME_ROUTE,
    SUBPROTOCOL,
    BufferedSocket,
    Violation,
    WebSocket,
    accepts,
    headers,
    require_wire,
    response,
    stop_at,
    tokens,
)
from validate import Trace, compact, equal, load, verify_manifest

FAULTS = (
    "busy",
    "silent",
    "echo",
    "offset",
    "binary",
    "size",
    "utf8",
    "gap",
    "late_done",
    "result",
    "stall_setup",
    "wrong_close",
    "echo_tools",
    "early",
    "early_fresh_reply",
    "lost_continuation",
    "wrong_overflow_turn",
)


class Script:
    """Synthetic backend. Ordinary decoded adapter events advance the script."""

    def __init__(self, contract, steps, *, drop_idle=False, suppress_stale=False):
        self.contract = contract
        self.steps = [
            item
            for item in steps
            if "quiet" not in item and not (suppress_stale and OPTIONAL in item)
        ]
        if drop_idle:
            self.drop_idle()
        self.turns = {}
        self.calls = {}

    def drop_idle(self):
        index = next((i for i, item in enumerate(self.steps) if "idle" in item), None)
        if index is None:
            return
        suffix = self.steps[index + 1 :]
        busy = next(i for i, item in enumerate(suffix) if kind(item) == "announcement")
        post = Scenarios(self.contract).dropped_idle(suffix[busy:])
        self.steps[index:] = [item for item in post if "quiet" not in item]

    def mapped(self, item):
        value = self.contract.event(item)
        if "turn" in value:
            turn = value["turn"]
            value["turn"] = self.turns.setdefault(turn, 2 * turn - 1)
        if "call_id" in value:
            call = value["call_id"]
            value["call_id"] = self.calls.setdefault(
                call, f"peer_{len(self.calls) + 1}"
            )
        if "call_ids" in value:
            value["call_ids"] = [self.calls[call] for call in value["call_ids"]]
        if value["type"] == RESULT:
            result = value["item"]
            value["item"] = {**result, "call_id": self.calls[result["call_id"]]}
        return value

    def early_fresh_reply(self):
        # Move the full second reply before the fresh input that should cause it.
        first_done = next(
            i for i, item in enumerate(self.steps) if kind(item) == "response.done"
        )
        upcoming = self.steps[first_done + 1 :]
        begin = next(
            i for i, item in enumerate(upcoming) if kind(item) == "response.created"
        )
        done = next(
            i for i, item in enumerate(upcoming) if kind(item) == "response.done"
        )
        return [
            *self.steps[: first_done + 1],
            *upcoming[begin : done + 1],
            *upcoming[:begin],
            *upcoming[done + 1 :],
        ]

    def advance(self, adapter):
        if adapter.peer.options.fault == "early_fresh_reply" and adapter.case.name in (
            "finish_pre_mute",
            "cut_during_and_after",
        ):
            self.steps = self.early_fresh_reply()
        race = [
            item for item in self.steps if "race" in item and item["from"] == "service"
        ]
        items = iter(self.steps)
        for item in items:
            if "idle" in item or item in race:
                continue
            if item.get("race"):
                # These deltas are emitted before the adapter processes truncate.
                for crossed in race:
                    adapter.send(self.mapped(crossed))
            expected = self.mapped(item)
            if item["from"] == "bridge":
                actual = adapter.receive()
                require_wire(
                    all(
                        key in actual and equal(actual[key], value)
                        for key, value in expected.items()
                    ),
                    "script.input",
                )
                adapter.on_input(actual)
            elif (
                adapter.case.name == "cut_during_and_after"
                and expected["type"] == DELTA
                and expected["turn"] == 1
            ):
                # Send the first two 960-sample blocks as one legal 1,920-sample block.
                following = self.mapped(next(items))
                pcm = b64decode(expected["delta"]) + b64decode(following["delta"])
                adapter.send({**expected, "delta": b64encode(pcm).decode("ascii")})
            else:
                adapter.send(expected)


class Adapter:
    """WS adapter used only by the example; no scenario selectors on the wire."""

    def __init__(self, peer, case, ws):
        self.peer, self.case, self.ws = peer, case, ws
        self.state = Trace()

    def read_bridge(self, deadline):
        text = self.ws.receive(deadline)
        value = strict_json(text, "frame.json")
        if isinstance(value, dict) and value.get("type") == "session.update":
            self.peer.capture_update(
                value, malformed=self.case.special == "before_echo"
            )
        return message(self.peer.contract, text, "bridge")

    def receive(self):
        value = self.read_bridge(stop_at(12))
        self.state.accept(value)
        return value

    def send(self, value):
        if self.fault_output(value):
            return
        self.state.accept(value)
        self.ws.send(compact(value), stop_at(1))

    def fault_output(self, value):
        fault = self.peer.options.fault
        name = value["type"]
        minimal = self.case.name == "minimal"
        if fault == "echo" and minimal and name == UPDATED:
            # Shape-valid but unexpected echo. The nested value is never printed.
            got = self.peer.scenarios.setup(self.peer.tools_case, None)
            self.ws.send(
                compact({**got, "type": UPDATED, "extra": "PRIVATE_PAYLOAD"}),
                stop_at(1),
            )
            return True
        if (
            fault == "echo_tools"
            and self.case.name == "reverse_results"
            and name == UPDATED
        ):
            tools = [
                {**value["tools"][0], "description": "PRIVATE_PAYLOAD"},
                *value["tools"][1:],
            ]
            self.ws.send(compact({**value, "tools": tools}), stop_at(1))
            return True
        if (
            minimal
            and name == "response.output_audio.delta"
            and fault in ("offset", "binary", "size", "utf8")
        ):
            if fault == "offset":
                self.ws.send(compact({**value, "start": 960}), stop_at(1))
            elif fault == "binary":
                self.ws.send_frame(2, b"PRIVATE_PAYLOAD", stop_at(1))
            elif fault == "utf8":
                self.ws.send_frame(1, b"\xffPRIVATE_PAYLOAD", stop_at(1))
            else:
                self.ws.send_frame(
                    1, b"x" * (MAX_MESSAGE // 2), stop_at(1), final=False
                )
                self.ws.send_frame(0, b"x" * (MAX_MESSAGE // 2 + 1), stop_at(1))
            return True
        if self.case.name == "round_overflow_after_continuation":
            if fault == "lost_continuation" and name == DELTA:
                return True
            if fault == "wrong_overflow_turn" and name == "error":
                self.ws.send(compact({**value, "turn": self.state.turn}), stop_at(1))
                return True
        if fault == "result" and name == "tools.cancel":
            self.ws.send(compact({**value, "call_ids": ["unexpected"]}), stop_at(1))
            return True
        return False

    def on_input(self, value):
        fault = self.peer.options.fault
        if (
            fault == "gap"
            and value == event("input.gate", open=False)
            and self.case.name == "discard_gap"
        ):
            self.ws.send(compact(event("response.created", turn=1)), stop_at(1))
        if (
            fault == "late_done"
            and value["type"] == "conversation.item.truncate"
            and value["turn"] == 3
        ):
            stale = event("response.done", turn=3, status="cancelled")
            self.ws.send(compact(stale), stop_at(1))

    def negotiate(self):
        if self.case.special == "setup_deadline":
            # The example releases a setup it did not receive. Test client-side
            # expiry independently with a peer that leaves that upgrade open.
            if self.peer.options.fault == "stall_setup":
                self.ws.receive(stop_at(12))
            self.ws.close(1000)
            return False
        if self.case.special == "before_echo":
            self.receive()  # A deliberate invalid update or a gate before update.
            raise Violation("script.unexpected_valid_setup")
        value = self.read_bridge(stop_at(5))
        self.state.accept(value)
        self.send({**value, "type": UPDATED})
        return True

    def run(self):
        self.send(
            event(
                CREATED,
                version=1,
                features=self.peer.offers,
                format="pcm_s16le_24000_mono",
            )
        )
        if self.peer.options.fault == "early" and self.case.name == "minimal":
            self.ws.send(compact(event("response.created", turn=1)), stop_at(1))
        if not self.negotiate():
            return
        if self.case.name == "minimal" and self.peer.options.fault == "silent":
            while True:
                self.receive()
        Script(
            self.peer.contract,
            self.case.steps,
            drop_idle=self.peer.options.drop_idle,
            suppress_stale=self.peer.options.suppress_stale,
        ).advance(self)
        # A reject case reaches the actual validation path in receive(), or
        # a normal session receives a Close here. Reject any out-of-script input.
        self.receive()
        raise Violation("script.unexpected_input")


def http_request(start, values, host):
    if "origin" in values:
        return None, 403
    if values.get("host") != [host]:
        return None, 400
    parts = start.split(" ")
    if len(parts) != 3 or parts[0] != "GET" or parts[2] != "HTTP/1.1":
        return None, 400
    if parts[1] not in (READY_ROUTE, REALTIME_ROUTE):
        return None, 404
    return parts[1], None


def websocket_key(values):
    offered = [
        part.strip()
        for line in values.get("sec-websocket-protocol", [])
        for part in line.split(",")
    ]
    if (
        SUBPROTOCOL not in offered
        or tokens(values, "upgrade") != {"websocket"}
        or "upgrade" not in tokens(values, "connection")
        or values.get("sec-websocket-version") != ["13"]
    ):
        return None
    try:
        (key,) = values.get("sec-websocket-key", [])
        decoded = b64decode(key, validate=True)
    except ValueError:
        return None
    return key if len(decoded) == 16 else None


class Peer:
    def __init__(self, options, contract):
        self.options = options
        self.contract = contract
        self.offers = [*options.features, "future_example"]
        self.scenarios = Scenarios(contract)
        self.tools_case = self.scenarios.shared("policy_denial", frozenset({"tools"}))
        cases = self.scenarios.all(
            frozenset(options.features), options.allow_local_debug
        )
        if options.scenario:
            cases = [case for case in cases if case.name == options.scenario]
        sessions = []
        for case in cases:
            sessions.append(case)
            if case.special in ("reset", "setup_deadline"):
                sessions.append(self.scenarios.shared("minimal"))
        self.sessions = iter(sessions)
        self.lock = Lock()
        self.busy = options.fault == "busy"
        self.debug_ids = set()

    def capture_update(self, value, *, malformed):
        features = value.get("features")
        requested = (
            isinstance(features, list) and "local_debug" in features
        ) or "debug_id" in value
        if requested and not self.options.allow_local_debug:
            # This is an assertion over the example adapter, independent of the
            # session plan. Never persist the update or any field values.
            raise RuntimeError("debug consent missing")
        if "debug_id" in value and not malformed:
            debug_id = value["debug_id"]
            if debug_id in self.debug_ids:
                raise RuntimeError("debug ID reused")
            self.debug_ids.add(debug_id)

    def reply_readiness(self, wire, deadline):
        with self.lock:
            busy = self.busy
        body = {"state": "busy"} if busy else {"versions": [1], "features": self.offers}
        self.reply_json(wire, 503 if busy else 200, body, deadline)

    def reply_json(self, wire, status, value, deadline):
        response(
            wire,
            status,
            deadline,
            ("Content-Type: application/json",),
            compact(value).encode("utf-8"),
        )

    def serve_websocket(self, wire, values, deadline):
        key = websocket_key(values)
        if key is None:
            response(wire, 400, deadline)
            return
        with self.lock:
            case = None if self.busy else next(self.sessions, None)
            if case is not None:
                self.busy = True
        if case is None:
            self.reply_json(wire, 503, {"state": "busy"}, deadline)
            return
        try:
            response(
                wire,
                101,
                deadline,
                (
                    "Connection: Upgrade",
                    "Upgrade: websocket",
                    f"Sec-WebSocket-Accept: {accepts(key)}",
                    f"Sec-WebSocket-Protocol: {SUBPROTOCOL}",
                ),
            )
            ws = WebSocket(wire, client=False)
            try:
                Adapter(self, case, ws).run()
            except ValueError as error:
                ws.send(compact(event("error", code="protocol")), stop_at(1))
                code = getattr(error, "close_code", 1002)
                if self.options.fault == "wrong_close" and case.name == "binary_input":
                    code = 1000
                ws.close(code)
        finally:
            with self.lock:
                self.busy = False

    def connection(self, sock, host):
        with BufferedSocket(sock) as wire, suppress(EOFError, OSError):
            deadline = stop_at(1)
            start, values = headers(wire, deadline)
            route, code = http_request(start, values, host)
            if code:
                response(wire, code, deadline)
            elif route == READY_ROUTE:
                self.reply_readiness(wire, deadline)
            else:
                self.serve_websocket(wire, values, deadline)


def feature_list(value):
    options = {"none": [], "all": list(FEATURES)}
    names = options.get(value, value.split(","))
    if (
        len(names) != len(set(names))
        or set(names) - set(FEATURES)
        or ("context" in names and "tools" not in names)
    ):
        raise ValueError()
    return names


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    address = parser.add_mutually_exclusive_group(required=True)
    address.add_argument("--socket", type=socket_path)
    address.add_argument(
        "--port", type=lambda value: 0 if value == "0" else port_number(value)
    )
    parser.add_argument("--features", type=feature_list, default="tools")
    parser.add_argument("--allow-local-debug", action="store_true")
    parser.add_argument("--scenario")
    parser.add_argument("--drop-idle", action="store_true")
    parser.add_argument("--suppress-stale", action="store_true")
    parser.add_argument("--fault", choices=FAULTS)
    options = parser.parse_args()
    verify_manifest(Path(__file__).resolve().parent)
    peer = Peer(options, load(ROOT))
    family = socket.AF_UNIX if options.socket else socket.AF_INET
    address = options.socket or ("127.0.0.1", options.port)
    os.umask(0o077)
    with socket.socket(family, socket.SOCK_STREAM) as listener:
        listener.bind(address)
        listener.listen(4)
        if options.socket:
            host = "127.0.0.1"
            print("listening", flush=True)
        else:
            port = listener.getsockname()[1]
            host = f"127.0.0.1:{port}"
            print(f"port={port}", flush=True)
        while True:
            conn, _ = listener.accept()
            if family == socket.AF_INET:
                conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            Thread(target=peer.connection, args=(conn, host), daemon=True).start()


if __name__ == "__main__":
    main()
