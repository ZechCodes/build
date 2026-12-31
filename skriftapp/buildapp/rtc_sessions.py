"""Bind a WebRTC peer to its authenticated sign-in independently of TURN.

The random ID travels inside sealed offers. It only identifies an authorization
check, never authenticates the caller. A bridge proves device key possession on
every read, including while its signaling socket and client are offline.
"""

from uuid import UUID, uuid4

from litestar.exceptions import ClientException, NotAuthorizedException, PermissionDeniedException
from sqlalchemy import select

from buildapp import pairing_crypto, presence, turn_logins
from buildapp.build_channel import provide_build_channel
from buildapp.clock import utc_now
from buildapp.device_transport import rtc_allowed
from buildapp.models import Device
from buildapp.token_hash import token_hash
from buildapp.turn_models import RtcSession


async def _pairing(db, user_id, target):
    try:
        device_id = UUID(target or "")
    except ValueError:
        raise PermissionDeniedException("RTC requires an eligible device") from None
    device = await db.scalar(select(Device).where(
        Device.id == device_id, Device.owner_user_id == user_id, Device.approved.is_(True),
    ).with_for_update().execution_options(populate_existing=True))
    if device is None or not await rtc_allowed(db, device):
        raise PermissionDeniedException("RTC requires an eligible device")
    return device


async def bind(db, user_id, binding, target):
    """One handle per pairing and sign-in. The user lock serializes concurrent tabs."""
    if not binding:
        raise NotAuthorizedException("Fresh authentication required")
    digest, family = await turn_logins.locked_sign_in(db, user_id, binding, utc_now())
    device = await _pairing(db, user_id, target)
    # Routine desktop token replacement retires the exact token, while only
    # explicit logout ends the corresponding refresh family. Older grants
    # without a known family can be checked only by their exact token.
    scope = dict(
        environment=provide_build_channel(), user_id=user_id, device_id=device.id,
        pairing_created_at=device.created_at, device_epoch=device.authorization_epoch,
        binding_hash=token_hash(f"family:{family}") if family else digest,
    )
    handle = await db.scalar(select(RtcSession.id).filter_by(**scope))
    if handle is None:
        handle = uuid4()
        jti = binding.split(":")[1] if not family and binding.startswith("desktop:") else None
        db.add(RtcSession(id=handle, **scope, family_id=family, desktop_jti=jti))
        await db.flush()
    await require_active(db, handle)
    await db.commit()
    return handle


async def _active(db, handle, *filters):
    return await db.scalar(select(RtcSession.id).where(
        RtcSession.id == handle, RtcSession.environment == provide_build_channel(),
        ~turn_logins.lost_access(RtcSession), *filters,
    )) is not None


async def require_active(db, handle):
    if not await _active(db, handle):
        raise NotAuthorizedException("RTC sign-in ended")


async def check(db, body):
    """Idempotent status only. Even a repeated signed request reads live authority."""
    try:
        device_id = UUID(str(body["device_id"]))
        handle = UUID(str(body["rtc_session_id"]))
    except ValueError:
        raise ClientException("Invalid RTC session") from None
    timestamp = body["timestamp"]
    signature = body["signature_b64"]
    if type(timestamp) is not int or timestamp.bit_length() > 63 or not isinstance(signature, str):
        raise ClientException("Invalid RTC proof")
    key = await db.scalar(select(Device.identity_public_key_b64).where(Device.id == device_id))
    challenge = f"rtc-session.{device_id}.{handle}.{timestamp}"
    if not key or not presence.heartbeat_timestamp_fresh(timestamp, utc_now()) or not (
        pairing_crypto.verify_registration(key, challenge, signature)
    ):
        raise NotAuthorizedException("RTC proof refused")
    return await _active(db, handle, RtcSession.device_id == device_id)
