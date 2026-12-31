"""Independent PostgreSQL sessions exercise the real reservation and worker locks."""

import asyncio
from types import SimpleNamespace

import pytest
from sqlalchemy import select, text

from buildapp import turn_logins, turn_revoke_http
from buildapp.clock import utc_now
from buildapp.db_test_support import add_account, add_member
from buildapp.ice_servers import CF_TURN_KEY_API_TOKEN_ENV, CF_TURN_KEY_ID_ENV
from buildapp.models import Device
from buildapp.test_bridge_http_postgres import postgres_sessions as postgres_sessions
from buildapp.turn_models import TurnLogin

pytestmark = pytest.mark.asyncio


async def test_worker_starts_even_without_analytics_and_recovers_from_failure(monkeypatch, caplog):
    from buildapp.rtc_controller import ICE_SERVERS_ROUTE_PATH

    marker = "private-provider-diagnostic"
    called = asyncio.Event()

    async def fail(*args):
        called.set()
        raise RuntimeError(marker)

    monkeypatch.setattr(turn_logins, "sweep", fail)
    app = SimpleNamespace(
        state=SimpleNamespace(session_maker_class=object()),
        routes=[SimpleNamespace(path=ICE_SERVERS_ROUTE_PATH)],
    )
    await turn_logins.start_revocations(app)
    task = app.state.turn_revocations
    await asyncio.wait_for(called.wait(), 2)
    assert not task.done()
    await turn_logins.stop_revocations(app)
    assert task.done() and marker not in caplog.text


async def setup(sessions):
    async with sessions() as db:
        user = await add_account(db, "worker@example.com")
        await add_member(db, user, "worker@example.com")
        device = Device(name="device", owner_user_id=user, approved=True,
                        identity_public_key_b64="key", transport_public_key_b64="key")
        db.add(device)
        await db.commit()
        row = await turn_logins.reserve(db, user, "turn:legacy", str(device.id), "key")
        assert row
        return user, device.id, row


async def test_claim_survives_crash_and_competing_workers_send_once(postgres_sessions, monkeypatch):
    sessions = postgres_sessions
    monkeypatch.setenv(CF_TURN_KEY_ID_ENV, "key")
    monkeypatch.setenv(CF_TURN_KEY_API_TOKEN_ENV, "fake")
    sent = []
    monkeypatch.setattr(turn_revoke_http, "revoke", lambda *args: sent.append(args) or True)
    user, device, row = await setup(sessions)
    async with sessions.begin() as db:
        await turn_logins.revoke_account(db, user)
    async with sessions() as db:
        assert not await turn_logins.record(db, row, [{"username": "private-user"}])
    now = utc_now()
    assert await turn_logins._claim(sessions, now, "key") == [(row, "private-user")]
    # Kill the claimant before the network call. No send until lease expiry.
    assert await turn_logins.sweep(sessions, now) == 0
    later = now + turn_logins.RETRY
    assert sum(await asyncio.gather(*(turn_logins.sweep(sessions, later) for _ in range(3)))) == 1
    assert sent == [("key", "fake", "private-user")]


async def test_locked_queue_cannot_stall_or_roll_back_removal(postgres_sessions):
    sessions = postgres_sessions
    user, device, row = await setup(sessions)
    async with sessions() as db:
        assert await turn_logins.record(db, row, [{"username": "held"}])
    async with sessions.begin() as blocker:
        await blocker.execute(text("LOCK TABLE turn_logins IN ACCESS EXCLUSIVE MODE"))
        async with asyncio.timeout(2), sessions.begin() as db:
            (await db.get(Device, device)).approved = False
            await turn_logins.revoke_device(db, user, device)
    async with sessions() as db:
        assert not await db.scalar(select(Device.approved))
        assert await db.scalar(select(TurnLogin.retry_at)) is None
    assert await turn_logins._claim(sessions, utc_now(), "key") == [(row, "held")]


async def test_db_diagnostics_never_include_username(db, caplog):
    import logging
    from buildapp.db_test_support import session_maker_for

    sessions = session_maker_for(db.bind)
    user, _, row = await setup(sessions)
    caplog.set_level(logging.DEBUG, logger="sqlalchemy.engine")
    assert await turn_logins.record(db, row, [{"username": "sensitive-turn-login"}])
    async with sessions.begin() as other:
        await turn_logins.revoke_account(other, user)
    assert await turn_logins._claim(sessions, utc_now(), "key") == [(row, "sensitive-turn-login")]
    assert "turn_logins" in caplog.text
    assert "sensitive-turn-login" not in caplog.text


async def test_postgres_disable_reenable_between_sweeps_still_revokes(postgres_sessions):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from skrift.db.models.user import User

    from buildapp.migration_test_support import load_migration, migration_path
    from buildapp.turn_models import TurnDesktopSession

    migration = load_migration(migration_path("20261231_174500_5bcafd8173eb_turn_logins.py"))

    def install(connection):
        TurnLogin.__table__.drop(connection)
        TurnDesktopSession.__table__.drop(connection)
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
            migration.downgrade()
            migration.upgrade()

    sessions = postgres_sessions
    async with sessions.begin() as db:
        await (await db.connection()).run_sync(install)
    user, _, row = await setup(sessions)
    async with sessions() as db:
        assert await turn_logins.record(db, row, [{"username": "opaque"}])
    for active in (False, True):
        async with sessions.begin() as db:
            (await db.get(User, user)).is_active = active
    assert await turn_logins._claim(sessions, utc_now(), "key") == [(row, "opaque")]


async def test_account_cutoff_cannot_stall_or_fail_caller(postgres_sessions):
    sessions = postgres_sessions
    user, _, _ = await setup(sessions)
    async with sessions.begin() as blocker:
        await blocker.execute(text("LOCK TABLE turn_logins IN ACCESS EXCLUSIVE MODE"))
        async with asyncio.timeout(2), sessions.begin() as db:
            assert await turn_logins.revoke_account(db, user) is False
            assert await db.scalar(select(1)) == 1


async def test_concurrent_renewals_share_one_signin_handle_and_survive_turn_expiry(postgres_sessions):
    from buildapp import rtc_sessions
    from buildapp.bridge_http_auth import revoke_client
    from buildapp.turn_models import RtcSession
    from datetime import timedelta

    user, device, _ = await setup(postgres_sessions)

    async def bind():
        async with postgres_sessions() as db:
            return await rtc_sessions.bind(db, user, "turn:legacy", str(device))

    handles = await asyncio.gather(*(bind() for _ in range(3)))
    assert len(set(handles)) == 1
    later = utc_now() + timedelta(days=90)
    assert await turn_logins._claim(postgres_sessions, later, None) == []
    async with postgres_sessions.begin() as db:
        assert await db.scalar(select(RtcSession.id)) == handles[0]
        await revoke_client(db, user, "turn:legacy", later)
    assert await turn_logins._claim(postgres_sessions, later, None) == []
    async with postgres_sessions() as db:
        assert not await db.scalar(select(RtcSession.id))
