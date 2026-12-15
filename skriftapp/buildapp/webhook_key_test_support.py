"""What the fingerprint-key specs share: an app secret, a replica that has just
started, and the stored rows read back."""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.webhook_fingerprint_key import FingerprintKeyStore
from buildapp.webhook_key_models import HostedWebhookKeyMarker, HostedWebhookKeyWrap

APP_SECRET = b"the app secret these specs agree on"
OTHER_APP_SECRET = b"another app secret, for a mismatch"


def replica(sessions, *app_secrets: bytes, environment: str = "dev", **options) -> FingerprintKeyStore:
    """A hosted app process that has just started: it holds nothing but its secrets."""
    return FingerprintKeyStore(sessions, app_secrets or (APP_SECRET,), environment=environment, **options)


async def stored(sessions: async_sessionmaker[AsyncSession], model) -> list:
    async with sessions() as db:
        return list(await db.scalars(select(model)))


async def markers(sessions) -> list[HostedWebhookKeyMarker]:
    return await stored(sessions, HostedWebhookKeyMarker)


async def wraps(sessions) -> list[HostedWebhookKeyWrap]:
    return await stored(sessions, HostedWebhookKeyWrap)


class CommitsAfterRival:
    """Sessions for the replica that loses a first-use race: it has read an empty
    table, then a rival's whole first use commits before its own commit is sent."""

    def __init__(self, sessions: async_sessionmaker[AsyncSession], rival):
        self._sessions, self._rival = sessions, rival

    def __call__(self) -> AsyncSession:
        session = self._sessions()
        commit = session.commit

        async def commit_after_rival() -> None:
            rival, self._rival = self._rival, None
            if rival is not None:
                await rival()
            await commit()

        session.commit = commit_after_rival
        return session


def use_app_secret(monkeypatch, directory, secret: bytes = APP_SECRET) -> None:
    """Give this process the app secret the way a deployment does: ``SECRET_KEY`` in
    the environment, read by Skrift's settings. ``directory`` holds no app YAML, so
    the settings load without the rest of a deployment's environment."""
    from skrift.config import get_settings

    monkeypatch.chdir(directory)
    monkeypatch.setenv("SECRET_KEY", secret.decode())
    get_settings.cache_clear()
