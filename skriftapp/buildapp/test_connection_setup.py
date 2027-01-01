"""A bridge needs both a paired signature and the owner's single-use approval."""

from datetime import timedelta
from uuid import uuid4

import pytest
from litestar.exceptions import NotAuthorizedException

from buildapp import connection_setup as setup
from buildapp.clock import utc_now
from buildapp.device_transport import pairing_generation
from buildapp.test_bridge_http_auth import ISSUER, auth, registered, signed

pytestmark = pytest.mark.asyncio
DIGEST = "ac" * 32


async def test_owner_and_pairing_required(db):
    owner, device, _ = await registered(db)
    generation = pairing_generation(device)
    for user, epoch, digest in [
        (uuid4(), generation, DIGEST),
        (owner, "0" * 64, DIGEST),
        (owner, generation, []),
    ]:
        with pytest.raises(NotAuthorizedException):
            await setup.issue(db, device.id, user, "browser:s", epoch, digest, utc_now())


@pytest.mark.parametrize("change", ["used", "digest", "purpose", "expired", "pairing", "logout", "key", "token"])
async def test_spend_rechecks_authority(db, change):
    owner, device, key = await registered(db)
    now = utc_now()
    ticket = await setup.issue(
        db, device.id, owner, "browser:s", pairing_generation(device), DIGEST, now
    )
    await db.commit()
    ticket["generation"] = pairing_generation(device)

    def proof(**fields):
        return signed(key, device, "connection-setup", **dict(ticket, digest=DIGEST, **fields))

    valid = proof()
    if change == "used":
        await setup.consume(db, device.id, valid, ISSUER, now)
        await db.commit()
        valid = proof()
    elif change == "digest":
        valid = signed(key, device, "connection-setup", **ticket, digest="aa" * 32)
    elif change == "purpose":
        valid = signed(key, device, "registration", **ticket, digest=DIGEST)
    elif change == "expired":
        now += timedelta(seconds=31)
    elif change == "pairing":
        device.authorization_epoch += 1
    elif change == "logout":
        await auth.revoke_client(db, owner, "browser:s", now, sign_out=True)
    elif change == "key":
        device.transport_public_key_b64 = "replaced"
    elif change == "token":
        valid = proof(token="not-issued")
    await db.flush()
    with pytest.raises(NotAuthorizedException):
        await setup.consume(db, device.id, valid, ISSUER, now)
