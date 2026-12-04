"""Them bang app_settings de luu cau hinh cau thoai chao va giong noi import

Revision ID: 0003_app_settings
Revises: 0002_member_and_song_approval
Create Date: 2026-12-04
"""

from alembic import op
import sqlalchemy as sa

revision = "0003_app_settings"
down_revision = "0002_member_and_song_approval"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Tao bang app_settings (key-value) neu chua ton tai."""
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if not inspector.has_table("app_settings"):
        op.create_table(
            "app_settings",
            sa.Column("key", sa.String(100), primary_key=True),
            sa.Column("value", sa.Text(), nullable=False),
            sa.Column("updated_at", sa.String(40), nullable=False),
        )


def downgrade() -> None:
    """Xoa bang app_settings."""
    op.drop_table("app_settings")
