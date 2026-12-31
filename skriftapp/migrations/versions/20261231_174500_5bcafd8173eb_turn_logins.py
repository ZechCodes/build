"""Short-lived TURN logins and their desktop session bindings."""

import sqlalchemy as sa
from advanced_alchemy.types import DateTimeUTC, GUID
from alembic import op

revision = "5bcafd8173eb"
down_revision = "f30a5e8d29cd"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "turn_logins",
        sa.Column("id", GUID(length=16), primary_key=True),
        sa.Column("environment", sa.String(8), nullable=False),
        sa.Column("key_id", sa.String(64), nullable=False),
        sa.Column("user_id", GUID(length=16), nullable=False, index=True),
        sa.Column("device_id", GUID(length=16)),
        sa.Column("pairing_created_at", DateTimeUTC(timezone=True)),
        sa.Column("device_epoch", sa.Integer()),
        sa.Column("legacy_pairings", sa.JSON()),
        sa.Column("binding_hash", sa.String(64), nullable=False),
        sa.Column("desktop_jti", sa.String(64)),
        sa.Column("family_id", sa.String(32)),
        sa.Column("username", sa.String(126)),
        sa.Column("issued_at", DateTimeUTC(timezone=True), nullable=False),
        sa.Column("expires_at", DateTimeUTC(timezone=True), nullable=False, index=True),
        sa.Column("retry_at", DateTimeUTC(timezone=True), index=True),
        sa.Column("revoked_at", DateTimeUTC(timezone=True)),
    )
    op.create_table(
        "turn_desktop_sessions",
        sa.Column("binding_hash", sa.String(64), primary_key=True),
        sa.Column("user_id", GUID(length=16), nullable=False),
        sa.Column("family_id", sa.String(32), nullable=False, index=True),
        sa.Column("signed_out_at", DateTimeUTC(timezone=True)),
        sa.Column("expires_at", DateTimeUTC(timezone=True), nullable=False, index=True),
    )

    if op.get_bind().dialect.name == "postgresql":
        _track_membership()


# These writes can come from outside Build. Check the final state at commit,
# including role sync which removes and recreates permissions in one transaction.
def _track_membership():
    op.execute("""
        CREATE FUNCTION build_turn_membership_loss() RETURNS trigger
        LANGUAGE plpgsql SET lock_timeout = '100ms' AS $$
        DECLARE affected uuid[];
        BEGIN
            CASE TG_TABLE_NAME
                WHEN 'users' THEN affected := ARRAY[OLD.id];
                WHEN 'user_roles' THEN affected := ARRAY[OLD.user_id];
                WHEN 'invites' THEN affected := ARRAY[OLD.redeemed_by];
                WHEN 'role_permissions' THEN
                    IF OLD.permission <> 'administrator' THEN RETURN NULL; END IF;
                    affected := ARRAY(SELECT user_id FROM user_roles WHERE role_id = OLD.role_id);
            END CASE;
            UPDATE turn_logins t SET retry_at = CURRENT_TIMESTAMP
            WHERE t.user_id = ANY(affected) AND t.retry_at IS NULL AND t.revoked_at IS NULL
              AND t.expires_at > CURRENT_TIMESTAMP
              AND NOT EXISTS (
                SELECT 1 FROM users u WHERE u.id = t.user_id AND u.is_active AND (
                    EXISTS (SELECT 1 FROM invites WHERE redeemed_by = u.id AND revoked_at IS NULL)
                    OR EXISTS (SELECT 1 FROM user_roles r JOIN role_permissions p USING (role_id)
                               WHERE r.user_id = u.id AND p.permission = 'administrator')
                )
              );
            RETURN NULL;
        EXCEPTION WHEN OTHERS THEN
            -- Never veto withdrawal. The issuer also reconciles committed state.
            RETURN NULL;
        END;
        $$
    """)
    op.execute("""
        CREATE CONSTRAINT TRIGGER turn_membership_loss AFTER DELETE OR UPDATE OF is_active
        ON users DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION build_turn_membership_loss()
    """)
    op.execute("""
        CREATE CONSTRAINT TRIGGER turn_membership_loss AFTER DELETE OR UPDATE OF role_id, user_id
        ON user_roles DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION build_turn_membership_loss()
    """)
    op.execute("""
        CREATE CONSTRAINT TRIGGER turn_membership_loss AFTER DELETE OR UPDATE OF role_id, permission
        ON role_permissions DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION build_turn_membership_loss()
    """)
    op.execute("""
        CREATE CONSTRAINT TRIGGER turn_membership_loss AFTER DELETE OR UPDATE OF redeemed_by, revoked_at
        ON invites DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION build_turn_membership_loss()
    """)


def downgrade():
    if op.get_bind().dialect.name == "postgresql":
        op.execute("DROP TRIGGER turn_membership_loss ON users")
        op.execute("DROP TRIGGER turn_membership_loss ON user_roles")
        op.execute("DROP TRIGGER turn_membership_loss ON role_permissions")
        op.execute("DROP TRIGGER turn_membership_loss ON invites")
        op.execute("DROP FUNCTION build_turn_membership_loss()")
    op.drop_table("turn_desktop_sessions")
    op.drop_table("turn_logins")
