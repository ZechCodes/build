"""Bind TURN to the authenticated sign-in, including desktop token rotation."""

import asyncio
import gzip
import json
import logging
from datetime import datetime, timedelta, timezone

from litestar.exceptions import NotAuthorizedException
from skrift.auth.tokens import verify_signed_token
from skrift.config import get_settings
from skrift.forms.core import CSRF_SESSION_KEY

from buildapp.desktop_auth import (
    BRIDGE_BINDING_KEY, DESKTOP_CLIENT_ID, _desktop_binding, auth_session_maker,
    bridge_http_client_binding, desktop_token_user_id,
)
from buildapp.ice_servers import TTL_SECONDS
from buildapp.session_auth import session_user_id
from buildapp.token_hash import token_hash
from buildapp.turn_models import TurnDesktopSession

logger = logging.getLogger(__name__)
LEGACY_BINDING = "build_turn_binding"


def browser_binding(request):
    """Old signed sessions predate bridge HTTP. Never grant them HTTP authority."""
    binding = request.session.get(BRIDGE_BINDING_KEY)
    if binding:
        return binding
    # Anchor simultaneous first requests to the same per-login random value.
    # Remember the separate TURN identity across subsequent CSRF rotations.
    if csrf := request.session.get(CSRF_SESSION_KEY):
        return request.session.setdefault(LEGACY_BINDING, "turn:" + token_hash(csrf))
    return request.session.get(LEGACY_BINDING)


def client_binding(request):
    if session_user_id(request) and not request.session.get(BRIDGE_BINDING_KEY):
        return browser_binding(request)
    try:
        return bridge_http_client_binding(request)
    except NotAuthorizedException:
        return None


async def record_exchange(request, body):
    """Observe Skrift's successful token pair without changing either token.

    The pinned handler returns one JSON body. Keep only a binding digest and
    opaque family ID, never an access or refresh token. Older access tokens
    and an unavailable mapping still get exact-token logout.
    """
    try:
        tokens = json.loads(gzip.decompress(body) if body.startswith(b"\x1f\x8b") else body)
        secret = get_settings().secret_key
        access = verify_signed_token(tokens["access_token"], secret)
        user = desktop_token_user_id(access)
        if not user:
            return
        refresh = verify_signed_token(tokens["refresh_token"], secret)
        if not refresh or refresh.get("type") != "refresh" or (
            refresh.get("client_id") != DESKTOP_CLIENT_ID or refresh.get("user_id") != str(user)
        ):
            return
        binding = _desktop_binding(access["jti"], access["exp"])
        async with asyncio.timeout(0.5), auth_session_maker(request)() as db:
            db.add(TurnDesktopSession(
                user_id=user, binding_hash=token_hash(binding), family_id=refresh["family_id"],
                expires_at=datetime.fromtimestamp(access["exp"], timezone.utc) + timedelta(seconds=TTL_SECONDS),
            ))
            await db.commit()
    except Exception:
        logger.warning("TURN session mapping unavailable")
