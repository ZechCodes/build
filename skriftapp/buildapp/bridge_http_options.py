"""The legacy slot and the signed, per-listener registrations of a pairing."""

from datetime import timezone
from hashlib import sha256
import json
from uuid import UUID

from litestar.exceptions import ClientException, NotAuthorizedException
from sqlalchemy import select, update

from buildapp.bridge_http_models import (
    BridgeHttpChallenge, BridgeHttpEndpoint, BridgeHttpFamily, BridgeHttpOption,
)
from buildapp.bridge_http_proofs import canonical_origin
from buildapp.pairing_crypto import fingerprint

MAX_OPTIONS = 16
LEGACY = "legacy"
DISCOVERY_PURPOSES = ("discovery", "option-discovery")


def _digest(*parts):
    return sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


def pairing_generation(device):
    # Recreating a purged row can reuse its device ID, keys and epoch zero.
    return _digest(
        str(device.id), str(device.owner_user_id),
        device.created_at.astimezone(timezone.utc).isoformat(timespec="microseconds"),
        device.authorization_epoch, device.identity_public_key_b64, device.transport_public_key_b64,
    )


def valid_option_id(value):
    try:
        return isinstance(value, str) and str(UUID(value)) == value
    except ValueError:
        return False


def option_fields(option_id):
    return {"option_id": option_id} if option_id is not None else {}


def family_issuer(issuer, option_id):
    # An old issuer requires the bare origin on renewal and introspection. A
    # separate namespace keeps named grants unusable there, even if a legacy
    # listener later registers the exact same origin and epoch.
    base = canonical_origin(issuer)
    return f"{base}/api/bridge-http/options/{option_id}" if option_id else base


def direct_binding(device, endpoint):
    # An older worker can still write the legacy row, ignoring new columns.
    # Its next origin or epoch must never inherit an old direct declaration.
    return _digest(pairing_generation(device), endpoint.option_id, endpoint.origin, endpoint.endpoint_epoch)


def check_termination(device, endpoint, claims):
    if endpoint is None or claims["endpoint_epoch"] != endpoint.endpoint_epoch:
        return
    declared = claims.get("termination") == "direct"
    if declared != (endpoint.direct_binding == direct_binding(device, endpoint)):
        raise NotAuthorizedException("Changing HTTPS termination requires a new epoch")


def descriptor(device, endpoint):
    if endpoint.assignment_generation is not None:
        termination = "hosted"
    else:
        termination = "direct" if endpoint.direct_binding == direct_binding(device, endpoint) else "unknown"
    return {
        "option_id": endpoint.option_id or LEGACY, "origin": endpoint.origin,
        "endpoint_epoch": endpoint.endpoint_epoch, "termination": termination,
        "enabled": endpoint.enabled, "assignment_revision": endpoint.assignment_generation,
    }


async def get_endpoint(db, device_id, option_id=None):
    if option_id is None:
        statement = select(BridgeHttpEndpoint).where(BridgeHttpEndpoint.device_id == device_id)
    else:
        statement = select(BridgeHttpOption).where(
            BridgeHttpOption.device_id == device_id, BridgeHttpOption.option_id == option_id,
        )
    return await db.scalar(statement.execution_options(populate_existing=True))


async def check_slot(db, device, claims, hosted):
    """The device lock serializes cross-table uniqueness and capacity checks."""
    option_id = claims.get("option_id")
    if claims.get("termination", "unknown") not in ("unknown", "direct"):
        raise NotAuthorizedException("Invalid HTTPS termination")
    if hosted and option_id is not None:
        raise NotAuthorizedException("Hosted assignments require the legacy slot")
    if not claims["enabled"]:
        return
    siblings = list(await db.scalars(select(BridgeHttpOption.origin).where(
        BridgeHttpOption.device_id == device.id, BridgeHttpOption.enabled.is_(True),
        BridgeHttpOption.option_id != option_id,
    )))
    if option_id is not None:
        if len(siblings) >= MAX_OPTIONS:
            raise ClientException("Too many HTTPS addresses", status_code=409)
        legacy = await get_endpoint(db, device.id)
        if legacy and legacy.enabled:
            siblings.append(legacy.origin)
    if claims["origin"] in siblings:
        raise ClientException("HTTPS address already in use", status_code=409)


async def revoke_selection(db, device_id, option_id, now):
    await db.execute(
        update(BridgeHttpFamily).where(
            BridgeHttpFamily.device_id == device_id,
            BridgeHttpFamily.option_id == option_id,
            BridgeHttpFamily.revoked_at.is_(None),
        ).values(revoked_at=now)
    )
    await db.execute(
        update(BridgeHttpChallenge).where(
            BridgeHttpChallenge.device_id == device_id,
            BridgeHttpChallenge.option_id == (option_id or LEGACY),
            BridgeHttpChallenge.purpose == "option-discovery",
            BridgeHttpChallenge.consumed_at.is_(None),
        ).values(consumed_at=now)
    )


async def save_registration(db, device, endpoint, claims, now):
    option_id = claims.get("option_id")
    if endpoint is None:
        endpoint = (BridgeHttpOption(device_id=device.id, option_id=option_id)
                    if option_id else BridgeHttpEndpoint(device_id=device.id))
        db.add(endpoint)
    elif endpoint.endpoint_epoch != claims["endpoint_epoch"]:
        await revoke_selection(db, device.id, option_id, now)
    endpoint.origin = claims["origin"]
    endpoint.endpoint_epoch = claims["endpoint_epoch"]
    endpoint.enabled = claims["enabled"]
    if option_id is None:
        endpoint.assignment_generation = claims.get("assignment_generation")
    endpoint.user_id = device.owner_user_id
    endpoint.authorization_epoch = device.authorization_epoch
    endpoint.identity_fingerprint = fingerprint(device.identity_public_key_b64)
    endpoint.direct_binding = direct_binding(device, endpoint) if claims.get("termination") == "direct" else None
    await db.flush()
    return endpoint
