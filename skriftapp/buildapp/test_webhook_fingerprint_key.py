"""The hosted app owns its fingerprint key: made once on first use and kept wrapped
in the database, so every replica and every restart reads the same one."""

import base64
import shutil
from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy import delete, update

from buildapp.db_test_support import create_skrift_tables, engine_for, file_session_maker, session_maker_for
from buildapp.webhook_fingerprint_key import KEY_FILE_ENV, KeyUnavailable
from buildapp.webhook_key_models import HostedWebhookKeyMarker as Marker
from buildapp.webhook_key_models import HostedWebhookKeyWrap as Wrap
from buildapp.webhook_key_test_support import (
    APP_SECRET,
    OTHER_APP_SECRET,
    CommitsAfterRival,
    as_deployed,
    markers,
    mount_key_file,
    quotes,
    replica,
    rows,
    wraps,
)
from buildapp.webhook_queue_test_support import FINGERPRINT_KEY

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


# The mounted file from #22


async def test_a_valid_mounted_key_is_adopted_unchanged_and_the_mount_becomes_optional(sessions, monkeypatch, tmp_path):
    mount_key_file(monkeypatch, tmp_path)
    assert await replica(sessions).key() == FINGERPRINT_KEY
    assert await replica(sessions).key() == FINGERPRINT_KEY  # the file still agrees with the row
    [marker] = await markers(sessions)
    assert marker.source == "adopted" and len(await wraps(sessions)) == 1
    monkeypatch.delenv(KEY_FILE_ENV)
    assert await replica(sessions).key() == FINGERPRINT_KEY


async def test_a_generated_key_is_marked_as_generated(sessions):
    await replica(sessions).key()
    [marker] = await markers(sessions)
    assert marker.source == "generated"


@pytest.mark.parametrize("dangling", [False, True], ids=["no file", "a link to nothing"])
async def test_a_setting_that_names_no_file_is_no_mount(sessions, monkeypatch, tmp_path, dangling):
    path = tmp_path / "fingerprint-key"
    if dangling:
        path.symlink_to("..data/fingerprint-key")
    monkeypatch.setenv(KEY_FILE_ENV, str(path))
    key = await replica(sessions).key()
    assert len(key) == 32 and await replica(sessions).key() == key
    [marker] = await markers(sessions)
    assert marker.source == "generated"


ENCODED = base64.b64encode(FINGERPRINT_KEY)
INVALID_FILES = {
    "empty": b"",
    "a truncated key": ENCODED[:-4],
    "a short key": base64.b64encode(FINGERPRINT_KEY[:16]),
    "a long key": base64.b64encode(FINGERPRINT_KEY + b"\0"),
    "not base64": b"!" * 44,
    "two keys": ENCODED + b"\n" + ENCODED,
}


@pytest.mark.parametrize("contents", INVALID_FILES.values(), ids=INVALID_FILES)
async def test_an_invalid_mounted_file_closes_and_makes_no_key(sessions, monkeypatch, tmp_path, contents):
    path = mount_key_file(monkeypatch, tmp_path, contents)
    for _attempt in range(2):
        with pytest.raises(KeyUnavailable, match=KEY_FILE_ENV) as refusal:
            await replica(sessions).key()
    assert await rows(sessions) == ([], [])
    assert str(path) not in str(refusal.value) and str(tmp_path) not in str(refusal.value)
    assert not contents or contents.decode() not in str(refusal.value)


async def test_a_mounted_directory_closes_and_makes_no_key(sessions, monkeypatch, tmp_path):
    monkeypatch.setenv(KEY_FILE_ENV, str(tmp_path))
    with pytest.raises(KeyUnavailable, match=KEY_FILE_ENV):
        await replica(sessions).key()
    assert await rows(sessions) == ([], [])


async def test_an_invalid_mounted_file_closes_a_store_that_already_has_its_key(sessions, monkeypatch, tmp_path):
    key = await replica(sessions).key()
    before = await rows(sessions)
    path = mount_key_file(monkeypatch, tmp_path, b"")
    with pytest.raises(KeyUnavailable, match=KEY_FILE_ENV):
        await replica(sessions).key()
    assert await rows(sessions) == before
    path.unlink()
    assert await replica(sessions).key() == key


async def test_a_mounted_key_that_differs_from_the_stored_key_stops_and_picks_neither(sessions, monkeypatch, tmp_path):
    key = await replica(sessions).key()
    before = await rows(sessions)
    mount_key_file(monkeypatch, tmp_path)
    for _attempt in range(2):
        with pytest.raises(KeyUnavailable, match="differ") as refusal:
            await replica(sessions).key()
    assert await rows(sessions) == before
    assert not quotes(str(refusal.value), key, FINGERPRINT_KEY)
    mount_key_file(monkeypatch, tmp_path, as_deployed(key))
    assert await replica(sessions).key() == key
    monkeypatch.delenv(KEY_FILE_ENV)
    assert await replica(sessions).key() == key


async def test_replicas_adopting_together_end_with_the_one_adopted_key(sessions, monkeypatch, tmp_path):
    mount_key_file(monkeypatch, tmp_path)
    winner = replica(sessions)
    loser = replica(CommitsAfterRival(sessions, winner.key))
    assert await loser.key() == FINGERPRINT_KEY
    assert len(await markers(sessions)) == 1 and len(await wraps(sessions)) == 1


async def test_a_replica_with_the_mount_that_loses_first_use_to_one_without_stops(sessions, monkeypatch, tmp_path):
    mount_key_file(monkeypatch, tmp_path)
    winner = replica(sessions, mounted=lambda: None)
    loser = replica(CommitsAfterRival(sessions, winner.key))
    with pytest.raises(KeyUnavailable, match="differ"):
        await loser.key()
    [marker] = await markers(sessions)
    assert marker.source == "generated" and len(await wraps(sessions)) == 1
    assert await winner.key() != FINGERPRINT_KEY


# Restore


async def test_a_restored_database_brings_the_same_key_back(sessions, tmp_path):
    key = await replica(sessions).key()
    await engine_for(sessions).dispose()
    live, backup = tmp_path / DATABASE, tmp_path / "backup.sqlite"
    shutil.copyfile(live, backup)
    live.unlink()
    shutil.copyfile(backup, live)
    restored = await database(live)
    try:
        assert await replica(restored).key() == key
        assert len(await markers(restored)) == 1 and len(await wraps(restored)) == 1
    finally:
        await engine_for(restored).dispose()


async def test_a_restore_to_before_first_use_gets_a_new_key(sessions, tmp_path):
    # The stated limit: the marker lives in the database it protects, so a snapshot
    # taken before first use looks like a new queue.
    await engine_for(sessions).dispose()
    live, backup = tmp_path / DATABASE, tmp_path / "backup.sqlite"
    shutil.copyfile(live, backup)
    lost = await replica(sessions).key()
    await engine_for(sessions).dispose()
    shutil.copyfile(backup, live)
    assert await replica(sessions).key() != lost


async def test_an_app_secret_unlike_the_restored_rows_fails_closed_and_makes_no_key(sessions):
    key = await replica(sessions, APP_SECRET).key()
    before = await rows(sessions)
    for _attempt in range(2):
        with pytest.raises(KeyUnavailable, match="does not match") as refusal:
            await replica(sessions, OTHER_APP_SECRET).key()
    assert "SECRET_KEY" in str(refusal.value)
    assert not quotes(str(refusal.value), key, APP_SECRET, OTHER_APP_SECRET)
    assert await rows(sessions) == before
    assert await replica(sessions, APP_SECRET).key() == key
