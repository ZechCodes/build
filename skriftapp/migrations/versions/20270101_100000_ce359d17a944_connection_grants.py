"""Separate Build grants while preserving legacy policy and endpoint ownership."""

import sqlalchemy as sa
from alembic import op

revision = "ce359d17a944"
down_revision = "b14ffd35377c"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("account_policies", sa.Column(
        "build_webrtc", sa.Boolean(), nullable=False, server_default=sa.true(),
    ))
    op.add_column("account_policies", sa.Column("build_tunnel", sa.Boolean(), nullable=True))
    for field in ("webrtc_revision", "tunnel_revision"):
        op.add_column("account_policies", sa.Column(field, sa.Integer(), nullable=False, server_default="0"))
    for field in ("independent_rtc", "explicit_setup"):
        op.add_column("hosted_mode_reports", sa.Column(
            field, sa.Boolean(), nullable=False, server_default=sa.false(),
        ))
    # Inherit legacy grants. Never infer permission from an ambiguous false
    # policy row, even if it came from an unrelated role or plan change.
    op.execute("UPDATE account_policies SET build_tunnel = FALSE WHERE tunnel_access = FALSE")
    if op.get_bind().dialect.name == "postgresql":
        op.execute("""
            CREATE TRIGGER wake_grant_change
            AFTER UPDATE OF build_tunnel ON account_policies
            FOR EACH STATEMENT EXECUTE FUNCTION build_wake_hosted_tunnels()
        """)


def downgrade():
    # A pre-grants issuer cannot enforce RTC denials or explicit setup, and
    # its worker would retire assignments belonging to invite-only defaults.
    unsafe = op.get_bind().scalar(sa.text("""
        SELECT EXISTS (
            SELECT 1 FROM account_policies
            WHERE NOT build_webrtc OR build_tunnel <> tunnel_access
            UNION ALL
            SELECT 1 FROM hosted_mode_reports WHERE independent_rtc OR explicit_setup
            UNION ALL
            SELECT 1 FROM hosted_tunnel_assignments a
            WHERE NOT EXISTS (
                SELECT 1 FROM account_policies p WHERE p.id = a.owner_user_id AND p.tunnel_access
            )
        )
    """))
    if unsafe:
        raise RuntimeError("Unsafe connection grants downgrade. Retain a grant-aware issuer and worker.")
    if op.get_bind().dialect.name == "postgresql":
        op.execute("DROP TRIGGER wake_grant_change ON account_policies")
    for field in ("independent_rtc", "explicit_setup"):
        op.drop_column("hosted_mode_reports", field)
    for field in ("build_webrtc", "build_tunnel", "webrtc_revision", "tunnel_revision"):
        op.drop_column("account_policies", field)
