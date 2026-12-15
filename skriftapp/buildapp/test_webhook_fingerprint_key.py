"""The hosted app owns its fingerprint key: made once on first use and kept wrapped
in the database, so every replica and every restart reads the same one."""

from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy import delete, update

from buildapp.db_test_support import create_skrift_tables, engine_for, file_session_maker, session_maker_for
from buildapp.webhook_fingerprint_key import KEY_FILE_ENV, KeyUnavailable
from buildapp.webhook_key_models import HostedWebhookKeyMarker as Marker
from buildapp.webhook_key_models import HostedWebhookKeyWrap as Wrap
from buildapp.webhook_key_test_support import CommitsAfterRival, markers, quotes, replica, rows, wraps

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
    expiring = session_maker_for(engine_for(sessions))
    expiring.configure(expire_on_commit=True)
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


# Never a second key


DAMAGE = {
    "the wrapped key is gone": (delete(Wrap), "initialised, but its wrapped key is missing"),
    "the marker is gone": (delete(Marker), "without its initialised marker"),
    "the ciphertext is altered": (update(Wrap).values(ciphertext=b"\0" * 48), "failed authentication"),
    "the ciphertext is cut short": (update(Wrap).values(ciphertext=b"\0"), "failed authentication"),
    "the nonce is altered": (update(Wrap).values(nonce=b"\0" * 12), "failed authentication"),
    "the nonce is empty": (update(Wrap).values(nonce=b""), "cannot be read"),
    "the marker names another key": (update(Marker).values(key_id=uuid4()), "failed authentication"),
}


@pytest.mark.parametrize(("damage", "reason"), DAMAGE.values(), ids=DAMAGE)
async def test_a_damaged_store_closes_and_never_makes_a_second_key(sessions, damage, reason):
    key = await replica(sessions).key()
    async with sessions.begin() as db:
        await db.execute(damage)
    damaged = await rows(sessions)
    for _attempt in range(2):
        with pytest.raises(KeyUnavailable, match=reason) as refusal:
            await replica(sessions).key()
        assert await rows(sessions) == damaged
    assert not quotes(str(refusal.value), key)


async def test_a_key_wrapped_for_another_environment_does_not_open(sessions):
    await replica(sessions, environment="prod").key()
    with pytest.raises(KeyUnavailable, match="failed authentication"):
        await replica(sessions, environment="dev").key()
