"""
Dinh nghia Pydantic schemas cho Request/Response cua API.
Giup validate du lieu dau vao tu dong va sinh tai lieu Swagger /docs ro rang.
"""

from typing import Literal
from pydantic import BaseModel, Field


# --- Auth Schemas ---

class RegisterRequest(BaseModel):
    """Du lieu dang ky tai khoan User thuong."""
    username: str = Field(min_length=3, max_length=50)
    email: str = Field(min_length=5, max_length=150)
    password: str = Field(min_length=6, max_length=128)


class LoginRequest(BaseModel):
    """Du lieu dang nhap (dung username hoac email)."""
    identifier: str = Field(min_length=1, max_length=150)
    password: str = Field(min_length=1, max_length=128)
    expected_role: str | None = Field(default=None)
    remember_device: bool = Field(default=True)


class RefreshRequest(BaseModel):
    """Du lieu lam moi Access Token bang Refresh Token (ho tro ca HttpOnly cookie)."""
    refresh_token: str | None = Field(default=None, min_length=10)


class SetupAdminRequest(BaseModel):
    """Tao tai khoan Admin duy nhat (chi hoat dong khi DB chua co Admin nao)."""
    username: str = Field(min_length=3, max_length=50)
    email: str = Field(min_length=5, max_length=150)
    password: str = Field(min_length=8, max_length=128)
    remember_device: bool = Field(default=True)


# --- Album Schemas ---

class AlbumCreate(BaseModel):
    """Du lieu tao album moi."""
    title: str = Field(min_length=1, max_length=200)
    artist: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=1000)
    is_public: bool = Field(default=True)


class AlbumUpdate(BaseModel):
    """Du lieu cap nhat metadata album."""
    title: str | None = Field(default=None, min_length=1, max_length=200)
    artist: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=1000)
    is_public: bool | None = Field(default=None)


# --- Song Schemas ---

class SongUpdate(BaseModel):
    """Du lieu cap nhat metadata bai hat (doi ten, nghe si, album, thoi luong, an/hien)."""
    title: str | None = Field(default=None, min_length=1, max_length=200)
    artist: str | None = Field(default=None, min_length=1, max_length=200)
    album_id: int | None = Field(default=None)
    clear_album: bool = Field(default=False)
    duration: int | None = Field(default=None, ge=0)
    is_public: bool | None = Field(default=None)


class SongUrlImportRequest(BaseModel):
    """Du lieu nhap bai hat tu duong link (tai tam -> tu dong upload -> xoa vinh vien file tam)."""
    url: str = Field(min_length=8, max_length=2000)
    title: str = Field(default="", max_length=200)
    artist: str = Field(default="", max_length=200)
    album_id: int | None = Field(default=None)
    is_public: bool = Field(default=True)


# --- Admin Moderation Schemas ---

class MemberApprovalUpdate(BaseModel):
    """Cap nhat trang thai phe duyet thanh vien (approved / rejected / pending)."""
    status: Literal["approved", "rejected", "pending"]


class SongApprovalUpdate(BaseModel):
    """Cap nhat trang thai phe duyet bai hat do thanh vien upload."""
    status: Literal["approved", "rejected", "pending"]
    title: str | None = Field(default=None, min_length=1, max_length=200)
    artist: str | None = Field(default=None, min_length=1, max_length=200)
    album_id: int | None = Field(default=None)
    clear_album: bool = Field(default=False)


# --- Greeting & Voice Settings Schemas ---

class GreetingSettingsUpdate(BaseModel):
    """Cap nhat cau hinh cau thoai chao khi mo music, trang thai bat/tat va che do giong noi."""
    enabled: bool | None = Field(default=None)
    message: str | None = Field(default=None, max_length=500)
    voice_mode: Literal["tts", "audio"] | None = Field(default=None)
    tts_voice_name: str | None = Field(default=None, max_length=200)
    tts_rate: float | None = Field(default=None, ge=0.5, le=2.0)
    tts_pitch: float | None = Field(default=None, ge=0.5, le=2.0)
