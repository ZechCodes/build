"""Database paging and scoped account detail for the usage administrator."""

from datetime import UTC, datetime
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from skrift.db.models.user import User

from buildapp.db_test_support import create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.hosted_tunnel_models import HostedTunnelAssignment
from buildapp.models import AccountPolicy, AccountPolicyAudit, Device
from buildapp.turn_models import TurnBucket, TurnTag
from buildapp.usage_accounts import account_detail, account_list

START = datetime(2026, 12, 1, tzinfo=UTC)
END = datetime(2027, 1, 1, tzinfo=UTC)


@pytest_asyncio.fixture
async def db():
    maker = in_memory_session_maker()
    engine = engine_for(maker)
    await create_skrift_tables(engine)
    async with maker() as session:
        yield session
    await engine.dispose()


async def listing(db, *, q="", sort="account", order="asc", page=1, page_size=100, covered=True):
    await db.flush()
    return await account_list(db, "dev", START, END, covered, sort, order, page, page_size, q)


@pytest.mark.asyncio
async def test_search_and_stable_paging(db):
    account = UUID("863e5f0f-0d6d-47eb-9501-d26fe50be241")
    db.add(User(id=account, email="Display%_@example.test", name="Mixed Case"))
    db.add_all(User(email=f"person-{n:04d}@example.test", name="Group") for n in range(1200))
    db.add(User(email=None, name=None))
    for query in ("%_", "DISPLAY%", "mixed case", str(account).upper(), "5F0F-0D6D"):
        rows, total = await listing(db, q=query)
        assert total == 1
        assert [row["account_id"] for row in rows] == [str(account)]
    rows, total = await listing(db, q="group", page=81, page_size=10, covered=False)
    assert total == 1200 and len(rows) == 10
    assert [row["email"] for row in rows] == [f"person-{n:04d}@example.test" for n in range(800, 810)]
    assert all(row["egress_bytes"] is None for row in rows)
    assert await listing(db, q="group", page=121, page_size=10) == ([], 1200)


def device(owner, name, seen=None):
    return Device(
        id=uuid4(), owner_user_id=owner, name=name, last_seen_at=seen, approved=True,
        identity_public_key_b64="identity-secret-fixture", transport_public_key_b64="transport-secret-fixture",
    )


def slot(owner, device_id, state):
    return HostedTunnelAssignment(
        owner_user_id=owner, device_id=device_id, state=state, pairing_created_at=START,
        authorization_epoch=1, generation=1, label=device_id.hex, hostname=f"{device_id.hex}.private.test",
        encrypted_secret=b"fixture-secret",
    )


@pytest.mark.asyncio
async def test_counts_and_sorts_across_accounts(db):
    a, b, c, d = sorted(uuid4() for _ in range(4))
    db.add_all(User(id=account, email=f"{account}@example.test") for account in (a, b, c, d))
    await db.flush()
    for account, allowance, amount in ((a, 100, 30), (b, 500, 100), (c, 0, 1)):
        tag = account.hex
        db.add_all([
            AccountPolicy(id=account, turn_limit_bytes=allowance),
            TurnTag(environment="dev", tag=tag, user_id=account),
            TurnBucket(environment="dev", bucket=START, polled_at=START, key_id="key", tag=tag, egress_bytes=amount),
        ])
    active = device(a, "First device", START)
    db.add_all([active, device(a, "Second device"), device(b, "More recent", END)])
    db.add_all([slot(a, active.id, "pending"), slot(a, uuid4(), "removing")])

    async def ids(sort, order="desc", covered=True):
        rows, _ = await listing(db, sort=sort, order=order, covered=covered)
        return [row["account_id"] for row in rows]

    assert await ids("turn") == list(map(str, (b, a, c, d)))
    assert await ids("share") == list(map(str, (a, b, d, c)))
    assert await ids("share", "asc") == list(map(str, (d, b, a, c)))
    assert await ids("share", covered=False) == list(map(str, (a, b, c, d)))
    assert await ids("devices") == list(map(str, (a, b, c, d)))
    assert await ids("last_connection") == list(map(str, (b, a, c, d)))
    assert await ids("last_connection", "asc") == list(map(str, (a, b, c, d)))
    assert await ids("plan") == list(map(str, (a, b, c, d)))
    rows, _ = await listing(db, sort="tunnels", order="desc", page_size=1)
    assert rows[0]["tunnels"] == 2
    assert rows[0]["devices"] == 2
    assert rows[0]["last_connection"] == START


@pytest.mark.asyncio
async def test_detail_scopes_devices_and_uses_each_current_overrides_audit(db):
    a, b = uuid4(), uuid4()
    own, other = device(a, "Own device", START), device(b, "Other account device", END)
    db.add_all([
        User(id=a, email="owner@example.test", name="Owner"),
        User(id=b, email="other@example.test"),
    ])
    await db.flush()
    db.add_all([
        own, other,
        AccountPolicy(id=a, tunnel_limit=0, turn_limit_bytes=12_000_000_000),
        slot(a, own.id, "pending"),
        slot(a, other.id, "removing"),
        slot(b, uuid4(), "pending"),
    ])
    for stamp, actor, old, new in (
        (START, "tunnel-actor", {}, {"tunnel_limit": 0}),
        (START.replace(day=2), "turn-actor", {"tunnel_limit": 0},
         {"tunnel_limit": 0, "turn_limit_bytes": 12_000_000_000}),
        (START.replace(day=3), "unrelated-actor", {"tunnel_limit": 0, "turn_limit_bytes": 12_000_000_000},
         {"tunnel_limit": 0, "turn_limit_bytes": 12_000_000_000, "account_type": "admin"}),
    ):
        db.add(AccountPolicyAudit(
            target_user_id=a, actor=actor, old_policy=old, new_policy=new, created_at=stamp,
        ))
    await db.flush()
    assert await account_detail(db, uuid4()) is None
    detail = await account_detail(db, a)
    assert detail["devices"] == 1 and detail["tunnels"] == 2
    assert detail["inventory"] == [
        dict(id=str(own.id), name="Own device", last_connection=START, tunnel="pending"),
        dict(id=str(other.id), name=None, last_connection=None, tunnel="removing"),
    ]
    assert {row["field"]: (row["value"], row["actor"], row["created_at"]) for row in detail["overrides"]} == {
        "tunnel_limit": (0, "tunnel-actor", START),
        "turn_limit_bytes": (12_000_000_000, "turn-actor", START.replace(day=2)),
    }
    assert all(private not in str(detail) for private in ("Other account device", "private.test", "secret"))
    assert (await account_detail(db, b))["overrides"] == []

    policy = await db.get(AccountPolicy, a)
    policy.tunnel_limit = 1
    policy.turn_limit_bytes = None
    await db.flush()
    assert (await account_detail(db, a))["overrides"] == [
        {"field": "tunnel_limit", "value": 1, "actor": None, "created_at": None},
    ]
