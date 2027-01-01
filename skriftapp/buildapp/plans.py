"""Connection allowances for display. Access still comes from the existing grants."""

from dataclasses import dataclass, replace

from buildapp.accounts import AccountPolicyValues
from buildapp.models import AccountPolicy


@dataclass(frozen=True)
class Plan:
    id: str
    name: str
    invite_preview: bool
    turn_limit_bytes: int
    tunnel_limit: int


DEFAULT_PLAN = Plan(
    id="invite_preview", name="Invite-only alpha", invite_preview=True,
    turn_limit_bytes=10_000_000_000, tunnel_limit=3,
)
PLANS = {DEFAULT_PLAN.id: DEFAULT_PLAN}


def plan_for(policy: AccountPolicyValues | AccountPolicy | None) -> Plan:
    """Missing policy or override inherits the default. Zero is a real override."""
    if policy is None:
        return DEFAULT_PLAN
    plan = DEFAULT_PLAN if policy.plan_id is None else PLANS[policy.plan_id]
    return replace(
        plan,
        turn_limit_bytes=plan.turn_limit_bytes if policy.turn_limit_bytes is None else policy.turn_limit_bytes,
        tunnel_limit=plan.tunnel_limit if policy.tunnel_limit is None else policy.tunnel_limit,
    )
