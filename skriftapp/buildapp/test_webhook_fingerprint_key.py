"""The hosted app owns its fingerprint key: made once on first use and kept wrapped
in the database, so every replica and every restart reads the same one."""

import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import async_sessionmaker

from buildapp.db_test_support import create_skrift_tables, engine_for, file_session_maker
from buildapp.webhook_fingerprint_key import KEY_FILE_ENV
from buildapp.webhook_key_test_support import CommitsAfterRival, markers, replica, wraps

pytestmark = pytest.mark.asyncio

DATABASE = "queue.sqlite"


@pytest.fixture(autouse=True)
def no_mounted_key(monkeypatch):
    monkeypatch.delenv(KEY_FILE_ENV, raising=False)


async def database(path):
    sessions = file_session_maker(path)
    await create_skrift_tables(engine_for(sessions))
    return sessions


@pytest_asyncio.fixture
async def sessions(tmp_path):
    sessions = await database(tmp_path / DATABASE)
    yield sessions
    await engine_for(sessions).dispose()


# First use


async def test_first_use_makes_a_32_byte_key_that_every_later_start_reads_back(sessions):
    key = await replica(sessions).key()
    assert len(key) == 32
    assert await replica(sessions).key() == key
    assert len(await markers(sessions)) == 1 and len(await wraps(sessions)) == 1


async def test_each_new_queue_gets_its_own_random_key(sessions, tmp_path):
    elsewhere = await database(tmp_path / "elsewhere.sqlite")
    try:
        assert await replica(sessions).key() != await replica(elsewhere).key()
    finally:
        await engine_for(elsewhere).dispose()


async def test_two_replicas_starting_together_end_with_the_one_committed_key(sessions):
    winner = replica(sessions)
    loser = replica(CommitsAfterRival(sessions, winner.key))
    lost = await loser.key()
    assert lost == await winner.key() == await replica(sessions).key()
    assert len(await markers(sessions)) == 1 and len(await wraps(sessions)) == 1


async def test_first_use_holds_nothing_a_commit_expires(sessions):
    # advanced_alchemy's own maker expires every row a session holds when it commits.
    expiring = async_sessionmaker(engine_for(sessions))
    assert await replica(expiring).key() == await replica(sessions).key()


# Wrapping


async def test_the_database_holds_the_key_wrapped_never_the_key(sessions, tmp_path):
    key = await replica(sessions).key()
    [wrap] = await wraps(sessions)
    assert wrap.version == 1 and len(wrap.nonce) == 12
    assert len(wrap.ciphertext) == len(key) + 16
    await engine_for(sessions).dispose()
    assert key not in (tmp_path / DATABASE).read_bytes()


async def test_each_wrap_uses_its_own_nonce(sessions, tmp_path):
    elsewhere = await database(tmp_path / "elsewhere.sqlite")
    try:
        await replica(sessions).key(), await replica(elsewhere).key()
        [here], [there] = await wraps(sessions), await wraps(elsewhere)
        assert here.nonce != there.nonce
    finally:
        await engine_for(elsewhere).dispose()
