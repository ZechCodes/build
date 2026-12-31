"""A member's current plan and held tunnel slots, alongside monthly TURN estimates."""

from dataclasses import asdict
from datetime import datetime
from uuid import UUID

from litestar import Controller, Request, get
from litestar.di import NamedDependency
from litestar.exceptions import ClientException
from litestar.response import Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp import turn_limits
from buildapp.accounts import account_policy
from buildapp.build_channel import provide_build_channel
from buildapp.clock import utc_now
from buildapp.desktop_auth import build_auth_guard
from buildapp.hosted_tunnel_models import HostedTunnelAssignment
from buildapp.plans import plan_for
from buildapp.session_auth import require_user
from buildapp.turn_usage import account_history, month_bounds


async def held_slots(db: AsyncSession, owner: UUID, now: datetime) -> dict:
    # Pending and retiring assignments still occupy a slot until cleanup deletes
    # the assignment, even if the device itself has already been unpaired.
    slots = await db.scalars(
        select(HostedTunnelAssignment.device_id)
        .where(HostedTunnelAssignment.owner_user_id == owner)
        .order_by(HostedTunnelAssignment.device_id)
    )
    devices = [str(device) for device in slots]
    return {"device_ids": devices, "count": len(devices), "updated_at": now.isoformat()}


def selected_month(history: list[dict], start: datetime, end: datetime) -> dict:
    month = start.date().isoformat()[:7]
    estimate = next((row for row in history if row["month"] == month), None)
    if estimate is None:
        estimate = {
            "month": month, "egress_bytes": None, "updated_at": None, "status": "unavailable",
            "coverage_start": None, "covered_buckets": 0,
        }
    return {**estimate, "estimated": True, "reset_at": end.isoformat()}


class UsageController(Controller):
    path = ""

    @get("/api/usage", guards=[build_auth_guard])
    async def usage(self, request: Request, db_session: NamedDependency[AsyncSession]) -> Response:
        user_id = require_user(request)
        now = utc_now()
        try:
            start, end = month_bounds(request.query_params.get("month"), now)
        except ValueError:
            raise ClientException(detail="Expected a UTC month in YYYY-MM format") from None
        history = await account_history(db_session, user_id, provide_build_channel(), now)
        turn = selected_month(history, start, end)
        if start <= now < end and turn_limits.enabled():
            decision = await turn_limits.evaluate(db_session, user_id, now)
            turn.update(decision.notice(now) or {})
        return Response(
            {
                "plan": asdict(plan_for(await account_policy(db_session, user_id))),
                "tunnels": await held_slots(db_session, user_id, now),
                "turn": turn,
                "history": history,
            },
            headers={"Cache-Control": "no-store"},
        )
