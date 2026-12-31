"""ICE-server minting: the Cloudflare TURN call, the no-key STUN fallback, and the
failures that must surface rather than degrade silently.

No test reaches the network — every call goes through the injected ``send``.
"""

from __future__ import annotations

import pytest
import requests

from buildapp.ice_servers import STUN_ONLY, IceServersUnavailable, ice_servers

KEY_ID = "key-abc"
API_TOKEN = "token-xyz"
CREDENTIALS_URL = (
    "https://rtc.live.cloudflare.com/v1/turn/keys/key-abc"
    "/credentials/generate-ice-servers"
)
SPEC_TTL_SECONDS = 86400
EXPECTED_STUN = [{"urls": ["stun:stun.cloudflare.com:3478"]}]
CLOUDFLARE_SERVERS = [
    {
        "urls": [
            "stun:stun.cloudflare.com:3478",
            "turn:turn.cloudflare.com:3478?transport=udp",
        ],
        "username": "minted-username",
        "credential": "minted-credential",
    }
]


class FakeResponse:
    def __init__(self, status_code: int, body: dict):
        self.status_code = status_code
        self._body = body

    def json(self) -> dict:
        return self._body


class RecordingSend:
    """Stands in for ``requests.post``; records the one call it is given."""

    def __init__(self, response: FakeResponse):
        self._response = response
        self.calls: list[tuple[str, dict]] = []

    def __call__(self, url: str, **kwargs) -> FakeResponse:
        self.calls.append((url, kwargs))
        return self._response


def _created(body: dict) -> RecordingSend:
    return RecordingSend(FakeResponse(201, body))


def test_returns_cloudflares_array_verbatim():
    send = _created({"iceServers": CLOUDFLARE_SERVERS})
    assert ice_servers(KEY_ID, API_TOKEN, send=send) == CLOUDFLARE_SERVERS


def test_asks_the_key_scoped_credentials_url_for_a_ttl_bound_credential():
    send = _created({"iceServers": CLOUDFLARE_SERVERS})
    ice_servers(KEY_ID, API_TOKEN, send=send)
    url, kwargs = send.calls[0]
    assert url == CREDENTIALS_URL
    assert kwargs["json"] == {"ttl": SPEC_TTL_SECONDS}
    assert kwargs["headers"]["Authorization"] == f"Bearer {API_TOKEN}"
    assert kwargs["timeout"] > 0


def test_a_caller_supplied_ttl_is_what_cloudflare_is_asked_for():
    send = _created({"iceServers": CLOUDFLARE_SERVERS})
    ice_servers(KEY_ID, API_TOKEN, ttl_seconds=600, send=send)
    assert send.calls[0][1]["json"] == {"ttl": 600}


@pytest.mark.parametrize(
    ("key_id", "api_token"),
    [("", ""), ("", API_TOKEN), (KEY_ID, "")],
)
def test_without_a_configured_key_the_list_is_stun_only(key_id, api_token):
    send = _created({"iceServers": CLOUDFLARE_SERVERS})
    assert ice_servers(key_id, api_token, send=send) == STUN_ONLY
    assert send.calls == []


def test_the_stun_fallback_cannot_be_mutated_through_a_caller():
    fallback = ice_servers("", "")
    assert fallback is not STUN_ONLY
    fallback[0]["urls"].append("turn:attacker.example:3478")
    assert ice_servers("", "") == EXPECTED_STUN


def test_a_non_201_from_cloudflare_fails_fast_with_the_status():
    send = RecordingSend(FakeResponse(403, {"errors": ["bad token"]}))
    with pytest.raises(IceServersUnavailable) as raised:
        ice_servers(KEY_ID, API_TOKEN, send=send)
    assert "403" in str(raised.value)


def test_a_response_without_ice_servers_fails_fast():
    send = _created({"unexpected": True})
    with pytest.raises(IceServersUnavailable):
        ice_servers(KEY_ID, API_TOKEN, send=send)


def test_an_unreachable_cloudflare_fails_fast_with_context():
    def unreachable(url: str, **kwargs):
        raise requests.exceptions.ConnectTimeout("connect timed out")

    with pytest.raises(IceServersUnavailable) as raised:
        ice_servers(KEY_ID, API_TOKEN, send=unreachable)
    assert isinstance(raised.value.__cause__, requests.exceptions.RequestException)


def test_turn_tag_only_changes_the_credentials_body():
    send = _created({"iceServers": CLOUDFLARE_SERVERS})
    tag = "ab" * 16
    servers = ice_servers(KEY_ID, API_TOKEN, send=send, custom_identifier=tag)
    assert servers == CLOUDFLARE_SERVERS
    [(url, kwargs)] = send.calls
    assert url == CREDENTIALS_URL
    assert kwargs["headers"] == {"Authorization": f"Bearer {API_TOKEN}"}
    assert kwargs["json"] == {"ttl": SPEC_TTL_SECONDS, "customIdentifier": tag}


@pytest.mark.parametrize("failure", [
    FakeResponse(400, {}),
    FakeResponse(201, {}),
    FakeResponse(201, {"iceServers": None}),
    FakeResponse(201, {"iceServers": []}),
    requests.exceptions.ReadTimeout(),
])
def test_tagging_failures_retry_the_original_request_once(failure, caplog):
    bodies = []
    tag = "cd" * 16

    def send(url, **kwargs):
        bodies.append(kwargs["json"])
        if len(bodies) == 1:
            if isinstance(failure, Exception):
                raise failure
            return failure
        return FakeResponse(201, {"iceServers": CLOUDFLARE_SERVERS})

    servers = ice_servers(KEY_ID, API_TOKEN, 600, send, custom_identifier=tag)
    assert servers == CLOUDFLARE_SERVERS
    assert "retrying without attribution" in caplog.text
    assert tag not in caplog.text and API_TOKEN not in caplog.text
    assert bodies == [{"ttl": 600, "customIdentifier": tag}, {"ttl": 600}]


def test_if_both_mints_fail_the_original_error_is_preserved():
    send = RecordingSend(FakeResponse(503, {}))
    with pytest.raises(IceServersUnavailable, match="cloudflare answered 503 for TURN credentials"):
        ice_servers(KEY_ID, API_TOKEN, send=send, custom_identifier="ef" * 16)
    assert len(send.calls) == 2


def test_short_turn_does_not_retry_without_usage_attribution():
    send = RecordingSend(FakeResponse(503, {}))
    with pytest.raises(IceServersUnavailable):
        ice_servers(KEY_ID, API_TOKEN, 600, send, custom_identifier="ab" * 16, require_tag=True)
    assert len(send.calls) == 1
