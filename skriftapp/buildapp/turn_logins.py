"""Durable TURN issuance and revocation. Only the worker talks to Cloudflare to revoke."""

import asyncio
import logging
import os
from datetime import timedelta
from uuid import UUID, uuid4

from litestar.exceptions import NotAuthorizedException
from skrift.db.models.revoked_family import RevokedFamily
from skrift.db.models.revoked_token import RevokedToken
from skrift.db.models.user import User
from skrift.hooks import APP_SHUTDOWN, APP_STARTUP, action
from sqlalchemy import delete, or_, select, text, update

from buildapp import ice_servers, turn_limits, turn_revoke_http, turn_tags
from buildapp.alpha_membership import current_alpha_members
from buildapp.bridge_http_auth import _client_active
from buildapp.bridge_http_models import BridgeHttpClient
from buildapp.build_channel import provide_build_channel
from buildapp.clock import utc_now
from buildapp.device_transport import rtc_allowed
from buildapp.models import AccountPolicy, Device
from buildapp.token_hash import token_hash
from buildapp.turn_models import RtcSession, TurnDesktopSession, TurnLogin
from buildapp.webhook_queue_provider import app_session_maker

logger = logging.getLogger(__name__)
LIFETIME = timedelta(seconds=ice_servers.TTL_SECONDS)
RENEWABLE_LIFETIME = timedelta(seconds=ice_servers.RENEWABLE_TTL_SECONDS)
RETRY = timedelta(minutes=1)
BATCH = 8


def lost_access(authority=TurnLogin):
    """Check committed authority, including direct database and Skrift changes."""
    pairing = select(Device.id).where(
        Device.id == authority.device_id, Device.approved.is_(True),
        Device.owner_user_id == authority.user_id,
        Device.created_at == authority.pairing_created_at,
        Device.authorization_epoch == authority.device_epoch,
    ).exists()
    logout = select(BridgeHttpClient.binding_hash).where(
        BridgeHttpClient.user_id == authority.user_id,
        BridgeHttpClient.revoked_at.is_not(None),
    ).correlate(authority)
    family_logout = select(TurnDesktopSession.binding_hash).where(
        TurnDesktopSession.user_id == authority.user_id,
        TurnDesktopSession.family_id == authority.family_id,
        TurnDesktopSession.signed_out_at.is_not(None),
    ).exists()
    return or_(
        authority.user_id.not_in(current_alpha_members()),
        authority.user_id.in_(select(AccountPolicy.id).where(AccountPolicy.build_webrtc.is_(False))),
        authority.device_id.is_not(None) & ~pairing,
        authority.binding_hash.in_(logout),
        authority.desktop_jti.is_not(None) & authority.desktop_jti.in_(select(RevokedToken.jti)),
        authority.family_id.is_not(None) & authority.family_id.in_(select(RevokedFamily.family_id)),
        family_logout,
    )


def _queue(now, *filters):
    return update(TurnLogin).where(
        TurnLogin.environment == provide_build_channel(),
        TurnLogin.retry_at.is_(None), TurnLogin.revoked_at.is_(None),
        TurnLogin.expires_at > now, *filters,
    ).values(retry_at=now).execution_options(synchronize_session=False)


async def _enqueue(db, user_id, *filters, lock_account=False):
    """Never roll back an access change if the optional queue is unavailable."""
    try:
        postgres = db.get_bind().dialect.name == "postgresql"
        if not postgres:
            # SQLite's first SAVEPOINT otherwise commits on release, even
            # when our caller subsequently rolls back the outer transaction.
            connection = await db.connection()
            raw = await connection.get_raw_connection()
            if not raw.driver_connection.in_transaction:
                await connection.exec_driver_sql("BEGIN")
        async with db.begin_nested():
            if postgres:
                previous = await db.scalar(text("SHOW lock_timeout"))
                await db.execute(text("SET LOCAL lock_timeout = '100ms'"))
            if lock_account:
                await db.scalar(select(User.id).where(User.id == user_id).with_for_update())
            await db.execute(_queue(utc_now(), TurnLogin.user_id == user_id, *filters))
            if postgres:
                await db.execute(text("SELECT set_config('lock_timeout', :value, true)"), {"value": previous})
        return True
    except Exception:
        logger.warning("TURN revocation deferred")
        return False


async def revoke_account(db, user_id: UUID) -> bool:
    """Queue active and pending logins in the cutoff transaction. Retry if False."""
    return await _enqueue(db, user_id, lock_account=True)


async def revoke_device(db, user_id: UUID, device_id: UUID):
    """An old unscoped login could have been used by any device of this owner."""
    return await _enqueue(
        db, user_id, or_(TurnLogin.device_id == device_id, TurnLogin.device_id.is_(None)),
    )


async def queue_loss(db, user_id, *, signed_out_binding=None):
    """A sweep repairs missed enqueues against committed authority."""
    # Desktop token retirement alone leaves sibling tokens alive. An explicit
    # sign-out ends the whole refresh family, even if the optional provider
    # queue fails. Commit that decision in the caller's logout transaction.
    if signed_out_binding:
        await db.execute(update(TurnDesktopSession).where(
            TurnDesktopSession.user_id == user_id,
            TurnDesktopSession.binding_hash == token_hash(signed_out_binding),
        ).values(signed_out_at=utc_now()))
    return await _enqueue(db, user_id, lost_access())


def _pairing_stamp(device):
    return f"{device.id}:{device.created_at.isoformat()}:{device.authorization_epoch}"


async def _pairings(db, user_id, target):
    # Before the SPA sent a device ID the login could serve any pairing. Bind
    # it to the sole candidate when possible. Lock before recording the intent.
    query = select(Device).where(Device.owner_user_id == user_id, Device.approved.is_(True))
    if target is not None:
        query = query.where(Device.id == UUID(target))
    return (await db.scalars(query.order_by(Device.id).with_for_update().execution_options(
        populate_existing=True,
    ))).all()


async def locked_sign_in(db, user_id, binding, now):
    """Serialize with logout and resolve the verified access token's family."""
    if binding.startswith("turn:"):
        await db.scalar(select(User.id).where(User.id == user_id).with_for_update())
    else:
        await _client_active(db, user_id, binding, now)
    digest = token_hash(binding)
    if not binding.startswith("desktop:"):
        return digest, None
    family = await db.scalar(select(TurnDesktopSession.family_id).where(
        TurnDesktopSession.user_id == user_id, TurnDesktopSession.binding_hash == digest,
    ))
    return digest, family


async def bind_locked(db, user_id, binding, digest, family, device):
    """Use the sign-in and pairing locks already held for this request."""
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
    return handle


async def _check_limit(db, user_id, mint, *, issuing=False):
    # Caller already holds User FOR UPDATE. A failed enqueue is retried by
    # the independent worker, and never permits credential release.
    now = utc_now()
    decision = await turn_limits.evaluate(db, user_id, now, issuing=issuing)
    if mint is not None:
        mint.decision = decision
        mint.notice = decision.notice(now)
    if decision.cutoff:
        await revoke_account(db, user_id)
    return decision.denied


async def _reserve(db, user_id, binding, target, key, mint=None):
    # Release every lock before network I/O. A pending row lets a concurrent
    # withdrawal win.
    renewable = mint is not None and mint.renewable
    if renewable and not target:
        return None
    lifetime = RENEWABLE_LIFETIME if renewable else LIFETIME
    now = utc_now()
    digest, family = await locked_sign_in(db, user_id, binding, now)
    if await _check_limit(db, user_id, mint, issuing=True):
        await db.commit()
        return None
    row = TurnLogin(
        id=uuid4(), environment=provide_build_channel(), key_id=key, user_id=user_id,
        binding_hash=digest, family_id=family, issued_at=now, expires_at=now + lifetime,
        desktop_jti=binding.split(":")[1] if binding.startswith("desktop:") else None,
    )
    devices = await _pairings(db, user_id, target)
    if not devices or not await rtc_allowed(db, devices[0]):
        return None
    if len(devices) == 1:
        device = devices[0]
        row.device_id = device.id
        row.pairing_created_at = device.created_at
        row.device_epoch = device.authorization_epoch
    else:
        row.legacy_pairings = [_pairing_stamp(device) for device in devices]
    db.add(row)
    await db.flush()
    if await db.scalar(select(TurnLogin.id).where(TurnLogin.id == row.id, lost_access())):
        return None
    if renewable:
        mint.session_id = await bind_locked(db, user_id, binding, digest, family, devices[0])
    return row.id


async def reserve(db, user_id, binding, target, key, *, mint=None):
    if not binding:
        return None
    try:
        login_id = await _reserve(db, user_id, binding, target, key, mint)
        if login_id and mint is not None:
            mint.tag = await turn_tags.for_mint(db, user_id)
            if mint.tag:
                return login_id
            if mint.renewable or mint.decision.require_tag:
                # No untagged fallback. The app still gets a direct route
                # after rechecking authority outside the rolled-back mint.
                return None
            # The optional mapping failed and rolled back our pending login.
            # Re-check authority and reserve again before the plain request.
            login_id = await _reserve(db, user_id, binding, target, key)
        if login_id:
            await db.commit()
        return login_id
    except (NotAuthorizedException, ValueError):
        return None
    except Exception:
        logger.warning("TURN tracking unavailable, using STUN")
        return None


def _username(servers):
    # Cloudflare returns one login, sometimes repeated across several URLs.
    names = {entry["username"] for entry in servers if "username" in entry or "credential" in entry}
    if len(names) != 1:
        return None
    name = names.pop()
    return name if isinstance(name, str) and 0 < len(name) <= 126 else None


async def _release_denied(db, login_id, mint):
    if not turn_limits.enabled():
        return False
    user_id = await db.scalar(select(User.id).join(TurnLogin, TurnLogin.user_id == User.id)
                              .where(TurnLogin.id == login_id).with_for_update(of=User))
    return user_id is None or await _check_limit(db, user_id, mint)


async def record(db, login_id, servers, *, lifetime=LIFETIME, mint=None):
    """Withhold anything we cannot durably track. Never surface driver parameters."""
    try:
        name = _username(servers)
        if not name:
            return False
        # Lock account before login, including when the provider call races
        # a cutoff. Always store the username so it can still be revoked.
        denied = await _release_denied(db, login_id, mint)
        now = utc_now()
        # The UPDATE locks the reservation and never clears an earlier refusal.
        saved = await db.scalar(update(TurnLogin).where(TurnLogin.id == login_id).values(
            username=name, issued_at=now, expires_at=now + lifetime,
        ).returning(TurnLogin.id))
        await db.execute(_queue(now, TurnLogin.id == login_id, True if denied else lost_access()))
        pending = await db.scalar(select(TurnLogin.retry_at).where(TurnLogin.id == login_id))
        await db.commit()
        return not denied and saved is not None and pending is None
    except Exception:
        logger.warning("TURN login not released")
        return False


async def _reconcile_legacy(db, now):
    # Older clients did not specify a device. Keep the candidate set so a
    # missed removal still revokes the login after a purge or re-pair.
    legacy = (await db.execute(select(
        TurnLogin.id, TurnLogin.user_id, TurnLogin.legacy_pairings,
    ).where(
        TurnLogin.environment == provide_build_channel(), TurnLogin.legacy_pairings.is_not(None),
        TurnLogin.retry_at.is_(None), TurnLogin.revoked_at.is_(None),
    ))).all()
    if not legacy:
        return
    devices = await db.scalars(select(Device).where(
        Device.owner_user_id.in_({row.user_id for row in legacy}), Device.approved.is_(True),
    ))
    current = {(device.owner_user_id, _pairing_stamp(device)) for device in devices}
    lost = [row.id for row in legacy if any(
        (row.user_id, stamp) not in current for stamp in row.legacy_pairings
    )]
    if lost:
        await db.execute(_queue(now, TurnLogin.id.in_(lost)))


async def _claim(sessions, now, key):
    async with sessions.begin() as db:
        await db.execute(delete(TurnLogin).where(TurnLogin.expires_at <= now))
        # A direct route may outlive every TURN login. Expire only bindings
        # that lost authority, before removing any desktop logout evidence.
        await db.execute(delete(RtcSession).where(
            RtcSession.environment == provide_build_channel(), lost_access(RtcSession),
        ).execution_options(synchronize_session=False))
        await db.execute(delete(TurnDesktopSession).where(TurnDesktopSession.expires_at <= now))
        await db.execute(_queue(now, lost_access()))
        await _reconcile_legacy(db, now)
        if not key:
            return []
        due = select(TurnLogin.id).where(
            TurnLogin.environment == provide_build_channel(), TurnLogin.key_id == key,
            TurnLogin.retry_at <= now, TurnLogin.username.is_not(None),
            TurnLogin.revoked_at.is_(None),
        ).order_by(TurnLogin.retry_at, TurnLogin.id).limit(BATCH).with_for_update(skip_locked=True)
        # Commit the lease before the POST. An interrupted worker leaves a retry.
        return (await db.execute(update(TurnLogin).where(
            TurnLogin.id.in_(due), TurnLogin.retry_at <= now,
        ).values(retry_at=now + RETRY).returning(TurnLogin.id, TurnLogin.username))).all()


async def _send(sessions, now, key, token, login_id, name):
    try:
        if await asyncio.to_thread(turn_revoke_http.revoke, key, token, name):
            async with sessions.begin() as db:
                await db.execute(update(TurnLogin).where(TurnLogin.id == login_id).values(
                    revoked_at=now, retry_at=None,
                ))
            return
    except Exception:
        pass
    logger.warning("TURN revocation will retry")


async def _check_active(sessions, now):
    """Enforce without waiting for another mint. Recheck candidates under lock."""
    async with sessions() as db:
        candidates = await turn_limits.candidates(db, now)
    for user_id in candidates:
        async with sessions.begin() as db:
            if await db.scalar(select(User.id).where(User.id == user_id).with_for_update(skip_locked=True)):
                await _check_limit(db, user_id, None)


async def sweep(sessions, now, check_limits=True):
    if check_limits and turn_limits.enabled():
        try:
            await _check_active(sessions, now)
        except Exception:
            logger.warning("TURN limit sweep deferred")
    key = os.environ.get(ice_servers.CF_TURN_KEY_ID_ENV)
    token = os.environ.get(ice_servers.CF_TURN_KEY_API_TOKEN_ENV)
    jobs = await _claim(sessions, now, key if token else None)
    await asyncio.gather(*(_send(sessions, now, key, token, *job) for job in jobs))
    return len(jobs)


async def _run(sessions):
    # Keep draining revocations without rescanning the month for each batch.
    next_check = utc_now()
    while True:
        try:
            now = utc_now()
            check_limits = now >= next_check
            if check_limits:
                next_check = now + timedelta(minutes=1)
            if await sweep(sessions, now, check_limits) == BATCH:
                continue
        except Exception:
            logger.warning("TURN reconciliation will retry")
        await asyncio.sleep(10)


@action(APP_STARTUP)
async def start_revocations(app):
    from buildapp.rtc_controller import ICE_SERVERS_ROUTE_PATH
    if any(route.path == ICE_SERVERS_ROUTE_PATH for route in app.routes):
        app.state.turn_revocations = asyncio.create_task(_run(app_session_maker(app)), name="turn-revoke")


@action(APP_SHUTDOWN)
async def stop_revocations(app):
    if task := getattr(app.state, "turn_revocations", None):
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        app.state.turn_revocations = None
