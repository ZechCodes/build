"""What a disabled account still gets from the real app, one test per way in (#1929).

Every test asserts the wanted refusal, after proving the same request worked while the
account was active. ``User.is_active`` is the switch: accounts are disabled in the
database."""

from __future__ import annotations

import base64
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from uuid import UUID, uuid4

import pytest
import yaml
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from litestar.testing import TestClient
from skrift.auth.tokens import create_signed_token
from skrift.config import get_settings
from skrift.db.models.oauth2_client import OAuth2Client
from skrift.db.models.user import User
from sqlalchemy import update

from buildapp import devices_controller, ice_servers, oauth_account_guard, presence
from buildapp.bridge_http_test_support import build_login_app, framework_client, real_login
from buildapp.db_test_support import add_member
from buildapp.models import Device, Invite
from buildapp.skrift_app_test_support import on_database

RELAY = {"x-internal-secret": "relay-test-secret"}
REDIRECT = "getbuilding://oauth/callback"
VERIFIER = "a-code-verifier-of-a-length-the-spec-allows"
APP_ROOT = Path(__file__).resolve().parents[1]
#: The refusal a bridge ends its connections on. ``bridge/tests/presence.rs`` reads
#: the same file.
REFUSAL = (
    (APP_ROOT.parent / "bridge/tests/fixtures/heartbeat_refusal.txt").read_text().strip()
)


@dataclass
class Account:
    client: TestClient
    user: UUID
    device: UUID
    identity: Ed25519PrivateKey

    @property
    def desktop(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token('access')}"}

    def token(self, kind: str, **extra: str) -> str:
        payload = {
            "type": kind,
            "user_id": str(self.user),
            "client_id": "build-desktop",
            "scope": "openid",
            "family_id": uuid4().hex,
        }
        return create_signed_token(payload | extra, get_settings().secret_key, 300)

    def disable(self) -> None:
        self._set_active(False)

    def enable(self) -> None:
        self._set_active(True)

    def _set_active(self, active: bool) -> None:
        async def work(db):
            (await db.get(User, self.user)).is_active = active
            await db.commit()

        on_database(self.client, work)

    def remove_membership(self) -> None:
        async def work(db):
            await db.execute(
                update(Invite)
                .where(Invite.redeemed_by == self.user)
                .values(revoked_at=datetime.now(timezone.utc))
            )
            await db.commit()

        on_database(self.client, work)

    def revoke_device(self) -> None:
        async def work(db):
            (await db.get(Device, self.device)).approved = False
            await db.commit()

        on_database(self.client, work)

    def heartbeat(self, age_seconds: int):
        timestamp = int((datetime.now(timezone.utc) - timedelta(seconds=age_seconds)).timestamp())
        challenge = presence.heartbeat_challenge(str(self.device), timestamp)
        signature = base64.b64encode(self.identity.sign(challenge.encode())).decode()
        return self.client.post(
            devices_controller.HEARTBEAT_ROUTE_PATH,
            json={"device_id": str(self.device), "timestamp": timestamp, "signature_b64": signature},
        )

    def refresh(self, token: str | None = None):
        return self._exchange("refresh_token", refresh_token=token or self.token("refresh"))

    def exchange_code(self):
        challenge = base64.urlsafe_b64encode(sha256(VERIFIER.encode()).digest())
        code = self.token(
            "code",
            email="disabled@example.com",
            name="Disabled",
            picture_url="",
            redirect_uri=REDIRECT,
            code_challenge=challenge.decode().rstrip("="),
        )
        return self._exchange(
            "authorization_code", code=code, redirect_uri=REDIRECT, code_verifier=VERIFIER
        )

    def _exchange(self, grant: str, **fields: str):
        return self.client.post(
            "/oauth/token",
            data={"grant_type": grant, "client_id": "build-desktop", **fields},
        )


@pytest.fixture()
def skrift_app(tmp_path, monkeypatch):
    yield from build_login_app(tmp_path, monkeypatch)


@pytest.fixture()
def account(skrift_app, monkeypatch) -> Iterator[Account]:
    monkeypatch.setenv("INTERNAL_API_SECRET", RELAY["x-internal-secret"])
    monkeypatch.setattr(ice_servers, "ice_servers", lambda *_, custom_identifier=None: [])
    devices_controller.reset_replay_guard_for_tests()
    key = Ed25519PrivateKey.generate()
    public = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    with framework_client(skrift_app) as client:
        user, _ = real_login(client, "disabled@example.com")
        device = Device(
            id=uuid4(),
            name="laptop",
            owner_user_id=user,
            identity_public_key_b64=base64.b64encode(public).decode(),
            transport_public_key_b64="x25519-public",
            approved=True,
        )

        async def work(db):
            await add_member(db, user, "disabled@example.com")
            db.add(device)
            db.add(
                OAuth2Client(
                    client_id="build-desktop",
                    client_secret="",
                    display_name="Build Desktop",
                    redirect_uris=REDIRECT,
                    allowed_scopes="openid",
                    is_active=True,
                )
            )
            await db.commit()
            return device.id

        yield Account(client, user, on_database(client, work), key)


@pytest.mark.parametrize("caller", ["browser", "desktop"])
@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/api/devices"),
        ("GET", "/api/usage"),
        ("POST", "/api/gateway-token"),
        ("POST", "/api/rtc/ice-servers"),
    ],
)
def test_a_disabled_account_is_refused_what_a_webrtc_connection_needs(account, caller, method, path):
    headers = {}
    if caller == "desktop":
        account.client.cookies.clear()
        headers = account.desktop
    assert account.client.request(method, path, headers=headers).status_code < 300
    account.disable()
    assert account.client.request(method, path, headers=headers).status_code == 403


@pytest.mark.parametrize("ending", ["disable", "remove_membership"])
def test_the_relay_is_told_the_accounts_device_is_not_authorized(account, ending):
    path = f"/internal/devices/{account.device}"
    assert account.client.get(path, headers=RELAY).json()["approved"] is True
    getattr(account, ending)()
    assert account.client.get(path, headers=RELAY).json()["approved"] is False


@pytest.mark.parametrize("ending", ["disable", "remove_membership"])
def test_the_relay_cannot_admit_the_accounts_live_gateway_token(account, ending):
    minted = account.client.post("/api/gateway-token").json()
    path = f"/internal/gateway-token/{minted['token']}"
    assert account.client.get(path, headers=RELAY).status_code == 200
    getattr(account, ending)()
    assert account.client.get(path, headers=RELAY).status_code == 404


@pytest.mark.parametrize("grant", ["refresh", "exchange_code"])
def test_a_disabled_account_gets_no_desktop_token(account, grant):
    assert getattr(account, grant)().status_code == 200
    account.disable()
    refused = getattr(account, grant)()
    assert refused.status_code == 400
    assert refused.json()["error"] == "invalid_grant"


def test_a_refused_refresh_does_not_spend_the_token(account):
    token = account.token("refresh")
    account.disable()
    assert account.refresh(token).status_code == 400
    account.enable()
    assert account.refresh(token).status_code == 200


def test_a_failed_account_lookup_is_never_a_refused_grant(account, monkeypatch):
    """The desktop signs out on ``invalid_grant``, so a database fault must not be one."""

    async def database_fault(*_):
        raise OSError("database unavailable")

    monkeypatch.setattr(oauth_account_guard, "is_active_account", database_fault)
    failed = account.refresh()
    assert failed.status_code >= 500
    assert "invalid_grant" not in failed.text


@pytest.mark.parametrize(
    "fields",
    [
        {},
        {"grant_type": "client_credentials"},
        {"grant_type": "refresh_token"},
        {"grant_type": "refresh_token", "refresh_token": "not-a-token"},
    ],
)
def test_a_grant_that_names_no_account_is_left_to_the_endpoint(account, fields):
    refused = account.client.post("/oauth/token", data=fields)
    assert refused.status_code == 400
    assert refused.json()["error"] in {"invalid_grant", "unsupported_grant_type"}


def test_one_kind_of_token_cannot_stand_in_for_another(account):
    account.disable()
    refused = account.refresh(account.token("access"))
    assert refused.json() == {
        "error": "invalid_grant",
        "error_description": "Invalid or expired refresh token",
    }


@pytest.mark.parametrize("config", sorted(APP_ROOT.glob("app*.yaml")), ids=lambda path: path.name)
def test_every_deployment_guards_the_token_endpoint(config):
    middleware = yaml.safe_load(config.read_text())["middleware"]
    assert "buildapp.oauth_account_guard:DisabledAccountGuard" in middleware


@pytest.mark.parametrize("ending", ["disable", "remove_membership", "revoke_device"])
def test_the_bridge_learns_from_its_heartbeat_that_it_lost_its_authority(account, ending):
    assert account.heartbeat(age_seconds=3).status_code == 200

    getattr(account, ending)()

    lost = account.heartbeat(age_seconds=2)
    assert (lost.status_code, lost.json().get("detail")) == (401, REFUSAL)


def test_a_re_enabled_account_has_everything_back(account):
    account.disable()
    assert account.heartbeat(age_seconds=3).status_code == 401
    account.enable()
    assert account.heartbeat(age_seconds=2).status_code == 200
    assert account.client.get("/api/devices").status_code == 200
    device = account.client.get(f"/internal/devices/{account.device}", headers=RELAY)
    assert device.json()["approved"] is True


def test_no_other_heartbeat_refusal_reads_as_lost_authority(account):
    stale = account.heartbeat(age_seconds=100_000)
    account.identity = Ed25519PrivateKey.generate()
    forged = account.heartbeat(age_seconds=1)
    for refused in (stale, forged):
        assert refused.status_code == 401
        assert refused.json()["detail"] != REFUSAL
