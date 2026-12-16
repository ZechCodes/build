"""Every replica builds the same queue: one key the app made once, never a second."""

from types import SimpleNamespace

import logging

import pytest
from buildapp.db_test_support import create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.webhook_fingerprint_key import KEY_FILE_ENV, ROTATION_SECRET_ENV, KeyUnavailable
from buildapp.webhook_key_models import HostedWebhookKeyWrap
from buildapp.webhook_key_test_support import (
    APP_SECRET,
    OTHER_APP_SECRET,
    SYNTHETIC,
    FailingKeyStore,
    a_retained_receipt,
    an_error_calls_it_unexpected,
    lose,
    lose_the_key,
    markers,
    mount_key_file,
    quotes,
    restore,
    type_name,
    unexpected_failures,
    versions,
)
from buildapp.webhook_queue import WebhookQueue
from buildapp.webhook_queue_provider import open_existing_key, said_of, webhook_queue_for_app
from buildapp.webhook_queue_test_support import APPS_BY_STATE_KEY, FINGERPRINT_KEY

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def only_the_app_secret(app_secret, monkeypatch):
    monkeypatch.delenv(KEY_FILE_ENV, raising=False)
    monkeypatch.delenv(ROTATION_SECRET_ENV, raising=False)


async def database():
    maker = in_memory_session_maker()
    await create_skrift_tables(engine_for(maker))
    return maker


def app_on(maker):
    return SimpleNamespace(state=SimpleNamespace(session_maker_class=maker))


async def test_the_app_builds_one_queue_and_keeps_it():
    app = app_on(await database())
    queue = await webhook_queue_for_app(app)
    assert await webhook_queue_for_app(app) is queue


async def test_replicas_over_one_database_build_their_queues_on_the_same_key():
    maker = await database()
    first, second = [await webhook_queue_for_app(app_on(maker)) for _ in range(2)]
    assert first is not second
    assert first.derived_key(b"witness") == second.derived_key(b"witness")
    assert len(await markers(maker)) == 1


@pytest.mark.parametrize("app_over", APPS_BY_STATE_KEY)
async def test_first_use_builds_each_apps_queue_over_that_apps_own_maker(app_over):
    makers = [await database(), await database()]
    queues = [await webhook_queue_for_app(app_over(maker)) for maker in makers]
    assert queues[0]._sessions is makers[0] and queues[1]._sessions is makers[1]
    assert [len(await markers(maker)) for maker in makers] == [1, 1]
    assert queues[0].derived_key(b"witness") != queues[1].derived_key(b"witness")


@pytest.mark.parametrize("app_over", APPS_BY_STATE_KEY)
async def test_an_injected_queue_is_used_as_is(app_over):
    app = app_over(in_memory_session_maker())
    injected = object()
    app.state.webhook_queue = injected
    assert await webhook_queue_for_app(app) is injected


async def test_without_an_app_secret_no_queue_and_no_key_is_made(monkeypatch):
    from skrift.config import get_settings

    monkeypatch.delenv("SECRET_KEY")
    get_settings.cache_clear()
    maker = await database()
    with pytest.raises(KeyUnavailable, match="SECRET_KEY"):
        await webhook_queue_for_app(app_on(maker))
    assert await markers(maker) == []


# A running replica


async def test_a_running_replica_closes_on_a_lost_key_and_resumes_its_queue_when_restored():
    maker = await database()
    app = app_on(maker)
    queue = await webhook_queue_for_app(app)
    kept = await lose(maker, HostedWebhookKeyWrap)
    with pytest.raises(KeyUnavailable, match="its wrapped key is missing"):
        await webhook_queue_for_app(app)
    await restore(maker, kept)
    assert await webhook_queue_for_app(app) is queue


async def test_a_running_replica_never_changes_the_key_under_its_queue():
    maker = await database()
    app = app_on(maker)
    queue = await webhook_queue_for_app(app)
    original = await lose_the_key(maker)
    with pytest.raises(KeyUnavailable, match="rows are gone"):
        await webhook_queue_for_app(app)
    assert await markers(maker) == []
    # Another process starts cold over the emptied tables and makes that database's own key.
    assert await witness(maker) != queue.derived_key(b"witness")
    with pytest.raises(KeyUnavailable, match="not the key this replica has been using"):
        await webhook_queue_for_app(app)
    await restore(maker, original)
    assert await webhook_queue_for_app(app) is queue


async def test_a_used_queue_that_lost_its_key_builds_no_queue_and_no_key():
    maker = await database()
    await a_retained_receipt(maker)
    with pytest.raises(KeyUnavailable, match="already holds calls"):
        await webhook_queue_for_app(app_on(maker))
    assert await markers(maker) == []


# Rotating the app secret


def restart_with(monkeypatch, secret: bytes, rotation: bytes | None = None):
    """The environment a rollout gives the next process."""
    from skrift.config import get_settings

    monkeypatch.setenv("SECRET_KEY", secret.decode())
    if rotation is None:
        monkeypatch.delenv(ROTATION_SECRET_ENV, raising=False)
    else:
        monkeypatch.setenv(ROTATION_SECRET_ENV, rotation.decode())
    get_settings.cache_clear()


async def witness(maker) -> bytes:
    return (await webhook_queue_for_app(app_on(maker))).derived_key(b"witness")


async def test_rotating_the_app_secret_with_the_old_one_beside_it_keeps_the_queue_key(monkeypatch):
    maker = await database()
    before = await witness(maker)
    restart_with(monkeypatch, OTHER_APP_SECRET, rotation=APP_SECRET)
    assert await witness(maker) == before and await versions(maker) == [1, 2]
    restart_with(monkeypatch, OTHER_APP_SECRET)  # the old secret is removed afterwards
    assert await witness(maker) == before and await versions(maker) == [1, 2]
    assert len(await markers(maker)) == 1


async def test_rotating_without_the_old_secret_builds_no_queue_and_no_key(monkeypatch):
    maker = await database()
    before = await witness(maker)
    restart_with(monkeypatch, OTHER_APP_SECRET)
    with pytest.raises(KeyUnavailable, match=ROTATION_SECRET_ENV):
        await webhook_queue_for_app(app_on(maker))
    assert await versions(maker) == [1] and len(await markers(maker)) == 1
    restart_with(monkeypatch, OTHER_APP_SECRET, rotation=APP_SECRET)  # supplying it recovers
    assert await witness(maker) == before


@pytest.mark.parametrize("rotation", [b"", APP_SECRET], ids=["empty", "the app secret again"])
async def test_a_rotation_secret_that_adds_nothing_is_ignored(monkeypatch, rotation):
    maker = await database()
    restart_with(monkeypatch, APP_SECRET, rotation=rotation)
    await witness(maker)
    assert await versions(maker) == [1]


# At startup


async def test_startup_opens_an_existing_key_and_adds_the_second_wrap_without_a_call(monkeypatch, caplog):
    maker = await database()
    await witness(maker)
    restart_with(monkeypatch, OTHER_APP_SECRET, rotation=APP_SECRET)
    with caplog.at_level(logging.INFO, logger="buildapp.webhook_fingerprint_key"):
        await open_existing_key(app_on(maker))
    assert await versions(maker) == [1, 2]
    assert "added wrap version 2" in caplog.text and "wrap versions present: 1, 2" in caplog.text


async def test_startup_makes_no_key():
    maker = await database()
    await open_existing_key(app_on(maker))
    assert await markers(maker) == []


async def test_startup_adopts_a_mounted_key_before_any_call(monkeypatch, tmp_path):
    maker = await database()
    mount_key_file(monkeypatch, tmp_path)
    await open_existing_key(app_on(maker))
    [marker] = await markers(maker)
    assert marker.source == "adopted"
    monkeypatch.delenv(KEY_FILE_ENV)  # a replica that never saw the file reads the adopted key
    queue = await webhook_queue_for_app(app_on(maker))
    assert queue.derived_key(b"witness") == WebhookQueue(maker, FINGERPRINT_KEY).derived_key(b"witness")


async def test_startup_reports_a_used_queue_without_its_key_and_carries_on(caplog):
    maker = await database()
    await a_retained_receipt(maker)
    with caplog.at_level(logging.ERROR):
        await open_existing_key(app_on(maker))
    assert "already holds calls" in caplog.text
    assert await markers(maker) == []


async def test_startup_reports_a_key_it_cannot_open_and_carries_on(monkeypatch, caplog):
    maker = await database()
    await witness(maker)
    restart_with(monkeypatch, OTHER_APP_SECRET)
    with caplog.at_level(logging.ERROR):
        await open_existing_key(app_on(maker))
    assert "does not match" in caplog.text
    assert APP_SECRET.decode() not in caplog.text and OTHER_APP_SECRET.decode() not in caplog.text


async def test_startup_survives_a_database_it_cannot_read(caplog):
    with caplog.at_level(logging.ERROR):
        await open_existing_key(app_on(in_memory_session_maker()))  # no tables at all
    assert "not checked at startup" in caplog.text


# What may be written about a queue that could not be built


async def test_formatting_the_queue_an_app_keeps_shows_no_key():
    maker = await database()
    app = app_on(maker)
    queue = await webhook_queue_for_app(app)
    key = await app.state.webhook_key_store.key()
    kept = app.state.webhook_keyed_queue
    text = f"{kept!r} {kept!s} {kept} {queue!r} {app.state.webhook_key_store!r} {vars(app.state)!r}"
    assert "KeyedQueue" in text and not quotes(text, key, APP_SECRET)


def test_a_reviewed_refusal_is_said_in_its_own_words():
    assert said_of(KeyUnavailable("the app secret (SECRET_KEY) is not set")) == "the app secret (SECRET_KEY) is not set"


@pytest.mark.parametrize("failure", unexpected_failures(), ids=type_name)
def test_an_unexpected_failure_is_said_by_its_type_alone(failure):
    said = said_of(failure)
    assert type(failure).__name__ in said and not quotes(said, SYNTHETIC)


@pytest.mark.parametrize("failure", unexpected_failures(), ids=type_name)
async def test_startup_says_no_more_of_an_unexpected_failure_than_its_type(failure, caplog):
    app = app_on(await database())
    app.state.webhook_key_store = FailingKeyStore(failure)
    with caplog.at_level(logging.DEBUG):
        await open_existing_key(app)
    assert an_error_calls_it_unexpected(caplog.records, "webhook fingerprint key not checked at startup", failure)
    assert not quotes(caplog.text, SYNTHETIC)
