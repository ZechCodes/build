"""What the fingerprint-key specs share: an app secret, a replica that has just
started, and the stored rows read back."""

from __future__ import annotations

import base64
import logging

from sqlalchemy import delete, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.webhook_fingerprint_key import KEY_FILE_ENV, FingerprintKeyStore
from buildapp.webhook_key_models import HostedWebhookKeyMarker, HostedWebhookKeyWrap
from buildapp.webhook_queue import WebhookQueue
from buildapp.webhook_queue_test_support import (
    FINGERPRINT_KEY,
    FakeClock,
    call,
    paired_device,
    registration,
    seal,
)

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


async def lose(sessions, *models) -> list:
    """Delete the rows of ``models``, returning plain copies to restore them from."""
    kept = [(type(row), dict(vars(row))) for model in models for row in await stored(sessions, model)]
    async with sessions.begin() as db:
        for model in models:
            await db.execute(delete(model))
    return kept


async def lose_the_key(sessions) -> list:
    """Both of the key's tables emptied, as a database writer or a rewind leaves them."""
    return await lose(sessions, HostedWebhookKeyMarker, HostedWebhookKeyWrap)


async def restore(sessions, kept) -> None:
    async with sessions.begin() as db:
        for model in {model for model, _values in kept}:
            await db.execute(delete(model))
        for model, values in kept:
            db.add(model(**{name: value for name, value in values.items() if not name.startswith("_")}))


async def a_retained_receipt(sessions, key: bytes = FINGERPRINT_KEY, clock: FakeClock | None = None) -> None:
    """One call accepted under ``key`` and still held: the queue's record that it was
    used, and the fingerprints a retry of that call must match."""
    device = await paired_device(sessions)
    queue = WebhookQueue(sessions, key, clock=clock or FakeClock())
    hook = await queue.register(device.actor, registration())
    await queue.accept(await queue.authenticate(hook.secret), call(), seal)


def unreachable_once(sessions):
    """Sessions whose database cannot be reached the first time it is asked for."""
    failures = [ConnectionError("the database is not reachable yet")]

    def maker():
        if failures:
            raise failures.pop()
        return sessions()

    return maker


SYNTHETIC = b"a synthetic value that no log line and no reply may carry"


def unexpected_failures() -> list[Exception]:
    """Failures nobody reviewed, each carrying ``SYNTHETIC`` in its text the way a
    library or a database driver quotes what it was handling."""
    text = SYNTHETIC.decode()
    failed_insert = OperationalError(
        "INSERT INTO hosted_webhook_key_wraps (ciphertext) VALUES (?)", (SYNTHETIC,), Exception(f"disk I/O error near {text}"),
    )
    return [RuntimeError(f"could not finish with {text}"), ValueError(f"{text} is not valid"), failed_insert]


def type_name(error: Exception) -> str:
    return type(error).__name__


def an_error_calls_it_unexpected(records: list[logging.LogRecord], what: str, failure: Exception) -> bool:
    """Whether an error-level line says ``what`` met ``failure`` unexpectedly, by its
    type: a bug must be loud and must not read as a refusal somebody reviewed."""
    said = f"{what}: unexpected {type_name(failure)} "
    return any(record.levelno == logging.ERROR and record.getMessage().startswith(said) for record in records)


class FailingKeyStore:
    """Stands where an app keeps its key store and fails every read with ``error``."""

    def __init__(self, error: Exception):
        self._error = error

    async def key(self) -> bytes:
        raise self._error

    async def existing_key(self) -> bytes | None:
        raise self._error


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
