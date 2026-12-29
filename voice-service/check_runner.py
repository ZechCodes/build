# SPDX-License-Identifier: Apache-2.0
"""Drive the standalone checker. All diagnostic fields use local names."""

import os
import sys
from argparse import ArgumentParser
from contextlib import contextmanager, suppress
from pathlib import Path
from time import monotonic, sleep

from check_cases import FEATURES, Scenarios
from check_session import Session, strict_json
from check_wire import (
    MAX_MESSAGE,
    READY_ROUTE,
    REALTIME_ROUTE,
    Closed,
    Endpoint,
    Unavailable,
    Violation,
    WebSocket,
    json_body,
    request,
    require_wire,
    stop_at,
    upgrade,
)
from validate import ContractError, compact, load, read_json, verify_manifest

ROOT = Path(__file__).resolve().parent


def socket_path(value):
    if not os.path.isabs(value) or not os.path.basename(value) or "\0" in value:
        raise ValueError()
    if len(os.fsencode(value)) > 107:
        raise ValueError()
    return value


def port_number(value):
    port = int(value)
    if not 1024 <= port <= 65535:
        raise ValueError()
    return port


class Options(ArgumentParser):
    def error(self, _message):
        # argparse's default prints the user's argument, which may contain a path.
        self.print_usage(sys.stderr)
        self.exit(2, "voice-check: invalid arguments\n")


def arguments(argv):
    parser = Options(
        description="Check a disposable local Build v1 voice service.",
        allow_abbrev=False,
    )
    endpoint = parser.add_mutually_exclusive_group(required=True)
    endpoint.add_argument(
        "--socket", type=socket_path, help="absolute private Unix socket"
    )
    endpoint.add_argument(
        "--port", type=port_number, help="explicit IPv4 loopback port"
    )
    parser.add_argument(
        "--scenario", help="check one named scenario after probing readiness"
    )
    parser.add_argument(
        "--allow-local-debug",
        action="store_true",
        help="allow synthetic text logs on the disposable service",
    )
    parser.add_argument(
        "--wait",
        type=float,
        default=1.5,
        metavar="SECONDS",
        help="script observation deadline, 0.25–10 (default 1.5)",
    )
    options = parser.parse_args(argv)
    if not 0.25 <= options.wait <= 10:
        parser.error("observation time")
    return options


def unavailable_field(error):
    if isinstance(error, Unavailable):
        return str(error)
    if isinstance(error, TimeoutError):
        return "deadline"
    if isinstance(error, Closed):
        return "frame.close"
    return "connection"


class Reporter:
    def __init__(self):
        self.inconclusive = False
        self.failed = False

    def run(self, name, features, operation):
        start = monotonic()
        try:
            result = operation()
        except Violation as error:
            self.failed = True
            status, field, result = "FAIL", str(error), None
        except Closed as error:
            if error.code in (1002, 1003, 1007, 1008, 1009):
                self.failed = True
                status, field, result = "FAIL", "frame.close", None
            else:
                self.inconclusive = True
                status, field, result = "INCONCLUSIVE", "frame.close", None
        except (OSError, EOFError) as error:
            self.inconclusive = True
            status, field, result = "INCONCLUSIVE", unavailable_field(error), None
        else:
            status, field = "PASS", "-"
        self.line(status, name, features, start, field)
        return result

    def line(self, status, name, features, start, field, *, hint=""):
        features = (
            ",".join(feature for feature in FEATURES if feature in features) or "-"
        )
        print(
            f"{status} {name} features={features} ms={round((monotonic() - start) * 1000)} "
            f"field={field}{hint}",
            flush=True,
        )

    def pending_consent(self):
        self.inconclusive = True
        self.line(
            "INCONCLUSIVE",
            "local_debug",
            (),
            monotonic(),
            "consent",
            hint=" next=rerun-with---allow-local-debug-on-a-disposable-instance",
        )

    def finish(self):
        code = 1 if self.failed else 2 if self.inconclusive else 0
        print(f"exit={code}", flush=True)
        return code


class Checker:
    def __init__(self, options, scenarios, transport):
        self.options = options
        self.endpoint = Endpoint(options.socket, options.port)
        self.scenarios = scenarios
        self.transport = transport
        self.reporter = Reporter()

    def ready_body(self, wire, code, headers, deadline):
        try:
            text = json_body(wire, headers, deadline).decode("utf-8")
        except UnicodeError as error:
            raise Violation("http.body") from error
        body = strict_json(text, "http.body")
        try:
            self.scenarios.contract.readiness(code, body)
        except ContractError as error:
            field = (
                "versions"
                if error.kind == "incompatible"
                else readiness_field(code, body)
            )
            raise Violation(field) from error
        return body

    def readiness(self, deadline=None, *, busy=False):
        deadline = min(deadline, stop_at(1)) if deadline is not None else stop_at(1)
        with self.endpoint.connect(deadline) as wire:
            code, headers = request(
                wire, READY_ROUTE, self.endpoint.host, deadline, ("Connection: close",)
            )
            if busy:
                require_wire(code == 503, "http.status")
            require_wire(code in (200, 503), "http.status")
            require_wire("access-control-allow-origin" not in headers, "http.cors")
            body = self.ready_body(wire, code, headers, deadline)
        if busy:
            require_wire(body["state"] == "busy", "state")
        elif code == 503:
            raise Unavailable("state")
        return body

    def http_admission(self):
        for row in self.transport["requests"]:
            if "status" not in row:
                continue
            host = self.endpoint.host
            if row["name"] == "wrong_host":
                host = host.replace("127.0.0.1", "localhost")
            origin = row.get("origin")
            for route in (READY_ROUTE, REALTIME_ROUTE):
                self.bad_http(route, host, origin, row["status"])
        for origin in ("null", ""):
            for route in (READY_ROUTE, REALTIME_ROUTE):
                self.bad_http(route, self.endpoint.host, origin, 403)
        for protocols in ((), ("build.voice.service.v9",)):
            self.bad_http(REALTIME_ROUTE, self.endpoint.host, None, 400, protocols)

    def bad_http(self, route, host, origin, expected, protocols=None):
        deadline = stop_at(1)
        extra = () if origin is None else (f"Origin: {origin}",)
        with self.endpoint.connect(deadline) as wire:
            if route == REALTIME_ROUTE:
                args = {} if protocols is None else {"protocols": protocols}
                code, headers = upgrade(wire, host, deadline, origin=origin, **args)
            else:
                code, headers = request(
                    wire, route, host, deadline, (*extra, "Connection: close")
                )
            require_wire(code == expected, "http.status")
            require_wire("access-control-allow-origin" not in headers, "http.cors")

    @contextmanager
    def session(self, case, *, wait_idle=False):
        deadline = stop_at(5)
        if wait_idle:
            self.wait_for_reset(deadline)
        with self.endpoint.connect(deadline) as wire:
            code, headers = upgrade(wire, self.endpoint.host, deadline)
            if code == 503:
                self.ready_body(wire, code, headers, deadline)
                raise Unavailable("state")
            require_wire(code == 101, "http.status")
            ws = WebSocket(wire, client=True)
            try:
                yield Session(self.scenarios, case, ws, self.options.wait), deadline
            finally:
                with suppress(OSError):
                    ws.close()

    def busy_slot(self):
        self.readiness(busy=True)
        deadline = stop_at(1)
        with self.endpoint.connect(deadline) as wire:
            code, headers = upgrade(wire, self.endpoint.host, deadline)
            require_wire(code == 503, "http.status")
            body = self.ready_body(wire, code, headers, deadline)
            require_wire(body["state"] == "busy", "state")

    def wait_for_reset(self, deadline):
        while monotonic() < deadline:
            try:
                return self.readiness(deadline)
            except Unavailable as error:
                if str(error) != "state":
                    raise
                sleep(0.03)
        raise Unavailable("state")

    def reset(self, case):
        with self.session(case, wait_idle=True) as (session, deadline):
            session.setup(deadline)
            session.run()
            self.busy_slot()
            session.quiet()
        with self.session(self.scenarios.shared("minimal"), wait_idle=True) as (
            session,
            deadline,
        ):
            session.setup(deadline)
            session.run()
            session.finished()

    def run_case(self, case):
        if case.special == "reset":
            self.reset(case)
            return
        if case.special == "setup_deadline":
            self.setup_deadline(case)
            return
        with self.session(case, wait_idle=True) as (session, deadline):
            if case.special == "before_echo":
                session.created(deadline)
            else:
                session.setup(deadline)
            session.run()
            if case.reject or case.special in (
                "binary_input",
                "invalid_utf8",
                "fragmented_limit",
            ):
                self.reject(case, session)
            else:
                session.finished()

    def setup_deadline(self, case):
        with self.session(case, wait_idle=True) as (session, deadline):
            session.created(deadline)
            try:
                value = session.receive(deadline)
            except (TimeoutError, EOFError):
                # Build's Start deadline belongs to the client. Closing here also
                # tests release when the service does not impose a shorter deadline.
                pass
            except Unavailable as error:
                if str(error) != "code":
                    raise
            else:
                require_wire(value["type"] == "error", "type")
        with self.session(self.scenarios.shared("minimal"), wait_idle=True) as (
            session,
            deadline,
        ):
            session.setup(deadline)
            session.run()
            session.finished()

    def reject(self, case, session):
        ws = session.ws
        deadline = stop_at(self.options.wait)
        if case.reject:
            text = case.reject.get("raw")
            if text is None:
                item = case.reject
                if "pcm" in item:
                    # These inputs are invalid by phase, not in their PCM bytes.
                    data = self.scenarios.contract.event(item)
                else:
                    data = item["event"]
                text = compact(data)
            ws.send(text, deadline)
            code = 1002
        elif case.special == "binary_input":
            ws.send_frame(2, b"\0", deadline)
            code = 1003
        elif case.special == "invalid_utf8":
            ws.send_frame(1, b"\xff", deadline)
            code = 1007
        else:
            ws.send_frame(
                1, b"{" + b" " * (MAX_MESSAGE // 2 - 1), deadline, final=False
            )
            ws.send_frame(0, b" " * (MAX_MESSAGE // 2) + b"}", deadline)
            code = 1009
        session.require_closed(deadline, code)

    def run(self):
        reporter = self.reporter
        scope = "scenario" if self.options.scenario else "full"
        print(f"voice-check version=1 scope={scope}", flush=True)
        readiness = reporter.run("readiness", (), self.readiness)
        if readiness is None:
            return reporter.finish()
        offered = frozenset(readiness["features"]) & set(FEATURES)
        unsupported = (
            ",".join(feature for feature in FEATURES if feature not in offered) or "-"
        )
        print(f"unsupported={unsupported}", flush=True)
        consent = self.options.allow_local_debug
        cases = self.scenarios.all(offered, consent)
        if self.options.scenario:
            return self.focus(cases, offered)
        reporter.run("http_admission", (), self.http_admission)
        if not reporter.failed and "local_debug" in offered and not consent:
            reporter.pending_consent()
        for case in cases:
            if reporter.failed:
                break
            reporter.run(
                case.name, case.features, lambda case=case: self.run_case(case)
            )
        return reporter.finish()

    def focus(self, cases, offered):
        reporter = self.reporter
        case = next(
            (item for item in cases if item.name == self.options.scenario), None
        )
        if case is None and (
            self.options.scenario == "new_debug_session"
            and "local_debug" in offered
            and not self.options.allow_local_debug
        ):
            reporter.pending_consent()
        elif case is None:
            reporter.inconclusive = True
            reporter.line("INCONCLUSIVE", "scenario", (), monotonic(), "availability")
        else:
            reporter.run(
                case.name, case.features, lambda case=case: self.run_case(case)
            )
        return reporter.finish()


def readiness_field(code, body):
    if not isinstance(body, dict):
        return "http.body"
    if code == 503:
        return "state"
    if not isinstance(body.get("versions"), list) or not all(
        type(version) is int and version >= 1 for version in body["versions"]
    ):
        return "versions"
    return "features"


def main(argv=None):
    options = arguments(argv)
    reporter = Reporter()
    try:
        verify_manifest(ROOT)
        scenarios = Scenarios(load(ROOT))
        transport = read_json(ROOT / "transport.json")
    except (ValueError, OSError, KeyError, TypeError, RecursionError):
        reporter.inconclusive = True
        reporter.line("INCONCLUSIVE", "package", (), monotonic(), "manifest")
        return reporter.finish()
    return Checker(options, scenarios, transport).run()
