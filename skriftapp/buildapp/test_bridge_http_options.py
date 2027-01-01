"""A named listener is independent of its siblings and of the old single slot."""

from datetime import timedelta
from uuid import UUID, uuid4

import pytest
from litestar.exceptions import ClientException, NotAuthorizedException

from buildapp import bridge_http_auth as auth, device_transport
from buildapp.bridge_http_models import BridgeHttpFamily
from buildapp.bridge_http_policy import document_origins
from buildapp.clock import utc_now
from buildapp.test_bridge_http_auth import ISSUER, ORIGIN, registered, signed

HOME = "https://192.168.0.42:9443"
WORK = "https://desk.example"
LOGIN = "browser:s"


async def register(db, device, key, option, origin, epoch, previous=None, enabled=True, **extra):
    challenge = await auth.registration_challenge(
        db, device.id, signed(key, device, "registration-challenge"), ISSUER, utc_now(),
    )
    assert challenge["http_options"] is True
    proof = signed(
        key, device, "option-registration" if option else "registration",
        challenge_id=challenge["challenge_id"], nonce=challenge["nonce"],
        origin=origin, endpoint_epoch=epoch, previous_endpoint_epoch=previous, enabled=enabled,
        **({"option_id": option} if option else {}), **extra,
    )
    result = await auth.register_endpoint(db, device.id, proof, ISSUER, utc_now())
    assert result.get("option_id") == option
    return result


async def challenge_for(db, device, option, origin, epoch):
    return await auth.create_discovery(
        db, device.owner_user_id, LOGIN, origin, ISSUER, utc_now(), device_id=device.id,
        option_id=option, endpoint_epoch=epoch, pairing_generation=device_transport.pairing_generation(device),
    )


async def finish(db, device, key, challenge, option, epoch):
    proof = signed(
        key, device, "discovery", challenge_id=challenge["challenge_id"], nonce=challenge["nonce"],
        origin=challenge["origin"], endpoint_epoch=epoch, issuer=ISSUER,
        **({"option_id": option} if option else {}),
    )
    return await auth.complete_discovery(
        db, device.owner_user_id, LOGIN, challenge["challenge_id"], proof, ISSUER, utc_now(),
    )


async def active(db, device, key, grant, option):
    token = grant["access_token"]
    assertion = signed(
        key, device, "introspection", token_hash=auth.hash_token(token),
        **({"option_id": option} if option else {}),
    )
    return (await auth.introspect(db, token, assertion, ISSUER, utc_now()))["active"]


async def renew(db, device, grant):
    return await auth.renew(
        db, device.owner_user_id, LOGIN, device.id, grant["family_id"],
        grant["endpoint_epoch"], ISSUER, utc_now(), option_id=grant.get("option_id"),
    )


@pytest.mark.asyncio
async def test_two_named_routes_and_legacy_keep_independent_grants_even_with_equal_epochs(db):
    user, device, key = await registered(db)
    home, work = str(uuid4()), str(uuid4())
    await register(db, device, key, home, HOME, "one", termination="direct")
    await register(db, device, key, work, WORK, "one", termination="unknown")
    old = await auth.create_discovery(db, user, LOGIN, ORIGIN, ISSUER, utc_now())
    at_home = await challenge_for(db, device, home, HOME, "one")
    at_work = await challenge_for(db, device, work, WORK, "one")
    assert set(await document_origins(db, user, LOGIN, None, utc_now())) == {HOME, WORK, ORIGIN}
    assert at_home["option_id"] == home
    with pytest.raises(NotAuthorizedException):
        await finish(db, device, key, at_home, work, "one")
    first = await finish(db, device, key, at_home, home, "one")
    second = await finish(db, device, key, at_work, work, "one")
    legacy = await finish(db, device, key, old, None, "epoch-one")
    assert first["option_id"] == home and second["option_id"] == work
    assert not await active(db, device, key, first, work)
    assert not await active(db, device, key, first, None)
    assert not await active(db, device, key, legacy, work)
    assert await active(db, device, key, first, home)
    # A pre-options issuer requires an exact issuer-origin match on this field.
    assert (await db.get(BridgeHttpFamily, UUID(first["family_id"]))).issuer != ISSUER
    await register(db, device, key, home, HOME, "two", "one", termination="direct")
    assert not await active(db, device, key, first, home)
    with pytest.raises(NotAuthorizedException):
        await renew(db, device, first)
    assert (await renew(db, device, second))["option_id"] == work
    assert (await renew(db, device, legacy))["origin"] == ORIGIN
    await register(db, device, key, None, ORIGIN, "two", "epoch-one", enabled=False)
    assert not await active(db, device, key, legacy, None)
    assert await active(db, device, key, second, work)
    await auth.revoke_device(db, device.id, utc_now())
    assert not await active(db, device, key, second, work)
    assert not await document_origins(db, user, LOGIN, None, utc_now())


@pytest.mark.asyncio
async def test_discovery_requires_explicit_current_named_option_and_pairing(db):
    user, device, key = await registered(db)
    option = str(uuid4())
    await register(db, device, key, option, HOME, "one")
    unbound = await auth.create_discovery(db, user, LOGIN, HOME, ISSUER, utc_now())
    with pytest.raises(NotAuthorizedException):
        await finish(db, device, key, unbound, option, "one")
    for target, origin, epoch in [(option, WORK, "one"), (option, HOME, "wrong"), ("legacy", HOME, "one")]:
        with pytest.raises(NotAuthorizedException):
            await challenge_for(db, device, target, origin, epoch)
    pending = await challenge_for(db, device, option, HOME, "one")
    await register(db, device, key, option, HOME, "two", "one")
    with pytest.raises(NotAuthorizedException):
        await finish(db, device, key, pending, option, "two")
    fresh = await challenge_for(db, device, option, HOME, "two")
    device.authorization_epoch += 1
    await db.flush()
    with pytest.raises(NotAuthorizedException):
        await finish(db, device, key, fresh, option, "two")


@pytest.mark.asyncio
async def test_duplicate_origin_and_stale_predecessor_cannot_replace_a_sibling(db):
    _, device, key = await registered(db)
    option, other = str(uuid4()), str(uuid4())
    await register(db, device, key, option, HOME, "one")
    for identifier, origin, previous in [
        (other, ORIGIN, None), (other, HOME, None), (option, WORK, None),
        (None, HOME, "epoch-one"),
    ]:
        with pytest.raises(ClientException) as error:
            await register(db, device, key, identifier, origin, "two", previous)
        assert error.value.status_code == 409
    await register(db, device, key, option, HOME, "two", "one", enabled=False)
    await register(db, device, key, other, HOME, "three")
    with pytest.raises(NotAuthorizedException):
        await challenge_for(db, device, option, HOME, "two")
    await challenge_for(db, device, other, HOME, "three")


@pytest.mark.asyncio
async def test_pairing_generation_survives_heartbeat_but_not_new_pairing(db):
    _, device, _ = await registered(db)
    original = device_transport.pairing_generation(device)
    assert len(original) == 64
    device.last_seen_at = utc_now()
    await db.commit()
    await db.refresh(device)
    assert device_transport.pairing_generation(device) == original
    device.authorization_epoch += 1
    assert device_transport.pairing_generation(device) != original
    device.authorization_epoch -= 1
    device.created_at += timedelta(microseconds=1)
    assert device_transport.pairing_generation(device) != original


@pytest.mark.asyncio
async def test_named_registration_cannot_use_legacy_wire_or_reserved_host(db):
    _, device, key = await registered(db)
    option = str(uuid4())
    challenge = await auth.registration_challenge(
        db, device.id, signed(key, device, "registration-challenge"), ISSUER, utc_now(),
    )
    for purpose, fields in [
        ("registration", {"option_id": option}),
        ("option-registration", {}),
        ("option-registration", {"option_id": None}),
        ("option-registration", {"option_id": "legacy"}),
    ]:
        proof = signed(
            key, device, purpose, challenge_id=challenge["challenge_id"], nonce=challenge["nonce"],
            origin=HOME, endpoint_epoch="two", previous_endpoint_epoch="epoch-one",
            enabled=True, **fields,
        )
        with pytest.raises(NotAuthorizedException):
            await auth.register_endpoint(db, device.id, proof, ISSUER, utc_now())
    with pytest.raises(NotAuthorizedException):
        await register(db, device, key, option, f"https://b-{'a' * 32}.builduser.net", "one")
    with pytest.raises(NotAuthorizedException):
        await register(db, device, key, option, HOME, "one", termination="treat-as-direct")
    assert (await auth._endpoint(db, device.id)).origin == ORIGIN


@pytest.mark.asyncio
async def test_legacy_worker_cannot_carry_direct_declaration_to_another_origin_or_epoch(db):
    _, device, key = await registered(db)
    await register(db, device, key, None, ORIGIN, "two", "epoch-one", termination="direct")
    endpoint = await auth._endpoint(db, device.id)
    async def current():
        return await device_transport.http_endpoints(db, device, endpoint)
    assert (await current())[0]["termination"] == "direct"
    endpoint.origin = HOME
    await db.flush()
    assert (await current())[0]["termination"] == "unknown"
    endpoint.origin = ORIGIN
    endpoint.endpoint_epoch = "three"
    await db.flush()
    assert (await current())[0]["termination"] == "unknown"


@pytest.mark.asyncio
async def test_disable_revokes_bound_discovery_without_retiring_sibling(db):
    user, device, key = await registered(db)
    option = str(uuid4())
    await register(db, device, key, option, HOME, "one")
    home = await challenge_for(db, device, option, HOME, "one")
    sibling = await challenge_for(db, device, "legacy", ORIGIN, "epoch-one")
    await register(db, device, key, option, HOME, "two", "one", enabled=False)
    assert await document_origins(db, user, LOGIN, home["challenge_id"], utc_now()) == [ORIGIN]
    with pytest.raises(NotAuthorizedException):
        await auth.pending_discovery(db, user, LOGIN, home["challenge_id"], ISSUER, utc_now())
    assert await auth.pending_discovery(db, user, LOGIN, sibling["challenge_id"], ISSUER, utc_now()) == sibling


@pytest.mark.asyncio
async def test_older_worker_reusing_the_origin_never_inherits_direct_trust(db):
    _, device, key = await registered(db)
    option = str(uuid4())
    await register(db, device, key, option, HOME, "one", termination="direct")
    home = await challenge_for(db, device, option, HOME, "one")
    granted = await finish(db, device, key, home, option, "one")
    # Simulate a single-slot worker writing the same origin without consulting the new table.
    legacy = await auth._endpoint(db, device.id)
    legacy.origin, legacy.endpoint_epoch = HOME, "one"
    await db.flush()
    endpoints = await device_transport.http_endpoints(db, device, legacy)
    assert [(item["option_id"], item["termination"]) for item in endpoints] == [("legacy", "unknown")]
    assert not await active(db, device, key, granted, option)
    with pytest.raises(NotAuthorizedException):
        await renew(db, device, granted)


@pytest.mark.asyncio
async def test_trust_change_requires_new_epoch_and_repair_invalidates_pending_registration(db):
    _, device, key = await registered(db)
    option = str(uuid4())
    await register(db, device, key, option, HOME, "one")
    with pytest.raises(NotAuthorizedException):
        await register(db, device, key, option, HOME, "one", "one", termination="direct")
    challenge = await auth.registration_challenge(
        db, device.id, signed(key, device, "registration-challenge"), ISSUER, utc_now(),
    )
    proof = signed(
        key, device, "option-registration", challenge_id=challenge["challenge_id"],
        nonce=challenge["nonce"], origin=HOME, option_id=option, endpoint_epoch="two",
        previous_endpoint_epoch="one", enabled=True,
    )
    device.authorization_epoch += 1
    await db.flush()
    with pytest.raises(NotAuthorizedException):
        await auth.register_endpoint(db, device.id, proof, ISSUER, utc_now())
