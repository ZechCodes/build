"""A concurrent preview cutoff must win both sides of the provider request."""

import asyncio

import pytest
from skrift.db.models.user import User
from sqlalchemy import select, text

from buildapp import turn_logins, turn_tags
from buildapp.models import AccountPolicy
from buildapp.test_bridge_http_postgres import assert_blocked, postgres_sessions as postgres_sessions
from buildapp.test_turn_worker import setup
from buildapp.turn_models import TurnLogin


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["reserve", "record"])
async def test_cutoff_serializes_on_the_account(postgres_sessions, monkeypatch, phase):
    sessions = postgres_sessions
    monkeypatch.delenv("TURN_PREVIEW_LIMITS", raising=False)
    user, device, login = await setup(sessions)
    servers = [{"username": "opaque"}]
    # Race either a second mint with an existing login or the first mint's
    # in-flight provider response. Either way the original login must be queued.
    if phase == "reserve":
        async with sessions() as db:
            assert await turn_logins.record(db, login, servers)
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")

    async with sessions() as operator, sessions() as issuer:
        holder = await operator.scalar(text("SELECT pg_backend_pid()"))
        contender = await issuer.scalar(text("SELECT pg_backend_pid()"))
        await operator.scalar(select(User.id).where(User.id == user).with_for_update())
        operator.add(AccountPolicy(id=user, turn_limit_bytes=0))
        await operator.flush()

        mint = turn_tags.Mint()
        if phase == "reserve":
            request = turn_logins.reserve(issuer, user, "turn:legacy", str(device), "key", mint=mint)
        else:
            request = turn_logins.record(issuer, login, servers, mint=mint)
        async with asyncio.TaskGroup() as group:
            result = group.create_task(request)
            await assert_blocked(sessions, contender, holder)
            await operator.commit()
        assert not result.result()

    async with sessions() as db:
        queued = (await db.scalars(select(TurnLogin))).one()
        assert queued.id == login and queued.username == "opaque"
        assert queued.retry_at is not None
