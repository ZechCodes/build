"""The fingerprint-key revision builds exactly the tables the models describe."""

from datetime import datetime, timezone
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.operations import Operations
from skrift.db.base import Base

from buildapp import webhook_key_models  # noqa: F401  (registers the tables)
from buildapp.db_test_support import engine_for, in_memory_session_maker
from buildapp.migration_test_support import load_migration, migration_path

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


def check_round_trip(db):
    migration = load_migration(migration_path(MIGRATION))
    assert migration.down_revision == "7d41c0e9a2b3"
    with Operations.context(MigrationContext.configure(db)):
        migration.upgrade()
    assert schema_drift(db) == []
    check_constraints_hold(db)
    with Operations.context(MigrationContext.configure(db)):
        migration.downgrade()
    assert set(TABLES).isdisjoint(sa.inspect(db).get_table_names())


@pytest.mark.asyncio
async def test_fingerprint_key_upgrade_matches_the_models_and_downgrades():
    engine = engine_for(in_memory_session_maker())
    try:
        async with engine.begin() as connection:
            await connection.run_sync(check_round_trip)
    finally:
        await engine.dispose()
