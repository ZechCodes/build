"""Account and endpoint authority is established from paired keys, never URL input."""

import base64
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from litestar.exceptions import ClientException, NotAuthorizedException

from buildapp import bridge_http_auth as auth
from buildapp.clock import utc_now
from buildapp.db_test_support import add_account, add_member
from buildapp.models import Device, BridgeHttpClient

ISSUER = "https://app.example"
ORIGIN = "https://bridge.example:8443"


async def paired(db, email="owner@example.com"):
    user = await add_account(db, email)
    await add_member(db, user, email)
    key = Ed25519PrivateKey.generate()
    device = Device(
        name="Laptop",
        owner_user_id=user,
        approved=True,
        identity_public_key_b64=base64.b64encode(
            key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode(),
        transport_public_key_b64="unused",
    )
    db.add(device)
    await db.commit()
    return user, device, key


def signed(key, device, purpose, **fields):
    now = int(utc_now().timestamp())
    audience = auth.audience(ISSUER, purpose, str(device.id))
    claims = dict(
        iss=str(device.id),
        sub=str(device.id),
        aud=audience,
        iat=now,
        exp=now + 30,
        jti=str(uuid4()),
        **fields,
    )
    return jwt.encode(
        claims, key, algorithm="EdDSA", headers={"typ": auth.TYPES[purpose]}
    )


async def registered(db, email="owner@example.com"):
    user, device, key = await paired(db, email)
    # Unit-service identities represent logins already completed by the supported
    # authentication hook. No service call may invent a new browser identity.
    db.add_all(
        [
            BridgeHttpClient(user_id=user, binding_hash=auth.hash_token(binding))
            for binding in (
                "browser:s",
                "browser:session-one",
                "browser:another-session",
                "browser:client",
                "browser:fresh",
                "browser:session",
                "browser:changed-key",
            )
        ]
    )
    await db.flush()
    challenge = await auth.registration_challenge(
        db, device.id, signed(key, device, "registration-challenge"), ISSUER, utc_now()
    )
    proof = signed(
        key,
        device,
        "registration",
        challenge_id=challenge["challenge_id"],
        nonce=challenge["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        previous_endpoint_epoch=None,
        enabled=True,
    )
    await auth.register_endpoint(db, device.id, proof, ISSUER, utc_now())
    await db.commit()
    return user, device, key


@pytest.mark.asyncio
async def test_registration_confirmation_is_identical_and_cannot_overwrite_disable(db):
    _, device, key = await registered(db)

    async def register(epoch, previous, enabled, *, candidates=None):
        challenge = await auth.registration_challenge(
            db,
            device.id,
            signed(key, device, "registration-challenge"),
            ISSUER,
            utc_now(),
        )
        proof = signed(
            key,
            device,
            "registration",
            challenge_id=challenge["challenge_id"],
            nonce=challenge["nonce"],
            origin=ORIGIN,
            endpoint_epoch=epoch,
            enabled=enabled,
            **(
                {"previous_endpoint_epochs": candidates}
                if candidates is not None
                else {"previous_endpoint_epoch": previous}
            ),
        )
        return await auth.register_endpoint(db, device.id, proof, ISSUER, utc_now())

    confirmed = await register(
        "epoch-one", None, True, candidates=["epoch-one"]
    )
    assert confirmed["enabled"] is True
    disabled = await register(
        "epoch-two", None, False, candidates=["uncertain-local", "epoch-one", "epoch-two"]
    )
    assert disabled["enabled"] is False

    with pytest.raises(ClientException) as stale:
        await register("epoch-one", "epoch-one", True)
    assert stale.value.status_code == 409
    with pytest.raises(NotAuthorizedException):
        await register("epoch-two", "epoch-two", True)
    endpoint = await auth._endpoint(db, device.id)
    assert (endpoint.endpoint_epoch, endpoint.enabled) == ("epoch-two", False)


@pytest.mark.parametrize(
    "claims",
    [
        {"previous_endpoint_epochs": []},
        {"previous_endpoint_epochs": [f"epoch-{index}" for index in range(9)]},
        {"previous_endpoint_epochs": ["duplicate", "duplicate"]},
        {"previous_endpoint_epochs": "not-a-list"},
        {"previous_endpoint_epochs": [False]},
        {
            "previous_endpoint_epoch": "singular",
            "previous_endpoint_epochs": ["plural"],
        },
    ],
)
def test_registration_predecessor_candidates_are_strict_and_bounded(claims):
    with pytest.raises(NotAuthorizedException):
        auth._registration_predecessors(claims)


def test_registration_predecessors_retain_legacy_singular_claims():
    assert auth._registration_predecessors(
        {"previous_endpoint_epoch": "legacy"}
    ) == ["legacy"]
    assert auth._registration_predecessors(
        {"previous_endpoint_epochs": ["uncertain", "acknowledged", "desired"]}
    ) == ["uncertain", "acknowledged", "desired"]


@pytest.mark.asyncio
async def test_discovery_mints_targeted_token_and_refresh_keeps_family(db):
    user, device, key = await registered(db)
    challenge = await auth.create_discovery(
        db, user, "browser:session-one", ORIGIN, ISSUER, utc_now()
    )
    proof = signed(
        key,
        device,
        "discovery",
        challenge_id=challenge["challenge_id"],
        nonce=challenge["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        issuer=ISSUER,
    )
    minted = await auth.complete_discovery(
        db,
        user,
        "browser:session-one",
        challenge["challenge_id"],
        proof,
        ISSUER,
        utc_now(),
    )
    assertion = signed(
        key, device, "introspection", token_hash=auth.hash_token(minted["access_token"])
    )
    result = await auth.introspect(
        db, minted["access_token"], assertion, ISSUER, utc_now()
    )
    assert result["active"] is True
    assert result["account_id"] == str(user)
    assert result["origin"] == ORIGIN
    refreshed = await auth.renew(
        db,
        user,
        "browser:session-one",
        device.id,
        minted["family_id"],
        "epoch-one",
        ISSUER,
        utc_now(),
    )
    assert refreshed["family_id"] == minted["family_id"]
    assert refreshed["access_token"] != minted["access_token"]
    with pytest.raises(NotAuthorizedException):
        await auth.renew(
            db,
            user,
            "browser:another-session",
            device.id,
            minted["family_id"],
            "epoch-one",
            ISSUER,
            utc_now(),
        )


@pytest.mark.asyncio
async def test_forwarded_proof_cross_account_and_replays_are_refused(db):
    user, device, key = await registered(db)
    challenge = await auth.create_discovery(
        db, user, "browser:s", "https://evil.example", ISSUER, utc_now()
    )
    proof = signed(
        key,
        device,
        "discovery",
        challenge_id=challenge["challenge_id"],
        nonce=challenge["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        issuer=ISSUER,
    )
    with pytest.raises(NotAuthorizedException):
        await auth.complete_discovery(
            db, user, "browser:s", challenge["challenge_id"], proof, ISSUER, utc_now()
        )
    challenge = await auth.create_discovery(
        db, user, "browser:s", ORIGIN, ISSUER, utc_now()
    )
    proof = signed(
        key,
        device,
        "discovery",
        challenge_id=challenge["challenge_id"],
        nonce=challenge["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        issuer=ISSUER,
    )
    with pytest.raises(NotAuthorizedException):
        await auth.complete_discovery(
            db,
            uuid4(),
            "browser:s",
            challenge["challenge_id"],
            proof,
            ISSUER,
            utc_now(),
        )
    await auth.complete_discovery(
        db, user, "browser:s", challenge["challenge_id"], proof, ISSUER, utc_now()
    )
    with pytest.raises(NotAuthorizedException):
        await auth.complete_discovery(
            db, user, "browser:s", challenge["challenge_id"], proof, ISSUER, utc_now()
        )


@pytest.mark.parametrize(
    "value",
    [
        "http://host",
        "https://user@host",
        "https://host/a",
        "https://host?x",
        "https://host.",
        "https://127.1",
        "https://[fe80::1%25eth0]",
        "https://host\r\nX: y",
    ],
)
def test_origin_rejects_ambiguous_or_header_input(value):
    with pytest.raises(ValueError):
        auth.canonical_origin(value)


def test_origin_canonicalizes_without_fetching():
    assert auth.canonical_origin("https://EXAMPLE.com:443/") == "https://example.com"
    assert auth.canonical_origin("https://[::1]:8443") == "https://[::1]:8443"


@pytest.mark.asyncio
async def test_browser_logout_invalidates_issued_token_and_family(db):
    user, device, key = await registered(db)
    challenge = await auth.create_discovery(
        db, user, "browser:s", ORIGIN, ISSUER, utc_now()
    )
    proof = signed(
        key,
        device,
        "discovery",
        challenge_id=challenge["challenge_id"],
        nonce=challenge["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        issuer=ISSUER,
    )
    minted = await auth.complete_discovery(
        db, user, "browser:s", challenge["challenge_id"], proof, ISSUER, utc_now()
    )
    await auth.revoke_client(db, user, "browser:s", utc_now())
    assertion = signed(
        key, device, "introspection", token_hash=auth.hash_token(minted["access_token"])
    )
    assert await auth.introspect(
        db, minted["access_token"], assertion, ISSUER, utc_now()
    ) == {"active": False}
    with pytest.raises(NotAuthorizedException):
        await auth.renew(
            db,
            user,
            "browser:s",
            device.id,
            minted["family_id"],
            "epoch-one",
            ISSUER,
            utc_now() + timedelta(minutes=6),
        )


@pytest.mark.asyncio
async def test_logged_out_binding_cannot_start_fresh_discovery(db):
    user, _, _ = await registered(db)
    await auth.revoke_client(db, user, "browser:logged-out-session", utc_now())
    with pytest.raises(NotAuthorizedException):
        await auth.create_discovery(
            db, user, "browser:logged-out-session", ORIGIN, ISSUER, utc_now()
        )


@pytest.mark.asyncio
async def test_introspection_assertion_replay_cannot_be_reused(db):
    user, device, key = await registered(db)
    pending = await auth.create_discovery(
        db, user, "browser:s", ORIGIN, ISSUER, utc_now()
    )
    proof = signed(
        key,
        device,
        "discovery",
        challenge_id=pending["challenge_id"],
        nonce=pending["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        issuer=ISSUER,
    )
    token = (
        await auth.complete_discovery(
            db, user, "browser:s", pending["challenge_id"], proof, ISSUER, utc_now()
        )
    )["access_token"]
    assertion = signed(key, device, "introspection", token_hash=auth.hash_token(token))
    assert (await auth.introspect(db, token, assertion, ISSUER, utc_now()))["active"]
    with pytest.raises(NotAuthorizedException):
        await auth.introspect(db, token, assertion, ISSUER, utc_now())


@pytest.mark.asyncio
async def test_desktop_parent_expiry_and_revocation_cap_the_family(db):
    from skrift.db.services import oauth2_service

    user, device, key = await registered(db)
    parent_exp = int(utc_now().timestamp()) + 60
    parent_jti = "a" * 32
    client = f"desktop:{parent_jti}:{parent_exp}"
    pending = await auth.create_discovery(db, user, client, ORIGIN, ISSUER, utc_now())
    proof = signed(
        key,
        device,
        "discovery",
        challenge_id=pending["challenge_id"],
        nonce=pending["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        issuer=ISSUER,
    )
    minted = await auth.complete_discovery(
        db, user, client, pending["challenge_id"], proof, ISSUER, utc_now()
    )
    assert minted["expires_at"] == parent_exp
    await oauth2_service.revoke_token(
        db, parent_jti, "access", datetime.fromtimestamp(parent_exp, timezone.utc)
    )
    assertion = signed(
        key, device, "introspection", token_hash=auth.hash_token(minted["access_token"])
    )
    assert await auth.introspect(
        db, minted["access_token"], assertion, ISSUER, utc_now()
    ) == {"active": False}
    with pytest.raises(NotAuthorizedException):
        await auth.renew(
            db,
            user,
            client,
            device.id,
            minted["family_id"],
            "epoch-one",
            ISSUER,
            utc_now(),
        )


def test_idna_origin_and_empty_port_are_unambiguous():
    assert auth.canonical_origin("https://faß.de") == "https://xn--fa-hia.de"
    with pytest.raises(ValueError):
        auth.canonical_origin("https://example.com:")


@pytest.mark.asyncio
async def test_suspended_account_cannot_mint_or_verify_endpoint(db):
    from skrift.db.models.user import User

    user, device, key = await registered(db)
    (await db.get(User, user)).is_active = False
    await db.flush()
    with pytest.raises(NotAuthorizedException):
        await auth.create_discovery(db, user, "browser:s", ORIGIN, ISSUER, utc_now())
    with pytest.raises(NotAuthorizedException):
        await auth.registration_challenge(
            db,
            device.id,
            signed(key, device, "registration-challenge"),
            ISSUER,
            utc_now(),
        )


@pytest.mark.asyncio
async def test_endpoint_change_and_alpha_revoke_cannot_renew_old_family(db):
    from buildapp.models import BridgeHttpFamily, Invite
    from sqlalchemy import select

    user, device, key = await registered(db)
    pending = await auth.create_discovery(
        db, user, "browser:s", ORIGIN, ISSUER, utc_now()
    )
    proof = signed(
        key,
        device,
        "discovery",
        challenge_id=pending["challenge_id"],
        nonce=pending["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        issuer=ISSUER,
    )
    minted = await auth.complete_discovery(
        db, user, "browser:s", pending["challenge_id"], proof, ISSUER, utc_now()
    )
    challenge = await auth.registration_challenge(
        db, device.id, signed(key, device, "registration-challenge"), ISSUER, utc_now()
    )
    proof = signed(
        key,
        device,
        "registration",
        challenge_id=challenge["challenge_id"],
        nonce=challenge["nonce"],
        origin="https://new.example",
        endpoint_epoch="epoch-two",
        previous_endpoint_epoch="epoch-one",
        enabled=True,
    )
    await auth.register_endpoint(db, device.id, proof, ISSUER, utc_now())
    assert (
        await db.get(BridgeHttpFamily, UUID(minted["family_id"]))
    ).revoked_at is not None
    with pytest.raises(NotAuthorizedException):
        await auth.renew(
            db,
            user,
            "browser:s",
            device.id,
            minted["family_id"],
            "epoch-one",
            ISSUER,
            utc_now(),
        )
    invite = await db.scalar(select(Invite).where(Invite.redeemed_by == user))
    invite.revoked_at = utc_now()
    await db.flush()
    with pytest.raises(NotAuthorizedException):
        await auth.create_discovery(
            db, user, "browser:fresh", "https://new.example", ISSUER, utc_now()
        )


@pytest.mark.asyncio
async def test_other_owned_device_cannot_introspect_target_token(db):
    user, device, key = await registered(db)
    pending = await auth.create_discovery(
        db, user, "browser:s", ORIGIN, ISSUER, utc_now()
    )
    proof = signed(
        key,
        device,
        "discovery",
        challenge_id=pending["challenge_id"],
        nonce=pending["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        issuer=ISSUER,
    )
    minted = await auth.complete_discovery(
        db, user, "browser:s", pending["challenge_id"], proof, ISSUER, utc_now()
    )
    other_key = Ed25519PrivateKey.generate()
    other = Device(
        name="Other",
        approved=True,
        owner_user_id=user,
        identity_public_key_b64=base64.b64encode(
            other_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode(),
        transport_public_key_b64="unused",
    )
    db.add(other)
    await db.flush()
    assertion = signed(
        other_key,
        other,
        "introspection",
        token_hash=auth.hash_token(minted["access_token"]),
    )
    assert await auth.introspect(
        db, minted["access_token"], assertion, ISSUER, utc_now()
    ) == {"active": False}


@pytest.mark.asyncio
async def test_replay_budget_refuses_instead_of_evicting_live_guards(db):
    from buildapp.models import BridgeHttpReplay
    from litestar.exceptions import TooManyRequestsException

    _, device, key = await registered(db)
    db.add_all(
        [
            BridgeHttpReplay(
                device_id=device.id,
                jti=str(uuid4()),
                expires_at=utc_now() + timedelta(seconds=35),
            )
            for _ in range(1024)
        ]
    )
    await db.flush()
    raw = "bhttp_" + "x" * 43
    assertion = signed(key, device, "introspection", token_hash=auth.hash_token(raw))
    with pytest.raises(TooManyRequestsException):
        await auth.introspect(db, raw, assertion, ISSUER, utc_now())


@pytest.mark.parametrize(
    "value", ["https://[::1]suffix", "https://[::1]:", "https://１２７.０.０.１"]
)
def test_origin_rejects_malformed_authority_and_mapped_ip_aliases(value):
    with pytest.raises(ValueError):
        auth.canonical_origin(value)


async def mint_for_client(db, user, device, key, binding):
    pending = await auth.create_discovery(db, user, binding, ORIGIN, ISSUER, utc_now())
    proof = signed(
        key,
        device,
        "discovery",
        challenge_id=pending["challenge_id"],
        nonce=pending["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        issuer=ISSUER,
    )
    return await auth.complete_discovery(
        db, user, binding, pending["challenge_id"], proof, ISSUER, utc_now()
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("authority_change", ["account-suspension", "membership-revoke"])
async def test_issued_token_and_family_refused_after_authority_change(db, authority_change):
    from skrift.db.models.user import User
    from sqlalchemy import select

    from buildapp.models import Invite

    user, device, key = await registered(db)
    binding = "browser:session-one"
    minted = await mint_for_client(db, user, device, key, binding)
    token = minted["access_token"]

    async def introspect(now):
        assertion = signed(key, device, "introspection", token_hash=auth.hash_token(token))
        return await auth.introspect(db, token, assertion, ISSUER, now)

    assert (await introspect(utc_now()))["active"] is True

    if authority_change == "account-suspension":
        (await db.get(User, user)).is_active = False
    else:
        invite = await db.scalar(select(Invite).where(Invite.redeemed_by == user))
        invite.revoked_at = utc_now()
    await db.commit()

    now = utc_now()
    assert now.timestamp() < minted["expires_at"]
    with pytest.raises(NotAuthorizedException):
        await introspect(now)
    with pytest.raises(NotAuthorizedException):
        await auth.renew(
            db, user, binding, device.id, minted["family_id"], "epoch-one", ISSUER, now
        )


@pytest.mark.asyncio
async def test_discovery_completion_refuses_a_different_live_browser_binding(db):
    user, device, key = await registered(db)
    binding = "browser:session-one"
    pending = await auth.create_discovery(db, user, binding, ORIGIN, ISSUER, utc_now())
    proof = signed(
        key,
        device,
        "discovery",
        challenge_id=pending["challenge_id"],
        nonce=pending["nonce"],
        origin=ORIGIN,
        endpoint_epoch="epoch-one",
        issuer=ISSUER,
    )

    with pytest.raises(NotAuthorizedException):
        await auth.complete_discovery(
            db,
            user,
            "browser:another-session",
            pending["challenge_id"],
            proof,
            ISSUER,
            utc_now(),
        )
    minted = await auth.complete_discovery(
        db, user, binding, pending["challenge_id"], proof, ISSUER, utc_now()
    )
    assert minted["account_id"] == str(user)


@pytest.mark.asyncio
async def test_two_same_account_desktop_issuances_isolate_logout_and_rotation(db):
    user, device, key = await registered(db)
    exp = int(utc_now().timestamp()) + 600
    first_binding, second_binding = (
        f"desktop:{'a' * 32}:{exp}",
        f"desktop:{'b' * 32}:{exp}",
    )
    first = await mint_for_client(db, user, device, key, first_binding)
    second = await mint_for_client(db, user, device, key, second_binding)
    browser = await mint_for_client(db, user, device, key, "browser:session")
    with pytest.raises(NotAuthorizedException):
        await auth.renew(
            db,
            user,
            second_binding,
            device.id,
            first["family_id"],
            "epoch-one",
            ISSUER,
            utc_now(),
        )
    await auth.revoke_client(db, user, first_binding, utc_now())
    for minted, expected in ((first, False), (second, True), (browser, True)):
        assertion = signed(
            key,
            device,
            "introspection",
            token_hash=auth.hash_token(minted["access_token"]),
        )
        assert (
            await auth.introspect(
                db, minted["access_token"], assertion, ISSUER, utc_now()
            )
        )["active"] is expected
    renewed = await auth.renew(
        db,
        user,
        second_binding,
        device.id,
        second["family_id"],
        "epoch-one",
        ISSUER,
        utc_now(),
    )
    assert renewed["family_id"] == second["family_id"]
    assert browser["expires_at"] >= int(utc_now().timestamp()) + 298


@pytest.mark.asyncio
async def test_desktop_near_expiry_parent_has_no_authorization_grace(db):
    user, device, key = await registered(db)
    exp = int(utc_now().timestamp()) + 2
    binding = f"desktop:{'c' * 32}:{exp}"
    minted = await mint_for_client(db, user, device, key, binding)
    assert minted["expires_at"] == exp
    exact_deadline = datetime.fromtimestamp(exp, timezone.utc)
    with pytest.raises(NotAuthorizedException):
        await auth.renew(
            db,
            user,
            binding,
            device.id,
            minted["family_id"],
            "epoch-one",
            ISSUER,
            exact_deadline,
        )
    assertion = signed(
        key, device, "introspection", token_hash=auth.hash_token(minted["access_token"])
    )
    assert await auth.introspect(
        db, minted["access_token"], assertion, ISSUER, exact_deadline
    ) == {"active": False}


@pytest.mark.asyncio
async def test_two_unreachable_saved_devices_in_two_tabs_leave_add_by_url_available(db):
    from litestar.exceptions import TooManyRequestsException

    user, reachable, key = await registered(db)
    devices = []
    for email in ("down-one@example.com", "down-two@example.com"):
        _, device, _ = await registered(db, email)
        device.owner_user_id = user
        devices.append(device)
    await db.commit()

    binding = "browser:session-one"
    now = utc_now()
    allocated = {device.id: set() for device in devices}
    rate_limited = 0
    for retry in range(6):
        # Two tabs share the authenticated browser binding. The down bridges
        # never answer the proof request, so no challenge can be completed.
        for device in (devices[0], devices[1], devices[0]):
            try:
                saved = await auth.create_discovery(
                    db, user, binding, ORIGIN, ISSUER, now + timedelta(seconds=10 * retry),
                    device_id=device.id,
                )
                allocated[device.id].add(saved["challenge_id"])
            except TooManyRequestsException:
                rate_limited += 1
            await db.commit()

    # The user and a third, healthy saved bridge can still obtain authority.
    manual = await mint_for_client(db, user, reachable, key, binding)
    healthy = await auth.create_discovery(
        db, user, binding, ORIGIN, ISSUER, utc_now(), device_id=reachable.id
    )
    assert manual["device_id"] == healthy["device_id"] == str(reachable.id)
    assert rate_limited == 0
    assert all(len(pending) == 1 for pending in allocated.values())


@pytest.mark.asyncio
async def test_saved_address_discovery_refuses_another_owned_bridge(db):
    from sqlalchemy import func, select
    from buildapp.models import BridgeHttpFamily

    user, device, key = await registered(db)
    _, other, other_key = await registered(db, "other@example.com")
    other.owner_user_id = user
    await db.flush()
    other_endpoint = await auth._endpoint(db, other.id)
    other_endpoint.user_id = user
    await db.commit()
    binding = "browser:session-one"
    pending = await auth.create_discovery(
        db, user, binding, ORIGIN, ISSUER, utc_now(), device_id=device.id
    )
    assert pending["device_id"] == str(device.id)

    async def complete(signer, target):
        proof = signed(
            signer, target, "discovery", challenge_id=pending["challenge_id"],
            nonce=pending["nonce"], origin=ORIGIN, endpoint_epoch="epoch-one", issuer=ISSUER,
        )
        return await auth.complete_discovery(
            db, user, binding, pending["challenge_id"], proof, ISSUER, utc_now()
        )

    with pytest.raises(ClientException) as wrong_device:
        await complete(other_key, other)
    assert wrong_device.value.status_code == 409
    assert await db.scalar(select(func.count()).select_from(BridgeHttpFamily)) == 0
    assert (await complete(key, device))["device_id"] == str(device.id)


@pytest.mark.asyncio
async def test_browser_family_survives_bearer_cleanup_but_not_login_rotation(db):
    from sqlalchemy import func, select
    from buildapp.models import BridgeHttpToken

    user, device, key = await registered(db)
    binding = "browser:session-one"
    minted = await mint_for_client(db, user, device, key, binding)
    later = datetime.fromtimestamp(minted["expires_at"], timezone.utc) + timedelta(
        hours=23
    )
    identity = (device.id, minted["family_id"], "epoch-one", ISSUER, later)

    renewed = await auth.renew(db, user, binding, *identity)
    assert renewed["family_id"] == minted["family_id"]
    assert renewed["access_token"] != minted["access_token"]
    assert await db.scalar(select(func.count()).select_from(BridgeHttpToken)) == 1
    with pytest.raises(NotAuthorizedException):
        await auth.renew(db, user, "browser:another-session", *identity)


@pytest.mark.asyncio
async def test_orderly_bridge_shutdown_revokes_family_across_same_policy_restart(db):
    from buildapp.models import BridgeHttpFamily

    user, device, key = await registered(db)
    binding = "browser:session-one"
    minted = await mint_for_client(db, user, device, key, binding)

    async def register(epoch, previous, enabled):
        challenge = await auth.registration_challenge(
            db, device.id, signed(key, device, "registration-challenge"),
            ISSUER, utc_now(),
        )
        proof = signed(
            key,
            device,
            "registration",
            challenge_id=challenge["challenge_id"],
            nonce=challenge["nonce"],
            origin=ORIGIN,
            endpoint_epoch=epoch,
            previous_endpoint_epoch=previous,
            enabled=enabled,
        )
        return await auth.register_endpoint(db, device.id, proof, ISSUER, utc_now())

    async def resume():
        return await auth.renew(
            db, user, binding, device.id, minted["family_id"], "epoch-one",
            ISSUER, utc_now(),
        )

    await register("epoch-one", "epoch-one", True)
    assert (await resume())["family_id"] == minted["family_id"]

    await register("shutdown", "epoch-one", False)
    family = await db.get(
        BridgeHttpFamily, UUID(minted["family_id"]), populate_existing=True
    )
    assert family.revoked_at is not None
    await register("restart", "shutdown", True)
    with pytest.raises(NotAuthorizedException):
        await resume()


@pytest.mark.asyncio
async def test_changed_paired_identity_key_invalidates_old_endpoint(db):
    user, device, key = await registered(db)
    new_key = Ed25519PrivateKey.generate()
    device.identity_public_key_b64 = base64.b64encode(
        new_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    ).decode()
    await db.flush()
    with pytest.raises(NotAuthorizedException):
        await mint_for_client(db, user, device, new_key, "browser:changed-key")
