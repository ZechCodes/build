"""Who is in the alpha. One fact, one home.

An account is a member iff it is active and one of ``MEMBERSHIP_RULES`` says so: it
holds a redeemed invite that has not been revoked — the redeemed invite IS the marker, so there is no
members table to keep in step and revoking a redeemed invite is the operator's "remove
member" action — or it is an administrator, so the operator is never locked out of the
app they administer. A new way in is a new rule in the table, not a new branch.

Every gate reads this module: ``desktop_auth.build_auth_guard`` (and so every route
carrying it, device approval included), ``BuildController.index``, and for a device
``is_a_members_device`` (its heartbeat, the relay's lookups, bridge HTTP). Disabling an
account therefore closes them all. Public downloads do not require membership.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from uuid import UUID

from litestar.exceptions import PermissionDeniedException
from skrift.auth.services import get_user_permissions
from skrift.db.models.role import Role, RolePermission
from skrift.db.models.user import User
from sqlalchemy import Select, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.models import Device, Invite

INVITE_ONLY_DETAIL = "invite only"
ADMINISTRATOR_PERMISSION = "administrator"

MembershipRule = Callable[[AsyncSession, UUID], Awaitable[bool]]


def redeemed_invites_for(user_id: UUID) -> Select:
    """The membership predicate, also used inside the atomic invite claim."""
    return (
        select(Invite.id)
        .where(Invite.redeemed_by == user_id, Invite.revoked_at.is_(None))
        .correlate(None)
    )


async def holds_a_redeemed_invite(db_session: AsyncSession, user_id: UUID) -> bool:
    result = await db_session.execute(redeemed_invites_for(user_id).limit(1))
    return result.first() is not None


async def is_an_administrator(db_session: AsyncSession, user_id: UUID) -> bool:
    permissions = await get_user_permissions(db_session, user_id)
    return ADMINISTRATOR_PERMISSION in permissions.permissions


#: The ways into the alpha, asked in order until one says yes.
MEMBERSHIP_RULES: tuple[MembershipRule, ...] = (
    holds_a_redeemed_invite,
    is_an_administrator,
)


async def is_active_account(db_session: AsyncSession, user_id: UUID) -> bool:
    active = await db_session.scalar(select(User.is_active).where(User.id == user_id))
    return bool(active)


async def is_alpha_member(db_session: AsyncSession, user_id: UUID) -> bool:
    if not await is_active_account(db_session, user_id):
        return False
    for rule in MEMBERSHIP_RULES:
        if await rule(db_session, user_id):
            return True
    return False


async def require_alpha_member(db_session: AsyncSession, user_id: UUID) -> None:
    if not await is_alpha_member(db_session, user_id):
        raise PermissionDeniedException(INVITE_ONLY_DETAIL)


async def is_a_members_device(db_session: AsyncSession, device: Device | None) -> bool:
    """A device speaks for the account that approved it, for as long as that account is
    a member."""
    if device is None or not device.approved or device.owner_user_id is None:
        return False
    return await is_alpha_member(db_session, device.owner_user_id)


def current_alpha_members():
    """Check an active user's membership directly in SQL for credential release."""
    administrator = User.roles.any(
        Role.permissions.any(RolePermission.permission == ADMINISTRATOR_PERMISSION)
    )
    return select(User.id).where(
        User.is_active.is_(True),
        or_(redeemed_invites_for(User.id).correlate(User).exists(), administrator),
    )


def current_alpha_membership(user_id: UUID):
    return current_alpha_members().where(User.id == user_id).exists()
