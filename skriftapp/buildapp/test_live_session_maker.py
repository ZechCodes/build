"""What tests that hang up on live sessions may rely on from their shared SQLite file."""

import sqlite3
from contextlib import closing

import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.exc import OperationalError

from buildapp.db_test_support import engine_for, live_session_maker

pytestmark = pytest.mark.asyncio


def impatient(database):
    """A direct connection that reports a lock at once instead of waiting for it."""
    return closing(sqlite3.connect(database, timeout=0, isolation_level=None))


@pytest.fixture
def database(tmp_path):
    return tmp_path / "shared.db"


@pytest_asyncio.fixture
async def sessions(database):
    maker = live_session_maker(database)
    async with maker.begin() as db:
        await db.execute(text("CREATE TABLE calls (id INTEGER)"))
        await db.execute(text("INSERT INTO calls VALUES (1), (2)"))
    yield maker
    await engine_for(maker).dispose()


async def test_an_unfinished_read_does_not_block_a_commit(database, sessions):
    with impatient(database) as reader:
        unfinished = reader.execute("SELECT id FROM calls")
        assert unfinished.fetchone() == (1,)
        async with sessions.begin() as db:
            await db.execute(text("PRAGMA busy_timeout=0"))
            await db.execute(text("UPDATE calls SET id = id + 10"))
        assert unfinished.fetchone() == (2,)


async def test_a_competing_write_still_reports_the_lock(database, sessions):
    with impatient(database) as writer:
        writer.execute("BEGIN IMMEDIATE")
        with pytest.raises(OperationalError, match="database is locked"):
            async with sessions.begin() as db:
                await db.execute(text("PRAGMA busy_timeout=0"))
                await db.execute(text("UPDATE calls SET id = id + 10"))
