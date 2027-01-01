"""Only the signed-in member's estimates, plan and held tunnel slots are public."""

from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
import yaml
from litestar.testing import TestClient
from skrift.auth.tokens import create_signed_token

from buildapp import usage_controller
from buildapp.db_test_support import (
    asgi_app, in_memory_session_maker, revoke_every_invite, session_backend_config,
    sign_in_member, sign_out,
)
from buildapp.desktop_auth import DESKTOP_CLIENT_ID
from buildapp.hosted_tunnel_models import HostedTunnelAssignment
from buildapp.models import AccountPolicy
from buildapp.turn_models import PROVIDER, TurnBucket, TurnTag

NOW = datetime(2026, 12, 31, 18, tzinfo=UTC)
OAUTH_SECRET = "fixture-secret-for-desktop-usage"


@pytest.mark.parametrize("name", ["app.yaml", "app.dev.yaml", "app.mail.yaml", "app.channel-dev.yaml"])
def test_every_application_serves_usage(name):
    config = yaml.safe_load((Path(__file__).resolve().parents[1] / name).read_text())
    assert "buildapp.usage_controller:UsageController" in config["controllers"]


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(usage_controller, "utc_now", lambda: NOW)
    monkeypatch.setattr(usage_controller, "provide_build_channel", lambda: "dev")
    monkeypatch.setattr(
        "buildapp.desktop_auth.get_settings", lambda: SimpleNamespace(secret_key=OAUTH_SECRET),
    )
    config = session_backend_config()
    app = asgi_app(
        [usage_controller.UsageController], session_maker=in_memory_session_maker(), session_config=config,
    )
    with TestClient(app=app, session_config=config) as test_client:
        yield test_client


def test_usage_requires_a_current_member_even_with_a_desktop_token(client):
    assert client.get("/api/usage").status_code == 401
    user = sign_in_member(client)
    token = create_signed_token(
        {"type": "access", "client_id": DESKTOP_CLIENT_ID, "scope": "openid", "user_id": str(user)},
        OAUTH_SECRET, 300,
    )
    sign_out(client)
    headers = {"Authorization": f"Bearer {token}"}
    assert client.get("/api/usage", headers=headers).status_code == 200
    revoke_every_invite(client)
    assert client.get("/api/usage", headers=headers).status_code == 403


def test_no_measurements_is_not_an_estimate_of_zero(client):
    sign_in_member(client)
    response = client.get("/api/usage")
    assert response.status_code == 200
    assert "no-store" in response.headers["cache-control"]
    assert response.json() == {
        "plan": {
            "id": "invite_preview", "name": "Invite-only alpha", "invite_preview": True,
            "turn_limit_bytes": 10_000_000_000, "tunnel_limit": 3,
        },
        "turn": {
            "month": "2026-12", "egress_bytes": None, "estimated": True, "status": "unavailable",
            "updated_at": None, "reset_at": "2027-01-01T00:00:00+00:00",
            "coverage_start": None, "covered_buckets": 0,
        },
        "tunnels": {"count": 0, "device_ids": [], "updated_at": NOW.isoformat()},
        "history": [],
    }
    assert client.get("/api/usage?month=2026-13").status_code == 400
    assert client.get("/api/usage?month=0999-12").json()["turn"]["month"] == "0999-12"


def assignment(owner, state):
    device = uuid4()
    return HostedTunnelAssignment(
        device_id=device, owner_user_id=owner, pairing_created_at=NOW, authorization_epoch=0,
        generation=1, label=device.hex, hostname=f"{device.hex}.example.test", state=state,
        tunnel_id=uuid4(), dns_record_id=device.hex, encrypted_secret=b"private",
    )


def bucket(tag, egress_bytes, polled_at=NOW, environment="dev"):
    return TurnBucket(
        environment=environment, key_id="provider-key", tag=tag, bucket=polled_at - timedelta(minutes=5),
        polled_at=polled_at, egress_bytes=egress_bytes,
    )


def test_selected_month_and_history_are_scoped_to_the_session_and_keep_live_slots(client):
    other = sign_in_member(client, "other@example.test")
    owner = sign_in_member(client)
    slots = [assignment(owner, state) for state in ("ready", "pending", "removing")]
    old = NOW.replace(month=11, day=30)
    mine, theirs = "a" * 32, "b" * 32

    async def seed():
        async with client.app.state.make_session() as db:
            db.add_all([
                AccountPolicy(id=owner, turn_limit_bytes=800, tunnel_limit=2),
                *slots, assignment(other, "ready"),
                TurnTag(environment="dev", user_id=owner, tag=mine),
                TurnTag(environment="dev", user_id=other, tag=theirs),
                TurnTag(environment="prod", user_id=owner, tag="c" * 32),
                bucket(PROVIDER, 7000, environment="prod"), bucket("c" * 32, 7000, environment="prod"),
                bucket(PROVIDER, 5000), bucket(mine, 900), bucket(theirs, 4100),
                bucket(PROVIDER, 100, old), bucket(mine, 100, old),
            ])
            await db.commit()

    with client.portal() as portal:
        portal.call(seed)
    response = client.get(f"/api/usage?user_id={other}")
    result = response.json()
    assert result["plan"]["turn_limit_bytes"] == 800
    assert result["plan"]["tunnel_limit"] == 2
    assert result["tunnels"] == {
        "count": 3, "device_ids": sorted(str(slot.device_id) for slot in slots), "updated_at": NOW.isoformat(),
    }
    assert result["turn"]["status"] == "available"
    assert result["turn"]["egress_bytes"] == 900
    assert result["turn"]["updated_at"] == NOW.isoformat()
    assert [(row["month"], row["egress_bytes"]) for row in result["history"]] == [
        ("2026-12", 900), ("2026-11", 100),
    ]
    for private in (mine, theirs, str(other), "provider-key", "example.test", "private"):
        assert private not in response.text

    november = client.get("/api/usage?month=2026-11").json()
    assert november["turn"]["egress_bytes"] == 100
    assert november["turn"]["reset_at"] == "2026-12-01T00:00:00+00:00"
    assert november["tunnels"] == result["tunnels"]
    assert november["plan"] == result["plan"]


@pytest.mark.parametrize(("age", "status"), [(0, "available"), (60, "stale")])
def test_polled_zero_keeps_age_and_status(client, age, status):
    sign_in_member(client)
    last_poll = NOW - timedelta(minutes=age)

    async def seed():
        async with client.app.state.make_session() as db:
            db.add(bucket(PROVIDER, 0, last_poll))
            await db.commit()

    with client.portal() as portal:
        portal.call(seed)
    turn = client.get("/api/usage").json()["turn"]
    assert turn["egress_bytes"] == 0
    assert turn["status"] == status
    assert turn["updated_at"] == last_poll.isoformat()
