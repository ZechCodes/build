"""Every replica builds the same queue: one key the app made once, never a second."""

from types import SimpleNamespace

import pytest

from buildapp.db_test_support import create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.webhook_fingerprint_key import KEY_FILE_ENV, KeyUnavailable
from buildapp.webhook_key_test_support import markers
from buildapp.webhook_queue_provider import webhook_queue_for_app
from buildapp.webhook_queue_test_support import APPS_BY_STATE_KEY

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def only_the_app_secret(app_secret, monkeypatch):
    monkeypatch.delenv(KEY_FILE_ENV, raising=False)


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
