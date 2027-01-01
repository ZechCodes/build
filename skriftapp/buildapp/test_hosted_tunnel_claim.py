"""End-to-end claim contract and its effects on existing endpoint authority."""

import asyncio
import base64
import json
import logging
from datetime import datetime, timedelta
from pathlib import Path
from uuid import uuid4

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from litestar.di import Provide
from litestar.exceptions import ClientException, NotAuthorizedException
from litestar.testing import TestClient
from skrift.db.models.user import User

from buildapp import bridge_http_auth as auth
from buildapp import hosted_tunnel_claim as claim
from buildapp import hosted_tunnel_source as source
from buildapp.accounts import account_policy
from buildapp.bridge_http_controller import BridgeHttpController
from buildapp.clock import utc_now
from buildapp.db_test_support import (
    asgi_app,
    create_skrift_tables,
    engine_for,
    file_session_maker,
    in_memory_session_maker,
)
from buildapp.device_transport import transport_projection
from buildapp.hosted_tunnel_credentials import decrypt_tunnel_secret, new_encrypted_secret
from buildapp.hosted_tunnel_models import HostedTunnelAssignment
from buildapp.hosted_tunnel_worker import SIGNED_MODE_SOURCE, _mode_source
from buildapp.models import AccountPolicy, Device
from buildapp.test_bridge_http_auth import ISSUER, ORIGIN, paired, registered, signed

ZONE = "builduser.net"
PERSONAL = {"mode": "personal", "hosted_capable": True}
HOSTED = {"mode": "hosted", "hosted_capable": True}
SYNTHETIC_SECRET = base64.b64encode(b"synthetic-test-marker-for-a-tunnel").decode()
CHALLENGE = "hosted-tunnel-challenge"
CLAIM = "hosted-tunnel-claim"
BINDING = "browser:client"
GENERATION = 2**51 + 17


def assignment_for(device, **changes):
    fields = {
        "device_id": device.id, "owner_user_id": device.owner_user_id,
        "pairing_created_at": device.created_at, "authorization_epoch": device.authorization_epoch,
        "generation": GENERATION, "label": "a" * 32, "hostname": f"b-{'a' * 32}.{ZONE}",
        "tunnel_id": uuid4(), "dns_record_id": "synthetic-dns-record", "state": "ready",
        "encrypted_secret": b"fake-encrypted-material",
    }
    return HostedTunnelAssignment(**(fields | changes))


class FakeAssignments:
    row = None
    after_materialize = None

    async def get_current_assignment(self, db_session, pairing, reports):
        identity = source.PairingIdentity.from_device(pairing)
        if self.row and identity in await reports.hosted_pairings(db_session):
            return self.row
        return None

    def materialize_connector_credentials(self, assignment):
        credentials = {
            "AccountTag": "synthetic-account",
            "TunnelID": str(assignment.tunnel_id),
            "TunnelSecret": SYNTHETIC_SECRET,
        }
        if self.after_materialize:
            self.after_materialize()
        return credentials

    def assign(self, device, **changes):
        self.row = assignment_for(device, **changes)
        return self.row


@pytest.fixture()
def assignments(monkeypatch, tmp_path):
    fake = FakeAssignments()
    monkeypatch.delenv("HOSTED_TUNNEL_ZONE_NAME", raising=False)
    monkeypatch.setenv("HOSTED_TUNNEL_HOST_PREFIX", "b")
    monkeypatch.setenv("HOSTED_TUNNEL_ACCOUNT_ID", "synthetic-account")
    key_file = tmp_path / "fixture-wrapping-key"
    key_file.write_bytes(base64.b64encode(bytes(range(32))))
    monkeypatch.setenv("HOSTED_TUNNEL_WRAPPING_KEY_FILE", str(key_file))
    monkeypatch.setattr(source, "get_current_assignment", fake.get_current_assignment)
    monkeypatch.setattr(source, "materialize_credentials", fake.materialize_connector_credentials)
    return fake


async def entitled(db, factory=paired):
    user, device, key = await factory(db)
    db.add(AccountPolicy(id=user, tunnel_access=True, promotion_revision=1))
    await db.commit()
    return user, device, key


def proof_for(key, device, challenge, report=HOSTED):
    return signed(
        key, device, CLAIM, **report, generation=challenge["generation"],
        challenge_id=challenge["challenge_id"], nonce=challenge["nonce"],
    )


async def reset(db, device):
    await db.rollback()
    await db.refresh(device)


async def begin(db, device, key, report=HOSTED):
    result = await claim.issue_challenge(
        db, device.id, signed(key, device, CHALLENGE, **report), ISSUER, utc_now(),
    )
    await db.commit()
    return result


async def submit(db, device, key, report=HOSTED):
    pending = await begin(db, device, key, report)
    result, _ = await claim.claim_assignment(
        db, device.id, proof_for(key, device, pending, report), ISSUER, utc_now(),
    )
    await db.commit()
    return result


@pytest.mark.asyncio
async def test_mode_and_policy_are_derived_only_from_signed_reports(db, assignments):
    user, device, key = await paired(db)
    assignments.assign(device)
    assert await submit(db, device, key) == {"status": "off"}
    assert await source.hosted_mode_source.hosted_pairings(db) == {
        source.PairingIdentity.from_device(device)
    }
    db.add(AccountPolicy(id=user, tunnel_access=True, promotion_revision=1))
    await db.commit()
    assert await submit(db, device, key, {"mode": "hosted", "hosted_capable": False}) == {
        "status": "setup", "reason": "update_required",
    }
    assert not await source.hosted_mode_source.hosted_pairings(db)
    assert await submit(db, device, key, PERSONAL) == {"status": "personal"}
    assert not await source.hosted_mode_source.hosted_pairings(db)
    assert await submit(db, device, key) == {"status": "setup", "reason": "assignment_changed"}
    assert await source.hosted_mode_source.hosted_pairings(db) == {
        source.PairingIdentity.from_device(device)
    }
    result = await submit(db, device, key)
    assert result == {
        "status": "assigned", "hostname": assignments.row.hostname, "generation": GENERATION,
        "credentials": assignments.materialize_connector_credentials(assignments.row),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["capacity", "collision"])
async def test_pending_assignment_reason_is_public_without_credentials(db, assignments, reason):
    user, device, key = await entitled(db)
    await submit(db, device, key)
    assignments.assign(
        device, state="pending", setup_reason=reason, tunnel_id=None, dns_record_id=None,
    )
    assert await submit(db, device, key) == {"status": "setup", "reason": reason}
    policy = await account_policy(db, user)
    assert await transport_projection(db, device, None, policy=policy) == {
        "source": "hosted", "rtc_allowed": True, "reason": reason, "origin": None,
        "assignment_revision": GENERATION,
    }


@pytest.mark.asyncio
async def test_ready_assignment_without_registered_endpoint_has_no_setup_reason(db, assignments):
    user, device, key = await entitled(db)
    await submit(db, device, key)
    assignments.assign(device)
    policy = await account_policy(db, user)
    assert await transport_projection(db, device, None, policy=policy) == {
        "source": "hosted", "rtc_allowed": True, "reason": None, "origin": None,
        "assignment_revision": GENERATION,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix", ["b", "bd"])
async def test_claim_uses_the_worker_mode_source_and_real_credentials(db, monkeypatch, tmp_path, prefix):
    monkeypatch.setenv("HOSTED_TUNNEL_MODE_SOURCE", SIGNED_MODE_SOURCE)
    monkeypatch.setenv("HOSTED_TUNNEL_HOST_PREFIX", prefix)
    monkeypatch.delenv("HOSTED_TUNNEL_ZONE_NAME", raising=False)
    assert _mode_source() is source.hosted_mode_source

    _, device, key = await entitled(db)
    assert await submit(db, device, key) == {"status": "setup", "reason": "provisioning"}
    wrapping_key = bytes(range(32))
    key_file = tmp_path / "synthetic-wrapping-key"
    key_file.write_bytes(base64.b64encode(wrapping_key))
    monkeypatch.setenv("HOSTED_TUNNEL_WRAPPING_KEY_FILE", str(key_file))
    monkeypatch.setenv("HOSTED_TUNNEL_ACCOUNT_ID", "synthetic-fixture-account")
    row = assignment_for(device, hostname=f"{prefix}-{'a' * 32}.{ZONE}")
    row.encrypted_secret = new_encrypted_secret(row, wrapping_key)
    db.add(row)
    await db.commit()

    result = await submit(db, device, key)
    assert result["status"] == "assigned"
    assert result["hostname"] == row.hostname
    assert result["generation"] == GENERATION
    credentials = result["credentials"]
    assert credentials["AccountTag"] == "synthetic-fixture-account"
    assert credentials["TunnelID"] == str(row.tunnel_id)
    assert base64.b64decode(credentials["TunnelSecret"]) == decrypt_tunnel_secret(row, wrapping_key)
    assert await submit(db, device, key, PERSONAL) == {"status": "personal"}
    assert await source.current_assignment(db, device) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("hostname", [
    f"b-{'d' * 32}.other.example",
    f"b-{'a' * 32}.other.example:8443",
    f"bd-{'a' * 32}.other.example",
])
async def test_assignment_hostname_must_be_canonical_and_match_label(db, assignments, hostname):
    _, device, key = await entitled(db)
    await submit(db, device, key)
    assignments.assign(device, hostname=hostname)
    assert await submit(db, device, key) == {"status": "setup", "reason": "provisioning"}


@pytest.mark.asyncio
@pytest.mark.parametrize("configured_prefix", [None, "b", "bd", "B"])
@pytest.mark.parametrize("host_prefix", ["b", "bd"])
@pytest.mark.parametrize("zone", [ZONE, "getbuild.ing"])
async def test_hosted_labels_cannot_be_personal_endpoints(
    db, monkeypatch, configured_prefix, host_prefix, zone,
):
    if configured_prefix is None:
        monkeypatch.delenv("HOSTED_TUNNEL_HOST_PREFIX", raising=False)
    else:
        monkeypatch.setenv("HOSTED_TUNNEL_HOST_PREFIX", configured_prefix)
    _, device, key = await registered(db)
    origin = f"https://{host_prefix}-{'a' * 32}.{zone}"

    with pytest.raises(NotAuthorizedException):
        await register(db, device, key, origin, "epoch-two", "epoch-one")

    await reset(db, device)
    endpoint = await auth._endpoint(db, device.id)
    endpoint.origin = origin
    assert not await auth.endpoint_is_current(db, endpoint, device)


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", ["prefix", "key-file", "account"])
async def test_claim_stays_dormant_without_issuer_configuration(db, assignments, monkeypatch, tmp_path, missing):
    _, device, key = await entitled(db)
    await submit(db, device, key)
    assignments.assign(device)
    if missing == "prefix":
        monkeypatch.delenv("HOSTED_TUNNEL_HOST_PREFIX")
    elif missing == "key-file":
        monkeypatch.setenv("HOSTED_TUNNEL_WRAPPING_KEY_FILE", str(tmp_path / "absent-key"))
    else:
        monkeypatch.delenv("HOSTED_TUNNEL_ACCOUNT_ID")
    challenge = await begin(db, device, key)
    assert challenge["generation"] is None
    assert await submit(db, device, key) == {"status": "setup", "reason": "provisioning"}


@pytest.mark.asyncio
async def test_replay_expiry_and_wrong_audience_or_purpose_are_refused(db, assignments):
    _, device, key = await entitled(db)
    raw = signed(key, device, CHALLENGE, **HOSTED)
    pending = await claim.issue_challenge(db, device.id, raw, ISSUER, utc_now())
    await db.commit()
    with pytest.raises(NotAuthorizedException):
        await claim.issue_challenge(db, device.id, raw, ISSUER, utc_now())
    await reset(db, device)
    raw = proof_for(key, device, pending)
    for invalid, issuer, now in (
        (signed(key, device, "registration"), ISSUER, utc_now()),
        (raw, "https://foreign.example", utc_now()),
        (raw, ISSUER, utc_now() + timedelta(seconds=36)),
        (proof_for(key, device, {**pending, "nonce": "b" * 43}), ISSUER, utc_now()),
        (proof_for(key, device, pending, PERSONAL), ISSUER, utc_now()),
    ):
        with pytest.raises(NotAuthorizedException):
            await claim.claim_assignment(db, device.id, invalid, issuer, now)
        await reset(db, device)
    expected, _ = await claim.claim_assignment(db, device.id, raw, ISSUER, utc_now())
    assert expected == {"status": "setup", "reason": "provisioning"}
    await db.commit()
    for repeated in (raw, proof_for(key, device, pending)):
        with pytest.raises(NotAuthorizedException):
            await claim.claim_assignment(db, device.id, repeated, ISSUER, utc_now())
        await reset(db, device)


@pytest.mark.asyncio
async def test_fresh_proof_cannot_spend_an_expired_challenge(db, assignments):
    _, device, key = await entitled(db)
    pending = await begin(db, device, key)
    # Challenge responses truncate to whole seconds. Move beyond the stored
    # deadline and sign a fresh proof to exercise the SQL expiry predicate.
    now = datetime.fromtimestamp(pending["expires_at"] + 1, utc_now().tzinfo)
    claims = auth.verify(proof_for(key, device, pending), device, CLAIM, ISSUER, utc_now())
    raw = jwt.encode(
        {**claims, "iat": int(now.timestamp()), "exp": int(now.timestamp()) + 30},
        key, algorithm="EdDSA", headers={"typ": auth.TYPES[CLAIM]},
    )
    with pytest.raises(NotAuthorizedException):
        await claim.claim_assignment(db, device.id, raw, ISSUER, now)


@pytest.mark.asyncio
async def test_stale_generation_and_rotation_during_materialization_never_release(db, assignments):
    _, device, key = await entitled(db)
    await submit(db, device, key)
    initial = assignments.assign(device)
    pending = await begin(db, device, key)
    assert pending["generation"] == GENERATION
    initial.generation = GENERATION + 1
    result, _ = await claim.claim_assignment(
        db, device.id, proof_for(key, device, pending), ISSUER, utc_now(),
    )
    assert result == {"status": "setup", "reason": "assignment_changed"}
    await db.commit()

    def rotate():
        assignments.row.generation = GENERATION + 2

    assignments.after_materialize = rotate
    assert await submit(db, device, key) == {"status": "setup", "reason": "assignment_changed"}


@pytest.mark.asyncio
async def test_cross_account_assignment_and_stale_owner_are_refused(db, assignments):
    _, device, key = await entitled(db)
    other, _, other_key = await paired(db, "other@example.com")
    await submit(db, device, key)
    # The issuer validates assignment identity even if a source returns a foreign row.
    assignments.assign(device, owner_user_id=other)
    pending = await begin(db, device, key)
    assert pending["generation"] is None
    assert await submit(db, device, key) == {"status": "setup", "reason": "provisioning"}
    with pytest.raises(NotAuthorizedException):
        await claim.claim_assignment(
            db, device.id, proof_for(other_key, device, pending), ISSUER, utc_now(),
        )
    await reset(db, device)
    device.owner_user_id = other
    await db.commit()
    with pytest.raises(NotAuthorizedException):
        await claim.claim_assignment(
            db, device.id, proof_for(key, device, pending), ISSUER, utc_now(),
        )


@pytest.mark.asyncio
async def test_suspension_and_newer_personal_mode_fence_outstanding_challenges(db, assignments):
    user, device, key = await entitled(db)
    await submit(db, device, key)
    assignments.assign(device)
    old = await begin(db, device, key)
    assert await submit(db, device, key, PERSONAL) == {"status": "personal"}
    assert not await source.hosted_mode_source.hosted_pairings(db)
    with pytest.raises(NotAuthorizedException):
        await claim.claim_assignment(db, device.id, proof_for(key, device, old), ISSUER, utc_now())
    await reset(db, device)
    pending = await begin(db, device, key)
    account = await db.get(User, user)
    account.is_active = False
    await db.commit()
    with pytest.raises(NotAuthorizedException):
        await claim.claim_assignment(db, device.id, proof_for(key, device, pending), ISSUER, utc_now())
    await reset(db, device)
    with pytest.raises(NotAuthorizedException):
        await begin(db, device, key)


@pytest.mark.asyncio
async def test_separate_workers_cannot_spend_one_challenge_with_distinct_proofs(tmp_path, assignments):
    maker = file_session_maker(tmp_path / "claim.sqlite")
    engine = engine_for(maker)
    await create_skrift_tables(engine)
    try:
        async with maker() as db:
            _, device, key = await entitled(db)
            await submit(db, device, key)
            assignments.assign(device)
            pending = await begin(db, device, key)

        async def compete(proof):
            async with maker() as db:
                try:
                    result, _ = await claim.claim_assignment(db, device.id, proof, ISSUER, utc_now())
                    await db.commit()
                    return result["status"]
                except NotAuthorizedException:
                    return "refused"

        results = await asyncio.gather(*(compete(proof_for(key, device, pending)) for _ in range(2)))
        assert sorted(results) == ["assigned", "refused"]
    finally:
        await engine.dispose()


async def register(db, device, key, origin, epoch, previous, *, generation=None, enabled=True):
    pending = await auth.registration_challenge(
        db, device.id, signed(key, device, "registration-challenge"), ISSUER, utc_now(),
    )
    result = await auth.register_endpoint(
        db, device.id,
        signed(
            key, device, "registration", **pending, origin=origin, endpoint_epoch=epoch,
            previous_endpoint_epoch=previous, enabled=enabled,
            **({"assignment_generation": generation} if generation is not None else {}),
        ),
        ISSUER, utc_now(),
    )
    await db.commit()
    return result


async def discovery(db, user, device, key, origin, epoch):
    pending = await auth.create_discovery(db, user, BINDING, origin, ISSUER, utc_now())
    proof = signed(
        key, device, "discovery", challenge_id=pending["challenge_id"], nonce=pending["nonce"],
        issuer=ISSUER, origin=origin, endpoint_epoch=epoch,
    )
    return await auth.complete_discovery(
        db, user, BINDING, pending["challenge_id"], proof, ISSUER, utc_now(),
    )


async def introspect(db, device, key, minted):
    token = minted["access_token"]
    assertion = signed(key, device, "introspection", token_hash=auth.hash_token(token))
    return await auth.introspect(db, token, assertion, ISSUER, utc_now())


async def setup_hosted_endpoint(db, assignments):
    user, device, key = await entitled(db, registered)
    await submit(db, device, key)
    row = assignments.assign(device)
    origin = f"https://{row.hostname}"
    personal_grant = await discovery(db, user, device, key, ORIGIN, "epoch-one")
    await db.commit()
    with pytest.raises(ClientException) as conflict:
        await register(db, device, key, origin, "hosted", None, generation=GENERATION)
    assert conflict.value.status_code == 409
    await reset(db, device)
    await register(db, device, key, origin, "starting", "epoch-one", generation=GENERATION, enabled=False)
    assert not device.hosted_ready_once
    await register(db, device, key, origin, "hosted", "starting", generation=GENERATION)
    assert device.hosted_ready_once
    assert await introspect(db, device, key, personal_grant) == {"active": False}
    minted = await discovery(db, user, device, key, origin, "hosted")
    await db.commit()
    return user, device, key, origin, minted


@pytest.mark.asyncio
async def test_obsolete_hosted_authority_refuses_all_paths(db, assignments):
    user, device, key, origin, minted = await setup_hosted_endpoint(db, assignments)
    assert (await introspect(db, device, key, minted))["active"]
    endpoint = await auth._endpoint(db, device.id)
    policy = await account_policy(db, user)
    assert await transport_projection(db, device, endpoint, policy=policy) == {
        "source": "hosted", "rtc_allowed": False, "reason": None, "origin": origin,
        "assignment_revision": GENERATION,
    }
    assignments.row.generation = GENERATION + 1
    assert await introspect(db, device, key, minted) == {"active": False}
    assert (await transport_projection(db, device, endpoint, policy=policy))["origin"] is None
    await db.commit()
    with pytest.raises(NotAuthorizedException):
        await auth.renew(db, user, BINDING, device.id, minted["family_id"], "hosted", ISSUER, utc_now())
    await reset(db, device)
    with pytest.raises(NotAuthorizedException):
        await discovery(db, user, device, key, origin, "hosted")
    await reset(db, device)
    with pytest.raises(NotAuthorizedException):
        await auth.create_discovery(db, user, BINDING, origin, ISSUER, utc_now(), device_id=device.id)
    await reset(db, device)
    for generation in (None, GENERATION):
        with pytest.raises(NotAuthorizedException):
            await register(db, device, key, origin, "late", "hosted", generation=generation)
        await reset(db, device)
    assignments.row = None
    with pytest.raises(NotAuthorizedException):
        await register(db, device, key, origin, "late", "hosted", generation=GENERATION)


@pytest.mark.asyncio
async def test_personal_switch_withdraws_hosted_authority_and_survives_stale_cleanup(db, assignments):
    user, device, key, origin, minted = await setup_hosted_endpoint(db, assignments)
    assert await submit(db, device, key, PERSONAL) == {"status": "personal"}
    assert not await source.hosted_mode_source.hosted_pairings(db)
    assert not (await auth._endpoint(db, device.id)).enabled
    assert await introspect(db, device, key, minted) == {"active": False}
    await db.commit()
    with pytest.raises(ClientException) as conflict:
        await register(db, device, key, ORIGIN, "personal", "epoch-one")
    assert conflict.value.status_code == 409
    await reset(db, device)
    await register(db, device, key, ORIGIN, "personal", "hosted")
    fresh = await discovery(db, user, device, key, ORIGIN, "personal")
    await db.commit()
    await auth.withdraw_hosted_registration(db, device.id, origin, GENERATION, utc_now())
    await db.commit()
    assert (await auth._endpoint(db, device.id)).origin == ORIGIN
    assert (await introspect(db, device, key, fresh))["active"]
    assert (await db.get(Device, device.id)).hosted_ready_once


def test_claim_http_cache_bounds_and_secret_redaction(monkeypatch, assignments, caplog):
    monkeypatch.setattr(
        BridgeHttpController, "dependencies", {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)}
    )
    maker = in_memory_session_maker()
    app = asgi_app([BridgeHttpController], session_maker=maker)

    async def seed():
        async with maker() as db:
            _, device, key = await entitled(db)
            await submit(db, device, key)
            assignments.assign(device)
            return device, key

    with TestClient(app=app, raise_server_exceptions=False) as client:
        # Litestar configures a non-propagating app logger, so capture its
        # records directly after startup.
        controller_logger = logging.getLogger(BridgeHttpController.__module__)
        monkeypatch.setattr(controller_logger, "handlers", [caplog.handler])
        with client.portal() as portal:
            device, key = portal.call(seed)
        path = f"/api/devices/{device.id}/hosted-tunnel"
        oversized = client.post(path, json={"proof": "a" * 18000}, follow_redirects=False)
        assert oversized.status_code == 413
        assert oversized.headers["cache-control"] == "no-store"
        challenge = client.post(
            path + "/challenge", json={"proof": signed(key, device, CHALLENGE, **HOSTED)},
            follow_redirects=False,
        )
        assert challenge.status_code == 201
        assert challenge.headers["cache-control"] == "no-store"
        assert SYNTHETIC_SECRET not in challenge.text
        proof = proof_for(key, device, challenge.json())
        delivered = client.post(path, json={"proof": proof}, follow_redirects=False)
        assert delivered.status_code == 200
        assert delivered.headers["cache-control"] == "no-store"
        assert delivered.headers["x-build-rtc-allowed"] == "true"
        assert delivered.json()["credentials"]["TunnelSecret"] == SYNTHETIC_SECRET
        replay = client.post(path, json={"proof": proof}, follow_redirects=False)
        assert replay.status_code == 401
        assert "x-build-rtc-allowed" not in replay.headers
        assert SYNTHETIC_SECRET not in replay.text

        monkeypatch.setenv("BUILD_RTC_BOOTSTRAP", "off")
        fresh = client.post(path + "/challenge", json={"proof": signed(key, device, CHALLENGE, **HOSTED)})
        denied = client.post(path, json={"proof": proof_for(key, device, fresh.json())})
        assert denied.status_code == 200
        assert denied.headers["x-build-rtc-allowed"] == "false"
        assert denied.json() == delivered.json()
        assert "x-build-rtc-independent" not in denied.headers
        fresh = client.post(path + "/challenge", json={"proof": signed(key, device, CHALLENGE, **HOSTED)})
        upgraded = proof_for(key, device, fresh.json(), HOSTED | {"independent_rtc": True})
        allowed = client.post(path, json={"proof": upgraded})
        assert allowed.headers["x-build-rtc-independent"] == allowed.headers["x-build-rtc-allowed"] == "true"
        assert allowed.json() == delivered.json()

        def fail():
            raise RuntimeError(SYNTHETIC_SECRET)

        assignments.after_materialize = fail
        fresh = client.post(path + "/challenge", json={"proof": signed(key, device, CHALLENGE, **HOSTED)})
        failed = client.post(path, json={"proof": proof_for(key, device, fresh.json())})
        assert failed.status_code == 503
        assert failed.headers["cache-control"] == "no-store"
        assert SYNTHETIC_SECRET not in failed.text
    assert SYNTHETIC_SECRET not in caplog.text
    assert [(record.args, record.exc_info) for record in caplog.records if record.name == controller_logger.name] == [
        ((path, "RuntimeError"), None),
    ]


def test_signed_fixture_has_expected_proof_fields():
    fixture = json.loads((Path(__file__).parents[2] / "planning/v2/fixtures/hosted-tunnel-claim.json").read_text())
    # Public fixture seed shared with the bridge wire vectors.
    key = Ed25519PrivateKey.from_private_bytes(bytes(range(32))).public_key()
    assert key.public_bytes_raw() == base64.b64decode(fixture["public_key_b64"])
    for example in fixture["cases"]:
        for phase, purpose in (("challenge_", CHALLENGE), ("", CLAIM)):
            request = example[phase + "request"]
            proof = request["body"]["proof"]
            assert jwt.get_unverified_header(proof) == {"alg": "EdDSA", "typ": auth.TYPES[purpose]}
            payload = jwt.decode(
                proof, key, algorithms=["EdDSA"], audience=fixture["issuer"] + request["path"],
                options={"verify_exp": False, "verify_iat": False},
            )
            assert payload == example[phase + "proof_claims"]
        for field_name in ("challenge_id", "nonce", "generation"):
            assert example["proof_claims"][field_name] == example["challenge_response"]["body"][field_name]


@pytest.mark.asyncio
async def test_hosted_assignment_loss_preserves_named_direct_listener(db, assignments):
    from buildapp import test_bridge_http_options as named
    from buildapp.device_transport import http_endpoints

    _, device, key, origin, hosted_grant = await setup_hosted_endpoint(db, assignments)
    option = str(uuid4())
    await named.register(db, device, key, option, named.HOME, "home", termination="direct")
    pending = await named.challenge_for(db, device, option, named.HOME, "home")
    direct_grant = await named.finish(db, device, key, pending, option, "home")
    assert (await introspect(db, device, key, hosted_grant))["active"]
    legacy = await auth._endpoint(db, device.id)
    rows = await http_endpoints(db, device, legacy)
    assert [(row["termination"], row["assignment_revision"]) for row in rows] == [
        ("hosted", GENERATION), ("direct", None),
    ]
    assignments.row.generation += 1
    await auth.withdraw_hosted_registration(db, device.id, origin, GENERATION, utc_now())
    assert (await introspect(db, device, key, hosted_grant)) == {"active": False}
    assert await named.active(db, device, key, direct_grant, option)
    assert (await named.renew(db, device, direct_grant))["origin"] == named.HOME


@pytest.mark.asyncio
async def test_automatic_can_fall_back_to_rtc_after_hosted_readiness(db, assignments):
    from buildapp.device_transport import require_rtc_mint, rtc_allowed

    owner, device, key = await entitled(db)
    device.hosted_ready_once = True
    await db.commit()
    await submit(db, device, key, HOSTED | {"independent_rtc": True})
    assignments.assign(device)
    assert await rtc_allowed(db, device)
    await require_rtc_mint(db, owner, str(device.id))
    listing = await transport_projection(db, device, None, policy=await account_policy(db, owner))
    assert listing["source"] == "hosted"
    assert listing["rtc_allowed"] is False  # released apps retain their route
    assert listing["build_webrtc"] is True


def test_new_claim_is_accepted_by_legacy_contract_and_signature_covers_capability(monkeypatch, assignments):
    """Also runnable unchanged against the released issuer and its strict proof-only body."""
    monkeypatch.setattr(
        BridgeHttpController, "dependencies", {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)}
    )
    maker = in_memory_session_maker()
    app = asgi_app([BridgeHttpController], session_maker=maker)

    async def seed():
        async with maker() as db:
            _, device, key = await entitled(db)
            await submit(db, device, key)
            assignments.assign(device)
            return device, key

    with TestClient(app=app) as client:
        with client.portal() as portal:
            device, key = portal.call(seed)
        path = f"/api/devices/{device.id}/hosted-tunnel"
        pending = client.post(path + "/challenge", json={"proof": signed(key, device, CHALLENGE, **HOSTED)})
        proof = proof_for(key, device, pending.json(), HOSTED | {"independent_rtc": True})
        header, body, signature = proof.split(".")
        claims = json.loads(jwt.utils.base64url_decode(body))
        assert claims.pop("independent_rtc") is True
        for changed in (claims, claims | {"independent_rtc": False}):
            edited = jwt.utils.base64url_encode(json.dumps(changed).encode()).decode()
            refused = client.post(path, json={"proof": f"{header}.{edited}.{signature}"})
            assert refused.status_code == 401
            assert "x-build-rtc-independent" not in refused.headers
        delivered = client.post(path, json={"proof": proof})
        assert delivered.status_code == 200
        assert delivered.json()["credentials"]["TunnelSecret"] == SYNTHETIC_SECRET
        assert delivered.json()["generation"] == GENERATION


@pytest.mark.asyncio
@pytest.mark.parametrize("downgrade", [{}, {"independent_rtc": "true"}, {"independent_rtc": 1}])
async def test_signed_capability_follows_current_bridge_and_pairing(db, assignments, downgrade, monkeypatch):
    from buildapp.device_transport import rtc_allowed

    monkeypatch.setenv("BUILD_RTC_BOOTSTRAP", "off")
    owner, device, key, _, minted = await setup_hosted_endpoint(db, assignments)
    modern = HOSTED | {"independent_rtc": True}
    old = await submit(db, device, key)
    assert await submit(db, device, key, modern) == old
    assert await rtc_allowed(db, device)
    assert await submit(db, device, key, HOSTED | downgrade) == old
    assert not await rtc_allowed(db, device)
    assert (await introspect(db, device, key, minted))["active"]
    assert await submit(db, device, key, modern) == old
    await auth.revoke_device(db, device.id, utc_now())
    await db.commit()
    assert not await rtc_allowed(db, device)
    assert await claim._saved_report(db, device) is None
    assert "build_webrtc" not in await transport_projection(db, device, None, policy=await account_policy(db, owner))


@pytest.mark.asyncio
@pytest.mark.parametrize("rtc,tunnel", [(False, False), (False, True), (True, False), (True, True)])
async def test_independent_withdrawals_preserve_sibling_authority(db, assignments, rtc, tunnel):
    from buildapp.device_transport import rtc_allowed

    owner, device, key, _, minted = await setup_hosted_endpoint(db, assignments)
    modern = HOSTED | {"independent_rtc": True}
    await submit(db, device, key, modern)
    policy = await db.get(AccountPolicy, owner)
    policy.build_webrtc = rtc
    policy.build_tunnel = tunnel
    await db.commit()
    assert await rtc_allowed(db, device) is rtc
    assert (await introspect(db, device, key, minted))["active"] is tunnel
    result = await submit(db, device, key, modern)
    assert result["status"] == ("assigned" if tunnel else "off")
    if tunnel:
        assert (await auth.renew(db, owner, BINDING, device.id, minted["family_id"], "hosted", ISSUER,
                                 utc_now()))["origin"] == f"https://{assignments.row.hostname}"


@pytest.mark.asyncio
async def test_personal_address_is_unchanged_by_signed_web_rtc_support(db, assignments):
    from buildapp.device_transport import rtc_allowed

    owner, device, key = await entitled(db, registered)
    assert not await rtc_allowed(db, device)
    assert await submit(db, device, key, PERSONAL | {"independent_rtc": True}) == {"status": "personal"}
    endpoint = await auth._endpoint(db, device.id)
    listing = await transport_projection(db, device, endpoint, policy=await account_policy(db, owner))
    assert listing["origin"] == ORIGIN and listing["source"] == "personal"
    assert listing["build_webrtc"] and not listing["rtc_allowed"]
    assert await rtc_allowed(db, device)
    assert await submit(db, device, key, PERSONAL) == {"status": "personal"}
    assert not await rtc_allowed(db, device)


@pytest.mark.asyncio
async def test_capability_is_not_a_setup_request_and_downgrade_cannot_create_one(db, assignments):
    _, device, key = await entitled(db)
    modern = HOSTED | {"independent_rtc": True}
    assert await submit(db, device, key, modern) == {"status": "off"}
    assert await submit(db, device, key) == {"status": "off"}
    assert not await db.get(HostedTunnelAssignment, device.id)
    assignments.assign(device, state="pending", setup_reason="capacity")
    assert await submit(db, device, key, modern) == {"status": "setup", "reason": "capacity"}
