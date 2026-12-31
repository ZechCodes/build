"""Server-side access and paging of usage across accounts."""

from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import pytest
import yaml
from litestar.testing import TestClient
from skrift.db.models.user import User
from sqlalchemy import update

from buildapp import usage_admin
from buildapp.db_test_support import (
    asgi_app, in_memory_session_maker, session_backend_config, sign_in, sign_in_member,
)
from buildapp.hosted_tunnel_models import HostedTunnelAssignment
from buildapp.models import AccountPolicy
from buildapp.turn_models import PROVIDER, UNTAGGED, TurnBucket, TurnTag

PATH = "/api/admin/usage"
NOW = datetime(2026, 12, 31, 18, tzinfo=UTC)


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(usage_admin, "utc_now", lambda: NOW)
    monkeypatch.setattr(usage_admin, "provide_build_channel", lambda: "dev")
    monkeypatch.setenv("HOSTED_TUNNEL_CAPACITY", "10")
    config = session_backend_config()
    app = asgi_app([usage_admin.UsageAdminController], session_maker=in_memory_session_maker(),
                   session_config=config)
    with TestClient(app=app, session_config=config) as test_client:
        yield test_client


def persist(client, *objects):
    async def save():
        async with client.app.state.make_session.begin() as db:
            db.add_all(objects)
    with client.portal() as portal:
        portal.call(save)


def test_only_active_skrift_administrators_can_list_usage(client):
    assert client.get(PATH).status_code == 401
    sign_in(client, "uninvited@example.test")
    assert client.get(PATH).status_code == 401
    invitee = sign_in_member(client)
    persist(client, AccountPolicy(id=invitee, account_type="admin"))
    assert client.get(PATH).status_code == 401
    admin = sign_in(client, "admin@example.test", administrator=True)
    response = client.get(PATH)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["turn"]["status"] == "unavailable"
    assert all(row["egress_bytes"] is None for row in response.json()["accounts"])

    async def disable():
        async with client.app.state.make_session.begin() as db:
            await db.execute(update(User).where(User.id == admin).values(is_active=False))

    with client.portal() as portal:
        portal.call(disable)
    assert client.get(PATH).status_code in (401, 403)


def slot(owner, state):
    device = uuid4()
    return HostedTunnelAssignment(
        device_id=device, owner_user_id=owner, pairing_created_at=NOW, authorization_epoch=0,
        generation=1, label=device.hex, hostname=f"{device.hex}.example.test", state=state,
        tunnel_id=uuid4(), dns_record_id=device.hex, encrypted_secret=b"private",
    )


def test_monthly_paging_and_live_tunnel_usage(client):
    other = sign_in_member(client)
    admin = sign_in(client, "admin@example.test", administrator=True)
    tag = "a"*32
    old = NOW - timedelta(minutes=30)

    def bucket(identity, size):
        return TurnBucket(environment="dev", key_id="private-key", tag=identity,
                          bucket=old - timedelta(minutes=5), polled_at=old, egress_bytes=size)

    persist(client, TurnTag(environment="dev", user_id=other, tag=tag),
            bucket(PROVIDER, 123), bucket(tag, 100), bucket(UNTAGGED, 23),
            *(slot(admin, state) for state in ("ready", "removing", "pending")),
            slot(other, "ready"), AccountPolicy(id=other, tunnel_limit=5))
    first = client.get(PATH + "?page_size=1&sort=turn&order=desc")
    assert first.status_code == 200
    data = first.json()
    assert data["total_accounts"] == 2 and len(data["accounts"]) == 1
    assert data["turn"]["provider_bytes"] == 123 and data["turn"]["untagged_bytes"] == 23
    assert data["turn"]["status"] == "stale"
    assert data["tunnels"] == {"count": 4, "capacity": 10, "updated_at": NOW.isoformat()}
    row, = data["accounts"]
    assert row["account_id"] == str(other) and row["egress_bytes"] == 100
    assert row["tunnels"] == 1 and row["plan"]["tunnel_limit"] == 5
    assert all(value not in first.text for value in (tag, "private-key", "example.test"))
    page = client.get(PATH + "?page=2&page_size=1").json()
    assert page["accounts"][0]["account_id"] == str(admin)
    assert page["accounts"][0]["egress_bytes"] == 0
    assert client.get(PATH + "?sort=tunnels").json()["accounts"][0]["tunnels"] == 3
    assert client.get(PATH + "?month=2026-11").json()["turn"]["provider_bytes"] is None


@pytest.mark.parametrize("query", ["page=0", "page_size=101", "sort=tag", "order=x", "month=2026-00"])
def test_invalid_parameters(client, query):
    sign_in(client, "admin@example.test", administrator=True)
    assert client.get(PATH + "?" + query).status_code == 400


@pytest.mark.parametrize("channel", ["app.yaml", "app.channel-dev.yaml", "app.dev.yaml", "app.mail.yaml"])
def test_registration(channel):
    config = yaml.safe_load((Path(__file__).parents[1] / channel).read_text())
    assert "buildapp.usage_admin:UsageAdminController" in config["controllers"]


@pytest.mark.parametrize("channel", ["", "dev"])
def test_deploy_takes_optional_analytics_and_capacity(channel):
    path = Path(__file__).parents[2] / "deploy/k8s" / channel / "app.yaml"
    app = next(obj for obj in yaml.safe_load_all(path.read_text()) if obj["kind"] == "Deployment")
    env = {item["name"]: item for item in app["spec"]["template"]["spec"]["containers"][0]["env"]}
    for key in ("CF_TURN_ANALYTICS_TOKEN", "CF_TURN_ACCOUNT_ID"):
        assert env[key]["valueFrom"]["secretKeyRef"] == dict(name="build-app", key=key, optional=True)
    assert env["HOSTED_TUNNEL_CAPACITY"]["valueFrom"]["configMapKeyRef"] == dict(
        name="build-hosted-tunnel", key="HOSTED_TUNNEL_CAPACITY", optional=True,
    )
