"""Exercise the operator boundary against a disposable SQLite database."""

import asyncio
from io import StringIO
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from skrift.db.models.user import User
from sqlalchemy import select

from buildapp.db_test_support import (
    add_account,
    create_skrift_tables,
    engine_for,
    file_session_maker,
)
from buildapp.models import Device


ACTOR = "kubernetes:operator@example.com"


@pytest.fixture
def policy_db(tmp_path, monkeypatch):
    database = tmp_path / "policy.db"
    maker = file_session_maker(database)
    engine = engine_for(maker)
    config = SimpleNamespace(
        auth=SimpleNamespace(redirect_base_url="https://dev.getbuild.ing"),
        db=SimpleNamespace(url=f"sqlite+aiosqlite:///{database}", db_schema=None),
    )
    monkeypatch.setattr("skrift.config.get_settings", lambda: config)
    asyncio.run(create_skrift_tables(engine))
    yield maker, config
    asyncio.run(engine.dispose())


async def seed(maker, *, active=True, offline_device=False, email=None):
    async with maker() as db:
        user_id = await add_account(db, email or f"{uuid4()}@example.com")
        user = await db.get(User, user_id)
        user.is_active = active
        if offline_device:
            db.add(Device(
                owner_user_id=user_id, name="offline", approved=True,
                identity_public_key_b64="identity", transport_public_key_b64="transport",
            ))
        await db.commit()
        return user_id


def run_set(user_id, *options, env="dev"):
    from buildapp.account_policy import main

    return main(["set", "--env", env, "--user-id", str(user_id), "--actor", ACTOR, *options])


def values(account_type="member", tunnel_access=False, promotion_revision=0):
    """Expected policy after legacy promotions and withdrawals only."""
    return {
        "account_type": account_type,
        "tunnel_access": tunnel_access,
        "promotion_revision": promotion_revision,
        "build_webrtc": True, "webrtc_revision": 0,
        "build_tunnel": False if promotion_revision and not tunnel_access else None,
        "tunnel_revision": max(0, 2 * promotion_revision - int(tunnel_access)),
        "plan_id": None, "turn_limit_bytes": None, "tunnel_limit": None,
    }


async def snapshot(maker, user_id):
    from dataclasses import asdict

    from buildapp.accounts import account_policy
    from buildapp.models import AccountPolicyAudit

    async with maker() as db:
        policy = asdict(await account_policy(db, user_id))
        audits = (await db.scalars(
            select(AccountPolicyAudit).order_by(AccountPolicyAudit.created_at)
        )).all()
        return policy, audits


def test_account_policy_independent_updates_revision_audit_and_offline_pairing(policy_db):
    maker, _ = policy_db
    user = asyncio.run(seed(maker, offline_device=True))
    assert asyncio.run(snapshot(maker, user)) == (values(), [])
    assert run_set(user, "--type", "admin") == 0
    assert asyncio.run(snapshot(maker, user))[0] == values("admin")
    assert run_set(user, "--tunnel-access", "on") == 0
    assert asyncio.run(snapshot(maker, user))[0] == values("admin", True, 1)
    assert run_set(user, "--tunnel-access", "on") == 0
    assert run_set(user, "--type", "member") == 0
    assert asyncio.run(snapshot(maker, user))[0] == values("member", True, 1)
    assert run_set(user, "--tunnel-access", "off") == 0
    assert asyncio.run(snapshot(maker, user))[0] == values("member", False, 1)
    assert run_set(user, "--tunnel-access", "on") == 0
    policy, audits = asyncio.run(snapshot(maker, user))
    assert policy == values("member", True, 2)
    assert [(row.actor, row.target_user_id) for row in audits] == [(ACTOR, user)] * 5
    assert [(row.old_policy, row.new_policy) for row in audits] == [
        (values(), values("admin")),
        (values("admin"), values("admin", True, 1)),
        (values("admin", True, 1), values("member", True, 1)),
        (values("member", True, 1), values("member", False, 1)),
        (values("member", False, 1), values("member", True, 2)),
    ]


def test_account_policy_dry_run_and_default_noop_do_not_persist(policy_db, capsys):
    maker, _ = policy_db
    user = asyncio.run(seed(maker))
    assert run_set(user, "--type", "admin", "--tunnel-access", "on", "--dry-run") == 0
    report = json.loads(capsys.readouterr().out)
    assert report == {
        "environment": "dev", "actor": ACTOR, "user_id": str(user), "dry_run": True,
        "changed": True, "old_policy": values(), "new_policy": values("admin", True, 1),
    }
    assert run_set(user, "--type", "member", "--build-webrtc", "on") == 0
    assert json.loads(capsys.readouterr().out)["changed"] is False
    assert asyncio.run(snapshot(maker, user)) == (values(), [])

    from buildapp.models import AccountPolicy

    async def row():
        async with maker() as db:
            return await db.get(AccountPolicy, user)

    assert asyncio.run(row()) is None


@pytest.mark.parametrize(("user", "options", "env"), [
    ("not-a-uuid", ("--type", "admin"), "dev"),
    (uuid4(), ("--tunnel-access", "on", "--build-tunnel", "off"), "dev"),
    (uuid4(), ("--build-webrtc", "maybe"), "dev"),
    (uuid4(), ("--type", "admin"), "prod"),
    (uuid4(), (), "dev"),
    pytest.param(uuid4(), ("--type", "admin", "--authorize-prod"), "dev", id="dev-prod-authorization"),
])
def test_account_policy_rejects_bad_cli_input_before_consulting_config(
    monkeypatch, user, options, env,
):
    def unexpected_config():
        pytest.fail("invalid arguments reached database configuration")

    monkeypatch.setattr("skrift.config.get_settings", unexpected_config)
    with pytest.raises(SystemExit) as exit_info:
        run_set(user, *options, env=env)
    assert exit_info.value.code == 2


def test_account_lookup_refuses_dev_before_consulting_config(monkeypatch):
    from buildapp.account_policy import main

    def unexpected_config():
        pytest.fail("dev lookup reached database configuration")

    monkeypatch.setattr("skrift.config.get_settings", unexpected_config)
    monkeypatch.setattr("sys.stdin", StringIO("fixture@example.com\n"))
    with pytest.raises(SystemExit) as exit_info:
        main(["lookup", "--env", "dev"])
    assert exit_info.value.code == 2


@pytest.mark.parametrize("unsafe_field", ["issuer", "database"])
def test_account_policy_refuses_wrong_environment_before_connecting(
    policy_db, monkeypatch, capsys, unsafe_field,
):
    maker, config = policy_db
    user = asyncio.run(seed(maker))
    if unsafe_field == "issuer":
        config.auth.redirect_base_url = "https://getbuild.ing"
    else:
        config.db.url = "postgresql+asyncpg://build@localhost/build"

    def unexpected_connection(*args):
        pytest.fail("invalid environment opened a database engine")

    monkeypatch.setattr("buildapp.account_policy.dev_engine", unexpected_connection)
    assert run_set(user, "--tunnel-access", "on") == 1
    assert "requires hosted dev" in capsys.readouterr().err


def test_account_policy_refuses_unknown_and_suspended_promotions(policy_db, capsys):
    maker, _ = policy_db
    foreign = uuid4()
    suspended = asyncio.run(seed(maker, active=False))
    for user in (foreign, suspended):
        assert run_set(user, "--tunnel-access", "on") == 1
        assert "active account" in capsys.readouterr().err
        assert asyncio.run(snapshot(maker, user)) == (values(), [])


def test_account_policy_can_withdraw_access_from_suspended_account(policy_db):
    maker, _ = policy_db
    user = asyncio.run(seed(maker))
    assert run_set(user, "--tunnel-access", "on") == 0

    async def suspend():
        async with maker() as db:
            (await db.get(User, user)).is_active = False
            await db.commit()

    asyncio.run(suspend())
    assert run_set(user, "--tunnel-access", "off") == 0
    assert asyncio.run(snapshot(maker, user))[0] == values("member", False, 1)


def test_account_policy_concurrent_independent_updates_are_both_kept(policy_db):
    from buildapp.account_policy import set_policy

    maker, config = policy_db
    user = asyncio.run(seed(maker))

    async def update_both():
        await asyncio.gather(
            set_policy(config.db.url, user, ACTOR, account_type="admin"),
            set_policy(config.db.url, user, ACTOR, tunnel_access=True),
        )

    asyncio.run(update_both())
    policy, audits = asyncio.run(snapshot(maker, user))
    assert policy == values("admin", True, 1)
    assert len(audits) == 2
    assert audits[0].old_policy == values()
    assert audits[1].old_policy == audits[0].new_policy
    assert audits[1].new_policy == policy


PROD_URL = "postgresql+asyncpg://build@build-postgres:5432/build"


@pytest.fixture
def prod_config(policy_db):
    maker, config = policy_db
    config.auth.redirect_base_url = "https://getbuild.ing"
    config.db.url = PROD_URL
    return maker, config


@pytest.fixture
def prod_policy_db(prod_config, monkeypatch):
    maker, _ = prod_config

    def local_engine(url):
        assert url == PROD_URL
        return engine_for(maker)

    monkeypatch.setattr("buildapp.account_policy.prod_engine", local_engine)
    verify = AsyncMock()
    monkeypatch.setattr("buildapp.account_policy.verify_prod_connection", verify)
    return maker, verify


def prod_flags(user):
    return ["--authorize-prod", "--confirm-user-id", str(user)]


@pytest.mark.parametrize("refusal", ["missing_authorization", "missing_confirmation", "mismatch"])
def test_prod_set_refuses_before_config(monkeypatch, refusal):
    user = uuid4()
    flags = {
        "missing_authorization": ["--confirm-user-id", str(user)],
        "missing_confirmation": ["--authorize-prod"],
        "mismatch": prod_flags(uuid4()),
    }

    def unexpected_config():
        pytest.fail("unconfirmed change reached database configuration")

    monkeypatch.setattr("skrift.config.get_settings", unexpected_config)
    with pytest.raises(SystemExit) as exit_info:
        run_set(user, "--type", "admin", *flags[refusal], env="prod")
    assert exit_info.value.code == 2


def test_prod_set_previews_then_audits_one_change(prod_policy_db, capsys):
    maker, verify = prod_policy_db
    user = asyncio.run(seed(maker, offline_device=True))
    args = [*prod_flags(user), "--type", "admin", "--tunnel-access", "on"]
    assert run_set(user, *args, "--dry-run", env="prod") == 0
    report = json.loads(capsys.readouterr().out)
    assert (report["environment"], report["changed"], report["dry_run"]) == ("prod", True, True)
    assert asyncio.run(snapshot(maker, user)) == (values(), [])
    assert run_set(user, *args, env="prod") == 0
    assert run_set(user, *args, env="prod") == 0
    policy, audits = asyncio.run(snapshot(maker, user))
    assert policy == values("admin", True, 1)
    assert [(a.target_user_id, a.actor, a.old_policy, a.new_policy) for a in audits] == [
        (user, ACTOR, values(), policy),
    ]
    assert verify.await_count == 3


@pytest.mark.parametrize(("issuer", "url", "schema", "message"), [
    ("https://dev.getbuild.ing", PROD_URL, None, "production issuer"),
    ("https://getbuild.ing", "postgresql+asyncpg://build_dev@build-postgres:5432/build", None, "production database"),
    ("https://getbuild.ing", "postgresql+asyncpg://build@localhost/build", None, "production database"),
    ("https://getbuild.ing", PROD_URL + "?host=elsewhere.example", None, "production database"),
    ("https://getbuild.ing", PROD_URL, "build_dev", "production database"),
    ("https://getbuild.ing", "sqlite+aiosqlite:///:memory:", None, "production database"),
])
def test_prod_refuses_unexpected_config_without_opening_database(
    prod_config, monkeypatch, capsys, issuer, url, schema, message,
):
    maker, config = prod_config
    user = asyncio.run(seed(maker))
    config.auth.redirect_base_url = issuer
    config.db.url = url
    config.db.db_schema = schema

    def unexpected_engine(*args):
        pytest.fail("unsafe configuration opened a database engine")

    monkeypatch.setattr("buildapp.account_policy.prod_engine", unexpected_engine)
    assert run_set(user, "--type", "admin", *prod_flags(user), env="prod") == 1
    assert message in capsys.readouterr().err
    assert asyncio.run(snapshot(maker, user)) == (values(), [])


def test_prod_refuses_wrong_effective_database_before_accessing_policy(prod_policy_db, monkeypatch, capsys):
    from buildapp.account_policy import PolicyChangeRefused

    maker, verify = prod_policy_db
    user = asyncio.run(seed(maker))
    verify.side_effect = PolicyChangeRefused("requires production database identity")
    check_account = AsyncMock(side_effect=AssertionError("unsafe connection accessed an account"))
    monkeypatch.setattr("buildapp.account_policy.account_for_change", check_account)
    assert run_set(user, "--type", "admin", *prod_flags(user), env="prod") == 1
    assert "production database identity" in capsys.readouterr().err
    verify.assert_awaited_once()
    check_account.assert_not_awaited()
    assert asyncio.run(snapshot(maker, user)) == (values(), [])


@pytest.mark.parametrize("safe", [True, False, None])
def test_verify_prod_connection_checks_effective_postgres_identity(safe):
    from buildapp.account_policy import PolicyChangeRefused, verify_prod_connection

    connection = SimpleNamespace(dialect=SimpleNamespace(name="postgresql"), scalar=AsyncMock(return_value=safe))
    if safe:
        asyncio.run(verify_prod_connection(connection))
    else:
        with pytest.raises(PolicyChangeRefused, match="production database identity"):
            asyncio.run(verify_prod_connection(connection))
    connection.scalar.assert_awaited_once()
    query = str(connection.scalar.await_args.args[0])
    for term in ("session_user", "current_user", "current_database()", "current_schemas(false)", "public"):
        assert term in query


def test_prod_lookup_only_reports_exact_match_on_stdout(prod_policy_db, tmp_path, monkeypatch, capsys, caplog):
    from buildapp.account_policy import main

    maker, verify = prod_policy_db
    email = "fixture@example.com"
    user = asyncio.run(seed(maker, active=False, email=email))
    existing_files = {file.name: file.read_bytes() for file in tmp_path.iterdir()}
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("sys.stdin", StringIO(email + "\n"))
    command = ["lookup", "--env", "prod"]
    assert main(command) == 0
    out = capsys.readouterr()
    assert json.loads(out.out) == {"environment": "prod", "user_id": str(user), "active": False}
    assert email not in out.out
    assert out.err == ""

    monkeypatch.setattr("sys.stdin", StringIO(email.upper() + "\n"))
    assert main(command) == 1
    out = capsys.readouterr()
    assert out.out == ""
    assert email.upper() not in out.err
    assert email not in caplog.text and str(user) not in caplog.text
    assert verify.await_count == 2
    assert asyncio.run(snapshot(maker, user)) == (values(), [])
    assert {file.name: file.read_bytes() for file in tmp_path.iterdir()} == existing_files


def test_plan_lookup_is_independent_of_role_and_entitlement(monkeypatch):
    from buildapp.accounts import AccountPolicyValues
    from buildapp.plans import PLANS, Plan, plan_for

    preview = Plan("invite_preview", "Invite-only alpha", True, 10_000_000_000, 3)
    assert plan_for(None) == preview
    assert plan_for(AccountPolicyValues(account_type="admin", tunnel_access=True)) == preview
    another = Plan("another", "Another plan", False, 30_000_000_000, 8)
    monkeypatch.setitem(PLANS, another.id, another)
    assert plan_for(AccountPolicyValues(plan_id="another")) == another


def test_allowances_are_independently_overridden_reset_and_audited(policy_db, capsys):
    from buildapp.models import AccountPolicy
    from buildapp.plans import Plan, plan_for

    maker, _ = policy_db
    user = asyncio.run(seed(maker))
    args = ["--plan", "invite_preview", "--turn-limit-bytes", "25000000000", "--tunnel-limit", "0"]
    assert run_set(user, *args, "--dry-run") == 0
    override = dict(values(), plan_id="invite_preview", turn_limit_bytes=25_000_000_000, tunnel_limit=0)
    assert json.loads(capsys.readouterr().out)["new_policy"] == override
    assert asyncio.run(snapshot(maker, user)) == (values(), [])
    assert run_set(user, *args) == 0
    assert run_set(user, "--type", "admin") == 0
    assert run_set(user, *args) == 0  # No extra audit.

    async def resolved():
        async with maker() as db:
            return plan_for(await db.get(AccountPolicy, user))

    assert asyncio.run(resolved()) == Plan("invite_preview", "Invite-only alpha", True, 25_000_000_000, 0)
    assert run_set(user, "--turn-limit-bytes", "default") == 0
    assert asyncio.run(resolved()).turn_limit_bytes == 10_000_000_000
    assert asyncio.run(resolved()).tunnel_limit == 0
    assert run_set(user, "--plan", "default", "--tunnel-limit", "default") == 0
    assert asyncio.run(resolved()) == plan_for(None)
    policy, audits = asyncio.run(snapshot(maker, user))
    assert policy == values("admin")
    assert [(a.actor, a.target_user_id) for a in audits] == [(ACTOR, user)] * 4
    assert audits[0].old_policy == values()
    assert audits[0].new_policy == override
    assert audits[1].new_policy == dict(override, account_type="admin")
    assert audits[-1].new_policy == policy


@pytest.mark.parametrize("args", [
    ("--type", "free"), ("--turn-limit-bytes", "-1"), ("--turn-limit-bytes", str(2**63)),
    ("--tunnel-limit", str(2**31)), ("--plan", "invented"), ("--tunnel-limit", "1.5"),
])
def test_rejects_invalid_overrides_before_consulting_config(args):
    with pytest.raises(SystemExit) as error:
        run_set(uuid4(), *args)
    assert error.value.code == 2


def test_deny_unknown_plan_even_outside_the_operator_parser(policy_db):
    from buildapp.account_policy import PolicyChangeRefused, set_policy

    maker, config = policy_db
    user = asyncio.run(seed(maker))
    with pytest.raises(PolicyChangeRefused):
        asyncio.run(set_policy(config.db.url, user, ACTOR, plan_id="other"))
    assert asyncio.run(snapshot(maker, user)) == (values(), [])


def test_tunnel_withdrawal_cannot_bypass_active_account_check_for_overrides(policy_db):
    maker, _ = policy_db
    suspended = asyncio.run(seed(maker, active=False))
    assert run_set(suspended, "--tunnel-access", "off", "--tunnel-limit", "9") == 1
    assert asyncio.run(snapshot(maker, suspended)) == (values(), [])


@pytest.mark.parametrize("flag", ["--tunnel-access", "--build-tunnel"])
def test_deny_inherited_tunnel_when_legacy_flag_already_off(policy_db, flag):
    maker, _ = policy_db
    user = asyncio.run(seed(maker))
    assert run_set(user, flag, "off") == 0
    assert run_set(user, flag, "off") == 0
    policy, audit = asyncio.run(snapshot(maker, user))
    assert policy == dict(values(), build_tunnel=False, tunnel_revision=1)
    assert [(row.old_policy, row.new_policy) for row in audit] == [(values(), policy)]


def test_grants_have_separate_revisions_and_withdrawal_fences_old_workers(policy_db):
    maker, _ = policy_db
    user = asyncio.run(seed(maker))
    assert run_set(user, "--build-webrtc", "off", "--build-tunnel", "on") == 0
    independent = dict(values(), build_webrtc=False, webrtc_revision=1, build_tunnel=True, tunnel_revision=1)
    assert asyncio.run(snapshot(maker, user))[0] == independent
    assert run_set(user, "--build-webrtc", "on") == 0
    assert run_set(user, "--build-webrtc", "on") == 0
    assert run_set(user, "--type", "admin") == 0
    assert asyncio.run(snapshot(maker, user))[0] == dict(
        independent, account_type="admin", build_webrtc=True, webrtc_revision=2,
    )
    assert run_set(user, "--tunnel-access", "on") == 0
    assert run_set(user, "--build-tunnel", "off") == 0
    policy, audit = asyncio.run(snapshot(maker, user))
    assert policy == dict(values("admin", False, 1), webrtc_revision=2, tunnel_revision=3)
    assert len(audit) == 5
    assert all(row.actor == ACTOR for row in audit)
    assert audit[0].new_policy == independent
    assert audit[-1].new_policy == policy


def test_suspended_users_can_only_lose_grants(policy_db):
    maker, _ = policy_db
    user = asyncio.run(seed(maker, active=False))
    assert run_set(user, "--build-webrtc", "off", "--build-tunnel", "on") == 1
    assert run_set(user, "--build-webrtc", "off", "--type", "admin") == 1
    assert run_set(user, "--build-webrtc", "off", "--build-tunnel", "off") == 0
    policy, audit = asyncio.run(snapshot(maker, user))
    assert policy == dict(values(), build_webrtc=False, build_tunnel=False, webrtc_revision=1, tunnel_revision=1)
    assert len(audit) == 1
