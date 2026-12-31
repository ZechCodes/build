"""The ICE servers a Build client opens its WebRTC peer connection to its bridge with.

One route, authenticated by ``build_auth_guard`` with a browser session or desktop
OAuth bearer and alpha membership, answering ``{"iceServers": [...]}``.
The client fetches it once per peer connection and
forwards the list to the bridge inside the sealed E2EE session, so the bridge
needs no Cloudflare access and the relay never sees a credential.

``CF_TURN_KEY_ID`` / ``CF_TURN_KEY_API_TOKEN`` are read from the environment (the
``build-app`` Secret) and never leave this process; only the short-lived
credentials Cloudflare mints from them are returned. Sibling of
``PushController``.
"""

from __future__ import annotations

import asyncio
import os

from litestar import Controller, Request, post
from litestar.exceptions import HTTPException
from litestar.response import Response
from litestar.status_codes import HTTP_502_BAD_GATEWAY
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp import ice_servers, turn_limits, turn_logins, turn_sessions, turn_tags
from buildapp import turn_poll as turn_poll  # Register the optional analytics job.
from buildapp.clock import utc_now
from buildapp.desktop_auth import build_auth_guard
from buildapp.device_transport import require_rtc_mint
from buildapp.session_auth import require_user

ICE_SERVERS_ROUTE_PATH = "/api/rtc/ice-servers"


class RtcController(Controller):
    """WebRTC's one api surface: the ICE servers a peer connection needs."""

    path = ""

    @post(ICE_SERVERS_ROUTE_PATH, guards=[build_auth_guard])
    async def mint_ice_servers(self, request: Request, db_session: AsyncSession) -> Response:
        """The ICE servers this user's peer connection should use."""
        user_id = require_user(request)
        await require_rtc_mint(db_session, user_id, request.query_params.get("device_id"))
        key_id = os.environ.get(ice_servers.CF_TURN_KEY_ID_ENV, "")
        api_token = os.environ.get(ice_servers.CF_TURN_KEY_API_TOKEN_ENV, "")
        mint = turn_tags.Mint()
        if key_id and api_token:
            reservation = await turn_logins.reserve(
                db_session, user_id, turn_sessions.client_binding(request),
                request.query_params.get("device_id"), key_id, mint=mint,
            )
            if not reservation:
                return _response(ice_servers.STUN_ONLY, mint)
        try:
            # requests is synchronous; keep the event loop free.
            servers = await asyncio.to_thread(
                ice_servers.ice_servers, key_id, api_token, custom_identifier=mint.tag,
                **({"require_tag": True} if mint.decision.require_tag else {}),
            )
        except ice_servers.IceServersUnavailable as exc:
            if mint.decision.require_tag:
                mint.notice = turn_limits.Decision("retry").notice(utc_now())
                return _response(ice_servers.STUN_ONLY, mint)
            raise HTTPException(
                status_code=HTTP_502_BAD_GATEWAY, detail=str(exc)
            ) from exc
        if key_id and api_token and not await turn_logins.record(db_session, reservation, servers, mint=mint):
            return _response(ice_servers.STUN_ONLY, mint)
        return _response(servers, mint)


def _response(servers, mint):
    body = {"iceServers": servers}
    if mint.notice:
        body["turn_notice"] = mint.notice
    return Response(body, headers={"Cache-Control": "private, no-store"})
