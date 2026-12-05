"""Them cot cover_path va cover_updated_at cho bang songs de luu anh PNG rieng cua tung bai hat

Revision ID: 0004_song_cover
Revises: 0003_app_settings
Create Date: 2026-12-05
"""

from alembic import op
import sqlalchemy as sa

revision = "0004_song_cover"
down_revision = "0003_app_settings"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Them cot cover_path va cover_updated_at vao bang songs neu chua ton tai."""
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if inspector.has_table("songs"):
        song_cols = {c["name"] for c in inspector.get_columns("songs")}
        if "cover_path" not in song_cols:
            op.add_column("songs", sa.Column("cover_path", sa.String(300), nullable=True))
        if "cover_updated_at" not in song_cols:
            op.add_column("songs", sa.Column("cover_updated_at", sa.String(40), nullable=True))


def downgrade() -> None:
    """Go bo cot cover_path va cover_updated_at khoi bang songs."""
    op.drop_column("songs", "cover_updated_at")
    op.drop_column("songs", "cover_path")
