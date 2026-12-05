"""
Router phat nhac (Streaming) va phuc vu anh bia (Covers):
- Ho tro day du HTTP Range Requests (206 Partial Content) de tua nhac muot ma.
- Kiem tra quyen truy cap cho tung request (chan truy cap file private trai phep).
- Xu ly ro rang truong hop file nhac khong ton tai tren kho luu tru (404).
"""

import json
from pathlib import Path
import re
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse

from backend.database import db
from backend.security import get_optional_user
from backend.storage import storage

router = APIRouter(tags=["Media & Streaming"])

# Bang anh xa duoi file sang MIME type phat tren trinh duyet
AUDIO_MIME_MAP = {
    "MP3": "audio/mpeg",
    "WAV": "audio/wav",
    "FLAC": "audio/flac",
    "M4A": "audio/mp4",
    "OGG": "audio/ogg",
    "WEBM": "audio/webm",
}

IMAGE_MIME_MAP = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}

RANGE_HEADER_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


def _parse_range_header(range_header: str, file_size: int) -> tuple[int, int]:
    """
    Phan tich header 'Range: bytes=start-end'.
    Ho tro 3 dang chuan RFC 9110: bytes=start-end, bytes=start-, bytes=-suffix.
    """
    match = RANGE_HEADER_RE.match(range_header.strip())
    if not match:
        raise HTTPException(
            status_code=416,
            detail="Header Range khong hop le",
            headers={"Content-Range": f"bytes */{file_size}"},
        )

    start_str, end_str = match.groups()
    if start_str == "" and end_str == "":
        raise HTTPException(
            status_code=416,
            detail="Range rong",
            headers={"Content-Range": f"bytes */{file_size}"},
        )

    if start_str == "":
        # Dang suffix: bytes=-500 -> lay 500 byte cuoi cung
        suffix = int(end_str)
        if suffix <= 0:
            raise HTTPException(status_code=416, detail="Range khong hop le", headers={"Content-Range": f"bytes */{file_size}"})
        start = max(0, file_size - suffix)
        end = file_size - 1
    else:
        start = int(start_str)
        end = int(end_str) if end_str != "" else file_size - 1

    if start >= file_size or end < start:
        raise HTTPException(
            status_code=416,
            detail="Khoang byte vuot qua kich thuoc file",
            headers={"Content-Range": f"bytes */{file_size}"},
        )

    # Gioi han end khong vuot qua byte cuoi cua file
    end = min(end, file_size - 1)
    return start, end


@router.get("/api/stream/{song_id}")
def stream_song(
    song_id: int,
    request: Request,
    user: dict | None = Depends(get_optional_user),
):
    """
    Stream file nhac tu Cloudflare R2 / Local Storage kem HTTP Range Requests (206).
    Neu bai hat hoac album la private -> bat buoc tai khoan Admin moi duoc nghe.
    """
    row = db.fetch_one(
        """
        SELECT s.id, s.file_path, s.file_format, s.is_public,
               s.approval_status, s.uploaded_by,
               s.album_id, a.is_public AS album_is_public
        FROM songs s
        LEFT JOIN albums a ON s.album_id = a.id
        WHERE s.id = :id
        """,
        {"id": song_id},
    )
    if not row:
        raise HTTPException(status_code=404, detail="Khong tim thay bai hat")

    is_admin = bool(user and user.get("role") == "admin")
    is_owner = bool(user and row.get("uploaded_by") is not None and int(row["uploaded_by"]) == int(user["id"]))
    not_approved = row.get("approval_status", "approved") != "approved"
    is_private = (not bool(row["is_public"])) or (
        row["album_id"] is not None and not bool(row["album_is_public"])
    )

    if not_approved and not (is_admin or is_owner):
        raise HTTPException(status_code=403, detail="Bai hat dang cho Admin phe duyet")
    if is_private and not (is_admin or (is_owner and not_approved)):
        raise HTTPException(status_code=403, detail="Khong co quyen phat bai hat rieng tu nay")

    # Kiem tra file vat ly co con ton tai tren R2/Storage khong
    file_size = storage.get_size(row["file_path"])
    if file_size is None or file_size == 0:
        raise HTTPException(status_code=404, detail="File nhac khong ton tai tren kho luu tru")

    media_type = AUDIO_MIME_MAP.get(str(row["file_format"]).upper(), "application/octet-stream")
    cache_control = "private, no-store" if is_private else "public, max-age=3600"
    range_header = request.headers.get("range")

    # Neu client gui Range header (trinh duyet tua nhac / tai tung doan) -> tra 206 Partial Content
    if range_header:
        start, end = _parse_range_header(range_header, file_size)
        content_length = end - start + 1
        headers = {
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(content_length),
            "Cache-Control": cache_control,
        }
        return StreamingResponse(
            storage.stream_range(row["file_path"], start, end),
            status_code=206,
            media_type=media_type,
            headers=headers,
        )

    # Khong co Range header -> stream toan bo file voi trang thai 200 OK
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(file_size),
        "Cache-Control": cache_control,
    }
    return StreamingResponse(
        storage.stream_range(row["file_path"], 0, file_size - 1),
        status_code=200,
        media_type=media_type,
        headers=headers,
    )


@router.get("/api/media/covers/{album_id}")
def get_album_cover(
    album_id: int,
    user: dict | None = Depends(get_optional_user),
):
    """Tra ve anh bia album (kiem tra quyen truy cap neu album la private)."""
    album = db.fetch_one(
        "SELECT id, cover_path, is_public FROM albums WHERE id = :id",
        {"id": album_id},
    )
    if not album or not album.get("cover_path"):
        raise HTTPException(status_code=404, detail="Khong tim thay anh bia album")

    is_admin = bool(user and user.get("role") == "admin")
    is_private = not bool(album["is_public"])
    if is_private and not is_admin:
        raise HTTPException(status_code=403, detail="Khong co quyen xem anh bia album rieng tu")

    img_bytes = storage.read_bytes(album["cover_path"])
    if img_bytes is None:
        raise HTTPException(status_code=404, detail="File anh bia khong ton tai tren kho luu tru")

    ext = Path(album["cover_path"]).suffix.lower()
    mime = IMAGE_MIME_MAP.get(ext, "image/jpeg")
    cache_control = "private, no-store" if is_private else "public, max-age=86400"

    return Response(
        content=img_bytes,
        media_type=mime,
        headers={"Cache-Control": cache_control},
    )


@router.get("/api/media/song-covers/{song_id}")
def get_song_cover(
    song_id: int,
    user: dict | None = Depends(get_optional_user),
):
    """Tra ve anh PNG rieng cua bai hat (kiem tra quyen truy cap giong API stream)."""
    row = db.fetch_one(
        """
        SELECT s.id, s.cover_path, s.is_public,
               s.approval_status, s.uploaded_by,
               s.album_id, a.is_public AS album_is_public
        FROM songs s
        LEFT JOIN albums a ON s.album_id = a.id
        WHERE s.id = :id
        """,
        {"id": song_id},
    )
    if not row or not row.get("cover_path"):
        raise HTTPException(status_code=404, detail="Khong tim thay anh PNG cua bai hat")

    is_admin = bool(user and user.get("role") == "admin")
    is_owner = bool(user and row.get("uploaded_by") is not None and int(row["uploaded_by"]) == int(user["id"]))
    not_approved = row.get("approval_status", "approved") != "approved"
    is_private = (not bool(row["is_public"])) or (
        row["album_id"] is not None and not bool(row["album_is_public"])
    )

    if not_approved and not (is_admin or is_owner):
        raise HTTPException(status_code=403, detail="Bai hat dang cho Admin phe duyet")
    if is_private and not (is_admin or (is_owner and not_approved)):
        raise HTTPException(status_code=403, detail="Khong co quyen xem anh bia bai hat rieng tu nay")

    img_bytes = storage.read_bytes(row["cover_path"])
    if img_bytes is None:
        raise HTTPException(status_code=404, detail="File anh PNG khong ton tai tren kho luu tru")

    ext = Path(row["cover_path"]).suffix.lower()
    mime = IMAGE_MIME_MAP.get(ext, "image/png")
    cache_control = "private, no-store" if (is_private or not_approved) else "public, max-age=86400"

    return Response(
        content=img_bytes,
        media_type=mime,
        headers={"Cache-Control": cache_control},
    )


@router.get("/api/media/greeting-voice")
def stream_greeting_voice(request: Request):
    """Phuc vu file giong noi loi chao da import (ho tro HTTP Range Requests 206)."""
    row = db.fetch_one("SELECT value FROM app_settings WHERE key = :k", {"k": "greeting_config"})
    if not row or not row.get("value"):
        raise HTTPException(status_code=404, detail="Chưa có file giọng nói lời chào")

    try:
        cfg = json.loads(row["value"])
    except Exception:
        raise HTTPException(status_code=404, detail="Cấu hình lời chào không hợp lệ")

    voice_key = cfg.get("voice_file_path")
    if not voice_key:
        raise HTTPException(status_code=404, detail="Chưa có file giọng nói lời chào")

    file_size = storage.get_size(voice_key)
    if file_size is None or file_size == 0:
        raise HTTPException(status_code=404, detail="File giọng nói không tồn tại trên kho lưu trữ")

    fmt = str(cfg.get("voice_file_format") or Path(voice_key).suffix.lstrip(".")).upper()
    media_type = AUDIO_MIME_MAP.get(fmt, "audio/mpeg")
    cache_control = "public, max-age=3600"
    range_header = request.headers.get("range")

    if range_header:
        start, end = _parse_range_header(range_header, file_size)
        headers = {
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(end - start + 1),
            "Cache-Control": cache_control,
        }
        return StreamingResponse(
            storage.stream_range(voice_key, start, end),
            status_code=206,
            media_type=media_type,
            headers=headers,
        )

    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(file_size),
        "Cache-Control": cache_control,
    }
    return StreamingResponse(
        storage.stream_range(voice_key, 0, file_size - 1),
        status_code=200,
        media_type=media_type,
        headers=headers,
    )


@router.get("/api/media/greeting-tts")
def get_greeting_tts_audio(
    user: dict | None = Depends(get_optional_user),
):
    """
    Sinh (hoac lay cache) file MP3 giong AI tieng Viet (Edge Neural TTS) cho cau thoai chao hien tai.
    Giup trinh duyet web cung nghe duoc giong AI tu nhien giong ung dung Desktop.
    """
    from desktop_voice import (
        AI_FEMALE_VOICE,
        DEFAULT_GREETING_TEMPLATE,
        SUPPORTED_AI_VOICES,
        ensure_greeting_audio,
        format_edge_tts_rate,
    )

    cfg = {
        "enabled": True,
        "message": DEFAULT_GREETING_TEMPLATE,
        "tts_voice_name": AI_FEMALE_VOICE,
        "tts_rate": 1.0,
    }
    row = db.fetch_one("SELECT value FROM app_settings WHERE key = :k", {"k": "greeting_config"})
    if row and row.get("value"):
        try:
            saved = json.loads(row["value"])
            if isinstance(saved, dict):
                cfg.update(saved)
        except Exception:
            pass

    display_name = (user.get("username") if user else "") or "bạn"
    raw_msg = str(cfg.get("message") or DEFAULT_GREETING_TEMPLATE).strip() or DEFAULT_GREETING_TEMPLATE
    rendered_text = raw_msg.replace("{name}", display_name).replace("{username}", display_name)

    raw_voice = str(cfg.get("tts_voice_name") or "").strip()
    ai_voice = raw_voice if raw_voice in SUPPORTED_AI_VOICES else AI_FEMALE_VOICE
    ai_rate = format_edge_tts_rate(cfg.get("tts_rate", 1.0))

    mp3_path = ensure_greeting_audio(text=rendered_text, voice=ai_voice, rate=ai_rate)
    if mp3_path is None or not mp3_path.exists():
        raise HTTPException(status_code=503, detail="Không thể tạo giọng nói AI lúc này")

    return Response(
        content=mp3_path.read_bytes(),
        media_type="audio/mpeg",
        headers={"Cache-Control": "no-store"},
    )
