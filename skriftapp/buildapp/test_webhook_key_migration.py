"""The fingerprint-key revision builds exactly the tables the models describe, and
its downgrade never drops the key of a queue that still holds calls."""

from datetime import datetime, timezone
from uuid import uuid4

import pytest
import pytest_asyncio
import sqlalchemy as sa
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.operations import Operations
from skrift.db.base import Base

from buildapp import webhook_key_models  # noqa: F401  (registers the tables)
from buildapp.db_test_support import create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.migration_test_support import load_migration, migration_path
from buildapp.webhook_fingerprint_key import KeyUnavailable
from buildapp.webhook_key_test_support import a_retained_receipt, replica, rows

MIGRATION = "20261215_120000_c3a9f1e47b62_webhook_fingerprint_key.py"
TABLES = ("hosted_webhook_key_marker", "hosted_webhook_key_wraps")
NOW = datetime(2026, 12, 15, tzinfo=timezone.utc)


def model_metadata() -> sa.MetaData:
    only_key = sa.MetaData(naming_convention=Base.metadata.naming_convention)
    for name in TABLES:
        Base.metadata.tables[name].to_metadata(only_key)
    return only_key


def schema_drift(db) -> list:
    context = MigrationContext.configure(db, opts={"compare_type": False})
    return [diff for diff in compare_metadata(context, model_metadata()) if any(t in repr(diff) for t in TABLES)]


def refused(db, table, **row):
    with pytest.raises(sa.exc.IntegrityError), db.begin_nested():
        db.execute(table.insert().values(**row))


def check_constraints_hold(db):
    marker = Base.metadata.tables["hosted_webhook_key_marker"]
    first = dict(key_id=uuid4(), source="generated", initialised_at=NOW)
    db.execute(marker.insert().values(id=1, **first))
    refused(db, marker, id=1, **first)  # one marker, ever
    refused(db, marker, id=2, **first)
    wraps = Base.metadata.tables["hosted_webhook_key_wraps"]
    wrap = dict(root_id=b"r" * 16, nonce=b"n" * 12, ciphertext=b"c" * 48, created_at=NOW)
    db.execute(wraps.insert().values(version=1, **wrap))
    refused(db, wraps, version=1, **{**wrap, "root_id": b"s" * 16, "nonce": b"m" * 12})
    refused(db, wraps, version=0, **{**wrap, "root_id": b"s" * 16, "nonce": b"m" * 12})
    refused(db, wraps, version=2, **{**wrap, "nonce": b"m" * 12})  # one wrap per app secret
    refused(db, wraps, version=2, **{**wrap, "root_id": b"s" * 16})  # a nonce is never reused


def upgrade(db):
    with Operations.context(MigrationContext.configure(db)):
        load_migration(migration_path(MIGRATION)).upgrade()


def downgrade(db):
    with Operations.context(MigrationContext.configure(db)):
        load_migration(migration_path(MIGRATION)).downgrade()


def check_round_trip(db):
    assert load_migration(migration_path(MIGRATION)).down_revision == "7d41c0e9a2b3"
    upgrade(db)
    assert schema_drift(db) == []
    check_constraints_hold(db)  # leaves a key's rows, but this database has no queue to hold calls
    downgrade(db)
    assert set(TABLES).isdisjoint(sa.inspect(db).get_table_names())


def check_downgrade_refused(db):
    with pytest.raises(RuntimeError, match="still holds calls"), db.begin_nested():
        downgrade(db)
    assert set(TABLES) <= set(sa.inspect(db).get_table_names())


def drop_the_key_tables_by_hand(db):
    for table in reversed(TABLES):
        db.execute(sa.text(f"DROP TABLE {table}"))


@pytest.mark.asyncio
async def test_fingerprint_key_upgrade_matches_the_models_and_downgrades():
    engine = engine_for(in_memory_session_maker())
    try:
        async with engine.begin() as connection:
            await connection.run_sync(check_round_trip)
    finally:
        await engine.dispose()


# Downgrading a queue that has a key


@pytest_asyncio.fixture
async def sessions():
    maker = in_memory_session_maker()
    await create_skrift_tables(engine_for(maker))
    yield maker
    await engine_for(maker).dispose()


async def migrate(sessions, *steps):
    async with engine_for(sessions).begin() as connection:
        for step in steps:
            await connection.run_sync(step)


@pytest.mark.asyncio
async def test_downgrade_refuses_to_drop_the_key_of_a_queue_that_still_holds_calls(sessions):
    key = await replica(sessions).key()
    await a_retained_receipt(sessions, key)
    before = await rows(sessions)
    await migrate(sessions, check_downgrade_refused)
    assert await rows(sessions) == before and await replica(sessions).key() == key


@pytest.mark.asyncio
async def test_downgrade_of_a_queue_that_holds_no_call_drops_its_key(sessions):
    # Permitted, and stated: with no call held there is no fingerprint left to match.
    key = await replica(sessions).key()
    await migrate(sessions, downgrade, upgrade)
    assert await rows(sessions) == ([], [])
    assert await replica(sessions).key() != key


@pytest.mark.asyncio
async def test_downgrade_of_a_used_queue_that_has_no_key_has_nothing_to_refuse(sessions):
    await a_retained_receipt(sessions)
    await migrate(sessions, downgrade)


@pytest.mark.asyncio
async def test_a_used_queue_whose_key_tables_were_dropped_and_rebuilt_gets_no_new_key(sessions):
    key = await replica(sessions).key()
    await a_retained_receipt(sessions, key)
    await migrate(sessions, drop_the_key_tables_by_hand, upgrade)  # around the guard, not through it
    for _attempt in range(2):
        with pytest.raises(KeyUnavailable, match="already holds calls"):
            await replica(sessions).key()
        assert await rows(sessions) == ([], [])
