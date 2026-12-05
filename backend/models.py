"""
Dinh nghia cac bang Database bang SQLAlchemy ORM.
Tuong thich 100% voi SQLite, PostgreSQL (qua Alembic) va Cloudflare D1 (cloudflare/schema.sql).
"""

from sqlalchemy import ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    """Lop co so chung cho tat ca model SQLAlchemy."""
    pass


class User(Base):
    """Bang users: luu thong tin tai khoan User va Admin."""

    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    username: Mapped[str] = mapped_column(String(80), unique=True, nullable=False)
    email: Mapped[str] = mapped_column(String(160), unique=True, nullable=False)
    password_hash: Mapped[str] = mapped_column(Text, nullable=False)
    role: Mapped[str] = mapped_column(String(20), nullable=False, default="user")
    approval_status: Mapped[str] = mapped_column(String(20), nullable=False, default="approved")
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)

    __table_args__ = (Index("idx_users_approval", "approval_status"),)


class Album(Base):
    """Bang albums: luu metadata album va duong dan anh bia tren R2/Storage."""

    __tablename__ = "albums"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    artist: Mapped[str] = mapped_column(String(200), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    cover_path: Mapped[str | None] = mapped_column(String(300), nullable=True, default=None)
    is_public: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)

    __table_args__ = (Index("idx_albums_public", "is_public"),)


class Song(Base):
    """Bang songs: chi luu duong dan file nhac trong Storage va metadata (khong luu Base64)."""

    __tablename__ = "songs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    album_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("albums.id", ondelete="SET NULL"), nullable=True
    )
    uploaded_by: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True, default=None
    )
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    artist: Mapped[str] = mapped_column(String(200), nullable=False)
    file_path: Mapped[str] = mapped_column(String(300), nullable=False)
    cover_path: Mapped[str | None] = mapped_column(String(300), nullable=True, default=None)
    cover_updated_at: Mapped[str | None] = mapped_column(String(40), nullable=True, default=None)
    duration: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    file_format: Mapped[str] = mapped_column(String(20), nullable=False)
    file_size: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    is_public: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    approval_status: Mapped[str] = mapped_column(String(20), nullable=False, default="approved")
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)

    __table_args__ = (
        Index("idx_songs_album", "album_id"),
        Index("idx_songs_public", "is_public"),
        Index("idx_songs_approval", "approval_status"),
    )


class RefreshToken(Base):
    """Bang refresh_tokens: luu hash refresh token de ho tro dang xuat & thu hoi."""

    __tablename__ = "refresh_tokens"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    token_hash: Mapped[str] = mapped_column(String(128), unique=True, nullable=False)
    expires_at: Mapped[str] = mapped_column(String(40), nullable=False)
    revoked: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)

    __table_args__ = (Index("idx_refresh_tokens_hash", "token_hash"),)


class AppSetting(Base):
    """Bang app_settings: luu cau hinh he thong dang key-value (vi du: cau thoai chao & giong noi)."""

    __tablename__ = "app_settings"

    key: Mapped[str] = mapped_column(String(100), primary_key=True)
    value: Mapped[str] = mapped_column(Text, nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)
