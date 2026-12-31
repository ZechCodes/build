"""Administrator-only monthly TURN estimates and currently held tunnel slots."""

import os
from typing import Literal
from urllib.parse import urlencode
from uuid import UUID

from litestar import Controller, Request, get
from litestar.di import NamedDependency
from litestar.exceptions import ClientException, NotFoundException, PermissionDeniedException
from litestar.params import FromPath, FromQuery
from litestar.response import Response, Template
from skrift.admin.helpers import get_admin_context
from skrift.admin.navigation import admin_nav
from skrift.auth.guards import Permission, auth_guard
from skrift.flash import get_flash_messages
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp import usage_dashboard as display
from buildapp.alpha_membership import ADMINISTRATOR_PERMISSION, is_active_account
from buildapp.build_channel import provide_build_channel
from buildapp.clock import utc_now
from buildapp.hosted_tunnel_models import HostedTunnelAssignment as Assignment
from buildapp.session_auth import require_user
from buildapp.turn_usage import account_history, month_bounds, totals
from buildapp.usage_accounts import AccountSort, Order, account_detail, account_list
from buildapp.usage_controller import selected_month

GUARDS = [auth_guard, Permission(ADMINISTRATOR_PERMISSION)]
NO_STORE = {"Cache-Control": "no-store"}
PAGE_SIZE = 25
COLUMNS = {
    "account": "Account", "plan": "Plan", "turn": "TURN used", "share": "Share",
    "tunnels": "Tunnels", "devices": "Devices", "last_connection": "Last connection",
}


def capacity() -> int | None:
    value = os.environ.get("HOSTED_TUNNEL_CAPACITY", "")
    return int(value) if value.isdecimal() else None


async def require_active(request, db):
    if not await is_active_account(db, require_user(request)):
        raise PermissionDeniedException()


async def overview(
    db: AsyncSession, environment: str, now, *, page: int, page_size: int, sort: AccountSort,
    order: Order, month: str | None = None, q: str = "", account_by_id: bool = False,
):
    if not (1 <= page <= 1_000_000 and 1 <= page_size <= 100 and len(q) <= 255) or "\0" in q:
        raise ClientException(detail="Invalid page, page size or search")
    try:
        start, end = month_bounds(month, now)
    except ValueError:
        raise ClientException(detail="Expected a UTC month in YYYY-MM format") from None
    summary = await totals(db, environment, start, end, now)
    accounts, count = await account_list(
        db, environment, start, end, bool(summary["covered_buckets"]),
        sort, order, page, page_size, q, account_by_id=account_by_id,
    )
    held = await db.scalar(select(func.count()).select_from(Assignment))
    return dict(turn=summary, tunnels=dict(count=held, capacity=capacity(), updated_at=now.isoformat()),
                accounts=accounts, total_accounts=count, page=page, page_size=page_size)


async def render(request, db, template, now, environment, **values):
    return Template(
        f"admin/{template}.html", headers={**NO_STORE, "Referrer-Policy": "no-referrer"},
        context={**await get_admin_context(request, db), "flash_messages": get_flash_messages(request),
                 "display": display, "now": now, "environment": environment,
                 "collection": await display.collection(db, environment, now), **values},
    )


class UsageAdminController(Controller):
    path = ""

    @get("/api/admin/usage", guards=GUARDS)
    async def usage(
        self, request: Request, db_session: NamedDependency[AsyncSession],
        page: FromQuery[int] = 1, page_size: FromQuery[int] = 50,
        sort: FromQuery[Literal["turn", "tunnels", "account"]] = "turn",
        order: FromQuery[Order] = "desc",
    ) -> Response:
        await require_active(request, db_session)
        data = await overview(
            db_session, provide_build_channel(), utc_now(), month=request.query_params.get("month"),
            page=page, page_size=page_size, sort=sort, order=order, account_by_id=True,
        )
        # Preserve the API's narrow projection. Contact and device details stay on the admin pages.
        fields = ("account_id", "plan", "egress_bytes", "tunnels")
        data["accounts"] = [{key: row[key] for key in fields} for row in data["accounts"]]
        return Response(data, headers=NO_STORE)

    @get("/admin/usage", guards=GUARDS, **admin_nav("Usage", icon="chart-column", order=96))
    async def dashboard(
        self, request: Request, db_session: NamedDependency[AsyncSession],
        page: FromQuery[int] = 1, sort: FromQuery[AccountSort] = "turn",
        order: FromQuery[Order] = "desc", q: FromQuery[str] = "",
    ) -> Template:
        await require_active(request, db_session)
        now, environment = utc_now(), provide_build_channel()
        start, end = month_bounds(None, now)
        data = await overview(
            db_session, environment, now, page=page, page_size=PAGE_SIZE, sort=sort, order=order, q=q,
        )
        daily, monthly = await display.trends(db_session, environment, start, end, now)

        def query(column=sort, direction=order, number=1):
            return urlencode(dict(q=q, sort=column, order=direction, page=number))

        return await render(
            request, db_session, "usage", now, environment, **data,
            daily=daily, monthly=monthly, sort=sort, order=order, q=q, query=query, columns=COLUMNS,
        )

    @get("/admin/usage/{account_id:uuid}", guards=GUARDS)
    async def account(
        self, request: Request, db_session: NamedDependency[AsyncSession], account_id: FromPath[UUID],
    ) -> Template:
        await require_active(request, db_session)
        account = await account_detail(db_session, account_id)
        if account is None:
            raise NotFoundException()
        now, environment = utc_now(), provide_build_channel()
        history = await account_history(db_session, account_id, environment, now)
        return await render(
            request, db_session, "usage_account", now, environment, account=account, history=history,
            turn=selected_month(history, *month_bounds(None, now)),
            back_query=urlencode(request.query_params),
        )
