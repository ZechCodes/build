"""Administrator-only monthly TURN estimates and currently held tunnel slots."""

import os
from dataclasses import asdict
from typing import Literal

from litestar import Controller, Request, get
from litestar.di import NamedDependency
from litestar.exceptions import ClientException, PermissionDeniedException
from litestar.response import Response
from skrift.auth.guards import Permission, auth_guard
from skrift.db.models.user import User
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.alpha_membership import ADMINISTRATOR_PERMISSION, is_active_account
from buildapp.build_channel import provide_build_channel
from buildapp.clock import utc_now
from buildapp.hosted_tunnel_models import HostedTunnelAssignment as Assignment
from buildapp.models import AccountPolicy
from buildapp.plans import plan_for
from buildapp.session_auth import require_user
from buildapp.turn_usage import by_account, month_bounds, totals


def capacity() -> int | None:
    value = os.environ.get("HOSTED_TUNNEL_CAPACITY", "")
    return int(value) if value.isdecimal() else None


def account_page(usage, sort, order, page, page_size):
    slots = (
        select(Assignment.owner_user_id, func.count().label("held"))
        .group_by(Assignment.owner_user_id).subquery()
    )
    turn = func.coalesce(usage.c.egress_bytes, 0)
    tunnels = func.coalesce(slots.c.held, 0)
    column = {"account": User.id, "turn": turn, "tunnels": tunnels}[sort]
    return (
        select(User.id, AccountPolicy, turn, tunnels).select_from(User)
        .outerjoin(AccountPolicy, AccountPolicy.id == User.id)
        .outerjoin(usage, usage.c.user_id == User.id)
        .outerjoin(slots, slots.c.owner_user_id == User.id)
        .order_by(column.desc() if order == "desc" else column.asc(), User.id)
        .limit(page_size).offset((page - 1) * page_size)
    )


class UsageAdminController(Controller):
    path = ""

    @get("/api/admin/usage", guards=[auth_guard, Permission(ADMINISTRATOR_PERMISSION)])
    async def usage(
        self, request: Request, db_session: NamedDependency[AsyncSession], page: int = 1, page_size: int = 50,
        sort: Literal["turn", "tunnels", "account"] = "turn",
        order: Literal["asc", "desc"] = "desc",
    ) -> Response:
        if not await is_active_account(db_session, require_user(request)):
            raise PermissionDeniedException()
        if not (1 <= page <= 1_000_000 and 1 <= page_size <= 100):
            raise ClientException(detail="Invalid page or page size")
        now = utc_now()
        try:
            start, end = month_bounds(request.query_params.get("month"), now)
        except ValueError:
            raise ClientException(detail="Expected a UTC month in YYYY-MM format") from None
        environment = provide_build_channel()
        summary = await totals(db_session, environment, start, end, now)
        usage = by_account(environment, start, end).subquery()
        rows = await db_session.execute(account_page(usage, sort, order, page, page_size))
        accounts = [
            dict(account_id=str(user), plan=asdict(plan_for(policy)), tunnels=count,
                 egress_bytes=int(amount) if summary["covered_buckets"] else None)
            for user, policy, amount, count in rows
        ]
        held = await db_session.scalar(select(func.count()).select_from(Assignment))
        return Response(
            dict(turn=summary, tunnels=dict(count=held, capacity=capacity(), updated_at=now.isoformat()),
                 accounts=accounts, total_accounts=await db_session.scalar(select(func.count(User.id))),
                 page=page, page_size=page_size),
            headers={"Cache-Control": "no-store"},
        )
