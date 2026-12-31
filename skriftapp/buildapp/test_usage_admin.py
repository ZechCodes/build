"""Server-side access and paging of usage across accounts."""

from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import pytest
import yaml
from litestar.plugins.jinja import JinjaTemplateEngine
from litestar.template import TemplateConfig
from litestar.testing import TestClient
from skrift.admin.navigation import ADMIN_NAV_TAG
from skrift.db.models.user import User
from sqlalchemy import update

from buildapp import usage_admin
from buildapp.db_test_support import (
    TEMPLATES_DIR, admin_template_environment, asgi_app, in_memory_session_maker,
    session_backend_config, sign_in, sign_in_member,
)
from buildapp.hosted_tunnel_models import HostedTunnelAssignment
from buildapp.models import AccountPolicy, AccountPolicyAudit, Device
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
                   session_config=config, template_config=TemplateConfig(
                       directory=TEMPLATES_DIR, engine=JinjaTemplateEngine,
                   ))
    app.template_engine.engine.loader = admin_template_environment().loader
    app.template_engine.engine.globals["site_name"] = lambda: "Build"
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


PAGE = "/admin/usage"
GB = 1_000_000_000


def test_usage_navigation_and_access(client):
    def denied(target):
        for url in (PAGE, f"{PAGE}/{target}"):
            assert client.get(url).status_code in (401, 403)

    denied(uuid4())
    member_id = sign_in(client, "uninvited@example.test")
    urls = (PAGE, f"{PAGE}/{member_id}")
    denied(member_id)
    member = sign_in_member(client)
    persist(client, AccountPolicy(id=member, account_type="admin"))
    denied(member_id)
    admin = sign_in(client, "admin@example.test", administrator=True)
    for url in urls:
        response = client.get(url)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert "No TURN data" in response.text
        assert "uninvited@example.test" in response.text
        assert client.post(url).status_code == 405
    handler = usage_admin.UsageAdminController.dashboard
    assert ADMIN_NAV_TAG in handler.tags and handler.opt["label"] == "Usage"
    assert client.get(f"{PAGE}/{uuid4()}").status_code == 404

    async def disable():
        async with client.app.state.make_session.begin() as db:
            await db.execute(update(User).where(User.id == admin).values(is_active=False))

    with client.portal() as portal:
        portal.call(disable)
    denied(member_id)


def sample(tag, amount, when, environment="dev"):
    return TurnBucket(environment=environment, key_id="private-key", tag=tag,
                      bucket=when - timedelta(minutes=5), polled_at=when, egress_bytes=amount)


def test_overview_cost_trends_unmatched_and_stale_collection(client):
    user = sign_in_member(client)
    sign_in(client, "admin@example.test", administrator=True)
    tag = "b" * 32
    old = NOW - timedelta(minutes=30)
    persist(client, TurnTag(environment="dev", user_id=user, tag=tag),
            sample(PROVIDER, 900 * GB, old - timedelta(days=1)),
            sample(PROVIDER, 125 * GB, old), sample(UNTAGGED, 6 * GB, old),
            sample("?", 7 * GB, old), sample(tag, 9 * GB, old),
            sample(PROVIDER, 701 * GB, old.replace(month=10)),
            sample(PROVIDER, 9999 * GB, NOW, "prod"),
            *(slot(user, state) for state in ("ready", "removing", "pending")))
    html = client.get(PAGE).text
    for value in ("1,025 GB", "$1.25", "13 GB", "900 GB", "125 GB", "701 GB",
                  "Collection is late", "17:30", "Near limit", "At limit", "90%", "3 / 10",
                  "1,000", "estimate"):
        assert value in html
    assert all(value not in html for value in ("9,999", "private-key", tag))
    assert "Collection is late" in client.get(f"{PAGE}/{user}").text
    assert "member@example.com" not in client.get(PATH).text


def test_account_page_is_scoped_escaped_and_read_only(client):
    user = sign_in_member(client)
    admin = sign_in(client, "admin@example.test", administrator=True)
    tag = "e" * 32
    device = Device(id=uuid4(), name="<script>bridge</script>", owner_user_id=user, approved=True,
                    identity_public_key_b64="identity-secret", transport_public_key_b64="transport-secret",
                    last_seen_at=NOW)
    persist(client, TurnTag(environment="dev", user_id=user, tag=tag),
            sample(PROVIDER, 8 * GB, NOW), sample(tag, 2 * GB, NOW),
            sample(PROVIDER, 19 * GB, NOW.replace(month=10)), sample(tag, 14 * GB, NOW.replace(month=10)),
            AccountPolicy(id=user, turn_limit_bytes=0),
            AccountPolicyAudit(target_user_id=user, actor="ops@example.test",
                               old_policy={}, new_policy={"turn_limit_bytes": 0}),
            device, slot(user, "removing"), slot(admin, "pending"))
    html = client.get(f"{PAGE}/{user}").text
    for value in ("2 GB", "14 GB", "ops@example.test", "Over limit", "Removing",
                  "&lt;script&gt;bridge&lt;/script&gt;", "18:00", "Unpaired device", str(user)):
        assert value in html
    assert all(value not in html for value in ("identity-secret", "transport-secret", "private-key",
                                                "<script>bridge", "Pending", "Collection is late", tag))


def test_search_page_and_sort_preserve_context(client):
    sign_in(client, "admin@example.test", administrator=True)
    persist(client, *(User(id=uuid4(), email=f"acct+{i:03}@example.test") for i in range(115)))
    html = client.get(PAGE, params=dict(q="acct+", page=2, sort="account", order="asc")).text
    assert "acct+025@example.test" in html and "acct+000@example.test" not in html
    assert "acct%2B" in html and "Previous" in html and "Next" in html
    assert "No matching accounts" in client.get(PAGE, params={"q": "absent"}).text
    for query in ("page=0", "sort=unknown", "order=injected", "q=" + "x" * 300):
        assert client.get(f"{PAGE}?{query}").status_code == 400


def test_previous_poll_survives_month_boundary_and_backfill_does_not_hide_lag(client, monkeypatch):
    admin = sign_in(client, "admin@example.test", administrator=True)
    midnight = datetime(2027, 1, 1, tzinfo=UTC)
    monkeypatch.setattr(usage_admin, "utc_now", lambda: midnight + timedelta(hours=1))
    monkeypatch.delenv("HOSTED_TUNNEL_CAPACITY")
    persist(client, sample(PROVIDER, 12 * GB, midnight))
    html = client.get(PAGE).text
    assert "No TURN data this month" in html and "Collection is late" in html
    assert "01 Jan 2027, 00:00 UTC" in html and "Capacity unset" in html
    assert "$0.00" not in html
    older = sample(PROVIDER, 0, midnight + timedelta(minutes=5))
    older.polled_at = midnight + timedelta(hours=1)
    persist(client, older)
    for url in (PAGE, f"{PAGE}/{admin}"):
        html = client.get(url).text
        assert "Collection is late" in html and "0 B" in html
        assert "No TURN data this month" not in html


def test_view_distinguishes_zero_from_absent_and_shows_exact_limit_state(client, monkeypatch):
    admin = sign_in(client, "admin@example.test", administrator=True)
    monkeypatch.setenv("HOSTED_TUNNEL_CAPACITY", "0")
    empty = client.get(PAGE).text
    assert "No successful polls" in empty and "$0.00" not in empty and "0 / 0" in empty
    persist(client, sample(PROVIDER, 1_000 * GB, NOW),
            TurnTag(user_id=admin, environment="dev", tag="f" * 32),
            sample("f" * 32, 8 * GB, NOW))
    covered = client.get(PAGE).text
    assert "$0.00" in covered and "80%" in covered and "Near limit" in covered
    assert "No data" in covered and "Collection is late" not in covered
    assert "0 B untagged" in covered and "0 B unknown" in covered


def test_recent_poll_with_missing_intervals_is_partial(client):
    admin = sign_in(client, "admin@example.test", administrator=True)
    persist(client, sample(PROVIDER, 25 * GB, NOW))
    for url in (PAGE, f"{PAGE}/{admin}"):
        html = client.get(url).text
        assert "Partial month" in html and "Collection is late" not in html


def test_old_month_with_a_gap_is_flagged_even_after_a_recent_poll(client):
    admin = sign_in(client, "admin@example.test", administrator=True)
    # Only the last interval of November is present and the poll was on time.
    persist(client, sample(PROVIDER, 9 * GB, datetime(2026, 12, 1, tzinfo=UTC)))
    assert "Nov 2026 · 9 GB · Partial" in client.get(PAGE).text
    assert "Incomplete" in client.get(f"{PAGE}/{admin}").text
