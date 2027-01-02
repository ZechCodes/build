"""Add empty account settings. Old applications ignore the table on rollback."""
import sqlalchemy as sa
from advanced_alchemy.types import GUID
from alembic import op

revision = "492ab576ea01"
down_revision = "ce359d17a944"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "space_settings",
        sa.Column("owner_id", GUID(length=16), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("revision", sa.BigInteger, nullable=False),
        sa.Column("ciphertext", sa.Text, nullable=False),
        sa.CheckConstraint("revision > 0", name="space_revision"),
        sa.CheckConstraint("length(ciphertext) BETWEEN 40 AND 1048576", name="space_size"),
    )


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM space_settings)")):
        raise RuntimeError("Keep the encrypted settings table when rolling back the application.")
    op.drop_table("space_settings")
