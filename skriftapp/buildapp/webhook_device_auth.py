"""Device-signed webhook management requests.

A bridge signs each request with its paired Ed25519 identity key as a compact JWS
(``bridge_http_proofs``, purpose ``webhook-device``). Besides the shared claims the
proof binds the HTTP method (``htm``), the exact request path (``htu``, under
``/api/devices/{id}/webhooks``) and the SHA-256 of the exact body bytes
(``body_sha256``, unpadded base64url). An optional ``epoch`` claim must equal the
device's current ``authorization_epoch``. Each ``jti`` is spent once.

The device row stays locked until the caller's transaction ends: commit before
calling the queue, which takes its own locks and re-checks the pairing.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
from datetime import datetime
from uuid import UUID

from buildapp.bridge_http_auth import _record_replay, current_device, refuse
from buildapp.bridge_http_proofs import audience, verify
from buildapp.webhook_queue_scope import DeviceActor

PURPOSE = "webhook-device"


def body_sha256(body: bytes) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(body).digest()).rstrip(b"=").decode()


def _within_webhook_routes(path: str, device_id: UUID) -> bool:
    root = audience("https://x.invalid", PURPOSE, str(device_id)).removeprefix("https://x.invalid")
    return path == root or path.startswith(root + "/")


def _binds_request(claims: dict, device, method: str, path: str, body: bytes) -> bool:
    expected = (method, path, body_sha256(body))
    signed = (claims.get("htm"), claims.get("htu"), claims.get("body_sha256"))
    if not all(isinstance(value, str) for value in signed):
        return False
    epoch = claims.get("epoch", device.authorization_epoch)
    return (
        all(hmac.compare_digest(a, b) for a, b in zip(signed, expected))
        and type(epoch) is int
        and epoch == device.authorization_epoch
    )


async def authenticate_device_request(
    db, *, device_id: UUID, proof: str, method: str, path: str, body: bytes, issuer: str, now: datetime,
) -> DeviceActor:
    """The device this request was signed by, at its current pairing epoch.

    Raises ``NotAuthorizedException`` for anything else, before spending the proof."""
    if not _within_webhook_routes(path, device_id):
        refuse()
    device = await current_device(db, device_id)
    claims = verify(proof, device, PURPOSE, issuer, now)
    if not _binds_request(claims, device, method, path, body):
        refuse()
    await _record_replay(db, device, claims, now)
    return DeviceActor(device.id, device.authorization_epoch, pairing_created_at=device.created_at)
