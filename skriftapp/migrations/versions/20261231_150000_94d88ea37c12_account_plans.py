"""Separate role from the plan. Keep access, promotion history and audits intact.

Downgrading drops the optional plan and limit overrides, retaining their audit.
"""

import sqlalchemy as sa
from alembic import op

revision = "94d88ea37c12"
down_revision = "c3a9f1e47b62"
branch_labels = None
depends_on = None

ROLE = "ck_account_policies_account_policy_type"
TURN = "ck_account_policies_turn_limit_nonnegative"
TUNNELS = "ck_account_policies_tunnel_limit_nonnegative"


def upgrade():
    with op.batch_alter_table("account_policies") as batch:
        batch.drop_constraint(op.f(ROLE), type_="check")
        batch.alter_column("account_type", type_=sa.String(6), server_default="member")
        batch.add_column(sa.Column("plan_id", sa.String(64)))
        batch.add_column(sa.Column("turn_limit_bytes", sa.BigInteger()))
        batch.add_column(sa.Column("tunnel_limit", sa.Integer()))
        batch.create_check_constraint(op.f(TURN), "turn_limit_bytes >= 0")
        batch.create_check_constraint(op.f(TUNNELS), "tunnel_limit >= 0")
    op.execute("UPDATE account_policies SET account_type = 'member' WHERE account_type = 'free'")
    with op.batch_alter_table("account_policies") as batch:
        batch.create_check_constraint(op.f(ROLE), "account_type IN ('member', 'admin')")


def downgrade():
    with op.batch_alter_table("account_policies") as batch:
        for name in (ROLE, TURN, TUNNELS):
            batch.drop_constraint(op.f(name), type_="check")
        for field in ("plan_id", "turn_limit_bytes", "tunnel_limit"):
            batch.drop_column(field)
    op.execute("UPDATE account_policies SET account_type = 'free' WHERE account_type = 'member'")
    with op.batch_alter_table("account_policies") as batch:
        batch.alter_column("account_type", type_=sa.String(5), server_default="free")
        batch.create_check_constraint(op.f(ROLE), "account_type IN ('free', 'admin')")
