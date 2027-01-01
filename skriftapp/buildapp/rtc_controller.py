"""Authenticated ICE server minting and device-signed WebRTC sign-in checks.

The client forwards the list and session ID to the bridge inside sealed
signaling. The issuer keeps the Cloudflare key and account attribution private.
"""

from __future__ import annotations

import asyncio
import os

from litestar import Controller, Request, post
from litestar.exceptions import HTTPException
from litestar.exceptions.responses import create_exception_response
from litestar.response import Response
from litestar.status_codes import HTTP_502_BAD_GATEWAY
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp import ice_servers, rtc_sessions, turn_limits, turn_logins, turn_sessions, turn_tags
from buildapp import turn_poll as turn_poll  # Register the optional analytics job.
from buildapp.bridge_http_controller import fields
from buildapp.clock import utc_now
from buildapp.desktop_auth import build_auth_guard
from buildapp.device_transport import require_rtc_mint
from buildapp.session_auth import require_user

ICE_SERVERS_ROUTE_PATH = "/api/rtc/ice-servers"
SESSION_ROUTE_PATH = "/api/rtc/session"
PRIVATE = {"Cache-Control": "private, no-store"}
# Two tracking steps and a bounded Cloudflare request must leave room for
# direct-only fallback inside the client's 15-second opening deadline.
TRACKING_TIMEOUT_SECONDS = 1.75


def _access_denied(request: Request, exc: Exception) -> Response:
    """Mark an issuer decision, including one made by the route's auth guard."""
    response = create_exception_response(request, exc)
    if request.query_params.get("turn_renewal") == "1":
        response.headers.update(PRIVATE)
        response.headers["X-Build-RTC-Access"] = "refused"
    return response


class RtcController(Controller):
    path = ""

    @post(SESSION_ROUTE_PATH, status_code=200)
    async def check_session(self, request: Request, db_session: AsyncSession) -> Response:
        body = await fields(request, ("device_id", "rtc_session_id", "timestamp", "signature_b64"), 1024)
        active = await rtc_sessions.check(db_session, body)
        return Response({"active": active}, headers=PRIVATE)

    @post(
        ICE_SERVERS_ROUTE_PATH, guards=[build_auth_guard],
        exception_handlers={401: _access_denied, 403: _access_denied},
    )
    async def mint_ice_servers(self, request: Request, db_session: AsyncSession) -> Response:
        user_id = require_user(request)
        target = request.query_params.get("device_id")
        # The app opts in only after the bridge advertises support in the
        # sealed handshake. Legacy clients keep their original response shape.
        mint = turn_tags.Mint(renewable=request.query_params.get("turn_renewal") == "1")
        if not mint.renewable:
            await require_rtc_mint(db_session, user_id, target)
        binding = turn_sessions.client_binding(request)
        key_id = os.environ.get(ice_servers.CF_TURN_KEY_ID_ENV, "")
        api_token = os.environ.get(ice_servers.CF_TURN_KEY_API_TOKEN_ENV, "")
        if not key_id or not api_token:
            servers = ice_servers.ice_servers(key_id, api_token, custom_identifier=None)
            if mint.renewable:
                mint.session_id = await rtc_sessions.bind(db_session, user_id, binding, target)
            return _response(servers, mint)
        servers = await _mint(db_session, user_id, binding, target, key_id, api_token, mint)
        if servers is None and mint.renewable:
            # A timeout or rejected write can leave the transaction unusable.
            # Prove the pairing and sign-in again before offering even STUN.
            await db_session.rollback()
            mint.session_id = await rtc_sessions.bind(db_session, user_id, binding, target)
        if servers is None:
            if not mint.decision.denied and (mint.renewable or turn_limits.enabled()):
                mint.notice = turn_limits.Decision("retry").notice(utc_now())
            return _response(ice_servers.STUN_ONLY, mint)
        return _response(servers, mint)


def _response(servers, mint):
    payload = {"iceServers": servers}
    if mint.notice:
        payload["turn_notice"] = mint.notice
    if mint.renewable:
        payload["rtc_session_id"] = str(mint.session_id)
        if servers != ice_servers.STUN_ONLY:
            payload["turn_ttl_s"] = ice_servers.RENEWABLE_TTL_SECONDS
    if mint.renewable and mint.notice and servers == ice_servers.STUN_ONLY:
        return Response(payload, status_code=200, headers=PRIVATE)
    return Response(payload, headers=PRIVATE)


async def _mint(db, user_id, binding, target, key_id, api_token, mint):
    tracking = TRACKING_TIMEOUT_SECONDS if mint.renewable else None
    lifetime = turn_logins.RENEWABLE_LIFETIME if mint.renewable else turn_logins.LIFETIME
    options = {"ttl_seconds": ice_servers.RENEWABLE_TTL_SECONDS, "require_tag": True} if mint.renewable else {}
    try:
        async with asyncio.timeout(tracking):
            reservation = await turn_logins.reserve(db, user_id, binding, target, key_id, mint=mint)
        if not reservation:
            return None
        if mint.decision.require_tag:
            options["require_tag"] = True
        async with asyncio.timeout(ice_servers.REQUEST_TIMEOUT_SECONDS if mint.renewable else None):
            servers = await asyncio.to_thread(
                ice_servers.ice_servers, key_id, api_token, custom_identifier=mint.tag, **options,
            )
        async with asyncio.timeout(tracking):
            saved = await turn_logins.record(db, reservation, servers, lifetime=lifetime, mint=mint)
        return servers if saved else None
    except (ice_servers.IceServersUnavailable, TimeoutError) as exc:
        if mint.renewable or mint.decision.require_tag:
            return None
        raise HTTPException(status_code=HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
