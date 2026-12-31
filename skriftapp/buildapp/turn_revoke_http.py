"""One private Cloudflare TURN revocation attempt, called off the event loop."""

import ssl
from contextlib import closing
from http.client import HTTPException, HTTPSConnection
from urllib.parse import quote

from buildapp.ice_servers import REQUEST_TIMEOUT_SECONDS


def _segment(value: str) -> str:
    # quote leaves dots alone even with safe="". Never send a relative path.
    if value in (".", ".."):
        return "%2E" * len(value)
    return quote(value, safe="")


def revoke(key_id: str, api_token: str, username: str) -> bool:
    """Only a 204 acknowledges revocation. Never log a path or provider error."""
    if not key_id or not api_token or not username or len(username) > 126:
        return False
    # The username is part of the path. Use a direct connection with no URL
    # logging, automatic redirects or retries. The durable worker owns retries.
    try:
        path = f"/v1/turn/keys/{_segment(key_id)}/credentials/{_segment(username)}/revoke"
        # Python >=3.13. Require CA and hostname checks explicitly. The wire
        # test verifies both on the connection before sending the token.
        # nosemgrep: python.lang.security.audit.httpsconnection-detected.httpsconnection-detected
        with closing(HTTPSConnection(
            "rtc.live.cloudflare.com", timeout=REQUEST_TIMEOUT_SECONDS, context=ssl.create_default_context(),
        )) as conn:
            conn.set_debuglevel(0)
            conn.request("POST", path, headers={"Authorization": f"Bearer {api_token}"})
            with conn.getresponse() as response:
                return response.status == 204
    except (OSError, HTTPException, ValueError):
        return False
