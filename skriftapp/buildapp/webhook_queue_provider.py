"""One hosted webhook queue per app, keyed by the app's own fingerprint key.

The key is made on first use and kept wrapped in the app's database
(``webhook_fingerprint_key``), so every replica and every restart builds the same
queue with no deployment step. The key is read on every call: when it cannot be
read no queue is returned. A running app's key never changes under it
(``webhook_fingerprint_key`` refuses that), so its queue is built once.

What is written about a queue that could not be built is ``said_of`` the failure:
the reviewed text of a ``KeyUnavailable``, which names what is wrong and never a
key, a secret or a stored value, and for any other failure its type alone. A
database driver or a library may quote what it was handling, so that text goes to
no log and no reply.
"""

from __future__ import annotations

import hmac
import logging
import os
from dataclasses import dataclass, field

from advanced_alchemy.extensions.litestar import SQLAlchemyPlugin
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.build_channel import provide_build_channel
from buildapp.webhook_fingerprint_key import ROTATION_SECRET_ENV, FingerprintKeyStore, KeyUnavailable
from buildapp.webhook_queue import WebhookQueue

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class KeyedQueue:
    """A queue with the key it was built on."""

    key: bytes = field(repr=False)
    queue: WebhookQueue


def said_of(failure: BaseException) -> str:
    """All that may be logged about why no queue was built."""
    if isinstance(failure, KeyUnavailable):
        return str(failure)
    return f"unexpected {type(failure).__name__} (its text is not logged)"


def app_secrets() -> tuple[bytes, ...]:
    """The app secrets a wrap may be made under: ``SECRET_KEY`` first, then, during a
    rotation, the secret on the other side of it. One that is unset, empty or the same
    secret again adds nothing."""
    from skrift.config import get_settings

    try:
        secret = get_settings().secret_key
    except (Exception, SystemExit):  # noqa: BLE001 - skrift exits on a config it cannot load, quoting it
        secret = ""
    if not secret:
        raise KeyUnavailable("the app secret (SECRET_KEY) is not set")
    other = os.environ.get(ROTATION_SECRET_ENV, "")
    configured = (secret,) if other in ("", secret) else (secret, other)
    return tuple(value.encode() for value in configured)


def app_session_maker(app) -> async_sessionmaker[AsyncSession]:
    """The maker ``app`` itself was built over. An app keeps it on ``app.state``, under
    a key advanced_alchemy renames for every config after the first in a process, so it
    is read back through the app's own plugin config rather than a fixed name. The
    test apps set ``session_maker_class`` directly and have no plugin."""
    maker = getattr(app.state, "session_maker_class", None)
    if maker is None:
        config = app.plugins.get(SQLAlchemyPlugin).config[0]
        maker = app.state[config.session_maker_app_state_key]
    return maker


def key_store_for_app(app) -> FingerprintKeyStore:
    """Built once per app and kept on ``app.state.webhook_key_store``."""
    store = getattr(app.state, "webhook_key_store", None)
    if store is None:
        store = FingerprintKeyStore(app_session_maker(app), app_secrets(), environment=provide_build_channel())
        app.state.webhook_key_store = store
    return store


async def open_existing_key(app) -> None:
    """At startup, open the key if one exists: a rotation's second wrap is then written,
    and the wrap versions logged, before any webhook call arrives. This makes no key and
    never stops startup; what it could not do is logged and found again on first use."""
    try:
        await key_store_for_app(app).existing_key()
    except KeyUnavailable as error:
        logger.error("webhook fingerprint key unavailable at startup: %s", said_of(error))
    except Exception as error:  # noqa: BLE001 - e.g. a database not yet migrated; its text is not ours to repeat
        logger.error("webhook fingerprint key not checked at startup: %s", said_of(error))


async def webhook_queue_for_app(app) -> WebhookQueue:
    """The app's queue, built on its key; a queue is never kept for another key.
    Tests may preset ``app.state.webhook_queue``, which is then used as it is."""
    preset = getattr(app.state, "webhook_queue", None)
    if preset is not None:
        return preset
    key = await key_store_for_app(app).key()
    keyed = getattr(app.state, "webhook_keyed_queue", None)
    if keyed is None or not hmac.compare_digest(keyed.key, key):
        keyed = KeyedQueue(key, WebhookQueue(app_session_maker(app), key))
        app.state.webhook_keyed_queue = keyed
    return keyed.queue
