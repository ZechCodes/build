"""The hosted-webhooks revision builds exactly the tables the models describe."""

from datetime import datetime, timezone
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.operations import Operations
from skrift.db.base import Base

from buildapp import webhook_models
from buildapp.db_test_support import engine_for, in_memory_session_maker
from buildapp.migration_test_support import load_migration, migration_path

MIGRATION = "20261212_120000_2fbaeac10b0e_hosted_webhooks.py"
TABLES = ("hosted_webhook_hooks", "hosted_webhook_credentials", "hosted_webhook_deliveries")
NOW = datetime(2026, 12, 12, tzinfo=timezone.utc)


def model_metadata() -> sa.MetaData:
    only_webhooks = sa.MetaData(naming_convention=Base.metadata.naming_convention)
    for name in TABLES:
        Base.metadata.tables[name].to_metadata(only_webhooks)
    return only_webhooks


def upgraded(db, migration):
    context = MigrationContext.configure(db, opts={"target_metadata": model_metadata()})
    with Operations.context(context):
        migration.upgrade()
    return context


def schema_drift(db) -> list:
    context = MigrationContext.configure(db, opts={"compare_type": False})
    return [diff for diff in compare_metadata(context, model_metadata()) if _is_webhook_diff(diff)]


def _is_webhook_diff(diff) -> bool:
    return any(name in repr(diff) for name in TABLES)


def check_round_trip(db):
    migration = load_migration(migration_path(MIGRATION))
    assert migration.down_revision == "4ac3e7d238b1"
    upgraded(db, migration)
    assert schema_drift(db) == []
    check_constraints_hold(db)
    with Operations.context(MigrationContext.configure(db)):
        migration.downgrade()
    assert set(TABLES).isdisjoint(sa.inspect(db).get_table_names())


def check_constraints_hold(db):
    hook_id = uuid4()
    hooks = Base.metadata.tables["hosted_webhook_hooks"]
    deliveries = Base.metadata.tables["hosted_webhook_deliveries"]
    db.execute(hooks.insert().values(
        id=hook_id, owner_user_id=uuid4(), device_id=uuid4(), device_epoch=0, pairing_created_at=NOW, registration_key="k",
        label="l", project_id="p", target_agent_id="a", handler_revision="r", created_at=NOW,
    ))
    row = dict(
        hook_id=hook_id, device_id=uuid4(), device_epoch=0, pairing_created_at=NOW, handler_revision="r", content_mac=b"m" * 32,
        key_version=1, body_bytes=1, received_at=NOW, expires_at=NOW,
    )
    db.execute(deliveries.insert().values(id=uuid4(), status="pending", envelope=b"x", **row))
    for broken in ({"status": "stored", "envelope": b"x"}, {"status": "delivered"}, {"status": "lost"}):
        with pytest.raises(sa.exc.IntegrityError), db.begin_nested():
            db.execute(deliveries.insert().values(id=uuid4(), **{**row, **broken}))


@pytest.mark.asyncio
async def test_hosted_webhooks_upgrade_matches_the_models_and_downgrades():
    engine = engine_for(in_memory_session_maker())
    try:
        async with engine.begin() as connection:
            await connection.run_sync(check_round_trip)
    finally:
        await engine.dispose()


def test_registration_keys_are_unique_only_among_live_hooks():
    index = next(
        index for index in webhook_models.HostedWebhookHook.__table__.indexes
        if index.name == "uq_hosted_webhook_hooks_registration"
    )
    assert index.unique
    assert str(index.dialect_options["postgresql"]["where"]) == "deleted_at IS NULL"
