"""The webhook-ingress revision builds exactly the tables the models describe."""

from datetime import datetime, timezone
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.operations import Operations
from skrift.db.base import Base

from buildapp import webhook_ingress_models  # noqa: F401  (registers the tables)
from buildapp.db_test_support import engine_for, in_memory_session_maker
from buildapp.migration_test_support import load_migration, migration_path

MIGRATION = "20261213_120000_7d41c0e9a2b3_webhook_ingress.py"
TABLES = ("hosted_webhook_recipient_keys", "hosted_webhook_operations")
NOW = datetime(2026, 12, 13, tzinfo=timezone.utc)


def model_metadata() -> sa.MetaData:
    only_ingress = sa.MetaData(naming_convention=Base.metadata.naming_convention)
    for name in TABLES:
        Base.metadata.tables[name].to_metadata(only_ingress)
    return only_ingress


def schema_drift(db) -> list:
    context = MigrationContext.configure(db, opts={"compare_type": False})
    return [diff for diff in compare_metadata(context, model_metadata()) if any(t in repr(diff) for t in TABLES)]


def check_constraints_hold(db):
    keys = Base.metadata.tables["hosted_webhook_recipient_keys"]
    key = dict(
        device_id=uuid4(), device_epoch=0, pairing_created_at=NOW, key_version=1, public_key="k" * 43,
        created_at_ms=1, signature="s", registered_at=NOW,
    )
    db.execute(keys.insert().values(id=uuid4(), **key))
    for broken in ({}, {"key_version": 0}, {"key_version": 2, "retired_code": "lost", "retired_at": NOW},
                   {"key_version": 3, "retired_code": "withdrawn"}):
        with pytest.raises(sa.exc.IntegrityError), db.begin_nested():
            db.execute(keys.insert().values(id=uuid4(), **{**key, **broken}))
    operations = Base.metadata.tables["hosted_webhook_operations"]
    operation = dict(
        device_id=uuid4(), device_epoch=0, pairing_created_at=NOW, operation_id="op", kind="rotate",
        hook_id=uuid4(), request="immediate", result={}, created_at=NOW,
    )
    db.execute(operations.insert().values(id=uuid4(), **operation))
    for broken in ({}, {"operation_id": "op2", "kind": "register"}):
        with pytest.raises(sa.exc.IntegrityError), db.begin_nested():
            db.execute(operations.insert().values(id=uuid4(), **{**operation, **broken}))


def check_round_trip(db):
    migration = load_migration(migration_path(MIGRATION))
    assert migration.down_revision == "2fbaeac10b0e"
    with Operations.context(MigrationContext.configure(db)):
        migration.upgrade()
    assert schema_drift(db) == []
    check_constraints_hold(db)
    with Operations.context(MigrationContext.configure(db)):
        migration.downgrade()
    assert set(TABLES).isdisjoint(sa.inspect(db).get_table_names())


@pytest.mark.asyncio
async def test_webhook_ingress_upgrade_matches_the_models_and_downgrades():
    engine = engine_for(in_memory_session_maker())
    try:
        async with engine.begin() as connection:
            await connection.run_sync(check_round_trip)
    finally:
        await engine.dispose()
