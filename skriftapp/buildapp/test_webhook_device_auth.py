"""Device-signed webhook management requests: one proof per request, bound to the
method, path and exact body, verified against the paired identity key."""

import base64
import hashlib
from datetime import timedelta

import pytest
from litestar.exceptions import NotAuthorizedException
from sqlalchemy import func, select

from buildapp.clock import utc_now
from buildapp.models import BridgeHttpReplay
from buildapp.test_bridge_http_auth import ISSUER, paired, signed
from buildapp.webhook_device_auth import PURPOSE, authenticate_device_request
from buildapp.webhook_queue_scope import DeviceActor

pytestmark = pytest.mark.asyncio

BODY = b'{"hook_id":"x"}'


def body_hash(body: bytes) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(body).digest()).rstrip(b"=").decode()


def path_for(device, tail="/hooks"):
    return f"/api/devices/{device.id}/webhooks{tail}"


def proof(key, device, *, method="POST", path=None, body=BODY, **overrides):
    claims = dict(htm=method, htu=path or path_for(device), body_sha256=body_hash(body))
    claims.update(overrides)
    return signed(key, device, PURPOSE, **{k: v for k, v in claims.items() if v is not None})


async def authenticate(db, device, token, *, method="POST", path=None, body=BODY, now=None):
    return await authenticate_device_request(
        db, device_id=device.id, proof=token, method=method, path=path or path_for(device),
        body=body, issuer=ISSUER, now=now or utc_now(),
    )


async def test_a_signed_request_names_the_device_row_at_its_current_epoch(db):
    _, device, key = await paired(db)
    actor = await authenticate(db, device, proof(key, device))
    assert actor == DeviceActor(device.id, device.authorization_epoch, pairing_created_at=device.created_at)


async def test_the_epoch_claim_is_optional_but_must_match_when_present(db):
    _, device, key = await paired(db)
    epoch = device.authorization_epoch
    assert await authenticate(db, device, proof(key, device, epoch=epoch))
    with pytest.raises(NotAuthorizedException):
        await authenticate(db, device, proof(key, device, epoch=epoch + 1))


@pytest.mark.parametrize("change", [
    dict(body=b'{"hook_id":"y"}'),
    dict(method="DELETE"),
    dict(path="/hooks/other"),
])
async def test_a_proof_for_another_method_path_or_body_is_refused(db, change):
    _, device, key = await paired(db)
    token = proof(key, device)
    request = dict(change)
    if "path" in request:
        request["path"] = path_for(device, request["path"])
    with pytest.raises(NotAuthorizedException):
        await authenticate(db, device, token, **request)


async def test_a_path_outside_the_webhook_routes_is_refused_even_if_signed(db):
    _, device, key = await paired(db)
    path = f"/api/devices/{device.id}/hosted-tunnel"
    with pytest.raises(NotAuthorizedException):
        await authenticate(db, device, proof(key, device, path=path), path=path)


async def test_a_proof_is_spent_once(db):
    _, device, key = await paired(db)
    token = proof(key, device)
    await authenticate(db, device, token)
    with pytest.raises(NotAuthorizedException):
        await authenticate(db, device, token)
    assert await db.scalar(select(func.count()).select_from(BridgeHttpReplay)) == 1


async def test_a_proof_for_another_purpose_is_refused(db):
    _, device, key = await paired(db)
    claims = dict(htm="POST", htu=path_for(device), body_sha256=body_hash(BODY))
    token = signed(key, device, "hosted-tunnel-claim", **claims)
    with pytest.raises(NotAuthorizedException):
        await authenticate(db, device, token)


@pytest.mark.parametrize("missing", ["htm", "htu", "body_sha256"])
async def test_every_binding_claim_is_required(db, missing):
    _, device, key = await paired(db)
    with pytest.raises(NotAuthorizedException):
        await authenticate(db, device, proof(key, device, **{missing: None}))


async def test_an_unapproved_device_or_an_expired_proof_is_refused(db):
    _, device, key = await paired(db)
    with pytest.raises(NotAuthorizedException):
        await authenticate(db, device, proof(key, device), now=utc_now() + timedelta(minutes=5))
    device.approved = False
    await db.commit()
    with pytest.raises(NotAuthorizedException):
        await authenticate(db, device, proof(key, device))
