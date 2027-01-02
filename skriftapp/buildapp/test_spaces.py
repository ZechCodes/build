"""Account scope, atomic creation, contention and the additive migration."""
from base64 import b64encode
from uuid import uuid4

import pytest
import sqlalchemy as sa
from advanced_alchemy.types import GUID
from alembic.migration import MigrationContext
from alembic.operations import Operations
from litestar.testing import TestClient
from skrift.ratelimit import RateLimiter

from buildapp import desktop_auth, spaces
from buildapp.db_test_support import add_member, asgi_app, in_memory_session_maker
from buildapp.migration_test_support import load_migration, migration_path

URL = "/api/spaces"
BLOB = b64encode(bytes(range(64))).decode()


@pytest.fixture
def account(monkeypatch):
    owners = [uuid4(), uuid4()]
    limiter = RateLimiter(redis_client=None)
    monkeypatch.setattr(spaces, "get_limiter", lambda: limiter)
    current = [owners[0]]

    async def seed(session):
        for i, user in enumerate(owners):
            await add_member(session, user, f"member{i}@example.com")

    monkeypatch.setattr(desktop_auth, "session_user_id", lambda _: current[0])
    monkeypatch.setattr(spaces, "require_user", lambda _: current[0])
    app = asgi_app([spaces.SpaceController], session_maker=in_memory_session_maker(), seed=seed)
    with TestClient(app=app) as client:
        yield client, owners, current


def test_owner_and_stale_sessions_and_revisions(account):
    client, owners, current = account
    headers = {"X-Build-Account": str(current[0])}
    first = {"revision": 0, "ciphertext": BLOB}
    assert client.get(URL, headers=headers).json() == {"revision": 0, "ciphertext": None}
    assert client.put(URL, headers=headers, json=first).json() == {"revision": 1}
    assert client.put(URL, headers=headers, json=first).status_code == 409
    second = dict(first, revision=1)
    assert client.put(URL, headers=headers, json=second).json() == {"revision": 2}
    assert client.put(URL, headers=headers, json=second).status_code == 409
    read = client.get(URL, headers=headers)
    assert read.json() == dict(first, revision=2)
    assert "no-store" in read.headers["cache-control"]
    current[0] = owners[1]
    assert client.get(URL, headers=headers).status_code == 403
    assert client.put(URL, headers=headers, json=first).status_code == 403
    headers["X-Build-Account"] = str(current[0])
    assert client.get(URL, headers=headers).json()["revision"] == 0
    assert client.put(URL, headers=headers, json=second).status_code == 409
    current[0] = None
    assert client.get(URL, headers=headers).status_code in (401, 403)


def test_invalid_and_ratelimited_writes(account, caplog):
    client, _, current = account
    headers = {"X-Build-Account": str(current[0])}
    for revision, data in [(-1, BLOB), (True, BLOB), (0, "name"), (0, "!" * 80),
                           (0, "A" * (spaces.MAX_ENCODED + 4))]:
        result = client.put(URL, headers=headers, json={"revision": revision, "ciphertext": data})
        assert result.status_code in (400, 413)
    for _ in range(spaces.WRITES_PER_MINUTE):
        result = client.put(URL, headers=headers, json={"revision": 0, "ciphertext": BLOB})
    assert result.status_code == 429
    assert BLOB not in caplog.text


def test_additive_migration():
    migration = load_migration(migration_path("20270102_060000_492ab576ea01_spaces.py"))
    assert migration.down_revision == "ce359d17a944"
    with sa.create_engine("sqlite://").begin() as db:
        db.exec_driver_sql("PRAGMA foreign_keys=ON")
        users = sa.Table("users", sa.MetaData(), sa.Column("id", GUID(length=16), primary_key=True))
        users.create(db)
        user = uuid4()
        db.execute(users.insert().values(id=user))
        with Operations.context(MigrationContext.configure(db)):
            migration.upgrade()
        db.execute(spaces.settings.insert().values(owner_id=user, ciphertext=BLOB, revision=1))
        db.execute(users.insert().values(id=uuid4()))
        db.execute(users.delete().where(users.c.id == user))
        assert db.execute(sa.select(spaces.settings)).all() == []


@pytest.mark.asyncio
async def test_postgres_concurrent_creators_and_edits():
    import asyncio
    import os

    from buildapp.db_test_support import disposable_postgres_database, session_maker_for

    url = os.getenv("TEST_SPACES_POSTGRES_URL")
    if not url:
        pytest.skip("requires disposable loopback PostgreSQL")
    async with disposable_postgres_database(url, role="spaces") as engine:
        sessions = session_maker_for(engine)
        migration = load_migration(migration_path("20270102_060000_492ab576ea01_spaces.py"))
        user = uuid4()

        def upgrade(db):
            users = sa.Table("users", sa.MetaData(), sa.Column("id", GUID(length=16), primary_key=True))
            users.create(db)
            db.execute(users.insert().values(id=user))
            with Operations.context(MigrationContext.configure(db)):
                migration.upgrade()
            # A rollback to the old user writer still works with the extra table.
            db.execute(users.insert().values(id=uuid4()))

        async with engine.begin() as db:
            await db.run_sync(upgrade)

        async def attempt(revision):
            async with sessions() as session:
                return await spaces.compare_and_swap(session, user, revision, BLOB)

        for revision in range(2):
            assert sorted(await asyncio.gather(attempt(revision), attempt(revision))) == [False, True]
        async with engine.begin() as db:
            assert await db.scalar(sa.select(spaces.settings.c.revision)) == 2
            await db.execute(sa.text("DELETE FROM users"))
            assert not await db.scalar(sa.select(spaces.settings.c.revision))


def test_revision_probe_omits_unchanged_ciphertext(account):
    client, _, current = account
    headers = {"X-Build-Account": str(current[0])}
    assert client.put(URL, headers=headers, json={"revision": 0, "ciphertext": BLOB}).status_code == 200
    probe = {**headers, "X-Build-Spaces-Revision": "1"}
    assert client.get(URL, headers=probe).json() == {"revision": 1, "unchanged": True}
    for value in ("0", "2", "bad"):
        probe["X-Build-Spaces-Revision"] = value
        assert client.get(URL, headers=probe).json() == {"revision": 1, "ciphertext": BLOB}
