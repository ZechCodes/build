"""The app's one ``WebhookQueue``: Skrift's session maker and the deployed
fingerprint key.

The fingerprint key keys the sender-key and content MACs that deduplicate retries, so
every replica and every restart must use the same one for the whole retention
window. It is deployed as a file (``WEBHOOK_FINGERPRINT_KEY_FILE``) holding a
base64-encoded 32-byte key; it is never generated here. It is independent of hook
credentials, which rotate without changing any lookup.
"""

from __future__ import annotations

import base64
import binascii
import os
from pathlib import Path

from advanced_alchemy.extensions.litestar import SQLAlchemyPlugin
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.webhook_queue import WebhookQueue

KEY_FILE_ENV = "WEBHOOK_FINGERPRINT_KEY_FILE"
KEY_BYTES = 32


def load_fingerprint_key() -> bytes:
    try:
        with Path(os.environ[KEY_FILE_ENV]).open("rb") as stream:
            key = base64.b64decode(stream.read(128).strip(), validate=True)
        if len(key) != KEY_BYTES:
            raise ValueError
    except (KeyError, OSError, ValueError, binascii.Error):
        raise ValueError(f"{KEY_FILE_ENV} must name a file with a base64-encoded 32-byte key") from None
    return key


def app_session_maker(app) -> async_sessionmaker[AsyncSession]:
    """This app's own Skrift session maker. advanced_alchemy renames the state key of
    every config after the first in a process (``session_maker_class_1``, ...), so an
    app without the default key is asked which key its SQLAlchemy plugin used."""
    maker = getattr(app.state, "session_maker_class", None)
    if maker is None:
        config = app.plugins.get(SQLAlchemyPlugin).config[0]
        maker = app.state[config.session_maker_app_state_key]
    return maker


def webhook_queue_for_app(app) -> WebhookQueue:
    """Built once per app and kept on ``app.state.webhook_queue`` (tests may preset it)."""
    queue = getattr(app.state, "webhook_queue", None)
    if queue is None:
        queue = WebhookQueue(app_session_maker(app), load_fingerprint_key())
        app.state.webhook_queue = queue
    return queue
