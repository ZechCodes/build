"""Account queries shared by the administrator's usage views."""

from dataclasses import asdict
from datetime import datetime
from typing import Literal
from uuid import UUID

from skrift.db.models.user import User
from sqlalchemy import BigInteger, Float, String, case, cast, func, literal, null, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.hosted_tunnel_models import HostedTunnelAssignment as Assignment
from buildapp.models import AccountPolicy, AccountPolicyAudit, Device
from buildapp.plans import DEFAULT_PLAN, PLANS, plan_for
from buildapp.turn_usage import by_account

AccountSort = Literal["account", "turn", "tunnels", "devices", "last_connection", "plan", "share"]
Order = Literal["asc", "desc"]


def _account_search(db: AsyncSession, query: str):
    account = cast(User.id, String)
    if db.get_bind().dialect.name == "sqlite":
        # The SQLite GUID column stores binary UUIDs, unlike PostgreSQL's native UUID.
        raw = func.hex(User.id)
        account = (
            func.substr(raw, 1, 8) + literal("-") + func.substr(raw, 9, 4)
            + literal("-") + func.substr(raw, 13, 4) + literal("-") + func.substr(raw, 17, 4)
            + literal("-") + func.substr(raw, 21, 12)
        )
    return or_(*(column.icontains(query, autoescape=True) for column in (User.email, User.name, account)))


def _page_statement(environment, start, end, covered, sort, order, account_by_id):
    slots = (
        select(Assignment.owner_user_id, func.count().label("held"))
        .group_by(Assignment.owner_user_id).subquery()
    )
    device_stats = (
        select(Device.owner_user_id, func.count().label("count"), func.max(Device.last_seen_at).label("last_seen"))
        .where(Device.owner_user_id.is_not(None))
        .group_by(Device.owner_user_id).subquery()
    )
    tunnels = func.coalesce(slots.c.held, 0)
    devices = func.coalesce(device_stats.c.count, 0)
    last_connection = device_stats.c.last_seen
    usage = by_account(environment, start, end).subquery()
    turn = func.coalesce(usage.c.egress_bytes, 0) if covered else cast(null(), BigInteger)
    plan_name = case({key: plan.name for key, plan in PLANS.items()},
                     value=AccountPolicy.plan_id, else_=DEFAULT_PLAN.name)
    plan_limit = case({key: plan.turn_limit_bytes for key, plan in PLANS.items()},
                      value=AccountPolicy.plan_id, else_=DEFAULT_PLAN.turn_limit_bytes)
    allowance = func.coalesce(AccountPolicy.turn_limit_bytes, plan_limit)
    share = cast(turn, Float) / func.nullif(allowance, 0)
    columns = {
        "account": User.id if account_by_id else func.lower(User.email),
        "turn": turn, "tunnels": tunnels, "devices": devices, "last_connection": last_connection,
        "plan": func.lower(plan_name), "share": share,
    }
    column = columns[sort]
    primary_order = column.desc() if order == "desc" else column.asc()
    statement = (
        select(User.id, User.email, User.name, AccountPolicy, tunnels, devices, last_connection, turn)
        .select_from(User).outerjoin(AccountPolicy, AccountPolicy.id == User.id)
        .outerjoin(slots, slots.c.owner_user_id == User.id)
        .outerjoin(device_stats, device_stats.c.owner_user_id == User.id)
        .order_by(primary_order.nulls_last(), User.id)
    )
    if covered:
        statement = statement.outerjoin(usage, usage.c.user_id == User.id)
    return statement


async def account_list(
    db: AsyncSession, environment: str, start: datetime, end: datetime, covered: bool,
    sort: AccountSort, order: Order, page: int, page_size: int, q: str | None = None,
    *, account_by_id: bool = False,
) -> tuple[list[dict], int]:
    """Return a stable page and the total number of accounts matching the search."""
    statement = _page_statement(environment, start, end, covered, sort, order, account_by_id)
    count = select(func.count(User.id))
    if q and (query := q.strip()):
        match = _account_search(db, query)
        statement = statement.where(match)
        count = count.where(match)
    rows = await db.execute(statement.limit(page_size).offset((page - 1) * page_size))
    accounts = [
        dict(account_id=str(user_id), email=email, name=name, plan=asdict(plan_for(policy)),
             tunnels=tunnels, devices=devices, last_connection=last_connection,
             egress_bytes=int(turn) if turn is not None else None)
        for user_id, email, name, policy, tunnels, devices, last_connection, turn in rows
    ]
    return accounts, await db.scalar(count)


async def _current_overrides(db: AsyncSession, user_id: UUID, policy: AccountPolicy | None) -> list[dict]:
    if policy is None:
        return []
    overrides = []
    for field in ("tunnel_limit", "turn_limit_bytes"):
        value = getattr(policy, field)
        if value is None:
            continue
        old_value = cast(AccountPolicyAudit.old_policy[field].as_string(), BigInteger)
        new_value = cast(AccountPolicyAudit.new_policy[field].as_string(), BigInteger)
        events = await db.execute(
            select(new_value, AccountPolicyAudit.actor, AccountPolicyAudit.created_at)
            .where(AccountPolicyAudit.target_user_id == user_id, old_value.is_distinct_from(new_value))
            .order_by(AccountPolicyAudit.created_at.desc(), AccountPolicyAudit.id.desc())
            .limit(1)
        )
        event = events.one_or_none()
        actor, created_at = (event.actor, event.created_at) if event and event[0] == value else (None, None)
        overrides.append(dict(field=field, value=value, actor=actor, created_at=created_at))
    return overrides


async def account_detail(db: AsyncSession, user_id: UUID) -> dict | None:
    """Return a profile with owned devices, held slots and current allowance overrides."""
    profile = (await db.execute(
        select(User.email, User.name, AccountPolicy)
        .outerjoin(AccountPolicy, AccountPolicy.id == User.id).where(User.id == user_id)
    )).one_or_none()
    if profile is None:
        return None
    email, name, policy = profile
    devices = await db.execute(
        select(Device.id, Device.name, Device.last_seen_at).where(Device.owner_user_id == user_id)
        .order_by(func.lower(Device.name), Device.id)
    )
    tunnels = await db.execute(
        select(Assignment.device_id, Assignment.state).where(Assignment.owner_user_id == user_id)
        .order_by(Assignment.device_id)
    )
    # An assignment can outlive a pairing. Keep its slot visible without
    # looking up a device name or heartbeat under a different owner.
    inventory = {
        device_id: dict(id=str(device_id), name=device_name, last_connection=seen, tunnel=None)
        for device_id, device_name, seen in devices
    }
    device_count = len(inventory)
    tunnel_count = 0
    for device_id, state in tunnels:
        tunnel_count += 1
        row = inventory.setdefault(device_id, dict(id=str(device_id), name=None, last_connection=None))
        row["tunnel"] = state
    return dict(
        account_id=str(user_id), email=email, name=name, plan=asdict(plan_for(policy)),
        devices=device_count, tunnels=tunnel_count, inventory=list(inventory.values()),
        overrides=await _current_overrides(db, user_id, policy),
    )
