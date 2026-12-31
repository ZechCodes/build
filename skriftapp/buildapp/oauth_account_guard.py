"""Refuse a disabled account at the OAuth token endpoint.

Skrift's ``OAuth2Controller`` trusts the signed code or refresh token and never reads
the account, so a disabled one could renew its desktop session for as long as it kept
asking. The refusal comes before Skrift sees the grant, so no token is spent, and it is
the ``invalid_grant`` that signs the desktop app out. For that same reason a failed
account lookup is left to raise: it must be a server error, never a refused grant.

Only ``is_active`` is asked here. A signed-in account without membership keeps its
session, and every Build route refuses it (``alpha_membership``).
"""

from __future__ import annotations

from uuid import UUID

from litestar import Request
from litestar.response import Response
from litestar.types import ASGIApp, Receive, Scope, Send
from skrift.auth.tokens import verify_signed_token
from skrift.config import get_settings
from skrift.controllers.oauth2 import OAuth2Controller

from buildapp.alpha_membership import is_active_account
from buildapp.desktop_auth import auth_session_maker

#: Each grant that issues tokens: the form field carrying its credential, and the
#: ``type`` that credential was signed with.
GRANT_CREDENTIALS = {
    "authorization_code": ("code", "code"),
    "refresh_token": ("refresh_token", "refresh"),
}


def is_token_request(scope: Scope) -> bool:
    """The resolved handler, never the URL: every spelling of the path that reaches
    the endpoint is covered."""
    fn = getattr(scope.get("route_handler"), "fn", None)
    return getattr(fn, "__func__", fn) is OAuth2Controller.token_exchange.fn


def grant_holder(form) -> UUID | None:
    """The account a well-formed grant was issued to. ``None`` leaves the answer to
    the endpoint, which refuses anything it did not sign for that grant."""
    field, kind = GRANT_CREDENTIALS.get(form.get("grant_type", ""), (None, None))
    if field is None:
        return None
    payload = verify_signed_token(form.get(field, ""), get_settings().secret_key)
    if payload is None or payload.get("type") != kind:
        return None
    return UUID(str(payload["user_id"]))


class DisabledAccountGuard:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and is_token_request(scope):
            request = Request(scope, receive, send)
            if not await self._may_have_a_token(request):
                await _refused(request)(scope, receive, send)
                return
            from buildapp.turn_sessions import record_exchange

            successful = False

            async def observe(message):
                nonlocal successful
                if message["type"] == "http.response.start":
                    successful = message["status"] == 200
                elif successful and message["type"] == "http.response.body":
                    await record_exchange(request, message["body"])
                await send(message)

            return await self.app(scope, receive, observe)
        await self.app(scope, receive, send)

    async def _may_have_a_token(self, request: Request) -> bool:
        # Litestar keeps the parsed form with the connection, so the endpoint can
        # still read it.
        holder = grant_holder(await request.form())
        if holder is None:
            return True
        async with auth_session_maker(request)() as db_session:
            return await is_active_account(db_session, holder)


def _refused(request: Request) -> ASGIApp:
    refusal = {"error": "invalid_grant", "error_description": "Account disabled"}
    return Response(refusal, status_code=400).to_asgi_response(request.app, request)
