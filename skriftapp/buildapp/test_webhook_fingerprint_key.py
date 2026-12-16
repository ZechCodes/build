"""The hosted app owns its fingerprint key: made once on first use and kept wrapped
in the database, so every replica and every restart reads the same one."""

import base64
import logging
import shutil
from datetime import timedelta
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
    FirstKey,
    KeyUnavailable,
    Opened,
    Rewrap,
    StoredKey,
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
    RECORDED,
    a_retained_receipt,
    as_deployed,
    differing_mount_refusal,
    gives_no_verdict,
    lose_the_key,
    markers,
    mount_key_file,
    quotes,
    replica,
    restore,
    rows,
    unreachable_once,
    versions,
    wraps,
)
from buildapp.webhook_queue_test_support import FINGERPRINT_KEY, START, FakeClock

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


# Both rows gone is not first use


async def test_a_running_replica_whose_key_rows_vanish_makes_no_second_key(sessions):
    store = replica(sessions)
    key = await store.key()
    kept = await lose_the_key(sessions)
    for ask in (store.key, store.existing_key):
        with pytest.raises(KeyUnavailable, match="rows are gone") as refusal:
            await ask()
        assert await rows(sessions) == ([], [])
    assert not quotes(str(refusal.value), key)
    await restore(sessions, kept)
    assert await store.key() == key


async def test_a_running_replica_refuses_a_key_put_in_place_of_its_own(sessions):
    key = await replica(sessions, APP_SECRET).key()
    store = replica(sessions, OTHER_APP_SECRET, APP_SECRET)  # mid-rotation: it would add a wrap
    assert await store.key() == key
    original = await lose_the_key(sessions)
    other = await replica(sessions, APP_SECRET).key()  # a cold start over the emptied, unused queue
    replaced = await rows(sessions)
    for _attempt in range(2):
        with pytest.raises(KeyUnavailable, match="not the key this replica read earlier") as refusal:
            await store.key()
        assert await rows(sessions) == replaced  # refused before the rotation writes to it
    assert not quotes(str(refusal.value), key, other)
    await restore(sessions, original)
    assert await store.key() == key


async def test_a_restart_accepts_the_key_the_database_now_holds(sessions):
    # Only a running process knows which key it used; a restored database is taken as it is.
    store = replica(sessions)
    key = await store.key()
    await lose_the_key(sessions)
    other = await replica(sessions).key()
    assert other != key and await replica(sessions).key() == other


async def test_a_running_replica_gets_its_lost_rows_back_only_from_a_mount_of_the_key_it_used(
    sessions, monkeypatch, tmp_path,
):
    store = replica(sessions)
    key = await store.key()
    await lose_the_key(sessions)
    mount_key_file(monkeypatch, tmp_path)  # a valid key, but not the one this replica used
    with pytest.raises(KeyUnavailable, match="rows are gone"):
        await store.key()
    assert await rows(sessions) == ([], [])
    mount_key_file(monkeypatch, tmp_path, as_deployed(key))
    assert await store.key() == key
    [marker] = await markers(sessions)
    assert marker.source == "adopted" and await replica(sessions).key() == key


async def test_a_used_queue_without_its_key_rows_gets_no_new_key(sessions):
    await a_retained_receipt(sessions)
    for ask in (replica(sessions).key, replica(sessions).key, replica(sessions).existing_key):
        with pytest.raises(KeyUnavailable, match="already holds calls") as refusal:
            await ask()
        assert await rows(sessions) == ([], [])
    assert KEY_FILE_ENV in str(refusal.value) and "hosted_webhook_key_wraps" in str(refusal.value)


async def test_a_used_queue_adopts_the_original_key_when_it_is_mounted(sessions, monkeypatch, tmp_path):
    await a_retained_receipt(sessions)
    mount_key_file(monkeypatch, tmp_path)
    assert await replica(sessions).key() == FINGERPRINT_KEY
    [marker] = await markers(sessions)
    assert marker.source == "adopted"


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
    "a key, then padding, then more past what was read": ENCODED + b"\n" * 128 + b"!",
    "a key padded past the size a key file may have": ENCODED + b"\n" * 128,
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


async def test_a_replica_asked_only_for_an_existing_key_adopts_a_mounted_one(sessions, monkeypatch, tmp_path):
    mount_key_file(monkeypatch, tmp_path)
    assert await replica(sessions).existing_key() == FINGERPRINT_KEY
    [marker] = await markers(sessions)
    assert marker.source == "adopted" and len(await wraps(sessions)) == 1


async def test_a_mount_seen_once_is_adopted_though_the_file_is_gone_by_first_use(sessions, monkeypatch, tmp_path):
    mount_key_file(monkeypatch, tmp_path)
    store = replica(unreachable_once(sessions))
    with pytest.raises(ConnectionError):
        await store.existing_key()  # it read the file, then could not reach the database
    monkeypatch.delenv(KEY_FILE_ENV)
    assert await store.key() == FINGERPRINT_KEY
    [marker] = await markers(sessions)
    assert marker.source == "adopted"


async def test_removing_a_differing_mount_keeps_the_stored_key_in_a_running_replica(sessions, monkeypatch, tmp_path):
    store = replica(sessions)
    key = await store.key()
    mount_key_file(monkeypatch, tmp_path)
    with pytest.raises(KeyUnavailable, match="differ"):
        await store.key()
    monkeypatch.delenv(KEY_FILE_ENV)  # the mount it saw is not held against the stored key
    assert await store.key() == key


# A replica that has refused a mount knows which key is stored


async def refusing_the_mount(sessions, monkeypatch, tmp_path) -> FingerprintKeyStore:
    """A replica that started beside a mounted key unlike the stored one and refused:
    it has handed out no key, and the file it refused is in its memory."""
    mount_key_file(monkeypatch, tmp_path)
    store = replica(sessions)
    with pytest.raises(KeyUnavailable, match="differ"):
        await store.existing_key()
    return store


QUEUES = {"over a queue that holds a call": True, "over a queue that holds none": False}


@pytest.mark.parametrize("used", QUEUES.values(), ids=QUEUES)
async def test_a_mount_refused_as_different_is_never_adopted_when_the_key_rows_are_lost(
    sessions, monkeypatch, tmp_path, used,
):
    key = await replica(sessions).key()
    if used:
        await a_retained_receipt(sessions, key)
    store = await refusing_the_mount(sessions, monkeypatch, tmp_path)
    original = await lose_the_key(sessions)
    for mounted_again in (False, True, False):
        monkeypatch.delenv(KEY_FILE_ENV, raising=False)
        if mounted_again:
            mount_key_file(monkeypatch, tmp_path)
        for ask in (store.key, store.existing_key):
            with pytest.raises(KeyUnavailable, match="rows are gone") as refusal:
                await ask()
            assert await rows(sessions) == ([], [])
    assert not quotes(str(refusal.value), key, FINGERPRINT_KEY)
    await restore(sessions, original)
    assert await store.key() == key


async def test_a_replica_that_refused_a_mount_gets_its_lost_rows_back_from_a_mount_of_the_stored_key(
    sessions, monkeypatch, tmp_path,
):
    key = await replica(sessions).key()
    store = await refusing_the_mount(sessions, monkeypatch, tmp_path)
    await lose_the_key(sessions)
    mount_key_file(monkeypatch, tmp_path, as_deployed(key))
    assert await store.key() == key
    [marker] = await markers(sessions)
    assert marker.source == "adopted"


async def test_a_replica_that_refused_a_mount_refuses_a_key_put_in_place_of_the_stored_one(
    sessions, monkeypatch, tmp_path,
):
    key = await replica(sessions).key()
    store = await refusing_the_mount(sessions, monkeypatch, tmp_path)
    monkeypatch.delenv(KEY_FILE_ENV)
    original = await lose_the_key(sessions)
    other = await replica(sessions).key()  # a cold start over the emptied, unused queue
    replaced = await rows(sessions)
    with pytest.raises(KeyUnavailable, match="replaced while the replica ran") as refusal:
        await store.key()
    assert await rows(sessions) == replaced and not quotes(str(refusal.value), key, other)
    await restore(sessions, original)
    assert await store.key() == key


async def test_a_file_seen_before_the_database_could_be_reached_is_not_adopted_over_a_different_stored_key(
    sessions, monkeypatch, tmp_path,
):
    # The retry kept for a file read before a connection failure stops at the stored key.
    key = await replica(sessions).key()
    mount_key_file(monkeypatch, tmp_path)
    store = replica(unreachable_once(sessions))
    with pytest.raises(ConnectionError):
        await store.existing_key()
    monkeypatch.delenv(KEY_FILE_ENV)
    assert await store.key() == key  # the stored key, compared with nothing: the file is gone
    await lose_the_key(sessions)
    with pytest.raises(KeyUnavailable, match="rows are gone"):
        await store.key()
    assert await rows(sessions) == ([], [])


# Replicas that do not all see the mount


def with_and_without_the_mount(sessions, monkeypatch, tmp_path):
    mount_key_file(monkeypatch, tmp_path)
    return replica(sessions), replica(sessions, mounted=lambda: None)


async def test_over_a_used_queue_a_replica_without_the_mount_waits_for_one_that_has_it(sessions, monkeypatch, tmp_path):
    await a_retained_receipt(sessions)
    mounted, unmounted = with_and_without_the_mount(sessions, monkeypatch, tmp_path)
    with pytest.raises(KeyUnavailable, match="already holds calls"):
        await unmounted.key()
    assert await rows(sessions) == ([], [])
    assert await mounted.key() == FINGERPRINT_KEY
    assert await unmounted.key() == FINGERPRINT_KEY
    [marker] = await markers(sessions)
    assert marker.source == "adopted" and len(await wraps(sessions)) == 1


async def test_over_a_used_queue_a_replica_without_the_mount_follows_one_that_adopted_first(
    sessions, monkeypatch, tmp_path,
):
    await a_retained_receipt(sessions)
    mounted, unmounted = with_and_without_the_mount(sessions, monkeypatch, tmp_path)
    assert await mounted.key() == FINGERPRINT_KEY
    assert await unmounted.key() == FINGERPRINT_KEY
    assert len(await markers(sessions)) == 1 and len(await wraps(sessions)) == 1


async def test_over_a_used_queue_a_replica_without_the_mount_never_wins_a_race(sessions, monkeypatch, tmp_path):
    await a_retained_receipt(sessions)
    mounted, _unmounted = with_and_without_the_mount(sessions, monkeypatch, tmp_path)
    unmounted = replica(RivalCommitsAfterFirstRead(sessions, mounted.key), mounted=lambda: None)
    with pytest.raises(KeyUnavailable, match="already holds calls"):
        await unmounted.key()  # it read the tables empty, just before the adoption committed
    assert await unmounted.key() == FINGERPRINT_KEY == await mounted.key()


async def test_over_an_unused_queue_a_replica_without_the_mount_follows_one_that_adopted_first(
    sessions, monkeypatch, tmp_path,
):
    mounted, unmounted = with_and_without_the_mount(sessions, monkeypatch, tmp_path)
    assert await mounted.key() == FINGERPRINT_KEY
    assert await unmounted.key() == FINGERPRINT_KEY


async def test_over_an_unused_queue_a_replica_without_the_mount_may_generate_first(sessions, monkeypatch, tmp_path):
    # The stated limit: with empty tables, no call in the queue and no file it can see,
    # a replica cannot know that another one holds #22's file.
    mounted, unmounted = with_and_without_the_mount(sessions, monkeypatch, tmp_path)
    generated = await unmounted.key()
    assert generated != FINGERPRINT_KEY
    for _attempt in range(2):
        with pytest.raises(KeyUnavailable, match="differ") as refusal:
            await mounted.key()
    assert "The queue holds no call" in str(refusal.value) and gives_no_verdict(str(refusal.value))
    [marker] = await markers(sessions)
    assert marker.source == "generated" and await unmounted.key() == generated


async def test_a_replica_with_the_mount_that_loses_first_use_to_one_without_stops(sessions, monkeypatch, tmp_path):
    mount_key_file(monkeypatch, tmp_path)
    winner = replica(sessions, mounted=lambda: None)
    loser = replica(CommitsAfterRival(sessions, winner.key))
    with pytest.raises(KeyUnavailable, match="differ"):
        await loser.key()
    [marker] = await markers(sessions)
    assert marker.source == "generated" and len(await wraps(sessions)) == 1
    assert await winner.key() != FINGERPRINT_KEY


# What the stored rows record, when the mount and the store differ


@pytest.mark.parametrize(("made", "received", "recorded"), RECORDED.values(), ids=RECORDED)
async def test_a_differing_mount_is_told_what_the_rows_record_and_never_which_key_matches(
    sessions, made, received, recorded,
):
    said = await differing_mount_refusal(sessions, made, received)
    assert recorded in said and gives_no_verdict(said)
    assert {known for _made, _received, known in RECORDED.values() if known in said} == {recorded}


async def test_a_mount_unlike_the_key_adopted_from_it_is_told_so_and_never_which_key_matches(
    sessions, monkeypatch, tmp_path,
):
    """An adopted key is the file as it was. Nothing stored can prove it against the
    held calls, so the refusal says what is known and judges neither key."""
    await a_retained_receipt(sessions)
    mount_key_file(monkeypatch, tmp_path)
    await replica(sessions, clock=FakeClock(START + timedelta(days=1))).key()
    mount_key_file(monkeypatch, tmp_path, as_deployed(bytes(reversed(FINGERPRINT_KEY))))
    with pytest.raises(KeyUnavailable, match="differ; neither is chosen") as refusal:
        await replica(sessions).key()
    said = str(refusal.value)
    assert "was imported from a file mounted here, and the mounted file holds another key now" in said
    assert gives_no_verdict(said) and not any(known in said for _made, _received, known in RECORDED.values())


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


async def test_a_restore_to_before_first_use_gets_a_new_key_only_after_a_restart(sessions, tmp_path):
    # The stated limit: the marker lives in the database it protects, so to a process
    # that has just started, a snapshot taken before first use looks like a new queue.
    await engine_for(sessions).dispose()
    live, backup = tmp_path / DATABASE, tmp_path / "backup.sqlite"
    shutil.copyfile(live, backup)
    running = replica(sessions)
    lost = await running.key()
    await engine_for(sessions).dispose()
    shutil.copyfile(backup, live)
    with pytest.raises(KeyUnavailable, match="rows are gone"):
        await running.key()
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


async def test_once_a_key_exists_only_secret_key_is_ever_given_a_wrap(sessions):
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


# First use while the app secret is being rotated

ROLLOUTS = {
    "the new replica asks first": ((NEW, OLD), (OLD,)),
    "the old replica asks first": ((OLD,), (NEW, OLD)),
}
ORIGINS = {"generated": None, "adopted": lambda: FINGERPRINT_KEY}


@pytest.mark.parametrize("origin", ORIGINS, ids=["a generated key", "a key adopted from the mounted file"])
@pytest.mark.parametrize("rollout", ROLLOUTS.values(), ids=ROLLOUTS)
async def test_a_key_first_made_during_a_rotation_opens_for_both_replicas_and_after_a_rollback(
    sessions, rollout, origin,
):
    # No key exists when the rollout begins, so either replica may be the one to make it.
    first, other = (replica(sessions, *secrets, mounted=ORIGINS[origin] or (lambda: None)) for secrets in rollout)
    key = await first.key()
    assert await other.key() == key == await first.key()
    assert await versions(sessions) == [1, 2]
    settled = await rows(sessions)
    for configured in SETTINGS.values():  # the rollout finished, either way round, and rolled back
        assert await replica(sessions, *configured).key() == key
    assert await rows(sessions) == settled
    [marker] = await markers(sessions)
    assert marker.source == origin and (key == FINGERPRINT_KEY) is (origin == "adopted")


async def test_a_key_first_made_during_a_rotation_is_wrapped_for_both_secrets_with_secret_keys_wrap_newest(sessions):
    key = await replica(sessions, NEW, OLD).key()
    previous, primary = sorted(await wraps(sessions), key=lambda wrap: wrap.version)
    assert (previous.version, previous.root_id) == (1, AppSecret(OLD).root_id)
    assert (primary.version, primary.root_id) == (2, AppSecret(NEW).root_id)
    assert await replica(sessions, NEXT, NEW).key() == key  # the next orderly rotation goes on from it
    assert await versions(sessions) == [2, 3]


async def test_a_key_adopted_at_startup_during_a_rotation_opens_after_a_rollback(sessions, monkeypatch, tmp_path):
    mount_key_file(monkeypatch, tmp_path)
    assert await replica(sessions, NEW, OLD).existing_key() == FINGERPRINT_KEY
    assert await versions(sessions) == [1, 2]
    assert await replica(sessions, OLD).key() == FINGERPRINT_KEY


@pytest.mark.parametrize("rollout", ROLLOUTS.values(), ids=["the new replica loses", "the old replica loses"])
async def test_replicas_on_both_sides_of_a_rotation_making_the_key_together_end_with_one(sessions, rollout):
    loses, wins = rollout
    winner = replica(sessions, *wins)
    loser = replica(CommitsAfterRival(sessions, winner.key), *loses)
    key = await loser.key()
    assert key == await winner.key()
    assert len(await markers(sessions)) == 1
    assert await replica(sessions, NEW, OLD).key() == key and await versions(sessions) == [1, 2]
    assert await replica(sessions, OLD).key() == key == await replica(sessions, NEW).key()


async def test_a_rotation_that_did_not_make_the_key_is_still_refused_after_one_that_did(sessions):
    key = await replica(sessions, NEW, OLD).key()
    settled = await rows(sessions)
    with pytest.raises(KeyUnavailable, match="another app secret was rotated in"):
        await replica(sessions, NEXT, OLD).key()  # a second rotation away from OLD, begun elsewhere
    assert await rows(sessions) == settled and await replica(sessions, OLD).key() == key


async def test_a_store_given_the_same_secret_twice_makes_one_wrap(sessions):
    key = await replica(sessions, OLD, OLD).key()
    assert await versions(sessions) == [1] and await replica(sessions, OLD).key() == key


async def test_first_use_during_a_rotation_logs_both_wrap_versions_and_no_secret(sessions, caplog):
    with caplog.at_level(logging.INFO, logger="buildapp.webhook_fingerprint_key"):
        key = await replica(sessions, NEW, OLD).key()
    assert "generated on first use" in caplog.text and "wrap versions present: 1, 2" in caplog.text
    assert "SECRET_KEY opens wrap version 2" in caplog.text
    assert f"{ROTATION_SECRET_ENV} opens wrap version 1" in caplog.text
    assert not quotes(caplog.text, key, OLD, NEW)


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


async def test_the_wrap_of_an_abandoned_secret_that_is_lost_goes_only_by_hand_and_the_key_stays(sessions):
    """The README's last resort. ONE was rolled out, rolled back and then lost, so its
    wrap is in the way of every later rotation and nothing held can open it. The app
    never deletes it; with that one row deleted by hand the rotation goes on."""
    key = await replica(sessions, SHARED).key()
    assert await replica(sessions, ONE, SHARED).key() == key  # the rotation that was abandoned
    settled = await rows(sessions)
    with pytest.raises(KeyUnavailable, match="opens wrap version 1, but wrap version 2 is newer"):
        await replica(sessions, ANOTHER, SHARED).key()
    assert await replica(sessions, SHARED).key() == key  # the wrap that stays opens, checked first
    assert await rows(sessions) == settled  # and the app has removed nothing
    async with sessions.begin() as db:
        await db.execute(delete(Wrap).where(Wrap.version == 2))
    assert await replica(sessions, ANOTHER, SHARED).key() == key
    assert await versions(sessions) == [1, 2]
    assert await replica(sessions, SHARED).key() == key  # rolling this rotation back still opens
    with pytest.raises(KeyUnavailable, match="does not match"):
        await replica(sessions, ONE).key()  # the lost secret, were it found again, opens nothing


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
        caplog.clear()  # the first replica had no mount and was ready; only the next one is judged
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


async def test_a_replica_whose_rotation_is_refused_makes_no_key_when_the_stored_rows_are_lost(sessions, rotated):
    store = replica(sessions, NEXT, OLD)
    with pytest.raises(KeyUnavailable, match="another app secret was rotated in"):
        await store.key()  # it opened the key, and so knows which key the queue has
    original = await lose_the_key(sessions)
    for ask in (store.key, store.existing_key):
        with pytest.raises(KeyUnavailable, match="rows are gone"):
            await ask()
        assert await rows(sessions) == ([], [])
    await restore(sessions, original)
    assert await replica(sessions, NEW).key() == rotated


async def test_an_adopted_key_is_logged_as_adopted_without_its_path_or_contents(sessions, monkeypatch, tmp_path, caplog):
    path = mount_key_file(monkeypatch, tmp_path)
    with caplog.at_level(logging.INFO, logger="buildapp.webhook_fingerprint_key"):
        await replica(sessions).key()
    assert "adopted" in caplog.text and str(path) not in caplog.text
    assert not quotes(caplog.text, FINGERPRINT_KEY, APP_SECRET)


async def test_a_store_given_two_app_secrets_is_rotating(sessions):
    assert replica(sessions, NEW, OLD).rotating is True
    assert replica(sessions, OLD).rotating is False


async def test_a_replica_asked_only_for_an_existing_key_never_makes_one(sessions):
    assert await replica(sessions, OLD).existing_key() is None
    assert await rows(sessions) == ([], [])
    key = await replica(sessions, OLD).key()
    assert await replica(sessions, NEW, OLD).existing_key() == key
    assert await versions(sessions) == [1, 2]


# Formatting an object of the store


def formatted(*things) -> str:
    """Every way a log line, an f-string or a traceback would write ``things``."""
    return " ".join(f"{thing!r} {thing!s} {thing}" for thing in things)


async def test_formatting_what_the_store_reads_and_holds_shows_no_key_and_no_stored_value(sessions):
    key = await replica(sessions, OLD).key()
    store = replica(sessions, NEW, OLD)
    assert await store.key() == key
    async with sessions() as db:
        stored = await StoredKey.read(db)
    held = (
        store, stored, *stored.wraps, (stored, Opened(key, (("SECRET_KEY", 2),))), Rewrap(AppSecret(NEXT), stored.wraps),
        FirstKey.adopted(key), FirstKey.generated(key), AppSecret(NEW),
    )
    text = formatted(*held)
    assert "StoredWrap(version=1)" in text and "StoredWrap(version=2)" in text  # still says which wrap
    assert not quotes(text, key, OLD, NEW, NEXT)
    assert str(stored.key_id) not in text and not quotes(text, stored.key_id.bytes)
    for wrap in stored.wraps:
        assert not quotes(text, wrap.ciphertext, wrap.nonce, wrap.root_id)
