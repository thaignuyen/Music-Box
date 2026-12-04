"""Bo sung cot duyet thanh vien va duyet nhac upload boi thanh vien

Revision ID: 0002_member_and_song_approval
Revises: 0001_initial
Create Date: 2026-12-04
"""

from alembic import op
import sqlalchemy as sa

revision = "0002_member_and_song_approval"
down_revision = "0001_initial"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Them cot approval_status cho users va cot uploaded_by, approval_status cho songs."""
    bind = op.get_bind()
    inspector = sa.inspect(bind)

    user_cols = {c["name"] for c in inspector.get_columns("users")}
    if "approval_status" not in user_cols:
        op.add_column(
            "users",
            sa.Column("approval_status", sa.String(20), nullable=False, server_default="approved"),
        )

    user_indexes = {idx["name"] for idx in inspector.get_indexes("users")}
    if "idx_users_approval" not in user_indexes:
        op.create_index("idx_users_approval", "users", ["approval_status"])

    song_cols = {c["name"] for c in inspector.get_columns("songs")}
    if "uploaded_by" not in song_cols:
        op.add_column("songs", sa.Column("uploaded_by", sa.Integer(), nullable=True))
    if "approval_status" not in song_cols:
        op.add_column(
            "songs",
            sa.Column("approval_status", sa.String(20), nullable=False, server_default="approved"),
        )

    song_indexes = {idx["name"] for idx in inspector.get_indexes("songs")}
    if "idx_songs_approval" not in song_indexes:
        op.create_index("idx_songs_approval", "songs", ["approval_status"])


def downgrade() -> None:
    """Go bo cac cot va chi muc phe duyet."""
    op.drop_index("idx_songs_approval", table_name="songs")
    op.drop_column("songs", "approval_status")
    op.drop_column("songs", "uploaded_by")
    op.drop_index("idx_users_approval", table_name="users")
    op.drop_column("users", "approval_status")
