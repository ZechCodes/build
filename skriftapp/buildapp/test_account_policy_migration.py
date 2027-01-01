"""Exercise the migration over pre-existing users and devices."""

from uuid import uuid4

import pytest
import sqlalchemy as sa
from advanced_alchemy.types import GUID
from alembic.migration import MigrationContext
from alembic.operations import Operations
from skrift.db.base import Base

from buildapp.migration_test_support import load_migration, migration_path


PATH = migration_path("20261124_190000_b2c3d4e5f6a7_account_policy.py")


@pytest.mark.parametrize("target_metadata", [None, Base.metadata], ids=["standalone", "skrift"])
def test_account_policy_migration_upgrade_constraints_and_downgrade(target_metadata):
    migration = load_migration(PATH)
    assert migration.down_revision == "a910b2c3d4e5"
    engine = sa.create_engine("sqlite://")
    old_user = uuid4()
    new_user = uuid4()
    with engine.begin() as db:
        db.exec_driver_sql("PRAGMA foreign_keys=ON")
        metadata = sa.MetaData()
        users = sa.Table("users", metadata, sa.Column("id", GUID(length=16), primary_key=True))
        devices = sa.Table(
            "devices", metadata,
            sa.Column("id", GUID(length=16), primary_key=True),
            sa.Column("approved", sa.Boolean, nullable=False),
        )
        metadata.create_all(db)
        db.execute(users.insert().values(id=old_user))
        db.execute(devices.insert().values(id=uuid4(), approved=True))
        context = MigrationContext.configure(db, opts={"target_metadata": target_metadata})
        with Operations.context(context):
            migration.upgrade()
        assert {
            constraint["name"]
            for constraint in sa.inspect(db).get_check_constraints("account_policies")
        } == {
            "ck_account_policies_account_policy_type",
            "ck_account_policies_account_policy_revision",
            "ck_account_policies_account_policy_tunnel_access",
        }
        db.execute(users.insert().values(id=new_user))
        assert db.exec_driver_sql("SELECT approved, hosted_ready_once FROM devices").one() == (1, 0)
        assert db.exec_driver_sql("SELECT count(*) FROM account_policies").scalar_one() == 0

        for user in (old_user, new_user):
            db.exec_driver_sql(
                "INSERT INTO account_policies (id, created_at, updated_at) "
                "VALUES (?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)", (user.bytes,),
            )
        assert db.exec_driver_sql(
            "SELECT account_type, tunnel_access, promotion_revision FROM account_policies"
        ).all() == [("free", 0, 0)] * 2

        with pytest.raises(sa.exc.IntegrityError):
            db.exec_driver_sql("UPDATE account_policies SET account_type = 'enterprise'")
        with pytest.raises(sa.exc.IntegrityError):
            db.exec_driver_sql(
                "INSERT INTO account_policies (id, created_at, updated_at) "
                "VALUES (randomblob(16), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
            )

        db.execute(users.delete().where(users.c.id == new_user))
        assert db.exec_driver_sql("SELECT count(*) FROM account_policies").scalar_one() == 1
        with Operations.context(context):
            migration.downgrade()
        assert set(sa.inspect(db).get_table_names()) == {"users", "devices"}
        assert db.exec_driver_sql("SELECT approved FROM devices").scalar_one() == 1
        assert db.execute(sa.select(users.c.id)).scalar_one() == old_user
    engine.dispose()


@pytest.mark.parametrize("target_metadata", [None, Base.metadata], ids=["standalone", "skrift"])
def test_role_and_plan_upgrade_and_downgrade_preserve_access_and_history(target_metadata):
    migration = load_migration(migration_path("20261231_150000_94d88ea37c12_account_plans.py"))
    assert migration.down_revision == "c3a9f1e47b62"
    engine = sa.create_engine("sqlite://")
    with engine.begin() as db:
        db.exec_driver_sql("PRAGMA foreign_keys=ON")
        db.exec_driver_sql("CREATE TABLE users(id BLOB PRIMARY KEY)")
        db.exec_driver_sql("CREATE TABLE devices(id BLOB PRIMARY KEY)")
        context = MigrationContext.configure(db, opts={"target_metadata": target_metadata})
        with Operations.context(context):
            load_migration(PATH).upgrade()
            member, admin = uuid4().bytes, uuid4().bytes
            for user, role, granted in [(member, "free", 1), (admin, "admin", 0)]:
                db.exec_driver_sql("INSERT INTO users VALUES (?)", (user,))
                db.exec_driver_sql(
                    "INSERT INTO account_policies (id, account_type, tunnel_access, promotion_revision, "
                    "created_at, updated_at) VALUES (?, ?, ?, 42, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
                    (user, role, granted),
                )
            db.exec_driver_sql(
                "INSERT INTO account_policy_audit (id, target_user_id, actor, old_policy, new_policy, "
                "created_at, updated_at) VALUES (randomblob(16), ?, 'operator', '{}', ?, "
                "CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)", (member, '{"account_type":"free"}'),
            )
            migration.upgrade()
            read = "SELECT account_type,tunnel_access,promotion_revision FROM account_policies WHERE id=?"
            assert db.exec_driver_sql(read, (member,)).one() == ("member", 1, 42)
            assert db.exec_driver_sql(read, (admin,)).one() == ("admin", 0, 42)
            assert db.exec_driver_sql(
                "SELECT plan_id,turn_limit_bytes,tunnel_limit FROM account_policies"
            ).all() == [(None, None, None)] * 2
            for change in ["turn_limit_bytes=-1", "tunnel_limit=-1", "account_type='free'",
                           "promotion_revision=-1", "tunnel_access=2"]:
                with pytest.raises(sa.exc.IntegrityError):
                    db.exec_driver_sql("UPDATE account_policies SET " + change)
            db.exec_driver_sql("UPDATE account_policies SET turn_limit_bytes=10000000000")
            migration.downgrade()
            assert db.exec_driver_sql(read, (member,)).one() == ("free", 1, 42)
            assert db.exec_driver_sql(read, (admin,)).one() == ("admin", 0, 42)
            assert db.exec_driver_sql("SELECT new_policy FROM account_policy_audit").scalar_one() == (
                '{"account_type":"free"}'
            )
            db.exec_driver_sql("DELETE FROM users WHERE id=?", (member,))
            assert db.exec_driver_sql("SELECT count(*) FROM account_policies").scalar_one() == 1
    engine.dispose()


@pytest.mark.parametrize("target_metadata", [None, Base.metadata], ids=["standalone", "skrift"])
def test_independent_grants_migration_and_safe_rollback(target_metadata):
    migration = load_migration(migration_path("20270101_100000_ce359d17a944_connection_grants.py"))
    assert migration.down_revision == "b14ffd35377c"
    engine = sa.create_engine("sqlite://")
    with engine.begin() as db, Operations.context(MigrationContext.configure(
        db, opts={"target_metadata": target_metadata},
    )):
        sql = db.exec_driver_sql
        sql("PRAGMA foreign_keys=ON")
        sql("CREATE TABLE users(id BLOB PRIMARY KEY)")
        sql("CREATE TABLE devices(id BLOB PRIMARY KEY)")
        sql("CREATE TABLE bridge_http_endpoints(origin TEXT)")
        load_migration(PATH).upgrade()
        load_migration(migration_path("20261124_200000_c3d4e5f6a7b8_hosted_tunnels.py")).upgrade()
        load_migration(migration_path("20261124_203000_4ac3e7d238b1_hosted_mode_report.py")).upgrade()
        load_migration(migration_path("20261231_150000_94d88ea37c12_account_plans.py")).upgrade()
        member, denied, ambiguous, missing, device = (uuid4().bytes for _ in range(5))
        for user in (member, denied, ambiguous, missing):
            sql("INSERT INTO users VALUES (?)", (user,))
        for user, access, revision in [(member, 1, 5), (denied, 0, 1), (ambiguous, 0, 0)]:
            sql("INSERT INTO account_policies (id, tunnel_access, promotion_revision, created_at, updated_at) "
                "VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)", (user, access, revision))
        sql("INSERT INTO devices VALUES (?, 1)", (device,))
        sql("INSERT INTO bridge_http_endpoints VALUES ('https://personal.example', NULL)")
        sql("INSERT INTO hosted_mode_reports (id, device_id, owner_user_id, pairing_created_at, "
            "authorization_epoch, mode, hosted_capable, revision, created_at, updated_at) "
            "VALUES (randomblob(16), ?, ?, CURRENT_TIMESTAMP, 0, 'hosted', 1, randomblob(16), "
            "CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)", (device, member))
        sql("INSERT INTO hosted_tunnel_assignments (device_id, owner_user_id, pairing_created_at, "
            "authorization_epoch, generation, label, hostname, tunnel_id, dns_record_id, "
            "tunnel_create_started, state, encrypted_secret) VALUES (?, ?, CURRENT_TIMESTAMP, "
            "0, 42, 'x', 'x.example', randomblob(16), 'dns', 1, 'ready', randomblob(16))", (device, member))
        assignment = sql("SELECT * FROM hosted_tunnel_assignments").one()
        migration.upgrade()
        read = ("SELECT tunnel_access, promotion_revision, build_webrtc, build_tunnel, "
                "webrtc_revision, tunnel_revision FROM account_policies WHERE id=?")
        assert sql(read, (member,)).one() == (1, 5, 1, None, 0, 0)
        assert sql(read, (denied,)).one() == (0, 1, 1, 0, 0, 0)
        assert sql(read, (ambiguous,)).one() == (0, 0, 1, 0, 0, 0)
        assert sql(read, (missing,)).first() is None
        assert sql("SELECT independent_rtc, explicit_setup FROM hosted_mode_reports").one() == (0, 0)
        assert sql("SELECT * FROM hosted_tunnel_assignments").one() == assignment
        assert sql("SELECT origin FROM bridge_http_endpoints").scalar_one() == "https://personal.example"
        for change in [
            "UPDATE account_policies SET build_webrtc = 0",
            "UPDATE account_policies SET build_tunnel = 1",
            "UPDATE hosted_mode_reports SET independent_rtc = 1",
            "UPDATE hosted_mode_reports SET explicit_setup = 1",
            "UPDATE hosted_tunnel_assignments SET owner_user_id = randomblob(16)",
        ]:
            with db.begin_nested() as trial:
                sql(change)
                with pytest.raises(RuntimeError, match="downgrade"):
                    migration.downgrade()
                trial.rollback()
        migration.downgrade()
        assert sql("SELECT * FROM hosted_tunnel_assignments").one() == assignment
        assert sql("SELECT tunnel_access,promotion_revision FROM account_policies WHERE id=?",
                   (member,)).one() == (1, 5)
        assert sql("SELECT origin FROM bridge_http_endpoints").scalar_one() == "https://personal.example"
    engine.dispose()
