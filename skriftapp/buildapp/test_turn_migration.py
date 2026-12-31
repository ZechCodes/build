"""Build's TURN tables follow the plan revision, with no change to existing users."""

from uuid import uuid4

import pytest
import sqlalchemy as sa
from advanced_alchemy.types import GUID
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.operations import Operations
from skrift.db.base import Base

from buildapp.migration_test_support import load_migration, migration_path


@pytest.mark.parametrize("target", [None, Base.metadata])
def test_turn_round_trip(target):
    migration = load_migration(migration_path("20261231_170000_f30a5e8d29cd_turn.py"))
    assert migration.down_revision == "94d88ea37c12"
    metadata = sa.MetaData(naming_convention=Base.metadata.naming_convention)
    users = sa.Table("users", metadata, sa.Column("id", GUID(length=16), primary_key=True))
    with sa.create_engine("sqlite://").begin() as db:
        db.exec_driver_sql("PRAGMA foreign_keys=ON")
        users.create(db)
        user = uuid4()
        db.execute(users.insert().values(id=user))
        with Operations.context(MigrationContext.configure(db, opts={"target_metadata": target})):
            migration.upgrade()
            for name in ("turn_tags", "turn_buckets"):
                Base.metadata.tables[name].to_metadata(metadata)
            context = MigrationContext.configure(db, opts={"compare_type": False})
            assert compare_metadata(context, metadata) == []
            tags = metadata.tables["turn_tags"]
            db.execute(tags.insert().values(environment="dev", user_id=user, tag="a"*32))
            with pytest.raises(sa.exc.IntegrityError):
                db.execute(tags.insert().values(environment="dev", user_id=user, tag="b"*32))
            db.execute(tags.insert().values(environment="prod", user_id=user, tag="b"*32))
            db.execute(users.delete())
            assert not db.execute(tags.select()).all()
            migration.downgrade()
            assert sa.inspect(db).get_table_names() == ["users"]


@pytest.mark.parametrize("target", [None, Base.metadata])
def test_turn_login_round_trip(target):
    migration = load_migration(migration_path("20261231_174500_5bcafd8173eb_turn_logins.py"))
    assert migration.down_revision == "f30a5e8d29cd"
    metadata = sa.MetaData(naming_convention=Base.metadata.naming_convention)
    with sa.create_engine("sqlite://").begin() as db:
        with Operations.context(MigrationContext.configure(db, opts={"target_metadata": target})):
            migration.upgrade()
            for name in ("turn_logins", "turn_desktop_sessions"):
                Base.metadata.tables[name].to_metadata(metadata)
            assert compare_metadata(MigrationContext.configure(db, opts={"compare_type": False}), metadata) == []
            migration.downgrade()
            assert not sa.inspect(db).get_table_names()


@pytest.mark.parametrize("target", [None, Base.metadata])
def test_rtc_sessions_round_trip(target):
    migration = load_migration(migration_path("20261231_183000_73de819a9c24_rtc_sessions.py"))
    assert migration.down_revision == "5bcafd8173eb"
    metadata = sa.MetaData(naming_convention=Base.metadata.naming_convention)
    with sa.create_engine("sqlite://").begin() as db:
        with Operations.context(MigrationContext.configure(db, opts={"target_metadata": target})):
            migration.upgrade()
            Base.metadata.tables["rtc_sessions"].to_metadata(metadata)
            assert compare_metadata(MigrationContext.configure(db, opts={"compare_type": False}), metadata) == []
            migration.downgrade()
            assert not sa.inspect(db).get_table_names()
