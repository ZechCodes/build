"""Hosted authority transactions for opt-in account-bound bridge HTTP.

Callers commit only after a whole operation succeeds. Conditional challenge spends
and unique replay records fence competing workers; row locks serialize epoch changes.
"""

import hmac
import secrets
from datetime import datetime, timedelta, timezone
from uuid import UUID

from litestar.exceptions import ClientException, NotAuthorizedException, TooManyRequestsException
from sqlalchemy import delete, func, select, update
from sqlalchemy.exc import IntegrityError
from skrift.db.models.user import User
from skrift.db.services import oauth2_service

from buildapp.alpha_membership import is_a_members_device, is_alpha_member
from buildapp import hosted_tunnel_source
from buildapp.bridge_http_models import (
    BridgeHttpClient,
    BridgeHttpChallenge,
    BridgeHttpEndpoint,
    BridgeHttpOption,
    BridgeHttpFamily,
    BridgeHttpReplay,
    BridgeHttpToken,
)
from buildapp import bridge_http_options as options
from buildapp.bridge_http_options import get_endpoint as _endpoint
from buildapp.bridge_http_proofs import (
    TYPES as TYPES,
    audience as audience,
    canonical_origin,
    proof_device_id,
    verify,
    verify_registration,
)
from buildapp.models import Device, HostedModeReport
from buildapp.pairing_crypto import fingerprint
from buildapp.token_hash import token_hash as hash_token

SCOPE = "bridge:read bridge:write"


def refuse():
    raise NotAuthorizedException("Bridge authority refused")


async def current_device(db, device_id):
    device = await db.scalar(
        select(Device).where(Device.id == device_id).with_for_update()
        .execution_options(populate_existing=True)
    )
    if not await is_a_members_device(db, device):
        refuse()
    return device


async def registration_challenge(db, device_id, proof, issuer, now):
    device = await current_device(db, device_id)
    claims = verify(proof, device, "registration-challenge", issuer, now)
    # Device row remains locked until the outer request transaction commits.
    # A capacity/write failure rolls back both proof spend and nonce allocation.
    async with db.begin_nested():
        await _record_replay(db, device, claims, now)
        registration = (BridgeHttpChallenge.device_id == device_id) & (
            BridgeHttpChallenge.purpose == "registration"
        )
        await _bounded_challenges(db, registration, now, 8)
        challenge, nonce = await _challenge(
            db, now, purpose="registration", device_id=device_id, pairing_generation=options.pairing_generation(device)
        )
    return {
        "http_options": True,
        "challenge_id": str(challenge.id),
        "nonce": nonce,
        "expires_at": int(challenge.expires_at.timestamp()),
    }


async def _bounded_challenges(db, owner, now, maximum):
    await db.execute(
        delete(BridgeHttpChallenge).where(BridgeHttpChallenge.expires_at <= now)
    )
    count = await db.scalar(
        select(func.count())
        .select_from(BridgeHttpChallenge)
        .where(owner, BridgeHttpChallenge.consumed_at.is_(None))
    )
    if count >= maximum:
        raise TooManyRequestsException("Too many pending challenges")


async def _challenge(db, now, **fields):
    nonce = secrets.token_urlsafe(32)
    challenge = BridgeHttpChallenge(
        **fields,
        nonce=nonce,
        nonce_hash=hash_token(nonce),
        expires_at=now + timedelta(seconds=60),
    )
    db.add(challenge)
    await db.flush()
    return challenge, nonce


async def _spend(db, challenge, nonce, now):
    if not isinstance(nonce, str) or not hmac.compare_digest(
        challenge.nonce_hash, hash_token(nonce)
    ):
        refuse()
    result = await db.execute(
        update(BridgeHttpChallenge)
        .where(
            BridgeHttpChallenge.id == challenge.id,
            BridgeHttpChallenge.consumed_at.is_(None),
            BridgeHttpChallenge.expires_at > now,
        )
        .values(consumed_at=now)
    )
    if result.rowcount != 1:
        refuse()


async def _record_replay(db, device, claims, now):
    await db.execute(delete(BridgeHttpReplay).where(BridgeHttpReplay.expires_at < now))
    count = await db.scalar(
        select(func.count())
        .select_from(BridgeHttpReplay)
        .where(BridgeHttpReplay.device_id == device.id)
    )
    if count >= 1024:
        raise TooManyRequestsException("Device replay budget exhausted")
    row = BridgeHttpReplay(
        device_id=device.id,
        jti=claims["jti"],
        expires_at=datetime.fromtimestamp(claims["exp"] + 5, timezone.utc),
    )
    try:
        async with db.begin_nested():
            db.add(row)
            await db.flush()
    except IntegrityError:
        refuse()


async def register_endpoint(db, device_id, proof, issuer, now):
    device = await current_device(db, device_id)
    claims = verify_registration(proof, device, issuer, now)
    if "option_id" in claims and not options.valid_option_id(claims["option_id"]):
        refuse()
    challenge = await _get_challenge(db, claims.get("challenge_id"), "registration")
    if challenge.device_id != device.id or challenge.pairing_generation != options.pairing_generation(device):
        refuse()
    endpoint = await _endpoint(db, device.id, claims.get("option_id"))
    _validate_registration(claims, endpoint, device)
    options.check_termination(device, endpoint, claims)
    generation = claims.get("assignment_generation")
    hosted = (
        generation is not None
        or hosted_tunnel_source.is_hosted_origin(claims["origin"])
        or _same_hosted_origin(endpoint, claims["origin"])
    )
    if hosted and not await _current_hosted_origin(db, device, claims["origin"], generation):
        refuse()
    await options.check_slot(db, device, claims, hosted)
    await _record_replay(db, device, claims, now)
    await _spend(db, challenge, claims.get("nonce"), now)
    endpoint = await options.save_registration(db, device, endpoint, claims, now)
    if hosted and endpoint.enabled and not device.hosted_ready_once:
        from buildapp.device_transport import mark_hosted_ready_once

        await mark_hosted_ready_once(db, device)
    return {
        **options.option_fields(endpoint.option_id),
        "origin": endpoint.origin,
        "endpoint_epoch": endpoint.endpoint_epoch,
        "enabled": endpoint.enabled,
    }


def _validate_registration(claims, endpoint, device):
    try:
        origin = canonical_origin(claims["origin"])
        epoch = claims["endpoint_epoch"]
        if origin != claims["origin"] or type(claims["enabled"]) is not bool:
            refuse()
        if not isinstance(epoch, str) or not 1 <= len(epoch) <= 128:
            refuse()
        predecessors = _registration_predecessors(claims)
        if (endpoint.endpoint_epoch if endpoint else None) not in predecessors:
            # The caller has already supplied an authenticated device proof.
            # Distinguish only this CAS conflict so a daemon can confirm an
            # uncertain identical commit without retrying authorization errors.
            raise ClientException("Bridge endpoint predecessor changed", status_code=409)
        if (
            endpoint
            and epoch == endpoint.endpoint_epoch
            and (
                (origin, claims["enabled"], claims.get("assignment_generation"))
                != (endpoint.origin, endpoint.enabled, endpoint.assignment_generation)
                or endpoint.identity_fingerprint
                != fingerprint(device.identity_public_key_b64)
            )
        ):
            refuse()
    except (ValueError, KeyError):
        refuse()


def _registration_predecessors(claims):
    if "previous_endpoint_epochs" not in claims:
        return [claims.get("previous_endpoint_epoch")]
    if "previous_endpoint_epoch" in claims:
        refuse()
    candidates = claims["previous_endpoint_epochs"]
    if not isinstance(candidates, list) or not 1 <= len(candidates) <= 8:
        refuse()
    checked = []
    for candidate in candidates:
        if candidate is not None and (
            not isinstance(candidate, str) or not 1 <= len(candidate) <= 128
        ):
            refuse()
        if candidate in checked:
            refuse()
        checked.append(candidate)
    return checked


def _same_hosted_origin(endpoint, origin):
    return (
        endpoint is not None
        and endpoint.origin == origin
        and endpoint.assignment_generation is not None
    )


async def _get_challenge(db, challenge_id, purpose):
    try:
        challenge = await db.get(BridgeHttpChallenge, UUID(str(challenge_id)))
    except ValueError:
        refuse()
    accepted = options.DISCOVERY_PURPOSES if purpose == "discovery" else (purpose,)
    if challenge is None or challenge.purpose not in accepted:
        refuse()
    return challenge


async def create_discovery(
    db, user_id, client_binding, origin, issuer, now, *, device_id=None,
    option_id=None, endpoint_epoch=None, pairing_generation=None,
):
    # Serializes bounded per-account challenge allocation across hosted workers.
    await db.scalar(select(User).where(User.id == user_id).with_for_update())
    if not await is_alpha_member(db, user_id):
        refuse()
    await _client_active(db, user_id, client_binding, now)
    origin = canonical_origin(origin)
    if option_id is None and (endpoint_epoch is not None or pairing_generation is not None):
        refuse()
    if device_id is None:
        if option_id is not None:
            refuse()
        await _bounded_challenges(db, _discovery_scope(user_id, None), now, 8)
    else:
        pending = await _saved_discovery(
            db, user_id, client_binding, device_id, origin, now, option_id, endpoint_epoch, pairing_generation,
        )
        if pending:
            return discovery_payload(pending, issuer)
    challenge, _ = await _challenge(
        db,
        now,
        purpose="option-discovery" if option_id is not None else "discovery",
        option_id=option_id,
        endpoint_epoch=endpoint_epoch,
        pairing_generation=pairing_generation,
        user_id=user_id,
        client_binding=client_binding,
        origin=origin,
        device_id=device_id,
    )
    return discovery_payload(challenge, issuer)


def _discovery_scope(user_id, device_id):
    return (
        (BridgeHttpChallenge.user_id == user_id)
        & BridgeHttpChallenge.purpose.in_(options.DISCOVERY_PURPOSES)
        & (BridgeHttpChallenge.device_id == device_id)
    )


async def _saved_discovery(db, user_id, client_binding, device_id, origin, now,
                           option_id, endpoint_epoch, pairing_generation):
    device = await current_device(db, device_id)
    if device.owner_user_id != user_id:
        refuse()
    if option_id is not None:
        if option_id != options.LEGACY and not options.valid_option_id(option_id):
            refuse()
        if pairing_generation != options.pairing_generation(device):
            refuse()
        endpoint = await _endpoint(db, device.id, None if option_id == options.LEGACY else option_id)
        if not await endpoint_is_current(db, endpoint, device):
            refuse()
        if (endpoint.origin, endpoint.endpoint_epoch) != (origin, endpoint_epoch):
            refuse()
    elif hosted_tunnel_source.is_hosted_origin(origin):
        endpoint = await _endpoint(db, device.id)
        if not await endpoint_is_current(db, endpoint, device) or endpoint.origin != origin:
            refuse()
    device_scope = _discovery_scope(user_id, device_id)
    current = (
        device_scope
        & (BridgeHttpChallenge.option_id == option_id)
        & (BridgeHttpChallenge.client_binding == client_binding)
        & BridgeHttpChallenge.consumed_at.is_(None)
        & (BridgeHttpChallenge.expires_at > now)
    )
    # The user lock also covers tabs sharing this login. Keep the same
    # nonce and expiry until success, expiry, or a change to the address.
    pending = await db.scalar(
        select(BridgeHttpChallenge)
        .where(current, BridgeHttpChallenge.origin == origin,
               BridgeHttpChallenge.endpoint_epoch == endpoint_epoch,
               BridgeHttpChallenge.pairing_generation == pairing_generation)
        .order_by(BridgeHttpChallenge.expires_at.desc())
        .limit(1)
    )
    if pending:
        return pending
    await db.execute(update(BridgeHttpChallenge).where(current).values(consumed_at=now))
    # Recovery on one device cannot consume the interactive budget or another
    # device's slots, even when the account has several separate logins.
    await _bounded_challenges(db, device_scope & (BridgeHttpChallenge.option_id == option_id), now, 8)
    return None


def discovery_payload(challenge, issuer):
    return {
        "challenge_id": str(challenge.id),
        "nonce": challenge.nonce,
        "origin": challenge.origin,
        "expires_at": int(challenge.expires_at.timestamp()),
        "issuer": canonical_origin(issuer),
        "account_id": str(challenge.user_id),
        **({"device_id": str(challenge.device_id)} if challenge.device_id else {}),
        **({"option_id": challenge.option_id, "endpoint_epoch": challenge.endpoint_epoch,
            "pairing_generation": challenge.pairing_generation} if challenge.option_id else {}),
        "resume_url": f"/app/?bridge_discovery={challenge.id}",
    }


async def pending_discovery(db, user_id, client_binding, challenge_id, issuer, now):
    await _client_active(db, user_id, client_binding, now)
    challenge = await _get_challenge(db, challenge_id, "discovery")
    _check_pending(challenge, user_id, client_binding, now)
    return discovery_payload(challenge, issuer)


def _check_pending(challenge, user_id, client_binding, now):
    if (challenge.user_id, challenge.client_binding) != (user_id, client_binding):
        refuse()
    if challenge.expires_at <= now or challenge.consumed_at is not None:
        refuse()


async def complete_discovery(
    db, user_id, client_binding, challenge_id, proof, issuer, now
):
    await _client_active(db, user_id, client_binding, now)
    device = await current_device(db, proof_device_id(proof))
    if device.owner_user_id != user_id:
        refuse()
    claims = verify(proof, device, "discovery", issuer, now)
    challenge = await _get_challenge(db, challenge_id, "discovery")
    _check_pending(challenge, user_id, client_binding, now)
    option_id = _proof_option(challenge, claims, device)
    endpoint = await _endpoint(db, device.id, option_id)
    if not await endpoint_is_current(db, endpoint, device):
        refuse()
    expected = (
        str(challenge.id),
        challenge.origin,
        endpoint.endpoint_epoch,
        canonical_origin(issuer),
    )
    actual = tuple(
        claims.get(key)
        for key in ("challenge_id", "origin", "endpoint_epoch", "issuer")
    )
    if actual != expected or claims["origin"] != endpoint.origin:
        refuse()
    if challenge.device_id is not None and challenge.device_id != device.id:
        raise ClientException("The saved address answered as a different bridge", status_code=409)
    await _record_replay(db, device, claims, now)
    await _spend(db, challenge, claims.get("nonce"), now)
    family = BridgeHttpFamily(
        issuer=options.family_issuer(issuer, option_id),
        option_id=option_id,
        user_id=user_id,
        device_id=device.id,
        client_binding=client_binding,
        origin=endpoint.origin,
        endpoint_epoch=endpoint.endpoint_epoch,
        authorization_epoch=device.authorization_epoch,
        scope=SCOPE,
        **_parent_fields(client_binding),
    )
    db.add(family)
    await db.flush()
    return await _mint(db, family, device, now, issuer)


def _proof_option(challenge, claims, device):
    if challenge.option_id is not None:
        if challenge.pairing_generation != options.pairing_generation(device):
            refuse()
        if challenge.endpoint_epoch != claims.get("endpoint_epoch"):
            refuse()
    option_id = None if challenge.option_id == options.LEGACY else challenge.option_id
    if claims.get("option_id") != option_id:
        refuse()
    return option_id


def valid_endpoint(endpoint: BridgeHttpEndpoint | BridgeHttpOption | None, device: Device) -> bool:
    return endpoint is not None and endpoint.enabled and endpoint_matches_pairing(endpoint, device)


def endpoint_matches_pairing(endpoint: BridgeHttpEndpoint | BridgeHttpOption, device: Device) -> bool:
    return (
        endpoint.user_id == device.owner_user_id
        and endpoint.authorization_epoch == device.authorization_epoch
        and endpoint.identity_fingerprint == fingerprint(device.identity_public_key_b64)
    )


async def _current_hosted_origin(db, device, origin, generation):
    if not hosted_tunnel_source.valid_generation(generation):
        return False
    row = await hosted_tunnel_source.current_assignment(db, device)
    return (
        hosted_tunnel_source.ready_assignment(row)
        and row.generation == generation
        and origin == f"https://{row.hostname}"
    )


async def endpoint_is_current(db, endpoint, device):
    if not valid_endpoint(endpoint, device):
        return False
    if endpoint.option_id is not None:
        # A rolling old worker can still write its own slot without seeing
        # named registrations. Suppress the ambiguous named option.
        legacy = await _endpoint(db, device.id)
        if legacy and legacy.enabled and legacy.origin == endpoint.origin:
            return False
    if endpoint.assignment_generation is None and not hosted_tunnel_source.is_hosted_origin(endpoint.origin):
        return True
    return await _current_hosted_origin(db, device, endpoint.origin, endpoint.assignment_generation)


async def _mint(db, family, device, now, issuer):
    await db.execute(delete(BridgeHttpToken).where(BridgeHttpToken.expires_at < now))
    raw = "bhttp_" + secrets.token_urlsafe(32)
    token = BridgeHttpToken(
        family_id=family.id,
        token_hash=hash_token(raw),
        expires_at=min(now + timedelta(minutes=5), family.parent_expires_at)
        if family.parent_expires_at
        else now + timedelta(minutes=5),
    )
    db.add(token)
    await db.flush()
    return {
        "access_token": raw,
        "expires_at": int(token.expires_at.timestamp()),
        "family_id": str(family.id),
        "account_id": str(family.user_id),
        "device_id": str(device.id),
        "origin": family.origin,
        "endpoint_epoch": family.endpoint_epoch,
        "scope": family.scope,
        "name": device.name,
        "fingerprint": fingerprint(device.identity_public_key_b64),
        "issuer": canonical_origin(issuer),
        **options.option_fields(family.option_id),
    }


async def renew(
    db, user_id, client_binding, device_id, family_id, endpoint_epoch, issuer, now,
    *, previous_binding=None, option_id=None,
):
    """Issue the next credential for a family.

    ``previous_binding`` is the desktop token the caller's current one replaced.
    A family still bound to it moves to the current token first, in the caller's
    transaction, so a routine token refresh does not end a live session.
    """
    await _client_active(db, user_id, client_binding, now)
    if previous_binding is not None:
        await _require_replacement(db, user_id, previous_binding, client_binding, now)
    device = await current_device(db, device_id)
    family = await _family(db, family_id)
    if option_id == options.LEGACY:
        option_id = None
    if not family or family.option_id != option_id:
        refuse()
    request = (user_id, device_id, options.family_issuer(issuer, option_id), endpoint_epoch)
    if previous_binding is not None and family and family.client_binding == previous_binding:
        await _require_renewable(db, family, (previous_binding, *request), device, now)
        family = await _move_family(db, family, client_binding)
    await _require_renewable(db, family, (client_binding, *request), device, now)
    return await _mint(db, family, device, now, issuer)


async def _require_replacement(db, user_id, previous_binding, client_binding, now):
    """Both tokens are live, neither was signed out, and the move goes forward.

    Runs under the user lock that logout takes, so a move and the sign-out of
    either token always happen one after the other.
    """
    await _client_active(db, user_id, previous_binding, now)
    previous, current = _parent_fields(previous_binding), _parent_fields(client_binding)
    if not previous or not current:
        refuse()
    if current["parent_expires_at"] <= previous["parent_expires_at"]:
        refuse()


async def _require_renewable(db, family, expected, device, now):
    if family is None or (
        family.client_binding,
        family.user_id,
        family.device_id,
        family.issuer,
        family.endpoint_epoch,
    ) != expected:
        refuse()
    endpoint = await _endpoint(db, device.id, family.option_id)
    if not await _valid_family(db, family, endpoint, device) or not await _parent_active(
        db, family, now
    ):
        refuse()


async def _move_family(db, family, client_binding):
    """Rebind one family, unless something ended or moved it first.

    Family and device revocation do not take the user lock. The condition is
    evaluated on the row as it is once any competing write has committed, and the
    caller judges the row that this reads back.
    """
    await db.execute(
        update(BridgeHttpFamily)
        .where(
            BridgeHttpFamily.id == family.id,
            BridgeHttpFamily.user_id == family.user_id,
            BridgeHttpFamily.device_id == family.device_id,
            BridgeHttpFamily.client_binding == family.client_binding,
            BridgeHttpFamily.revoked_at.is_(None),
        )
        .values(client_binding=client_binding, **_parent_fields(client_binding))
        .execution_options(synchronize_session=False)
    )
    return await db.get(BridgeHttpFamily, family.id, populate_existing=True)


async def _family(db, family_id):
    try:
        return await db.get(BridgeHttpFamily, UUID(str(family_id)))
    except ValueError:
        return None


async def _valid_family(db, family, endpoint, device):
    if family.revoked_at is not None or not await endpoint_is_current(db, endpoint, device):
        return False
    return (
        family.user_id,
        family.option_id,
        family.origin,
        family.endpoint_epoch,
        family.authorization_epoch,
    ) == (
        device.owner_user_id,
        endpoint.option_id,
        endpoint.origin,
        endpoint.endpoint_epoch,
        device.authorization_epoch,
    )


async def introspect(db, raw, assertion, issuer, now):
    device = await current_device(db, proof_device_id(assertion))
    claims = verify(assertion, device, "introspection", issuer, now)
    if not isinstance(raw, str) or not raw.startswith("bhttp_") or len(raw) > 128:
        return {"active": False}
    if claims.get("token_hash") != hash_token(raw):
        refuse()
    await _record_replay(db, device, claims, now)
    token = await db.scalar(
        select(BridgeHttpToken).where(BridgeHttpToken.token_hash == hash_token(raw))
    )
    if token is None or token.expires_at <= now:
        return {"active": False}
    family = await db.get(BridgeHttpFamily, token.family_id)
    if family is None or family.option_id != claims.get("option_id"):
        return {"active": False}
    endpoint = await _endpoint(db, device.id, family.option_id)
    if (
        family.issuer != options.family_issuer(issuer, family.option_id)
        or family.device_id != device.id
        or not await _valid_family(db, family, endpoint, device)
        or not await _parent_active(db, family, now)
    ):
        return {"active": False}
    return {
        "active": True,
        **options.option_fields(family.option_id),
        "issuer": canonical_origin(issuer),
        "account_id": str(family.user_id),
        "device_id": str(device.id),
        "family_id": str(family.id),
        "origin": family.origin,
        "endpoint_epoch": family.endpoint_epoch,
        "authorization_epoch": family.authorization_epoch,
        "scope": family.scope,
        "exp": int(token.expires_at.timestamp()),
        "token_id": str(token.id),
    }


async def revoke_client(db, user_id, client_binding, now, *, sign_out=False):
    await db.scalar(select(User).where(User.id == user_id).with_for_update())
    binding = await _client(db, user_id, client_binding)
    if binding is None:
        binding = BridgeHttpClient(
            user_id=user_id, binding_hash=hash_token(client_binding)
        )
        db.add(binding)
    binding.revoked_at = now
    from buildapp.turn_logins import queue_loss
    await queue_loss(db, user_id, signed_out_binding=client_binding if sign_out else None)
    await db.execute(
        update(BridgeHttpChallenge)
        .where(
            BridgeHttpChallenge.user_id == user_id,
            BridgeHttpChallenge.client_binding == client_binding,
        )
        .values(consumed_at=now)
    )
    await db.execute(
        update(BridgeHttpFamily)
        .where(
            BridgeHttpFamily.user_id == user_id,
            BridgeHttpFamily.client_binding == client_binding,
        )
        .values(revoked_at=now)
    )


async def revoke_family(db, user_id, client_binding, device_id, family_id, now):
    family = await _family(db, family_id)
    if family is None or (family.user_id, family.client_binding, family.device_id) != (
        user_id,
        client_binding,
        device_id,
    ):
        refuse()
    family.revoked_at = now


async def revoke_device(db, device_id, now, *, bump_epoch=True):
    if bump_epoch:
        await db.execute(
            update(Device)
            .where(Device.id == device_id)
            .values(authorization_epoch=Device.authorization_epoch + 1)
        )
        # A legacy issuer can later reuse this device ID and update just
        # the old columns. Do not let it carry support across approval.
        await db.execute(delete(HostedModeReport).where(HostedModeReport.device_id == device_id))
    await db.execute(
        update(BridgeHttpChallenge)
        .where(BridgeHttpChallenge.device_id == device_id, BridgeHttpChallenge.consumed_at.is_(None))
        .values(consumed_at=now)
    )
    for model in (BridgeHttpEndpoint, BridgeHttpOption):
        await db.execute(update(model).where(model.device_id == device_id).values(enabled=False))
    await db.execute(
        update(BridgeHttpFamily)
        .where(BridgeHttpFamily.device_id == device_id)
        .values(revoked_at=now)
    )


async def withdraw_hosted_registration(db, device_id, origin, generation, now):
    """Disable only the matching hosted registration and its grant families."""
    endpoint = await db.scalar(
        update(BridgeHttpEndpoint)
        .where(
            BridgeHttpEndpoint.device_id == device_id,
            BridgeHttpEndpoint.origin == origin,
            BridgeHttpEndpoint.assignment_generation == generation,
            BridgeHttpEndpoint.assignment_generation.is_not(None),
            BridgeHttpEndpoint.enabled.is_(True),
        )
        .values(enabled=False)
        .returning(BridgeHttpEndpoint.id)
    )
    if endpoint is not None:
        await db.execute(
            update(BridgeHttpFamily)
            .where(
                BridgeHttpFamily.device_id == device_id,
                BridgeHttpFamily.origin == origin,
                BridgeHttpFamily.revoked_at.is_(None),
            )
            .values(revoked_at=now)
        )


async def _client(db, user_id, client_binding):
    return await db.scalar(
        select(BridgeHttpClient).where(
            BridgeHttpClient.user_id == user_id,
            BridgeHttpClient.binding_hash == hash_token(client_binding),
        )
    )


async def _client_active(db, user_id, client_binding, now):
    if not client_binding.startswith(("browser:", "desktop:")):
        refuse()
    # Same row lock as logout: no discovery can race a logout tombstone.
    await db.scalar(select(User).where(User.id == user_id).with_for_update())
    binding = await _client(db, user_id, client_binding)
    if binding is not None and binding.revoked_at is not None:
        refuse()
    # Only the authentication-completion hook creates active browser identities.
    # Older/lazy cookie values must never become a new authenticated login here.
    if client_binding.startswith("browser:") and binding is None:
        refuse()
    parent = _parent_fields(client_binding)
    if parent:
        if parent["parent_expires_at"] <= now or await oauth2_service.is_token_revoked(
            db, parent["parent_jti"]
        ):
            refuse()


def _parent_fields(client_binding):
    if not client_binding.startswith("desktop:"):
        return {}
    try:
        _, jti, exp = client_binding.split(":")
        if not 1 <= len(jti) <= 64:
            refuse()
        return {
            "parent_jti": jti,
            "parent_expires_at": datetime.fromtimestamp(int(exp), timezone.utc),
        }
    except (ValueError, OverflowError):
        refuse()


async def _parent_active(db, family, now):
    if family.client_binding.startswith("browser:"):
        binding = await _client(db, family.user_id, family.client_binding)
        return binding is not None and binding.revoked_at is None
    if not family.client_binding.startswith("desktop:") or family.parent_expires_at is None:
        return False
    return family.parent_expires_at > now and not await oauth2_service.is_token_revoked(
        db, family.parent_jti
    )
