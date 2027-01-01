"""Execute the authority migration over a legacy schema, then reverse it."""

import sqlalchemy as sa
from advanced_alchemy.types import GUID
from alembic.migration import MigrationContext
from alembic.operations import Operations

from buildapp.migration_test_support import load_migration, migration_path
from buildapp import bridge_http_models as models

PATH = migration_path("20261029_220000_a910b2c3d4e5_bridge_http_authority.py")


def test_migration_adds_constraints_indexes_and_preserves_legacy_approval():
    migration = load_migration(PATH)
    assert migration.revision == "a910b2c3d4e5"
    assert migration.down_revision == "e2a4b6c8d0f1"
    assert "buildapp" not in PATH.read_text()
    engine = sa.create_engine("sqlite://")
    with engine.begin() as connection:
        connection.exec_driver_sql("PRAGMA foreign_keys=ON")
        metadata = sa.MetaData()
        sa.Table("users", metadata, sa.Column("id", GUID(length=16), primary_key=True))
        sa.Table(
            "devices",
            metadata,
            sa.Column("id", GUID(length=16), primary_key=True),
            sa.Column("approved", sa.Boolean, nullable=False),
        )
        metadata.create_all(connection)
        connection.exec_driver_sql("INSERT INTO devices VALUES (randomblob(16), 1)")
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
        assert connection.exec_driver_sql(
            "SELECT approved,authorization_epoch FROM devices"
        ).one() == (1, 0)
        inspector = sa.inspect(connection)
        device_id_type = next(
            column["type"]
            for column in inspector.get_columns("devices")
            if column["name"] == "id"
        )
        for model in (
            models.BridgeHttpEndpoint,
            models.BridgeHttpChallenge,
            models.BridgeHttpFamily,
            models.BridgeHttpToken,
            models.BridgeHttpReplay,
            models.BridgeHttpClient,
        ):
            table = model.__table__
            expected_columns = set(table.columns.keys())
            if model is models.BridgeHttpEndpoint:
                expected_columns -= {"assignment_generation", "direct_binding"}
            if model is models.BridgeHttpChallenge:
                expected_columns -= {"option_id", "endpoint_epoch", "pairing_generation"}
            if model is models.BridgeHttpFamily:
                expected_columns.remove("option_id")
            assert {c["name"] for c in inspector.get_columns(table.name)} == expected_columns
            expected = {tuple(c.name for c in index.columns) for index in table.indexes}
            assert {
                tuple(i["column_names"]) for i in inspector.get_indexes(table.name)
            } == expected
            assert all(
                fk["options"]["ondelete"] == "CASCADE"
                for fk in inspector.get_foreign_keys(table.name)
            )
        for table_name in (
            "bridge_http_endpoints",
            "bridge_http_challenges",
            "bridge_http_families",
            "bridge_http_replays",
        ):
            migrated_type = next(
                column["type"]
                for column in inspector.get_columns(table_name)
                if column["name"] == "device_id"
            )
            assert migrated_type._type_affinity is device_id_type._type_affinity
        with Operations.context(MigrationContext.configure(connection)):
            migration.downgrade()
        assert set(sa.inspect(connection).get_table_names()) == {"users", "devices"}
        assert (
            connection.exec_driver_sql("SELECT approved FROM devices").scalar_one() == 1
        )


def test_option_upgrade_keeps_the_old_slot_readable_and_rollback_never_relabels_named_grants():
    from uuid import uuid4

    from buildapp.test_hosted_tunnel_migration import insert_registration

    old = load_migration(PATH)
    hosted = load_migration(migration_path("20261124_203000_4ac3e7d238b1_hosted_mode_report.py"))
    migration = load_migration(migration_path("20270101_002500_b14ffd35377c_http_options.py"))
    assert migration.down_revision == "73de819a9c24"
    engine = sa.create_engine("sqlite://")
    user, device, option = uuid4().bytes, uuid4().bytes, str(uuid4())
    original = "https://existing.example"
    with engine.begin() as db, Operations.context(MigrationContext.configure(db)):
        db.exec_driver_sql("PRAGMA foreign_keys=ON")
        metadata = sa.MetaData()
        sa.Table("users", metadata, sa.Column("id", GUID(length=16), primary_key=True))
        sa.Table("devices", metadata, sa.Column("id", GUID(length=16), primary_key=True),
                 sa.Column("approved", sa.Boolean, nullable=False))
        metadata.create_all(db)
        db.exec_driver_sql("INSERT INTO users VALUES (?)", (user,))
        old.upgrade()
        hosted.upgrade()
        insert_registration(db, user, device, original)
        migration.upgrade()
        assert {col["name"] for col in sa.inspect(db).get_columns("bridge_http_options")} == set(
            models.BridgeHttpOption.__table__.columns.keys()
        )
        db.exec_driver_sql(
            "INSERT INTO bridge_http_options (id, device_id, user_id, origin, identity_fingerprint, "
            "endpoint_epoch, authorization_epoch, enabled, created_at, updated_at, option_id) "
            "VALUES (?, ?, ?, 'https://home.example', 'fingerprint', 'epoch', 0, 1, "
            "CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)", (uuid4().bytes, device, user, option),
        )
        db.exec_driver_sql(
            "INSERT INTO bridge_http_families (id, user_id, device_id, issuer, client_binding, "
            "origin, endpoint_epoch, authorization_epoch, scope, created_at, updated_at, option_id) "
            "VALUES (?, ?, ?, 'https://issuer.example', 'browser:test', 'https://home.example', "
            "'epoch', 0, 'bridge:read', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)",
            (uuid4().bytes, user, device, option),
        )
        # A rolling old worker still sees just one address and can write its slot.
        old_query = "SELECT origin FROM bridge_http_endpoints WHERE device_id = ?"
        assert db.exec_driver_sql(old_query, (device,)).scalar_one() == original
        db.exec_driver_sql("UPDATE bridge_http_endpoints SET origin = 'https://replacement.example'")
        insert_registration(db, user, uuid4().bytes, original)
        migration.downgrade()
        assert "bridge_http_options" not in sa.inspect(db).get_table_names()
        assert db.exec_driver_sql(old_query, (device,)).scalar_one() == "https://replacement.example"
        assert db.exec_driver_sql(
            "SELECT origin FROM bridge_http_families WHERE device_id = ?", (device,)
        ).scalar_one() == original
