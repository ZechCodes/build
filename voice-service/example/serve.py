# SPDX-License-Identifier: Apache-2.0
"""Run the independent English push-to-talk voice example on a private socket."""

import argparse
import asyncio
import json
import logging
import os
import signal
import socket
import stat
import struct
from contextlib import suppress
from http import HTTPStatus
from pathlib import Path

from models import Models
from session import ProtocolError, Session, parse_json, require, wire_json
from websockets.asyncio.server import unix_serve
from websockets.exceptions import ConnectionClosed
from websockets.protocol import State

PROTOCOL = "build.voice.service.v1"
FEATURES = ("tools", "context")
FORMAT = "pcm_s16le_24000_mono"
FRAME_BYTES = 32_768


class BadFrame(ProtocolError):
    """A valid WebSocket data frame carrying the wrong data type."""


def parse_event(frame):
    if isinstance(frame, bytes):
        raise BadFrame("frame.binary")
    event = parse_json(frame)
    require(isinstance(event, dict), "event.object")
    return event


def accept_update(event):
    require(
        event.get("type") == "session.update"
        and type(event.get("version")) is int
        and event["version"] == 1
        and "debug_id" not in event,
        "setup.update",
    )
    features, tools = event.get("features"), event.get("tools")
    require(
        isinstance(features, list)
        and len(features) <= 2
        and all(feature in FEATURES for feature in features)
        and len(features) == len(set(features)),
        "setup.features",
    )
    require("context" not in features or "tools" in features, "setup.context")
    require(
        isinstance(tools, list)
        and len(tools) <= 32
        and (not tools or "tools" in features),
        "setup.tools",
    )
    names = set()
    for tool in tools:
        require(
            isinstance(tool, dict)
            and set(tool) == {"type", "name", "description", "parameters"}
            and tool["type"] == "function"
            and isinstance(tool["name"], str)
            and isinstance(tool["description"], str)
            and isinstance(tool["parameters"], dict)
            and tool["name"] not in names,
            "setup.tool",
        )
        names.add(tool["name"])
    return features, tools


class Rate:
    def __init__(self):
        self.clock = asyncio.get_running_loop().time
        self.updated = self.clock()
        self.tokens = 1_024

    def receive(self):
        now = self.clock()
        self.tokens = min(1_024, self.tokens + (now - self.updated) * 128)
        self.updated = now
        require(self.tokens >= 1, "frame.rate")
        self.tokens -= 1


def same_uid(connection):
    peer = connection.transport.get_extra_info("socket")
    credentials = peer.getsockopt(
        socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")
    )
    return struct.unpack("3i", credentials)[1] == os.geteuid()


def response(connection, status, **body):
    result = connection.respond(status, json.dumps(body))
    del result.headers["Content-Type"]
    result.headers["Content-Type"] = "application/json"
    return result


class Listener:
    def __init__(self, models):
        self.models = models
        self.slot = None
        self.running = False

    def busy(self):
        return self.slot is not None and (
            self.running or self.slot.state is not State.CLOSED
        )

    def request(self, connection, request):
        headers = request.headers
        if headers.get_all("Host") != ["127.0.0.1"]:
            return response(connection, HTTPStatus.BAD_REQUEST)
        if "Origin" in headers or not same_uid(connection):
            return response(connection, HTTPStatus.FORBIDDEN)
        if request.path not in ("/readyz", "/v1/realtime"):
            return response(connection, HTTPStatus.NOT_FOUND)
        if self.busy():
            return response(connection, HTTPStatus.SERVICE_UNAVAILABLE, state="busy")
        if request.path == "/readyz":
            return response(connection, HTTPStatus.OK, versions=[1], features=FEATURES)
        return None

    def upgraded(self, connection, _request, reply):
        if reply.status_code == 101:
            if self.busy():
                return response(
                    connection, HTTPStatus.SERVICE_UNAVAILABLE, state="busy"
                )
            self.slot = connection
        return reply

    async def talk(self, connection):
        self.running = True
        session = None
        rate = Rate()

        async def send(event):
            message = wire_json(event)
            require(len(message.encode()) <= FRAME_BYTES, "frame.size")
            async with asyncio.timeout(1):
                await connection.send(message)

        async def fail(code, close=1011):
            if session is not None:
                await session.close()
            print(code, flush=True)
            with suppress(ConnectionClosed, TimeoutError):
                await send({"type": "error", "code": code})
            await connection.close(close)

        try:
            await send(
                {
                    "type": "session.created",
                    "version": 1,
                    "features": FEATURES,
                    "format": FORMAT,
                }
            )
            async with asyncio.timeout(4):
                update = parse_event(await connection.recv())
                features, tools = accept_update(update)
                await send(
                    {
                        "type": "session.updated",
                        "version": 1,
                        "features": features,
                        "tools": tools,
                    }
                )
            session = Session(
                send,
                self.models,
                tools,
                context_allowed="context" in features,
                fail=fail,
            )
            async for frame in connection:
                rate.receive()
                event = parse_event(frame)
                if event.get("type") == "error":
                    require(
                        event.get("code")
                        in ("protocol", "backend_unavailable", "slow_connection")
                        and "turn" not in event,
                        "error.code",
                    )
                    break
                await session.receive(event)
        except ConnectionClosed:
            pass
        except BadFrame:
            await fail("protocol", 1003)
        except ProtocolError:
            await fail("protocol", 1002)
        except TimeoutError:
            await fail("slow_connection")
        finally:
            if session is not None:
                await session.close()
            self.running = False
            self.slot = None


def bind_private(path):
    metadata = path.parent.lstat()
    if (
        not stat.S_ISDIR(metadata.st_mode)
        or metadata.st_mode & 0o077
        or metadata.st_uid != os.geteuid()
    ):
        raise ValueError("socket directory must be private and owned by this user")
    sock = socket.socket(socket.AF_UNIX)
    try:
        # bind refuses even an existing stale path. It never replaces an active service.
        sock.bind(str(path))
        return sock
    except BaseException:
        sock.close()
        raise


async def run(path, models):
    listener = Listener(models)
    stop = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stop.set)
    with bind_private(path) as sock:
        owner = path.lstat()
        try:
            async with unix_serve(
                listener.talk,
                sock=sock,
                process_request=listener.request,
                process_response=listener.upgraded,
                subprotocols=[PROTOCOL],
                compression=None,
                max_size=FRAME_BYTES,
                max_queue=16,
                open_timeout=1,
                close_timeout=1,
                ping_interval=None,
                server_header=None,
            ):
                print("ready", flush=True)
                await stop.wait()
        finally:
            with suppress(FileNotFoundError):
                if os.path.samestat(owner, path.lstat()):
                    path.unlink()


def absolute(value):
    path = Path(value)
    if not path.is_absolute():
        raise argparse.ArgumentTypeError("expected an absolute path")
    return path


def port(value):
    number = int(value)
    if not 1024 <= number <= 65_535:
        raise argparse.ArgumentTypeError("expected an unprivileged IPv4 loopback port")
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket", type=absolute, required=True)
    parser.add_argument("--whisper", type=absolute, required=True)
    parser.add_argument("--piper-python", type=absolute, required=True)
    parser.add_argument("--piper-voice", type=absolute, required=True)
    parser.add_argument("--chat-port", type=port, required=True)
    parser.add_argument("--chat-model", required=True)
    args = parser.parse_args()
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    try:
        models = Models(args)
        try:
            asyncio.run(run(args.socket, models))
        finally:
            models.close()
    except KeyboardInterrupt:
        return 0
    except (OSError, ValueError, KeyError, TypeError, ImportError, RuntimeError):
        print("startup_failed", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
