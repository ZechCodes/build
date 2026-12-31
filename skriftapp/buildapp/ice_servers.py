"""ICE servers for the browser's WebRTC peer connection to its bridge.

The Cloudflare TURN key is a long-lived secret held only by the api (the
``build-app`` Secret). It mints short-lived credentials scoped to one user's own
device pair; the browser forwards the resulting list to the bridge inside the
sealed E2EE session, so the key never reaches a browser or a bridge and the relay
never sees a credential.

With no key configured — local dev — the list is STUN-only and direct host
candidates carry localhost sessions.

Pure logic plus one injectable sender, mirroring ``web_push``: no framework and no
DB imports, so a test needs no network.
"""

from __future__ import annotations

import logging
from copy import deepcopy

import requests

logger = logging.getLogger(__name__)

__all__ = [
    "CF_TURN_KEY_API_TOKEN_ENV",
    "CF_TURN_KEY_ID_ENV",
    "STUN_ONLY",
    "TTL_SECONDS",
    "RENEWABLE_TTL_SECONDS",
    "IceServersUnavailable",
    "ice_servers",
]

CF_TURN_KEY_ID_ENV = "CF_TURN_KEY_ID"
CF_TURN_KEY_API_TOKEN_ENV = "CF_TURN_KEY_API_TOKEN"

# Only pairs that negotiated renewal use the shorter lifetime.
TTL_SECONDS = 86400
RENEWABLE_TTL_SECONDS = 600

CREDENTIALS_URL = (
    "https://rtc.live.cloudflare.com/v1/turn/keys/{key_id}"
    "/credentials/generate-ice-servers"
)

# One hung Cloudflare request must not hold a worker thread open indefinitely.
REQUEST_TIMEOUT_SECONDS = 10
# Leave room for a legacy retry inside the browser's 15-second ICE deadline.
TAGGED_TIMEOUT_SECONDS = 2

STUN_ONLY = [{"urls": ["stun:stun.cloudflare.com:3478"]}]

CREDENTIALS_CREATED = 201


class IceServersUnavailable(RuntimeError):
    """Cloudflare could not mint credentials. Never swallowed: a silent fallback
    to STUN would look like a working peer connection until the first client
    that cannot hole-punch."""


def ice_servers(
    key_id: str,
    api_token: str,
    ttl_seconds: int = TTL_SECONDS,
    send=requests.post,
    *,
    custom_identifier: str | None = None,
    require_tag: bool = False,
) -> list[dict]:
    """Cloudflare's ``iceServers`` array verbatim, or the STUN-only list when no
    TURN key is configured."""
    if not key_id or not api_token:
        return deepcopy(STUN_ONLY)

    if require_tag:
        if not custom_identifier:
            raise IceServersUnavailable("TURN attribution unavailable")
        return _mint(
            key_id, api_token, {"ttl": ttl_seconds, "customIdentifier": custom_identifier},
            REQUEST_TIMEOUT_SECONDS, send,
        )

    if custom_identifier:
        try:
            servers = _mint(
                key_id, api_token, {"ttl": ttl_seconds, "customIdentifier": custom_identifier},
                TAGGED_TIMEOUT_SECONDS, send,
            )
            if isinstance(servers, list) and servers:
                return servers
        except IceServersUnavailable:
            # Tag support is optional. Only the original request decides the
            # user-visible failure, and its TTL and errors stay unchanged.
            pass
        logger.warning("Cloudflare tagged TURN mint failed, retrying without attribution")
    return _mint(key_id, api_token, {"ttl": ttl_seconds}, REQUEST_TIMEOUT_SECONDS, send)


def _mint(key_id: str, api_token: str, body: dict, timeout: int, send) -> list[dict]:
    try:
        response = send(
            CREDENTIALS_URL.format(key_id=key_id),
            json=body,
            headers={"Authorization": f"Bearer {api_token}"},
            timeout=timeout,
        )
    except requests.exceptions.RequestException as exc:
        raise IceServersUnavailable("cloudflare is unreachable") from exc
    if response.status_code != CREDENTIALS_CREATED:
        raise IceServersUnavailable(
            f"cloudflare answered {response.status_code} for TURN credentials"
        )
    try:
        return response.json()["iceServers"]
    except (KeyError, TypeError, ValueError) as exc:
        raise IceServersUnavailable(
            "cloudflare returned no iceServers array"
        ) from exc
