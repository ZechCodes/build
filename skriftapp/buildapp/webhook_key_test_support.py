"""What the fingerprint-key specs share: an app secret, a replica that has just
started, and the stored rows read back."""

from __future__ import annotations

import base64

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.webhook_fingerprint_key import KEY_FILE_ENV, FingerprintKeyStore
from buildapp.webhook_key_models import HostedWebhookKeyMarker, HostedWebhookKeyWrap
from buildapp.webhook_queue_test_support import FINGERPRINT_KEY

APP_SECRET = b"the app secret these specs agree on"
OTHER_APP_SECRET = b"another app secret, for a mismatch"
THIRD_APP_SECRET = b"a third app secret, one rotation on"
FOURTH_APP_SECRET = b"a fourth app secret, for a later rotation"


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


async def versions(sessions) -> list[int]:
    return sorted(wrap.version for wrap in await wraps(sessions))


async def rows(sessions) -> tuple[list, list]:
    """Everything stored about the key, to show that a refusal changed none of it."""
    return (
        [(marker.id, marker.key_id, marker.source) for marker in await markers(sessions)],
        [(wrap.version, wrap.root_id, wrap.nonce, wrap.ciphertext) for wrap in await wraps(sessions)],
    )


def quotes(text: str, *secrets: bytes) -> bool:
    """Whether ``text`` carries any of ``secrets``: raw, as a repr, in hex or in base64."""
    return any(form in text for secret in secrets for form in _written_forms(secret))


def _written_forms(secret: bytes) -> tuple[str, ...]:
    return (
        secret.decode("latin-1"), repr(secret), secret.hex(),
        base64.b64encode(secret).decode(), base64.urlsafe_b64encode(secret).decode(),
    )


def as_deployed(key: bytes) -> bytes:
    """A key file's contents as #22 deployed them: base64 on one line."""
    return base64.b64encode(key) + b"\n"


def mount_key_file(monkeypatch, directory, contents: bytes | None = None):
    """Point #22's setting at a file in ``directory``. Unless told otherwise it holds
    ``FINGERPRINT_KEY``, the key the queue specs already use."""
    path = directory / "fingerprint-key"
    path.write_bytes(as_deployed(FINGERPRINT_KEY) if contents is None else contents)
    monkeypatch.setenv(KEY_FILE_ENV, str(path))
    return path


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


class RivalCommitsAfterFirstRead:
    """Sessions for a replica whose rival's whole first use commits just after this
    replica's first read of the store returns, before it sends anything else."""

    def __init__(self, sessions: async_sessionmaker[AsyncSession], rival):
        self._sessions, self._rival = sessions, rival

    def __call__(self) -> AsyncSession:
        session = self._sessions()
        for read in ("get", "execute"):  # ``scalars`` goes through ``execute``
            setattr(session, read, self._then_rival(getattr(session, read)))
        return session

    def _then_rival(self, read):
        async def read_then_rival(*args, **options):
            result = await read(*args, **options)
            rival, self._rival = self._rival, None
            if rival is not None:
                await rival()
            return result

        return read_then_rival


def use_app_secret(monkeypatch, directory, secret: bytes = APP_SECRET) -> None:
    """Give this process the app secret the way a deployment does: ``SECRET_KEY`` in
    the environment, read by Skrift's settings. ``directory`` holds no app YAML, so
    the settings load without the rest of a deployment's environment."""
    from skrift.config import get_settings

    monkeypatch.chdir(directory)
    monkeypatch.setenv("SECRET_KEY", secret.decode())
    get_settings.cache_clear()
