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

from buildapp.webhook_fingerprint_key import KeyUnavailable
from buildapp.webhook_queue_provider import open_existing_key
from buildapp.webhook_queue_test_support import FINGERPRINT_KEY

from buildapp.db_test_support import create_skrift_tables, disposable_postgres_database, session_maker_for
from buildapp.test_webhook_key_migration import check_downgrade_refused, check_round_trip
from buildapp.webhook_key_test_support import (
    APP_SECRET,
    OTHER_APP_SECRET,
    THIRD_APP_SECRET,
    RECORDED,
    RivalCommitsAfterFirstRead,
    a_retained_receipt,
    app_on,
    differing_mount_refusal,
    gives_no_verdict,
    markers,
    replica,
    rotation_checks,
    rows,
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


ROLLOUTS = {
    "the new replica asks first": ((NEW, OLD), (OLD,)),
    "the old replica asks first": ((OLD,), (NEW, OLD)),
}
MOUNTS = {"a generated key": lambda: None, "a key adopted from the mounted file": lambda: FINGERPRINT_KEY}


@pytest.mark.parametrize("mounted", MOUNTS.values(), ids=MOUNTS)
@pytest.mark.parametrize("rollout", ROLLOUTS.values(), ids=ROLLOUTS)
async def test_a_key_first_made_during_a_rotation_opens_for_both_replicas_and_after_a_rollback_on_postgres(
    sessions, rollout, mounted,
):
    first, other = (replica(sessions, *secrets, mounted=mounted) for secrets in rollout)
    key = await first.key()
    assert await other.key() == key == await first.key()
    assert await versions(sessions) == [1, 2] and len(await markers(sessions)) == 1
    settled = await rows(sessions)
    for configured in ((NEW,), (NEW, OLD), (OLD, NEW), (OLD,)):  # finished either way round, and rolled back
        assert await replica(sessions, *configured).key() == key
    assert await rows(sessions) == settled


async def test_replicas_on_both_sides_of_a_rotation_making_the_key_together_end_with_one_on_postgres(sessions):
    racing = CommitTogether(sessions)
    stores = [replica(racing, *secrets) for secrets in ((NEW, OLD), (OLD,)) for _ in range(REPLICAS // 2)]
    [key] = set(await asyncio.gather(*(store.key() for store in stores)))
    assert {await store.key() for store in stores} == {key}  # the new replicas have their wrap by now
    assert await versions(sessions) == [1, 2] and len(await markers(sessions)) == 1
    assert await replica(sessions, OLD).key() == key == await replica(sessions, NEW).key()


async def test_a_key_an_old_replica_makes_after_a_rotating_replica_started_is_wrapped_with_no_call_on_postgres(
    sessions,
):
    rotating = app_on(sessions, replica(sessions, NEW, OLD))
    await open_existing_key(rotating)  # it starts before first use: nothing is stored
    key = await replica(sessions, OLD).key()  # a replica still on the old secret takes the first call
    await a_retained_receipt(sessions, key)
    assert await versions(sessions) == [1]
    await rotation_checks(rotating, 1)  # and no webhook call reaches the rotating replica
    assert await versions(sessions) == [1, 2] and len(await markers(sessions)) == 1
    assert await replica(sessions, NEW).key() == key  # the previous setting is removed


async def outcome(store) -> bytes | str:
    try:
        return await store.key()
    except KeyUnavailable as refusal:
        return str(refusal)


async def test_replicas_rotating_to_different_secrets_never_evict_each_other_on_postgres(sessions):
    key = await replica(sessions, OLD).key()
    assert await replica(sessions, NEW, OLD).key() == key
    settled = await rows(sessions)
    for _turn in range(4):
        assert "another app secret was rotated in" in await outcome(replica(sessions, NEXT, OLD))
        assert await rows(sessions) == settled
        assert await replica(sessions, NEW, OLD).key() == key
        assert await rows(sessions) == settled
    assert await replica(sessions, NEW).key() == key
    assert await replica(sessions, NEXT, NEW).key() == key  # the next orderly rotation
    assert await versions(sessions) == [2, 3]


async def test_replicas_racing_to_different_secrets_keep_one_rotation_on_postgres(sessions):
    key = await replica(sessions, OLD).key()
    racing = CommitTogether(sessions)
    stores = [replica(racing, secret, OLD) for secret in (NEW, NEXT) for _ in range(REPLICAS // 2)]
    outcomes = await asyncio.gather(*(outcome(store) for store in stores))
    won, lost = outcomes[: REPLICAS // 2], outcomes[REPLICAS // 2 :]
    if key not in won:
        won, lost = lost, won
    assert set(won) == {key} and all("another app secret was rotated in" in refusal for refusal in lost)
    assert await versions(sessions) == [1, 2] and len(await markers(sessions)) == 1
    settled = await rows(sessions)
    assert await replica(sessions, OLD).key() == key and await rows(sessions) == settled


async def test_the_fingerprint_key_migration_round_trips_on_postgres(engine):
    async with engine.begin() as connection:
        await connection.run_sync(check_round_trip)


async def test_a_downgrade_refuses_to_drop_the_key_of_a_used_queue_on_postgres(engine, sessions):
    key = await replica(sessions).key()
    await a_retained_receipt(sessions, key)
    before = await rows(sessions)
    async with engine.begin() as connection:
        await connection.run_sync(check_downgrade_refused)
    assert await rows(sessions) == before and await replica(sessions).key() == key


async def test_replicas_starting_together_over_a_used_queue_never_generate_on_postgres(sessions):
    # Half of them see #22's file. The others wait for an adoption; none makes a key.
    await a_retained_receipt(sessions)
    mounts = (lambda: FINGERPRINT_KEY, lambda: None)
    stores = [replica(sessions, mounted=mount) for mount in mounts for _ in range(REPLICAS // 2)]
    outcomes = await asyncio.gather(*(outcome(store) for store in stores))
    mounted, unmounted = outcomes[: REPLICAS // 2], outcomes[REPLICAS // 2 :]
    assert set(mounted) == {FINGERPRINT_KEY}
    assert all(result == FINGERPRINT_KEY or "already holds calls" in result for result in unmounted)
    [marker] = await markers(sessions)
    assert marker.source == "adopted" and await versions(sessions) == [1]
    assert {await store.key() for store in stores} == {FINGERPRINT_KEY}


@pytest.mark.parametrize(("made", "received", "recorded"), RECORDED.values(), ids=RECORDED)
async def test_a_differing_mount_is_told_what_the_rows_record_and_never_which_key_matches_on_postgres(
    sessions, made, received, recorded,
):
    # PostgreSQL keeps the marker's microseconds; a call's time is stored to the millisecond.
    said = await differing_mount_refusal(sessions, made, received)
    assert recorded in said and gives_no_verdict(said)
