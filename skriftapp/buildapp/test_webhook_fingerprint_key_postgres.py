"""Opt-in PostgreSQL witnesses for the fingerprint key the app makes and keeps.

The default gate settles each race on SQLite by ordering the commits by hand. Here
real connections race on PostgreSQL's own unique constraints.
WEBHOOK_QUEUE_TEST_POSTGRES_URL names the same loopback-only disposable server as
``test_webhook_queue_postgres``; each case creates and drops its own database. The
normal unit gate skips these cases when the URL is absent.
"""

import asyncio
import os

import pytest
import pytest_asyncio

from buildapp.db_test_support import create_skrift_tables, disposable_postgres_database, session_maker_for
from buildapp.test_webhook_key_migration import check_round_trip
from buildapp.webhook_key_test_support import (
    APP_SECRET,
    OTHER_APP_SECRET,
    THIRD_APP_SECRET,
    RivalCommitsAfterFirstRead,
    markers,
    replica,
    versions,
)

pytestmark = pytest.mark.asyncio

ROLE = "webhook_queue_test"
REPLICAS = 8
OLD, NEW, NEXT = APP_SECRET, OTHER_APP_SECRET, THIRD_APP_SECRET


@pytest_asyncio.fixture
async def engine():
    raw_url = os.environ.get("WEBHOOK_QUEUE_TEST_POSTGRES_URL")
    if not raw_url:
        pytest.skip("requires explicitly configured disposable local PostgreSQL")
    async with disposable_postgres_database(raw_url, role=ROLE) as engine:
        yield engine


@pytest_asyncio.fixture
async def sessions(engine):
    await create_skrift_tables(engine)
    return session_maker_for(engine)


class CommitTogether:
    """Sessions whose first commits wait for one another, so every replica has read
    the table before any replica's write lands."""

    def __init__(self, sessions, replicas: int = REPLICAS):
        self._sessions, self._all_ready = sessions, asyncio.Barrier(replicas)

    def __call__(self):
        session = self._sessions()
        commit = session.commit
        held = False

        async def commit_together() -> None:
            nonlocal held
            if not held:
                held = True
                await asyncio.wait_for(self._all_ready.wait(), 5)
            await commit()

        session.commit = commit_together
        return session


async def all_keys(sessions, *app_secrets: bytes) -> set[bytes]:
    """The keys ``REPLICAS`` processes end with when they all ask at once."""
    return set(await asyncio.gather(*(replica(sessions, *app_secrets).key() for _ in range(REPLICAS))))


async def test_replicas_starting_together_end_with_the_one_committed_key_on_postgres(sessions):
    [key] = await all_keys(CommitTogether(sessions))
    assert len(await markers(sessions)) == 1 and await versions(sessions) == [1]
    assert await replica(sessions).key() == key


async def test_a_rival_committing_between_a_replicas_reads_is_not_a_missing_marker_on_postgres(sessions):
    # READ COMMITTED gives each statement its own snapshot, so the store is read in one.
    winner = replica(sessions)
    loser = replica(RivalCommitsAfterFirstRead(sessions, winner.key))
    assert await loser.key() == await winner.key()
    assert len(await markers(sessions)) == 1 and await versions(sessions) == [1]


async def test_replicas_adding_the_second_wrap_together_end_with_one_on_postgres(sessions):
    key = await replica(sessions, OLD).key()
    assert await all_keys(CommitTogether(sessions), NEW, OLD) == {key}
    assert await versions(sessions) == [1, 2]
    assert await replica(sessions, NEW).key() == key == await replica(sessions, OLD).key()


async def test_replicas_rotating_past_two_wraps_together_keep_two_on_postgres(sessions):
    # No barrier: the first replica's delete holds the others' until it commits.
    key = await replica(sessions, OLD).key()
    assert await replica(sessions, NEW, OLD).key() == key
    assert await all_keys(sessions, NEXT, NEW) == {key}
    assert await versions(sessions) == [2, 3] and len(await markers(sessions)) == 1
    assert await replica(sessions, NEXT).key() == key == await replica(sessions, NEW).key()


async def test_the_fingerprint_key_migration_round_trips_on_postgres(engine):
    async with engine.begin() as connection:
        await connection.run_sync(check_round_trip)
