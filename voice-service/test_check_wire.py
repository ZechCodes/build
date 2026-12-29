# SPDX-License-Identifier: Apache-2.0
"""Focused transport checks with socket pairs and deterministic clocks."""

import socket
import unittest
from time import monotonic
from unittest.mock import patch

from check_wire import BufferedSocket, Violation, WebSocket, accepts, json_body, stop_at


class WireTests(unittest.TestCase):
    def pair(self):
        sender, receiver = socket.socketpair()
        self.addCleanup(sender.close)
        self.addCleanup(receiver.close)
        return BufferedSocket(sender), BufferedSocket(receiver)

    def test_standard_upgrade_nonce(self):
        self.assertEqual(
            accepts("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        )

    def test_blocked_write_has_one_second_budget(self):
        sender, _receiver = self.pair()
        sender.sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
        start = monotonic()
        with self.assertRaises(TimeoutError):
            WebSocket(sender, client=True).send_frame(1, b" " * 32768, stop_at(5))
        self.assertLess(monotonic() - start, 2)

    def test_ping_and_partial_utf8_fragment(self):
        sender, receiver = self.pair()
        service = WebSocket(sender, client=False)
        checker = WebSocket(receiver, client=True)
        deadline = stop_at(2)
        service.send_frame(1, b"\xc3", deadline, final=False)
        service.send_frame(9, b"ping", deadline)
        with self.assertRaises(TimeoutError):
            checker.receive(stop_at(0.04))
        opcode, final, payload = service.receive_frame(deadline)
        self.assertEqual((opcode, final, payload), (10, True, b"ping"))
        service.send_frame(0, b"\xa9", deadline)
        self.assertEqual(checker.receive(deadline), "é")

    def test_message_rate_limits_complete_messages(self):
        sender, receiver = self.pair()
        checker = WebSocket(receiver, client=True)
        deadline = stop_at(2)
        sender.send(b"\x81\x02{}" * 1025, deadline)
        with patch("check_wire.monotonic", return_value=monotonic()):
            for _ in range(1024):
                self.assertEqual(checker.receive(deadline), "{}")
            with self.assertRaisesRegex(Violation, r"^frame.rate$"):
                checker.receive(deadline)

    def test_bounded_chunked_readiness_body(self):
        sender, receiver = self.pair()
        deadline = stop_at(2)
        headers = {
            "content-type": ["application/json"],
            "transfer-encoding": ["chunked"],
        }
        sender.send(b"1\r\n{\r\n1\r\n}\r\n0\r\nX-Test: yes\r\n\r\nrest", deadline)
        self.assertEqual(json_body(receiver, headers, deadline), b"{}")
        self.assertEqual(receiver.read(4, deadline), b"rest")
        sender.send(b"401\r\n", deadline)
        with self.assertRaisesRegex(Violation, r"^http.body.size$"):
            json_body(receiver, headers, deadline)


if __name__ == "__main__":
    unittest.main()
