"""Check the actual wire request without opening a network connection."""

import logging
import ssl
from http.client import HTTPSConnection
from io import BytesIO
from unittest.mock import Mock

import pytest

from buildapp.turn_revoke_http import revoke


@pytest.fixture
def provider(monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    socket = Mock()
    socket.makefile.return_value = BytesIO(b"HTTP/1.1 204 No Content\r\n\r\n")

    def connect(connection):
        assert connection.host == "rtc.live.cloudflare.com"
        assert connection.port == 443
        assert connection._context.check_hostname
        assert connection._context.verify_mode == ssl.CERT_REQUIRED
        assert 0 < connection.timeout <= 10
        connection.sock = socket

    monkeypatch.setattr(HTTPSConnection, "debuglevel", 1)
    monkeypatch.setattr(HTTPSConnection, "connect", connect)
    return socket


@pytest.mark.parametrize(("username", "segment"), [
    ("opaque:/?# %+é", "opaque%3A%2F%3F%23%20%25%2B%C3%A9"),
    (".", "%2E"),
    ("..", "%2E%2E"),
    ("x" * 126, "x" * 126),
])
def test_revoke_encodes_exactly_one_segment_and_keeps_wire_private(
    provider, caplog, capsys, username, segment,
):
    assert revoke("key/id", "private-token", username)
    provider.sendall.assert_called_once()
    request = provider.sendall.call_args.args[0].decode("ascii")
    assert request.startswith(
        f"POST /v1/turn/keys/key%2Fid/credentials/{segment}/revoke HTTP/1.1\r\n"
    )
    assert "\r\nAuthorization: Bearer private-token\r\n" in request
    assert provider.close.called
    assert not caplog.text
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("reply", [
    b"HTTP/1.1 200 OK\r\n\r\n",
    b"HTTP/1.1 307 Redirect\r\nLocation: https://other.example/\r\n\r\n",
    b"HTTP/1.1 503 private-user\r\n\r\n",
    b"private-user\r\n",
    TimeoutError("private-user"),
])
def test_failure_never_follows_redirects_or_reports_sensitive_details(
    provider, caplog, capsys, reply,
):
    if isinstance(reply, Exception):
        provider.makefile.side_effect = reply
    else:
        provider.makefile.return_value = BytesIO(reply)
    assert not revoke("key", "private-token", "private-user")
    provider.sendall.assert_called_once()
    assert provider.close.called
    assert not caplog.text
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize(("key", "token", "username"), [
    ("", "token", "user"), ("key", "", "user"), ("key", "token", ""),
    ("key", "token", "x" * 127),
])
def test_incomplete_or_out_of_bounds_credentials_never_send(provider, key, token, username):
    assert not revoke(key, token, username)
    provider.sendall.assert_not_called()
