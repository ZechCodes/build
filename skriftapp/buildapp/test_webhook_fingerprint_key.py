"""The hosted app owns its fingerprint key: made once on first use and kept wrapped
in the database, so every replica and every restart reads the same one."""

import base64
import logging
import shutil
from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy import delete, update

from buildapp.db_test_support import create_skrift_tables, engine_for, file_session_maker, session_maker_for
from buildapp.clock import utc_now
from buildapp.webhook_fingerprint_key import (
    KEY_FILE_ENV,
    ROTATION_SECRET_ENV,
    AppSecret,
    FingerprintKeyStore,
    KeyUnavailable,
    associated_data,
)
from buildapp.webhook_key_models import HostedWebhookKeyMarker as Marker
from buildapp.webhook_key_models import HostedWebhookKeyWrap as Wrap
from buildapp.webhook_key_test_support import (
    APP_SECRET,
    FOURTH_APP_SECRET,
    OTHER_APP_SECRET,
    THIRD_APP_SECRET,
    CommitsAfterRival,
    RivalCommitsAfterFirstRead,
    as_deployed,
    markers,
    mount_key_file,
    quotes,
    replica,
    rows,
    versions,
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


async def test_a_rival_committing_between_a_replicas_reads_is_not_a_missing_marker(sessions):
    # The store is read in one statement: a marker and its wrap are seen together or not at all.
    winner = replica(sessions)
    loser = replica(RivalCommitsAfterFirstRead(sessions, winner.key))
    assert await loser.key() == await winner.key()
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
    assert "SECRET_KEY" in str(refusal.value) and ROTATION_SECRET_ENV in str(refusal.value)
    assert not quotes(str(refusal.value), key, APP_SECRET, OTHER_APP_SECRET)
    assert await rows(sessions) == before
    assert await replica(sessions, APP_SECRET).key() == key


# Rotating the app secret

OLD, NEW, NEXT, LATER = APP_SECRET, OTHER_APP_SECRET, THIRD_APP_SECRET, FOURTH_APP_SECRET


@pytest_asyncio.fixture
async def rotated(sessions):
    """A store whose key is wrapped under OLD and NEW; returns the key."""
    key = await replica(sessions, OLD).key()
    assert await replica(sessions, NEW, OLD).key() == key
    return key


async def test_a_second_configured_secret_gets_its_own_wrap_of_the_same_key(sessions):
    key = await replica(sessions, OLD).key()
    [marker] = await markers(sessions)
    assert await replica(sessions, NEW, OLD).key() == key
    assert await versions(sessions) == [1, 2]
    first, second = await wraps(sessions)
    assert first.root_id != second.root_id and first.nonce != second.nonce
    assert first.ciphertext != second.ciphertext
    assert [(row.key_id, row.source) for row in await markers(sessions)] == [(marker.key_id, "generated")]


SETTINGS = {
    "the new secret alone": (NEW,),
    "new, with the old beside it": (NEW, OLD),
    "old, with the new beside it": (OLD, NEW),
    "a rollback to the old secret": (OLD,),
}


@pytest.mark.parametrize("configured", SETTINGS.values(), ids=SETTINGS)
async def test_once_both_wraps_exist_either_secret_opens_the_same_key(sessions, rotated, configured):
    before = await rows(sessions)
    assert await replica(sessions, *configured).key() == rotated
    assert await rows(sessions) == before


async def test_only_secret_key_is_ever_given_a_wrap(sessions):
    # The other secret opens the key and nothing more: naming the next secret there
    # ahead of the change writes nothing, whether or not there is room for a wrap.
    key = await replica(sessions, OLD).key()
    before = await rows(sessions)
    assert await replica(sessions, OLD, NEW).key() == key
    assert await rows(sessions) == before
    assert await replica(sessions, NEW, OLD).key() == key
    rotated = await rows(sessions)
    assert await replica(sessions, NEW, NEXT).key() == key
    assert await rows(sessions) == rotated


async def test_at_most_two_wraps_are_kept(sessions, rotated):
    assert await replica(sessions, NEXT, NEW).key() == rotated
    assert await versions(sessions) == [2, 3]
    assert await replica(sessions, NEW).key() == rotated  # the last rotation can still be rolled back
    with pytest.raises(KeyUnavailable, match="does not match"):
        await replica(sessions, OLD).key()
    assert await versions(sessions) == [2, 3]


async def test_a_rolled_back_replica_still_opens_after_the_next_rotation(sessions, rotated):
    assert await replica(sessions, NEXT, NEW).key() == rotated
    after = await rows(sessions)
    assert await replica(sessions, NEW, OLD).key() == rotated  # the last rollout's settings, back again
    assert await rows(sessions) == after


# Replicas that disagree about the rotation

SHARED, ONE, ANOTHER = OLD, NEW, NEXT


async def test_replicas_rotating_to_different_secrets_never_evict_each_other(sessions):
    key = await replica(sessions, SHARED).key()
    assert await replica(sessions, ONE, SHARED).key() == key
    settled = await rows(sessions)
    assert await versions(sessions) == [1, 2]
    for _turn in range(3):
        with pytest.raises(KeyUnavailable, match="another app secret was rotated in") as refusal:
            await replica(sessions, ANOTHER, SHARED).key()
        assert await rows(sessions) == settled  # refused before anything was written
        assert await replica(sessions, ONE, SHARED).key() == key
        assert await rows(sessions) == settled
    assert not quotes(str(refusal.value), key, SHARED, ONE, ANOTHER)
    assert await replica(sessions, ONE).key() == key  # a replica with only the first rotation's secret
    assert await replica(sessions, SHARED).key() == key  # and one not yet rolled forward


async def test_a_refused_rotation_leaves_the_next_orderly_rotation_open(sessions):
    key = await replica(sessions, SHARED).key()
    assert await replica(sessions, ONE, SHARED).key() == key
    with pytest.raises(KeyUnavailable, match="another app secret was rotated in"):
        await replica(sessions, ANOTHER, SHARED).key()
    assert await replica(sessions, ANOTHER, ONE).key() == key  # rotating on from the newest wrap
    assert await versions(sessions) == [2, 3]
    assert await replica(sessions, LATER, ANOTHER).key() == key
    assert await versions(sessions) == [3, 4]
    assert await replica(sessions, LATER).key() == key


async def test_a_replica_that_loses_the_race_to_a_different_secret_refuses_at_once(sessions):
    key = await replica(sessions, SHARED).key()
    winner = replica(sessions, ONE, SHARED)
    loser = replica(CommitsAfterRival(sessions, winner.key), ANOTHER, SHARED)
    with pytest.raises(KeyUnavailable, match="another app secret was rotated in"):
        await loser.key()
    assert await versions(sessions) == [1, 2]
    assert await replica(sessions, ONE).key() == key
    with pytest.raises(KeyUnavailable, match="does not match"):
        await replica(sessions, ANOTHER).key()


async def test_replicas_adding_the_second_wrap_together_end_with_one(sessions):
    key = await replica(sessions, OLD).key()
    winner = replica(sessions, NEW, OLD)
    loser = replica(CommitsAfterRival(sessions, winner.key), NEW, OLD)
    assert await loser.key() == key == await winner.key()
    assert await versions(sessions) == [1, 2]
    assert await replica(sessions, NEW).key() == key


async def test_a_wrap_is_bound_to_its_version(sessions, rotated):
    async with sessions.begin() as db:
        await db.execute(update(Wrap).where(Wrap.version == 2).values(version=5))
    with pytest.raises(KeyUnavailable, match="failed authentication"):
        await replica(sessions, NEW).key()


@pytest.mark.parametrize("configured", [(NEW,), (NEW, OLD), (OLD, NEW)], ids=["new", "new+old", "old+new"])
async def test_a_damaged_second_wrap_closes_while_its_secret_is_configured(sessions, rotated, configured):
    async with sessions.begin() as db:
        await db.execute(update(Wrap).where(Wrap.version == 2).values(ciphertext=b"\0" * 48))
    damaged = await rows(sessions)
    with pytest.raises(KeyUnavailable, match="failed authentication"):
        await replica(sessions, *configured).key()
    assert await rows(sessions) == damaged


async def test_two_wraps_holding_different_keys_close(sessions):
    key = await replica(sessions, OLD).key()
    [marker] = await markers(sessions)
    forged = AppSecret(NEW).wrap(bytes(32), 2, associated_data("dev", marker.key_id, 2))
    async with sessions.begin() as db:
        db.add(forged.row(utc_now()))
    before = await rows(sessions)
    with pytest.raises(KeyUnavailable, match="different keys") as refusal:
        await replica(sessions, NEW, OLD).key()
    assert await rows(sessions) == before and not quotes(str(refusal.value), key)
    assert await replica(sessions, OLD).key() == key


@pytest.mark.parametrize("given", [(), (OLD, NEW, NEXT)], ids=["none", "three"])
async def test_a_store_takes_one_app_secret_or_two(sessions, given):
    with pytest.raises(ValueError, match="one or two"):
        FingerprintKeyStore(sessions, given, environment="dev")


async def test_the_log_names_the_wrap_versions_and_never_a_key_or_a_secret(sessions, caplog):
    with caplog.at_level(logging.INFO, logger="buildapp.webhook_fingerprint_key"):
        key = await replica(sessions, OLD).key()
        assert "generated" in caplog.text and "wrap versions present: 1" in caplog.text
        caplog.clear()
        await replica(sessions, NEW, OLD).key()
        assert "added wrap version 2" in caplog.text and "wrap versions present: 1, 2" in caplog.text
        assert "SECRET_KEY opens wrap version 2" in caplog.text
        assert f"{ROTATION_SECRET_ENV} opens wrap version 1" in caplog.text
        await replica(sessions, NEXT, NEW).key()
    assert "removed wrap version 1" in caplog.text and "wrap versions present: 2, 3" in caplog.text
    assert not quotes(caplog.text, key, OLD, NEW, NEXT)
    for wrap in await wraps(sessions):
        assert not quotes(caplog.text, wrap.ciphertext, wrap.nonce)


async def test_ready_is_logged_by_every_replica_whose_secret_key_opens_a_wrap(sessions, rotated, caplog):
    # A replica that finds its wrap already made logs no "added": ready is the line to gate on.
    with caplog.at_level(logging.INFO, logger="buildapp.webhook_fingerprint_key"):
        await replica(sessions, NEW, OLD).key()
    assert "added wrap" not in caplog.text
    assert "ready" in caplog.text and "SECRET_KEY opens wrap version 2" in caplog.text
    assert "no key file is mounted" in caplog.text


async def test_ready_is_not_logged_before_the_mounted_key_is_compared(sessions, monkeypatch, tmp_path, caplog):
    key = await replica(sessions).key()
    mount_key_file(monkeypatch, tmp_path)
    with caplog.at_level(logging.INFO, logger="buildapp.webhook_fingerprint_key"):
        with pytest.raises(KeyUnavailable, match="differ"):
            await replica(sessions).key()
        assert "ready" not in caplog.text
        mount_key_file(monkeypatch, tmp_path, as_deployed(key))
        await replica(sessions).key()
    assert "ready" in caplog.text and "the mounted key file agrees" in caplog.text
    assert not quotes(caplog.text, key, FINGERPRINT_KEY)


async def test_ready_is_not_logged_by_a_replica_whose_rotation_is_refused(sessions, rotated, caplog):
    with caplog.at_level(logging.INFO, logger="buildapp.webhook_fingerprint_key"):
        with pytest.raises(KeyUnavailable, match="another app secret was rotated in"):
            await replica(sessions, NEXT, OLD).key()
    assert "ready" not in caplog.text


async def test_an_adopted_key_is_logged_as_adopted_without_its_path_or_contents(sessions, monkeypatch, tmp_path, caplog):
    path = mount_key_file(monkeypatch, tmp_path)
    with caplog.at_level(logging.INFO, logger="buildapp.webhook_fingerprint_key"):
        await replica(sessions).key()
    assert "adopted" in caplog.text and str(path) not in caplog.text
    assert not quotes(caplog.text, FINGERPRINT_KEY, APP_SECRET)


async def test_a_replica_asked_only_for_an_existing_key_never_makes_one(sessions):
    assert await replica(sessions, OLD).existing_key() is None
    assert await rows(sessions) == ([], [])
    key = await replica(sessions, OLD).key()
    assert await replica(sessions, NEW, OLD).existing_key() == key
    assert await versions(sessions) == [1, 2]
