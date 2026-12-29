# SPDX-License-Identifier: Apache-2.0
"""Bounded HTTP/1.1 and WebSocket I/O for the local synthetic checks."""

import os
import re
import socket
import stat
import struct
from base64 import b64encode
from hashlib import sha1
from time import monotonic

SUBPROTOCOL = "build.voice.service.v1"
MAX_MESSAGE = 32768
READY_ROUTE = "/readyz"
REALTIME_ROUTE = "/v1/realtime"
GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
HEADER_LIMIT = 8192


class Violation(ValueError):
    def __init__(self, field, close_code=1002):
        super().__init__(field)
        self.close_code = close_code


class Unavailable(OSError):
    pass


class Closed(EOFError):
    def __init__(self, code):
        self.code = code


def require_wire(condition, field):
    if not condition:
        raise Violation(field)


def stop_at(seconds):
    return monotonic() + seconds


def remaining(deadline):
    seconds = deadline - monotonic()
    if seconds <= 0:
        raise TimeoutError()
    return seconds


class Endpoint:
    def __init__(self, path, port):
        self.path = path
        self.port = port
        self.host = "127.0.0.1" if path else f"127.0.0.1:{port}"

    def connect(self, deadline):
        family = socket.AF_UNIX if self.path else socket.AF_INET
        address = self.path if self.path else ("127.0.0.1", self.port)
        if self.path:
            self.check_path()
        sock = socket.socket(family, socket.SOCK_STREAM)
        try:
            sock.settimeout(remaining(deadline))
            sock.connect(address)
            if self.path:
                creds = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
                if struct.unpack("=iII", creds)[1] != os.geteuid():
                    raise Unavailable("socket.peer_uid")
            else:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            return BufferedSocket(sock)
        except BaseException:
            sock.close()
            raise

    def check_path(self):
        for path, predicate in (
            (os.path.dirname(self.path), stat.S_ISDIR),
            (self.path, stat.S_ISSOCK),
        ):
            entry = os.lstat(path)
            if (
                not predicate(entry.st_mode)
                or entry.st_uid != os.geteuid()
                or entry.st_mode & 0o077
            ):
                raise Unavailable("socket.privacy")


class BufferedSocket:
    def __init__(self, sock):
        self.sock = sock
        self.buffer = bytearray()

    def __enter__(self):
        return self

    def __exit__(self, *_error):
        self.sock.close()

    def receive(self, deadline):
        self.sock.settimeout(remaining(deadline))
        return self.sock.recv(4096)

    def fill(self, count, deadline):
        while len(self.buffer) < count:
            chunk = self.receive(deadline)
            if not chunk:
                raise EOFError()
            self.buffer.extend(chunk)

    def take(self, count):
        result = bytes(self.buffer[:count])
        del self.buffer[:count]
        return result

    def read(self, count, deadline):
        self.fill(count, deadline)
        return self.take(count)

    def until(self, marker, limit, deadline):
        while True:
            index = self.buffer.find(marker, 0, limit)
            if index >= 0:
                return self.take(index + len(marker))
            require_wire(len(self.buffer) < limit, "http.headers")
            self.fill(len(self.buffer) + 1, deadline)

    def send(self, data, deadline):
        self.sock.settimeout(remaining(min(deadline, stop_at(1))))
        self.sock.sendall(data)


def headers(wire, deadline):
    raw = wire.until(b"\r\n\r\n", HEADER_LIMIT, deadline)[:-4]
    start, *lines = raw.decode("iso-8859-1").split("\r\n")
    values = {}
    for line in lines:
        key, sep, value = line.partition(":")
        require_wire(
            sep
            and re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", key)
            and not re.search(r"[\x00-\x08\x0a-\x1f\x7f]", value),
            "http.headers",
        )
        values.setdefault(key.lower(), []).append(value.strip(" \t"))
    return start, values


def status(line):
    match = re.fullmatch(r"HTTP/1\.1 ([1-5][0-9]{2})(?: [^\r\n]*)?", line)
    require_wire(match is not None, "http.status")
    return int(match[1])


def request(wire, route, host, deadline, extra=()):
    lines = [f"GET {route} HTTP/1.1", f"Host: {host}", *extra, "", ""]
    wire.send("\r\n".join(lines).encode("ascii"), deadline)
    line, reply = headers(wire, deadline)
    return status(line), reply


def response(wire, code, deadline, extra=(), body=b""):
    names = {
        101: "Switching Protocols",
        200: "OK",
        302: "Found",
        400: "Bad Request",
        403: "Forbidden",
        404: "Not Found",
        503: "Service Unavailable",
    }
    lines = [f"HTTP/1.1 {code} {names[code]}", *extra]
    if code != 101:
        lines += ["Connection: close", f"Content-Length: {len(body)}"]
    wire.send("\r\n".join([*lines, "", ""]).encode("ascii") + body, deadline)


def read_chunks(wire, deadline):
    result = bytearray()
    while True:
        size = wire.until(b"\r\n", 128, deadline)[:-2].split(b";", 1)[0]
        require_wire(re.fullmatch(rb"[0-9A-Fa-f]+", size) is not None, "http.body")
        count = int(size, 16)
        if not count:
            # Trailer bytes, like the initial headers, have a separate bound.
            if wire.read(2, deadline) != b"\r\n":
                wire.until(b"\r\n\r\n", HEADER_LIMIT, deadline)
            return bytes(result)
        require_wire(len(result) + count <= 1024, "http.body.size")
        result.extend(wire.read(count, deadline))
        require_wire(wire.read(2, deadline) == b"\r\n", "http.body")


def json_body(wire, values, deadline):
    content_type = values.get("content-type", [""])
    require_wire(
        len(content_type) == 1
        and content_type[0].split(";", 1)[0].strip().lower() == "application/json",
        "http.content_type",
    )
    length = values.get("content-length")
    transfer = values.get("transfer-encoding")
    if transfer is not None:
        require_wire(
            length is None and [v.lower() for v in transfer] == ["chunked"], "http.body"
        )
        return read_chunks(wire, deadline)
    if length is not None:
        require_wire(
            len(length) == 1 and re.fullmatch(r"[0-9]{1,10}", length[0]), "http.body"
        )
        count = int(length[0])
        require_wire(count <= 1024, "http.body.size")
        return wire.read(count, deadline)
    result = bytearray(wire.take(len(wire.buffer)))
    while len(result) <= 1024:
        data = wire.receive(deadline)
        if not data:
            return bytes(result)
        result.extend(data)
    raise Violation("http.body.size")


def accepts(key):
    # WebSocket's specified upgrade token (RFC 6455). It carries no credentials.
    # nosemgrep: python.lang.security.insecure-hash-algorithms.insecure-hash-algorithm-sha1
    digest = sha1(key.encode("ascii") + GUID, usedforsecurity=False).digest()
    return b64encode(digest).decode("ascii")


def tokens(values, key):
    return {
        item.strip().lower()
        for value in values.get(key, [])
        for item in value.split(",")
    }


def upgrade(wire, host, deadline, origin=None, protocols=(SUBPROTOCOL,)):
    key = b64encode(os.urandom(16)).decode("ascii")
    extra = [
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        f"Sec-WebSocket-Key: {key}",
    ]
    if protocols:
        extra.append("Sec-WebSocket-Protocol: " + ", ".join(protocols))
    if origin is not None:
        extra.append(f"Origin: {origin}")
    code, values = request(wire, REALTIME_ROUTE, host, deadline, extra)
    if code == 101:
        require_wire(tokens(values, "upgrade") == {"websocket"}, "http.upgrade")
        require_wire("upgrade" in tokens(values, "connection"), "http.connection")
        require_wire(
            values.get("sec-websocket-accept") == [accepts(key)], "http.accept"
        )
        require_wire(
            values.get("sec-websocket-protocol") == [SUBPROTOCOL], "http.subprotocol"
        )
        require_wire("sec-websocket-extensions" not in values, "http.extensions")
    return code, values


def mask_data(payload, mask):
    return bytes(value ^ mask[index % 4] for index, value in enumerate(payload))


def frame_length(wire, deadline):
    wire.fill(2, deadline)
    size = wire.buffer[1] & 127
    header = {126: 4, 127: 10}.get(size, 2)
    wire.fill(header, deadline)
    if header > 2:
        size = int.from_bytes(wire.buffer[2:header], "big")
        require_wire(
            size >= (126 if header == 4 else 65536) and size < 2**63, "frame.length"
        )
    return size, header


class WebSocket:
    def __init__(self, wire, *, client):
        self.wire = wire
        self.client = client
        self.parts = bytearray()
        self.fragmented = False
        self.credit = 1024
        self.last_receive = monotonic()
        self.close_sent = False

    def send_frame(self, opcode, data, deadline, *, final=True):
        mask = os.urandom(4) if self.client else b""
        kind = (128 if final else 0) | opcode
        length = len(data)
        mask_bit = 128 if mask else 0
        if length < 126:
            header = bytes((kind, mask_bit | length))
        elif length < 65536:
            header = bytes((kind, mask_bit | 126)) + struct.pack("!H", length)
        else:
            header = bytes((kind, mask_bit | 127)) + struct.pack("!Q", length)
        if opcode == 8:
            if self.close_sent:
                return
            self.close_sent = True
        self.wire.send(
            header + mask + (mask_data(data, mask) if mask else data), deadline
        )

    def receive_frame(self, deadline):
        size, header = frame_length(self.wire, deadline)
        first, second = self.wire.buffer[:2]
        opcode, final = first & 15, bool(first & 128)
        require_wire(not first & 112 and opcode in (0, 1, 2, 8, 9, 10), "frame.opcode")
        masked = bool(second & 128)
        require_wire(masked != self.client, "frame.mask")
        if opcode >= 8:
            require_wire(final and size <= 125, "frame.control")
        else:
            if opcode == 2:
                raise Violation("frame.opcode", 1003)
            require_wire((opcode == 0) == self.fragmented, "frame.fragmentation")
            if len(self.parts) + size > MAX_MESSAGE:
                raise Violation("frame.size", 1009)
        data = self.wire.read(header + (4 if masked else 0) + size, deadline)[header:]
        if masked:
            data = mask_data(data[4:], data[:4])
        return opcode, final, data

    def receive(self, deadline):
        while True:
            opcode, final, data = self.receive_frame(deadline)
            if opcode >= 8:
                self.control(opcode, data, deadline)
                continue
            self.parts.extend(data)
            self.fragmented = not final
            if final:
                text = bytes(self.parts)
                self.parts.clear()
                now = monotonic()
                self.credit = (
                    min(1024, self.credit + (now - self.last_receive) * 128) - 1
                )
                self.last_receive = now
                require_wire(self.credit >= 0, "frame.rate")
                try:
                    return text.decode("utf-8")
                except UnicodeError as error:
                    raise Violation("frame.utf8", 1007) from error

    def control(self, opcode, data, deadline):
        if opcode == 9:
            self.send_frame(10, data, deadline)
        if opcode != 8:
            return
        require_wire(len(data) != 1, "frame.close")
        code = int.from_bytes(data[:2], "big") if data else None
        if code is not None:
            require_wire(
                code
                in (
                    1000,
                    1001,
                    1002,
                    1003,
                    1007,
                    1008,
                    1009,
                    1010,
                    1011,
                    1012,
                    1013,
                    1014,
                )
                or 3000 <= code <= 4999,
                "frame.close",
            )
            try:
                data[2:].decode("utf-8")
            except UnicodeError as error:
                raise Violation("frame.close", 1007) from error
        try:
            self.send_frame(8, data[:2], deadline)
        except OSError:
            pass
        raise Closed(code)

    def send(self, text, deadline):
        self.send_frame(1, text.encode("utf-8"), deadline)

    def close(self, code=1000):
        self.send_frame(8, struct.pack("!H", code), stop_at(1))
