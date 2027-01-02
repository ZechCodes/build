"""Only the authenticated account owns the settings. Treat content as opaque."""
from __future__ import annotations

import base64
from uuid import UUID

from litestar import Controller, Request, get, put
from litestar.exceptions import ClientException
from litestar.response import Response
from skrift.ratelimit import get_limiter
from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.desktop_auth import build_auth_guard
from buildapp.models import space_settings as settings
from buildapp.request_body import read_json_object
from buildapp.session_auth import require_user

MAX_ENCODED = 1024 * 1024
WRITES_PER_MINUTE = 30
PRIVATE = {"Cache-Control": "private, no-store"}


async def _owner(request: Request, *, write: bool) -> UUID:
    user = require_user(request)
    # An old tab must not read or write under a replacement session.
    if request.headers.get("x-build-account") != str(user):
        raise ClientException("Account changed", status_code=403)
    verdict = await get_limiter().check(
        name="spaces-write" if write else "spaces-read", key=str(user),
        limits=[(WRITES_PER_MINUTE if write else 180, "minute")],
    )
    if not verdict.allowed:
        raise ClientException("Too many settings requests", status_code=429)
    return user


def _parse(body: dict) -> tuple[int, str]:
    revision, data = body.get("revision"), body.get("ciphertext")
    if set(body) != {"revision", "ciphertext"} or type(revision) is not int or not 0 <= revision < 2**53 - 1:
        raise ClientException("Invalid settings revision")
    if not isinstance(data, str) or not 40 <= len(data) <= MAX_ENCODED:
        raise ClientException("Invalid settings size")
    try:
        base64.b64decode(data, validate=True)
    except ValueError:
        raise ClientException("Invalid settings encoding") from None
    return revision, data


async def compare_and_swap(db: AsyncSession, owner: UUID, revision: int, data: str) -> bool:
    if revision == 0:
        insert = postgres_insert if db.get_bind().dialect.name == "postgresql" else sqlite_insert
        statement = insert(settings).values(owner_id=owner, revision=1, ciphertext=data).on_conflict_do_nothing()
    else:
        statement = update(settings).where(
            settings.c.owner_id == owner, settings.c.revision == revision,
        ).values(revision=revision + 1, ciphertext=data)
    changed = await db.scalar(statement.returning(settings.c.revision))
    await db.commit()
    return changed is not None


class SpaceController(Controller):
    path = "/api/spaces"
    guards = [build_auth_guard]

    @get()
    async def read_spaces(self, request: Request, db_session: AsyncSession) -> Response:
        owner = await _owner(request, write=False)
        known = request.headers.get("x-build-spaces-revision")
        if known is not None:
            # Leave large icon ciphertext out of the database result too.
            revision = await db_session.scalar(
                select(settings.c.revision).where(settings.c.owner_id == owner)
            ) or 0
            if known == str(revision):
                return Response({"revision": revision, "unchanged": True}, headers=PRIVATE)
        row = (await db_session.execute(
            select(settings.c.revision, settings.c.ciphertext).where(settings.c.owner_id == owner)
        )).mappings().one_or_none()
        return Response(dict(row) if row else {"revision": 0, "ciphertext": None}, headers=PRIVATE)

    @put(request_max_body_size=MAX_ENCODED + 128)
    async def save_spaces(self, request: Request, db_session: AsyncSession) -> Response:
        owner = await _owner(request, write=True)
        revision, data = _parse(await read_json_object(request))
        if not await compare_and_swap(db_session, owner, revision, data):
            raise ClientException("Settings changed", status_code=409)
        return Response({"revision": revision + 1}, headers=PRIVATE)
