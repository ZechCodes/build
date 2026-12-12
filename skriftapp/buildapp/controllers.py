"""Build app controller — serves the SPA bundle (built from spa/) behind Skrift auth.

The bundle is produced by ``cd spa && npm run build`` into ``buildapp/static/``:
``index.html`` (served at /app/ with the user's initial substituted) plus hashed
assets under ``static/assets/`` (js, css, self-hosted fonts). Zero CDN.
"""

import asyncio
from html import escape
import json
from pathlib import Path

from litestar import Controller, Request, get, post
from litestar.di import Provide
from litestar.exceptions import NotFoundException
from litestar.response import Redirect, Response
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp import releases
from buildapp.accounts import account_email
from buildapp.alpha_membership import is_alpha_member
from buildapp.bridge_http_policy import BuildBridgeCSPMiddleware, DOCUMENT_ORIGINS
from buildapp.build_channel import BuildChannel, provide_build_channel
from buildapp.desktop_auth import build_auth_guard
from buildapp.email_message import provide_public_base_url
from buildapp.invite_pages import APP_PATH, invite_only_outcome
from buildapp.release_assets import AssetSource, provide_asset_source
from buildapp.session_auth import login_redirect, require_user, session_user_id

HERE = Path(__file__).parent
STATIC_DIR = HERE / "static"
HTML_PREVIEW_SHELL = "html-preview-shell-v1.html"
HTML_PREVIEW_HEADERS = {
    "Content-Security-Policy": (
        "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; "
        "style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; "
        "base-uri 'none'; form-action 'none'; frame-ancestors 'self'; webrtc 'block'"
    ),
    "Connection-Allowlist": "(); webrtc=block",
    "X-Frame-Options": "SAMEORIGIN",
    "X-DNS-Prefetch-Control": "off",
    "Cache-Control": "public, max-age=31536000, immutable",
}

MEDIA_TYPES = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".map": "application/json",
    ".json": "application/json",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".wasm": "application/wasm",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


class BuildController(Controller):
    path = "/app"
    dependencies = {
        "public_base_url": Provide(provide_public_base_url, sync_to_thread=False),
        "asset_source": Provide(provide_asset_source, sync_to_thread=False),
        "build_channel": Provide(provide_build_channel, sync_to_thread=False),
    }

    @get("/")
    async def index(self, request: Request, db_session: AsyncSession) -> Response | Redirect:
        # Skrift auth via the shared session helper (a malformed session value
        # means "not logged in", never a 500). Unlike guarded API routes
        # (which answers 401), the SPA shell redirects to login — landing back on
        # the board afterwards, never the empty CMS root.
        user_id = session_user_id(request)
        if user_id is None:
            return login_redirect(APP_PATH)
        if not await is_alpha_member(db_session, user_id):
            email = await account_email(db_session, user_id)
            return invite_only_outcome(email).response()

        return await self._render_spa(request, user_id, db_session)

    @get("/desktop", guards=[build_auth_guard])
    async def desktop(self, request: Request, db_session: AsyncSession) -> Response:
        return await self._render_spa(request, require_user(request), db_session)

    @get("/downloads")
    async def downloads(
        self, public_base_url: str, asset_source: AssetSource, build_channel: BuildChannel
    ) -> dict:
        """Public metadata; downloading does not require app membership."""
        return releases.downloads_payload(
            public_base_url, asset_source.releases_url, build_channel=build_channel
        )

    @post("/downloads/token")
    async def download_token(self, public_base_url: str, build_channel: BuildChannel) -> Response:
        """Compatibility for older clients: installation no longer expires."""
        command = releases.install_command(public_base_url) if build_channel == "prod" else None
        return Response(
            {
                "token": "",
                "install_command": command,
                "expires_in_s": None,
            },
            status_code=201,
        )

    @get("/downloads/{asset:str}")
    async def download_asset(
        self, asset: str, asset_source: AssetSource, build_channel: BuildChannel
    ) -> Response:
        if build_channel != "prod":
            raise NotFoundException(releases.DEV_INSTALLATION_NOTICE)
        name = releases.DOWNLOADABLE.get(asset)
        if name is None:
            raise NotFoundException("no such download")
        return await asset_source.deliver(name)

    @staticmethod
    async def _render_spa(request: Request, user_id, db_session: AsyncSession) -> Response:
        email = await account_email(db_session, user_id) or "user"

        html = await asyncio.to_thread((STATIC_DIR / "index.html").read_text)
        html = html.replace("{{USER0}}", email[0:1].upper())
        html = html.replace("{{ACCOUNT_ID}}", escape(str(user_id), quote=True))
        origins = await BuildBridgeCSPMiddleware.authorized_origins(request, user_id)
        request.scope[DOCUMENT_ORIGINS] = origins
        html = html.replace("{{BRIDGE_HTTP_ORIGINS}}", escape(json.dumps(origins), quote=True))
        # Never cached. Every asset this names is content-hashed and served
        # immutable, so fetching this document again is the ONLY way a browser
        # moves to a new build — and sent with no cache headers it was the one
        # response a cache could make its own decision about. A phone that
        # decided to keep it would go on running a bundle deploys no longer
        # serve, with nothing in the app able to say so.
        return Response(
            html,
            media_type="text/html",
            headers={"Cache-Control": "no-store"},
        )

    # Sync handlers on purpose: Litestar runs them in its threadpool
    # (sync_to_thread=True), keeping blocking file reads — including multi-MB
    # wasm assets — off the event loop.
    @get("/sw.js", sync_to_thread=True)
    def service_worker(self) -> Response:
        """The push service worker, at the root of the /app/ scope so it can
        control the SPA pages. Never cached immutably — a stale worker would
        outlive deploys. The worker itself is cache-free (no fetch handler)."""
        worker_path = STATIC_DIR / "sw.js"
        if not worker_path.is_file():
            raise NotFoundException()
        return Response(
            worker_path.read_bytes(),
            media_type="text/javascript",
            headers={"Cache-Control": "no-cache"},
        )

    @get("/static/{asset_path:path}", sync_to_thread=True)
    def static_asset(self, asset_path: str) -> Response:
        """Hashed bundle assets, same-origin so the strict CSP allows them."""
        root = STATIC_DIR.resolve()
        resolved = (root / asset_path.lstrip("/")).resolve()
        if not resolved.is_relative_to(root) or not resolved.is_file():
            raise NotFoundException()
        media_type = MEDIA_TYPES.get(resolved.suffix, "application/octet-stream")
        headers = {}
        if resolved.parent.name == "assets":
            # Content-hashed filenames never change content — cache forever.
            headers["Cache-Control"] = "public, max-age=31536000, immutable"
        if resolved == root / HTML_PREVIEW_SHELL:
            headers.update(HTML_PREVIEW_HEADERS)
        return Response(resolved.read_bytes(), media_type=media_type, headers=headers)
