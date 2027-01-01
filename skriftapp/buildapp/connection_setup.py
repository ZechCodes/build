"""One-use owner approval for a sealed request on an existing bridge connection."""

import re
import secrets
from datetime import timedelta

from buildapp import bridge_http_auth as auth
from buildapp.bridge_http_models import BridgeHttpChallenge
from buildapp.device_transport import pairing_generation

PURPOSE = "connection-setup"


def _binding(device, digest):
    if not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest):
        auth.refuse()
    # The request digest commits to the bridge challenge, session, two
    # ephemeral client keys, and the exact request bytes (including revision).
    return auth.hash_token("\n".join((
        PURPOSE, pairing_generation(device), str(device.owner_user_id),
        device.identity_public_key_b64, device.transport_public_key_b64, digest,
    )))


async def issue(db, device_id, user, client, generation, digest, now):
    device = await auth.current_device(db, device_id)
    if device.owner_user_id != user or pairing_generation(device) != generation:
        auth.refuse()
    await auth._client_active(db, user, client, now)
    await auth._bounded_challenges(
        db,
        (BridgeHttpChallenge.device_id == device.id)
        & (BridgeHttpChallenge.purpose == PURPOSE),
        now, 16,
    )
    token = secrets.token_urlsafe(32)
    approval = BridgeHttpChallenge(
        device_id=device.id, user_id=user, client_binding=client, purpose=PURPOSE,
        nonce=_binding(device, digest), nonce_hash=auth.hash_token(token),
        expires_at=now + timedelta(seconds=30),
    )
    db.add(approval)
    await db.flush()
    return {"challenge_id": str(approval.id), "token": token}


async def consume(db, device_id, proof, issuer, now):
    device = await auth.current_device(db, device_id)
    claims = auth.verify(proof, device, PURPOSE, issuer, now)
    row = await auth._get_challenge(db, claims.get("challenge_id"), PURPOSE)
    if (
        row.device_id != device.id or row.user_id != device.owner_user_id
        or claims.get("generation") != pairing_generation(device)
        or row.nonce != _binding(device, claims.get("digest"))
    ):
        auth.refuse()
    await auth._client_active(db, row.user_id, row.client_binding, now)
    await auth._spend(db, row, claims.get("token"), now)
