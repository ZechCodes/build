"""Authenticated ICE server minting and device-signed WebRTC sign-in checks.

The client forwards the list and session ID to the bridge inside sealed
signaling. The issuer keeps the Cloudflare key and account attribution private.
"""

from __future__ import annotations

import asyncio
import os
from datetime import timedelta

from litestar import Controller, Request, post
from litestar.exceptions import HTTPException
from litestar.response import Response
from litestar.status_codes import HTTP_502_BAD_GATEWAY
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp import ice_servers, rtc_sessions, turn_logins, turn_sessions, turn_tags
from buildapp import turn_poll as turn_poll  # Register the optional analytics job.
from buildapp.bridge_http_controller import fields
from buildapp.desktop_auth import build_auth_guard
from buildapp.device_transport import require_rtc_mint
from buildapp.session_auth import require_user

ICE_SERVERS_ROUTE_PATH = "/api/rtc/ice-servers"
SESSION_ROUTE_PATH = "/api/rtc/session"
PRIVATE = {"Cache-Control": "private, no-store"}


class RtcController(Controller):
    path = ""

    @post(SESSION_ROUTE_PATH, status_code=200)
    async def check_session(self, request: Request, db_session: AsyncSession) -> Response:
        body = await fields(request, ("device_id", "rtc_session_id", "timestamp", "signature_b64"), 1024)
        active = await rtc_sessions.check(db_session, body)
        return Response({"active": active}, headers=PRIVATE)

    @post(ICE_SERVERS_ROUTE_PATH, guards=[build_auth_guard])
    async def mint_ice_servers(self, request: Request, db_session: AsyncSession) -> Response:
        user_id = require_user(request)
        target = request.query_params.get("device_id")
        await require_rtc_mint(db_session, user_id, target)
        binding = turn_sessions.client_binding(request)
        handle = None
        # The app opts in only after the bridge advertises support in the
        # sealed handshake. Legacy clients keep their original response shape.
        if request.query_params.get("turn_renewal") == "1":
            handle = await rtc_sessions.bind(db_session, user_id, binding, target)
        servers = await _mint(db_session, user_id, binding, target, renewable=handle is not None)
        payload = {"iceServers": servers}
        if handle:
            await rtc_sessions.require_active(db_session, handle)
            payload["rtc_session_id"] = str(handle)
            if servers != ice_servers.STUN_ONLY:
                payload["turn_ttl_s"] = ice_servers.RENEWABLE_TTL_SECONDS
        return Response(payload, headers=PRIVATE)



async def _mint(db, user_id, binding, target, *, renewable):
    key_id = os.environ.get(ice_servers.CF_TURN_KEY_ID_ENV)
    api_token = os.environ.get(ice_servers.CF_TURN_KEY_API_TOKEN_ENV)
    if not key_id or not api_token:
        return ice_servers.ice_servers(key_id or "", api_token or "", custom_identifier=None)
    options = {}
    lifetime = turn_logins.LIFETIME
    if renewable:
        lifetime = timedelta(seconds=ice_servers.RENEWABLE_TTL_SECONDS)
        options.update(ttl_seconds=ice_servers.RENEWABLE_TTL_SECONDS, require_tag=True)
    mint = turn_tags.Mint()
    reservation = await turn_logins.reserve(db, user_id, binding, target, key_id, mint=mint, lifetime=lifetime)
    if not reservation:
        return ice_servers.STUN_ONLY
    tag = mint.tag
    if renewable and not tag:
        raise HTTPException(status_code=503, detail="TURN attribution unavailable")
    try:
        servers = await asyncio.to_thread(
            ice_servers.ice_servers, key_id, api_token, custom_identifier=tag, **options,
        )
    except ice_servers.IceServersUnavailable as exc:
        raise HTTPException(status_code=HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    if not await turn_logins.record(db, reservation, servers, lifetime=lifetime):
        return ice_servers.STUN_ONLY
    return servers
