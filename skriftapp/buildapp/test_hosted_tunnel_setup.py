"""Only a current owner request may reserve a new preview tunnel."""

import asyncio
import base64
from uuid import uuid4

import pytest
from litestar.exceptions import ClientException, PermissionDeniedException
from sqlalchemy import select

from buildapp.db_test_support import add_account, add_member, sign_in_member
from buildapp.hosted_tunnel_assignments import PairingIdentity
from buildapp.hosted_tunnel_models import HostedTunnelAssignment
from buildapp.hosted_tunnel_setup import reserve
from buildapp.models import AccountPolicy, Device, HostedModeReport
from buildapp.skrift_app_test_support import on_database
from buildapp.test_disabled_account_access import account as account, skrift_app as skrift_app
from buildapp.test_bridge_http_postgres import postgres_sessions as postgres_sessions
from buildapp.test_device_transport import store_device, transport_client as transport_client
from buildapp.test_hosted_tunnel_provisioner import WRAPPING_KEY, ZONE, env as env
from buildapp.test_usage_controller import assignment


@pytest.fixture(autouse=True)
def settings(monkeypatch, tmp_path):
    path = tmp_path / "test-key"
    path.write_bytes(base64.b64encode(WRAPPING_KEY))
    monkeypatch.setenv("HOSTED_TUNNEL_WRAPPING_KEY_FILE", str(path))
    monkeypatch.setenv("HOSTED_TUNNEL_ACCOUNT_ID", "fixture-account")
    monkeypatch.setenv("HOSTED_TUNNEL_HOST_PREFIX", "b")
    monkeypatch.setenv("HOSTED_TUNNEL_ZONE_NAME", ZONE)
    monkeypatch.setenv("BUILD_TUNNEL_LIMITS", "1")


async def report(db, device, *, explicit=False):
    row = HostedModeReport(
        device_id=device.id, owner_user_id=device.owner_user_id,
        pairing_created_at=device.created_at, authorization_epoch=device.authorization_epoch,
        mode="hosted", hosted_capable=True, revision=uuid4(),
        independent_rtc=explicit, explicit_setup=explicit,
    )
    db.add(row)
    await db.commit()
    return str(row.revision)


def test_owner_requests_one_slot_against_a_current_report(transport_client, monkeypatch):
    client = transport_client
    owner = sign_in_member(client)

    async def seed():
        async with client.app.state.make_session() as db:
            db.add(AccountPolicy(id=owner, tunnel_access=True, tunnel_limit=1))
            device = await store_device(db, owner)
            other = await store_device(db, owner)
            return device.id, await report(db, device), other.id, await report(db, other)

    def listing():
        return {d["id"]: d["transport"] for d in client.get("/api/devices").json()["devices"]}

    with client.portal() as portal:
        device, revision, other, second = portal.call(seed)
    path = f"/api/devices/{device}/hosted-tunnel/setup"
    body = {"revision": revision}
    monkeypatch.delenv("BUILD_TUNNEL_LIMITS")
    assert "tunnel_setup" not in listing()[str(device)]
    assert client.post(path, json=body).status_code == 403
    monkeypatch.setenv("BUILD_TUNNEL_LIMITS", "1")
    with monkeypatch.context() as broken:
        broken.delenv("HOSTED_TUNNEL_WRAPPING_KEY_FILE")
        assert "tunnel_setup" not in listing()[str(device)]
        assert client.post(path, json=body).status_code == 403
    assert listing()[str(device)]["tunnel_setup"] == {"state": "available", **body}
    assert client.post(path, json={"revision": str(uuid4())}).status_code == 409
    assert client.post(path, json=body).json() == {"status": "pending"}
    first = listing()[str(device)]
    assert first["source"] == "hosted" and "tunnel_setup" not in first
    assert client.post(path, json=body).json() == {"status": "pending"}
    assert listing()[str(device)] == first
    assert listing()[str(other)]["tunnel_setup"]["state"] == "limit"
    assert client.post(f"/api/devices/{other}/hosted-tunnel/setup", json={"revision": second}).status_code == 409
    sign_in_member(client, "foreign@example.test")
    assert client.post(path, json=body).status_code == 403


@pytest.mark.asyncio
async def test_worker_requires_committed_slot_and_never_transfers_it(env):
    worker = env.worker()
    await worker.reconcile_once()
    assert not await env.row() and not env.api.tunnels
    async with env.db.begin() as db:
        device = await db.get(Device, env.device.id)
        revision = await report(db, device)
    async with env.db.begin() as db:
        assert await reserve(db, device.owner_user_id, device.id, revision) == "pending"
        assert not env.api.tunnels
    assert (await env.row()).state == "pending"
    await worker.reconcile_once()
    ready = await env.row()
    assert ready.state == "ready" and len(env.api.tunnels) == 1
    async with env.db.begin() as db:
        (await db.get(AccountPolicy, device.owner_user_id)).tunnel_limit = 0
    await worker.reconcile_once()
    assert (await env.row()).tunnel_id == ready.tunnel_id
    async with env.db.begin() as db:
        current = await db.get(Device, device.id)
        current.authorization_epoch += 1
    env.reports.pairings = {PairingIdentity.from_device(current)}
    await worker.reconcile_once()
    await worker.reconcile_once()
    assert not await env.row() and not env.api.tunnels


@pytest.mark.asyncio
async def test_enabling_limits_keeps_over_allowance_tunnels_and_refuses_another(env, monkeypatch):
    from buildapp.hosted_tunnel_source import current_assignment, hosted_mode_source

    monkeypatch.delenv("BUILD_TUNNEL_LIMITS")
    owner = env.device.owner_user_id
    env.reports = hosted_mode_source
    async with env.db() as db:
        # Four ready tunnels exceed the default preview allowance of three.
        devices = [env.device] + [await store_device(db, owner) for _ in range(3)]
        for device in devices:
            revision = await report(db, device, explicit=True)
            assert await reserve(db, owner, device.id, revision) == "pending"
            await db.commit()
        extra = await store_device(db, owner)
        revision = await report(db, extra, explicit=True)

    async def ready_tunnels():
        async with env.db() as db:
            rows = [await current_assignment(db, device) for device in devices]
            assert all(row and row.state == "ready" for row in rows)
            return [(row.tunnel_id, row.generation) for row in rows]

    worker = env.worker()
    await worker.reconcile_once()
    before = await ready_tunnels()

    monkeypatch.setenv("BUILD_TUNNEL_LIMITS", "1")
    await worker.reconcile_once()
    assert await ready_tunnels() == before
    async with env.db() as db:
        with pytest.raises(ClientException) as failure:
            await reserve(db, owner, extra.id, revision)
        assert failure.value.status_code == 409 and failure.value.detail == "Tunnel limit reached"
        assert await db.get(HostedTunnelAssignment, extra.id) is None


@pytest.mark.asyncio
async def test_concurrent_requests_share_one_last_slot(postgres_sessions):
    async with postgres_sessions() as db:
        user = await add_account(db, "owner@example.test")
        await add_member(db, user, "owner@example.test")
        db.add_all([AccountPolicy(id=user, tunnel_access=True), assignment(user, "ready"),
                    assignment(user, "removing"), assignment(uuid4(), "pending")])
        devices = [await store_device(db, user) for _ in range(2)]
        requests = [(d.id, await report(db, d)) for d in devices]

    async def attempt(device, revision):
        try:
            async with postgres_sessions.begin() as db:
                return await reserve(db, user, device, revision)
        except ClientException as exc:
            return exc.status_code

    assert set(await asyncio.gather(*(attempt(*pair) for pair in requests))) == {"pending", 409}
    async with postgres_sessions() as db:
        states = await db.scalars(select(HostedTunnelAssignment.state).where(
            HostedTunnelAssignment.owner_user_id == user))
        assert sorted(states) == ["pending", "ready", "removing"]


@pytest.mark.asyncio
async def test_access_report_and_pairing_rechecked_before_setup(db):
    user = await add_account(db, "user@example.test")
    await add_member(db, user, "user@example.test")
    device = await store_device(db, user)
    revision = await report(db, device)
    with pytest.raises(PermissionDeniedException):
        await reserve(db, user, device.id, revision)
    db.add(AccountPolicy(id=user, tunnel_access=True))
    device.authorization_epoch += 1
    await db.commit()
    with pytest.raises(ClientException) as failure:
        await reserve(db, user, device.id, revision)
    assert failure.value.status_code == 409
    assert await db.get(HostedTunnelAssignment, device.id) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("changed", ["grant", "off", "personal", "unsupported", "zero"])
async def test_latest_mode_grant_and_allowance_win_over_a_stale_offer(db, changed):
    user = await add_account(db, "user@example.test")
    await add_member(db, user, "user@example.test")
    device = await store_device(db, user)
    revision = await report(db, device)
    mode = await db.scalar(select(HostedModeReport))
    mode.hosted_capable = changed != "unsupported"
    if changed in ("off", "personal"):
        mode.mode = changed
    db.add(AccountPolicy(id=user, tunnel_access=changed != "grant",
                         tunnel_limit=0 if changed == "zero" else None))
    await db.commit()
    with pytest.raises(ClientException) as failure:
        await reserve(db, user, device.id, revision)
    assert failure.value.status_code == (403 if changed == "grant" else 409)
    assert await db.get(HostedTunnelAssignment, device.id) is None


@pytest.mark.parametrize("desktop", [False, True])
def test_setup_obeys_membership_on_browser_and_desktop(account, desktop):
    async def configure(db):
        db.add(AccountPolicy(id=account.user, tunnel_access=True))
        return await report(db, await db.get(Device, account.device))

    body = {"revision": on_database(account.client, configure)}
    path = f"/api/devices/{account.device}/hosted-tunnel/setup"
    headers = {}
    if desktop:
        account.client.cookies.clear()
        headers = account.desktop
    assert account.client.post(path, json=body, headers=headers).json() == {"status": "pending"}
    account.disable()
    assert account.client.post(path, json=body, headers=headers).status_code == 403


@pytest.mark.asyncio
async def test_administrator_without_invite_keeps_existing_grant(db):
    owner = await add_account(db, "admin@example.test", administrator=True)
    policy = AccountPolicy(id=owner, tunnel_access=False, tunnel_limit=0)
    db.add(policy)
    device = await store_device(db, owner)
    revision = await report(db, device)
    with pytest.raises(PermissionDeniedException):
        await reserve(db, owner, device.id, revision)
    policy.tunnel_access = True
    await db.commit()
    assert await reserve(db, owner, device.id, revision) == "pending"


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy", [False, True])
async def test_independent_setup_is_explicit_and_reservations_survive_rollbacks(env, monkeypatch, legacy):
    from buildapp.accounts import account_policy
    from buildapp.hosted_tunnel_setup import offer

    monkeypatch.delenv("BUILD_TUNNEL_LIMITS")
    monkeypatch.delenv("BUILD_INVITE_TUNNELS", raising=False)
    user = env.device.owner_user_id
    async with env.db() as db:
        policy = await db.get(AccountPolicy, user)
        policy.tunnel_access = legacy
        policy.tunnel_limit = 0
        device = await db.get(Device, env.device.id)
        revision = await report(db, device, explicit=True)
        current = await account_policy(db, user)
        if not legacy:
            assert await offer(db, device, current) is None
            with pytest.raises(PermissionDeniedException):
                await reserve(db, user, device.id, revision)
            await db.rollback()
            await db.refresh(device)
        monkeypatch.setenv("BUILD_INVITE_TUNNELS", "1")
        assert await offer(db, device, current) == {"state": "available", "revision": revision}
    worker = env.worker()
    await worker.reconcile_once()
    assert not await env.row() and not env.api.tunnels
    async with env.db.begin() as db:
        assert await reserve(db, user, device.id, revision) == "pending"
    pending = await env.row()
    monkeypatch.delenv("BUILD_INVITE_TUNNELS")
    await worker.reconcile_once()
    ready = await env.claimable()
    assert (ready.hostname, ready.generation) == (pending.hostname, pending.generation)
    async with env.db.begin() as db:
        mode = await db.scalar(select(HostedModeReport))
        mode.independent_rtc = False
    await worker.reconcile_once()
    assert (await env.claimable()).tunnel_id == ready.tunnel_id
    async with env.db.begin() as db:
        from buildapp.device_transport import rtc_allowed

        assert not await rtc_allowed(db, device)
        (await db.get(AccountPolicy, user)).build_tunnel = False
    await worker.reconcile_once()
    assert await env.claimable() is None
    await worker.reconcile_once()
    assert not await env.row() and not env.api.tunnels


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["invite", "denied", "withdrawn", "legacy", "administrator"])
async def test_invite_rollout_only_offers_to_eligible_modern_pairings(db, monkeypatch, case):
    from buildapp.accounts import account_policy
    from buildapp.device_transport import transport_projection

    monkeypatch.delenv("BUILD_TUNNEL_LIMITS")
    monkeypatch.setenv("BUILD_INVITE_TUNNELS", "1")
    email = "account@example.test"
    user = await add_account(db, email, administrator=case == "administrator")
    if case != "administrator":
        await add_member(db, user, email)
    if case == "denied":
        db.add(AccountPolicy(id=user, build_tunnel=False))
    if case == "withdrawn":
        db.add(AccountPolicy(id=user, promotion_revision=2))
    device = await store_device(db, user)
    revision = await report(db, device, explicit=case != "legacy")
    policy = await account_policy(db, user)
    listing = await transport_projection(db, device, None, policy=policy)
    assert listing["rtc_allowed"] and not policy.tunnel_access
    if case == "invite":
        assert listing["tunnel_setup"] == {"state": "available", "revision": revision}
        assert await reserve(db, user, device.id, revision) == "pending"
    else:
        assert "tunnel_setup" not in listing
        with pytest.raises(PermissionDeniedException):
            await reserve(db, user, device.id, revision)
