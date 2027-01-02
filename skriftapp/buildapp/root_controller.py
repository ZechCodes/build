"""Public landing, documentation, and same-origin landing assets.

The homepage is not rendered here. `landing/` at the repo root is an Astro project
whose `npm run build` emits a complete document into ``landing/generated/``; this
module serves that document and fills the only two values that cannot be static.
The docs and privacy pages are Python-rendered bodies in the shared shell.
"""

import asyncio
import re
from collections.abc import AsyncGenerator
from html import escape
from pathlib import Path
from typing import Annotated

from anyio.to_thread import run_sync
from litestar import Controller, get
from litestar.background_tasks import BackgroundTask
from litestar.di import Provide
from litestar.enums import MediaType
from litestar.exceptions import NotFoundException
from litestar.params import FromPath, HeaderParameter
from litestar.response import Response, Stream
from litestar.status_codes import (
    HTTP_206_PARTIAL_CONTENT,
    HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE,
    HTTP_503_SERVICE_UNAVAILABLE,
)

from buildapp import releases
from buildapp.build_channel import BuildChannel, provide_build_channel
from buildapp.email_message import provide_public_base_url
from buildapp.email_template import EMAIL_ASSET_DIRECTORY
from buildapp.landing_page import (
    LANDING_DIR,
    fill_slots,
    render_shell,
)
from buildapp.landing_content import (
    ARTICLES_PATH,
    DOCS_PATH,
    PRIVACY_PATH,
    MarkdownPage,
    published_articles,
    published_guides,
    render_docs_body,
    render_homepage_slots,
    render_privacy_body,
)

#: The Astro build output. Gitignored, like the SPA's bundle: built by the node stage
#: in skriftapp/Containerfile, or by `cd landing && npm run build` in a checkout.
GENERATED_PAGE = LANDING_DIR / "generated" / "index.html"
#: What `/` says when the build never ran. One sentence, no verb prefix — it is read
#: by a person in a browser, not by a log.
UNBUILT_LANDING_MESSAGE = "The landing page has not been built yet."
#: Docs and privacy share a stylesheet. The homepage carries its own.
LANDING_HEAD = '<link rel="stylesheet" href="/landing/cinematic.css">'

#: Email images sit at stable URLs in mail already sent, so a mail client may keep them a
#: year. Not ``immutable``: a changed render keeps its name, and a year is the bound on
#: how long an old copy can be shown. See design/email/README.md.
EMAIL_ASSET_CACHE_CONTROL = "public, max-age=31536000"

#: Litestar's session-middleware opt-out key (its configs' default ``exclude_opt_key``).
SKIP_SESSION = "skip_session"

# Astro fingerprints the daylight and evening films and their posters on import.
HERO_MEDIA = re.compile(r"generated/_astro/(?:day|evening)(?:-phone)?\.[A-Za-z0-9_-]{8}\.(?:mp4|webp)")
HERO_CACHE_CONTROL = "public, max-age=31536000, immutable"

LANDING_MEDIA_TYPES = {
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webp": "image/webp",
    ".mp4": "video/mp4",
    ".json": "application/json",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
}


def render_landing_page() -> str:
    """The generated document, byte for byte, with its two server slots filled."""
    return fill_slots(GENERATED_PAGE.read_text(), render_homepage_slots())


def render_docs_page(public_base_url: str, *, build_channel: BuildChannel) -> str:
    return render_shell(
        title="Docs — Build",
        description="Set up a Build host and check the current coding harness integrations.",
        body=render_docs_body(public_base_url, build_channel=build_channel),
        scripts="",
        head=LANDING_HEAD,
        body_class="cinematic-page public-doc-page",
    )


def render_markdown_page(page: MarkdownPage | None, *, back_href: str, back_label: str) -> str:
    if page is None:
        raise NotFoundException()
    return render_shell(
        title=f"{escape(page.title)} — Build",
        description=escape(page.summary),
        body=page.render(back_href=back_href, back_label=back_label),
        scripts="",
        head=LANDING_HEAD,
        body_class="cinematic-page public-doc-page",
    )


def render_privacy_page() -> str:
    return render_shell(
        title="Architecture and privacy — Build",
        description="What Build stores, where agents run, and how browsers connect to hosts.",
        body=render_privacy_body(),
        scripts="",
        head=LANDING_HEAD,
        body_class="cinematic-page public-doc-page",
    )


def landing_cache_headers(asset: Path) -> dict[str, str]:
    """Stable filenames are revalidated except for email images."""
    if asset.parent == (LANDING_DIR / EMAIL_ASSET_DIRECTORY).resolve():
        return {"Cache-Control": EMAIL_ASSET_CACHE_CONTROL}
    return {}


def _film_range(value: str, size: int) -> tuple[int, int] | None:
    """Inclusive offsets for one byte range. Ignore malformed and multipart requests."""
    match = re.fullmatch(r"bytes=([0-9]{0,20})-([0-9]{0,20})", value, re.IGNORECASE)
    if not match:
        return None
    first, last = match.groups()
    if not first:
        return (max(0, size - int(last)), size - 1) if last else None
    start = int(first)
    if last and int(last) < start:
        return None
    return start, min(int(last), size - 1) if last else size - 1


async def _film_chunks(asset: Path, start: int, remaining: int) -> AsyncGenerator[bytes]:
    # Wait for each disk operation before closing, even if the reader disconnects.
    with await run_sync(asset.open, "rb") as film:
        await run_sync(film.seek, start)
        while remaining:
            chunk = await run_sync(film.read, min(remaining, 64 * 1024))
            if not chunk:
                raise OSError("Film ended before its advertised length")
            remaining -= len(chunk)
            yield chunk


def _film_response(asset: Path, requested: str) -> Response:
    """Serve a browser's playback probe or seek without reading the entire film."""
    headers = {"Cache-Control": HERO_CACHE_CONTROL, "Accept-Ranges": "bytes"}
    media_type = LANDING_MEDIA_TYPES[".mp4"]
    size = asset.stat().st_size
    offsets = _film_range(requested, size)
    start, end = offsets or (0, size - 1)
    if offsets and start >= size:
        headers["Cache-Control"] = "no-store"
        headers["Content-Range"] = f"bytes */{size}"
        return Response(
            b"", media_type=media_type, headers=headers,
            status_code=HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE,
        )
    length = end - start + 1
    headers["Content-Length"] = str(length)
    if offsets:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    chunks = _film_chunks(asset, start, length)

    # Disconnect can interrupt send() while the generator is suspended at yield.
    # Give Litestar an async function, as it treats the builtin aclose as sync.
    async def close_stream() -> None:
        await chunks.aclose()

    return Stream(
        chunks,
        media_type=media_type,
        headers=headers,
        status_code=HTTP_206_PARTIAL_CONTENT if offsets else None,
        background=BackgroundTask(close_stream),
    )


class RootController(Controller):
    path = ""
    dependencies = {
        "public_base_url": Provide(provide_public_base_url, sync_to_thread=False),
        "build_channel": Provide(provide_build_channel, sync_to_thread=False),
    }

    @get("/")
    async def root(self) -> Response:
        if not GENERATED_PAGE.is_file():
            return Response(
                UNBUILT_LANDING_MESSAGE,
                media_type=MediaType.TEXT,
                status_code=HTTP_503_SERVICE_UNAVAILABLE,
            )
        html = await asyncio.to_thread(render_landing_page)
        return Response(html, media_type=MediaType.HTML)

    @get(DOCS_PATH)
    async def docs(self, public_base_url: str, build_channel: BuildChannel) -> Response:
        html = await asyncio.to_thread(render_docs_page, public_base_url, build_channel=build_channel)
        return Response(html, media_type=MediaType.HTML)

    @get(DOCS_PATH + "/{slug:str}", sync_to_thread=True)
    def guide(self, slug: FromPath[str]) -> Response:
        html = render_markdown_page(
            published_guides().get(slug), back_href=f"{DOCS_PATH}#how-to", back_label="How-to"
        )
        return Response(html, media_type=MediaType.HTML)

    @get(ARTICLES_PATH + "/{slug:str}", sync_to_thread=True)
    def article(self, slug: FromPath[str]) -> Response:
        html = render_markdown_page(published_articles().get(slug), back_href="/", back_label="Build")
        return Response(html, media_type=MediaType.HTML)

    @get(PRIVACY_PATH)
    async def privacy(self) -> Response:
        html = await asyncio.to_thread(render_privacy_page)
        return Response(html, media_type=MediaType.HTML)

    @get(releases.INSTALL_SCRIPT_PATH)
    async def install_script(self, build_channel: BuildChannel) -> Response:
        return await self._installer(releases.INSTALL_SCRIPT_FILE, build_channel)

    @get(releases.DESKTOP_INSTALL_SCRIPT_PATH)
    async def desktop_install_script(self, build_channel: BuildChannel) -> Response:
        return await self._installer(releases.DESKTOP_INSTALL_SCRIPT_FILE, build_channel)

    @staticmethod
    async def _installer(path: Path, build_channel: BuildChannel) -> Response:
        if build_channel != "prod":
            raise NotFoundException(releases.DEV_INSTALLATION_NOTICE)
        script = await asyncio.to_thread(path.read_text)
        return Response(
            releases.render_install_script(script),
            media_type=MediaType.TEXT,
            headers={"Cache-Control": "no-cache"},
        )

    # The session lives in the cookie, so a response that carries one writes back the
    # session its request was sent with. An asset loading beside a CSRF-rotating POST
    # (the sign-in page's fonts while a passkey ceremony runs) would overwrite the
    # rotation and fail the ceremony's next step; assets never read the session.
    @get("/landing/{asset_path:path}", sync_to_thread=True, opt={SKIP_SESSION: True})
    def landing_asset(
        self,
        asset_path: str,
        range_header: Annotated[str | None, HeaderParameter(name="Range")] = None,
        if_range: Annotated[str | None, HeaderParameter(name="If-Range")] = None,
    ) -> Response:
        root = LANDING_DIR.resolve()
        name = asset_path.lstrip("/")
        requested = root / name
        resolved = requested.resolve()
        if not resolved.is_relative_to(root) or not resolved.is_file():
            raise NotFoundException()
        hero_media = resolved == requested and HERO_MEDIA.fullmatch(name) is not None
        if requested.suffix.lower() == ".mp4" or resolved.suffix.lower() == ".mp4":
            # Both the URL and its filesystem target must name the same shipped film.
            if not hero_media:
                raise NotFoundException()
            # No validator to match against If-Range, so send a fresh copy in that case.
            return _film_response(resolved, "" if if_range else range_header or "")
        media_type = LANDING_MEDIA_TYPES.get(resolved.suffix, "application/octet-stream")
        headers = {"Cache-Control": HERO_CACHE_CONTROL} if hero_media else landing_cache_headers(resolved)
        return Response(resolved.read_bytes(), media_type=media_type, headers=headers)
