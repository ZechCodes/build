"""One hosted webhook queue per app, keyed by the app's own fingerprint key.

The key is made on first use and kept wrapped in the app's database
(``webhook_fingerprint_key``), so every replica and every restart builds the same
queue with no deployment step. The key is read on every call: when it cannot be
read no queue is returned, and the error names what is wrong, never a key or a
secret. The queue itself is rebuilt only when the key changes.
"""

from __future__ import annotations

import hmac
from dataclasses import dataclass

from advanced_alchemy.extensions.litestar import SQLAlchemyPlugin
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.build_channel import provide_build_channel
from buildapp.webhook_fingerprint_key import FingerprintKeyStore, KeyUnavailable
from buildapp.webhook_queue import WebhookQueue


@dataclass(frozen=True)
class KeyedQueue:
    """A queue with the key it was built on."""

    key: bytes
    queue: WebhookQueue


def app_secrets() -> tuple[bytes, ...]:
    """The app secrets a wrap may be made under, the current one first."""
    from skrift.config import get_settings

    try:
        secret = get_settings().secret_key
    except Exception:  # noqa: BLE001 - a settings error can quote what it was given
        secret = ""
    if not secret:
        raise KeyUnavailable("the app secret (SECRET_KEY) is not set")
    return (secret.encode(),)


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
    raise NotImplementedError


async def webhook_queue_for_app(app) -> WebhookQueue:
    """The app's queue, built on its key and rebuilt only if that key changes. Tests
    may preset ``app.state.webhook_queue``, which is then used as it is."""
    preset = getattr(app.state, "webhook_queue", None)
    if preset is not None:
        return preset
    key = await key_store_for_app(app).key()
    keyed = getattr(app.state, "webhook_keyed_queue", None)
    if keyed is None or not hmac.compare_digest(keyed.key, key):
        keyed = KeyedQueue(key, WebhookQueue(app_session_maker(app), key))
        app.state.webhook_keyed_queue = keyed
    return keyed.queue
