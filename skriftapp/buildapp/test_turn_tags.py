"""A TURN tag follows one account across refreshes, including competing mints."""

import asyncio
from time import monotonic

import pytest
from sqlalchemy import select

from buildapp import turn_tags
from buildapp.db_test_support import (
    add_account,
    create_skrift_tables,
    engine_for,
    file_session_maker,
)
from buildapp.turn_models import TurnTag


@pytest.mark.asyncio
async def test_turn_tags_are_random_and_scoped_to_account_and_environment(db, monkeypatch):
    one = await add_account(db, "one@example.com")
    two = await add_account(db, "two@example.com")
    tokens = iter(("ab" * 16, "cd" * 16, "ef" * 16))
    monkeypatch.setattr(turn_tags, "token_hex", lambda n: next(tokens))
    monkeypatch.setattr(turn_tags, "provide_build_channel", lambda: "dev")
    assert await turn_tags.for_mint(db, one) == "ab" * 16
    assert await turn_tags.for_mint(db, one) == "ab" * 16
    assert await turn_tags.for_mint(db, two) == "cd" * 16
    monkeypatch.setattr(turn_tags, "provide_build_channel", lambda: "prod")
    assert await turn_tags.for_mint(db, one) == "ef" * 16


@pytest.mark.asyncio
async def test_concurrent_first_mints_share_one_committed_tag(tmp_path):
    sessions = file_session_maker(tmp_path / "tags.sqlite")
    engine = engine_for(sessions)

    async def mint():
        async with sessions() as db:
            return await turn_tags.for_mint(db, user_id)

    try:
        await create_skrift_tables(engine)
        async with sessions() as db:
            user_id = await add_account(db, "member@example.com")
        tags = await asyncio.gather(mint(), mint(), mint())
        async with sessions() as db:
            tag = (await db.scalars(select(TurnTag.tag))).one()
        assert tags == [tag] * 3
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_failed_tag_write_never_exports_an_uncommitted_tag(db, monkeypatch):
    user_id = await add_account(db, "member@example.com")

    async def fail():
        raise RuntimeError("commit failed")

    monkeypatch.setattr(db, "commit", fail)
    assert await turn_tags.for_mint(db, user_id) is None
    assert await db.scalar(select(TurnTag.tag)) is None


@pytest.mark.asyncio
async def test_locked_tag_table_does_not_stall_a_mint_or_exhaust_the_pool(tmp_path, monkeypatch):
    monkeypatch.setattr(turn_tags, "provide_build_channel", lambda: "dev")
    sessions = file_session_maker(tmp_path / "busy.sqlite")
    engine = engine_for(sessions)
    try:
        await create_skrift_tables(engine)
        async with sessions() as owner, sessions() as other:
            user = await add_account(owner, "owner@example.com")
            owner.add(TurnTag(environment="dev", user_id=user, tag="00" * 16))
            await owner.flush()
            started = monotonic()
            assert await turn_tags.for_mint(other, user) is None
            assert monotonic() - started < 2
            assert not other.in_transaction()
            await owner.commit()
            assert await turn_tags.for_mint(other, user) == "00" * 16
            assert not other.in_transaction()
    finally:
        await engine.dispose()
