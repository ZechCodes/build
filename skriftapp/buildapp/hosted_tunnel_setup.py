"""Owner-authorized tunnel reservations. Only the provisioner contacts Cloudflare."""

import os

from litestar.exceptions import ClientException, PermissionDeniedException
from skrift.db.models.user import User
from sqlalchemy import func, select, text

from buildapp.accounts import account_policy
from buildapp.alpha_membership import holds_a_redeemed_invite
from buildapp.cloudflare_tunnels import BridgeZone
from buildapp.hosted_tunnel_assignments import (
    PairingIdentity, eligible_pairing, explicit_setup, independent_rtc, notify_hosted_tunnels_changed,
)
from buildapp.hosted_tunnel_credentials import load_wrapping_key
from buildapp.hosted_tunnel_models import HostedTunnelAssignment
from buildapp.hosted_tunnel_source import hosted_mode_source, issuer_has_credentials
from buildapp.hosted_tunnel_store import new_generation, setup_required
from buildapp.models import Device
from buildapp.plans import plan_for


def _zone():
    if not issuer_has_credentials():
        return None
    try:
        return BridgeZone(os.environ["HOSTED_TUNNEL_ZONE_NAME"], os.environ["HOSTED_TUNNEL_HOST_PREFIX"])
    except (KeyError, ValueError):
        return None


async def _full(db, owner, policy):
    if not setup_required():
        return False
    plan = plan_for(policy)
    if not plan.invite_preview or not await holds_a_redeemed_invite(db, owner):
        return False
    # Retiring assignments still occupy slots until the worker confirms removal.
    count = await db.scalar(select(func.count()).select_from(HostedTunnelAssignment).where(
        HostedTunnelAssignment.owner_user_id == owner,
    ))
    return count >= plan.tunnel_limit


async def _can_setup(db, device, pairing):
    if not pairing or not await eligible_pairing(db, pairing):
        return False
    if await independent_rtc(db, device):
        return True
    return setup_required() and not await explicit_setup(db, pairing)


async def offer(db, device, policy):
    """Advertise only to an eligible registered pairing without an assignment."""
    if _zone() is None:
        return None
    pairing = PairingIdentity.from_device(device)
    if await db.get(HostedTunnelAssignment, device.id) or not await _can_setup(db, device, pairing):
        return None
    revision = await hosted_mode_source.revision(db, pairing)
    if revision is None:
        return None
    state = "limit" if await _full(db, pairing.owner_user_id, policy) else "available"
    return {"state": state, "revision": str(revision)}


async def _locked_pairing(db, owner, device_id):
    # Match the operator's account lock before taking the device lock used
    # for signed reports and provisioning. SQLite lacks FOR UPDATE.
    if db.get_bind().dialect.name == "sqlite":
        connection = await db.connection()
        raw = await connection.get_raw_connection()
        if not raw.driver_connection.in_transaction:
            await db.execute(text("BEGIN IMMEDIATE"))
    await db.scalar(select(User.id).where(User.id == owner).with_for_update())
    device = await db.scalar(select(Device).where(
        Device.id == device_id, Device.owner_user_id == owner, Device.approved.is_(True),
    ).with_for_update().execution_options(populate_existing=True))
    pairing = PairingIdentity.from_device(device) if device else None
    if not await _can_setup(db, device, pairing):
        raise PermissionDeniedException("Tunnel setup unavailable")
    return pairing


async def reserve(db, owner, device_id, revision):
    """Hold the slot until cleanup. The caller commits before acknowledging."""
    zone = _zone()
    if zone is None:
        raise PermissionDeniedException("Tunnel setup unavailable")
    pairing = await _locked_pairing(db, owner, device_id)
    current = await hosted_mode_source.revision(db, pairing)
    if current is None or str(current) != revision:
        raise ClientException("Tunnel setup changed", status_code=409)
    row = await db.get(HostedTunnelAssignment, device_id, populate_existing=True)
    if row is not None:
        if row.state == "removing" or PairingIdentity.from_assignment(row) != pairing:
            raise ClientException("Tunnel cleanup pending", status_code=409)
        return row.state
    if await _full(db, owner, await account_policy(db, owner)):
        raise ClientException("Tunnel limit reached", status_code=409)
    row = HostedTunnelAssignment(device_id=device_id)
    try:
        new_generation(row, pairing, zone, load_wrapping_key())
    except ValueError:
        raise ClientException("Tunnel setup unavailable", status_code=503) from None
    db.add(row)
    await notify_hosted_tunnels_changed(db)
    return row.state
