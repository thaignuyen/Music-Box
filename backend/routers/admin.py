"""
Router quan tri Admin Dashboard (chi Admin):
- Thong ke & cai dat he thong (/api/admin/stats)
- Duyet thanh vien dang ky (/api/admin/members, /api/admin/members/{id}/approval, DELETE /api/admin/members/{id})
- Duyet nhac upload boi thanh vien (/api/admin/song-submissions, /api/admin/song-submissions/{id}/approval)
"""

import json
from pathlib import Path
from fastapi import APIRouter, Depends, File, HTTPException, Query, Response, UploadFile

from backend.config import settings
from backend.database import db
from backend.routers.songs import serialize_song
from backend.schemas import GreetingSettingsUpdate, MemberApprovalUpdate, SongApprovalUpdate
from backend.security import (
    generate_storage_key,
    require_admin,
    utc_now_iso,
    validate_voice_upload,
)
from backend.storage import storage

router = APIRouter(prefix="/api/admin", tags=["Admin"])

GREETING_SETTING_KEY = "greeting_config"
DEFAULT_GREETING_CONFIG: dict = {
    "enabled": True,
    "message": "Chào {name}, quay lại musicbox",
    "voice_mode": "tts",
    "tts_voice_name": "vi-VN-HoaiMyNeural",
    "tts_rate": 1.0,
    "tts_pitch": 1.0,
    "voice_file_path": None,
    "voice_file_name": "",
    "voice_file_format": "",
    "voice_file_size": 0,
    "updated_at": "",
}


def load_greeting_config() -> dict:
    """Doc cau hinh loi chao tu bang app_settings (co fallback mac dinh an toan)."""
    cfg = dict(DEFAULT_GREETING_CONFIG)
    row = db.fetch_one("SELECT value, updated_at FROM app_settings WHERE key = :k", {"k": GREETING_SETTING_KEY})
    if row and row.get("value"):
        try:
            saved = json.loads(row["value"])
            if isinstance(saved, dict):
                cfg.update(saved)
        except Exception:
            pass
        if row.get("updated_at"):
            cfg["updated_at"] = row["updated_at"]
    return cfg


def save_greeting_config(cfg: dict) -> dict:
    """Luu cau hinh loi chao vao bang app_settings (tuong thich SQLite, PostgreSQL va D1)."""
    now = utc_now_iso()
    cfg["updated_at"] = now
    payload_json = json.dumps(cfg, ensure_ascii=False)
    db.execute(
        """
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (:k, :v, :u)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        """,
        {"k": GREETING_SETTING_KEY, "v": payload_json, "u": now},
    )
    return cfg


def serialize_greeting_config(cfg: dict) -> dict:
    """Chuan hoa du lieu loi chao tra ve cho client (khong lo voice_file_path noi bo)."""
    has_voice = bool(cfg.get("voice_file_path"))
    version = cfg.get("updated_at") or "1"
    voice_url = f"/api/media/greeting-voice?v={version}" if has_voice else None
    mode = cfg.get("voice_mode", "tts")
    if mode == "audio" and not has_voice:
        mode = "tts"

    return {
        "enabled": bool(cfg.get("enabled", True)),
        "message": str(cfg.get("message") or ""),
        "voice_mode": mode,
        "tts_voice_name": str(cfg.get("tts_voice_name") or ""),
        "tts_rate": float(cfg.get("tts_rate") or 1.0),
        "tts_pitch": float(cfg.get("tts_pitch") or 1.0),
        "has_voice_file": has_voice,
        "voice_file_name": str(cfg.get("voice_file_name") or ""),
        "voice_file_format": str(cfg.get("voice_file_format") or ""),
        "voice_file_size": int(cfg.get("voice_file_size") or 0),
        "voice_url": voice_url,
        "updated_at": str(cfg.get("updated_at") or ""),
    }


def _serialize_member(row: dict) -> dict:
    """Chuan hoa du lieu thanh vien tra ve cho Admin Panel (tuyet doi khong lo password_hash)."""
    return {
        "id": row["id"],
        "username": row["username"],
        "email": row["email"],
        "role": row["role"],
        "approval_status": row.get("approval_status") or "approved",
        "upload_count": int(row.get("upload_count") or 0),
        "created_at": row["created_at"],
    }


@router.get("/stats")
def get_admin_stats(_admin: dict = Depends(require_admin)) -> dict:
    """
    Tra ve thong so tong quan cho tab Thong ke & Cai dat trong Admin Panel.
    Khong de lo key bi mat, bucket name hay duong dan o dia noi bo.
    """
    albums_stat = db.fetch_one(
        """
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN is_public = 1 THEN 1 ELSE 0 END) AS public_count
        FROM albums
        """
    ) or {"total": 0, "public_count": 0}

    songs_stat = db.fetch_one(
        """
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN is_public = 1 AND approval_status = 'approved' THEN 1 ELSE 0 END) AS public_count,
               SUM(CASE WHEN approval_status = 'approved' THEN 1 ELSE 0 END) AS approved_count,
               SUM(CASE WHEN approval_status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
               SUM(CASE WHEN approval_status = 'rejected' THEN 1 ELSE 0 END) AS rejected_count,
               COALESCE(SUM(file_size), 0) AS total_bytes
        FROM songs
        """
    ) or {
        "total": 0,
        "public_count": 0,
        "approved_count": 0,
        "pending_count": 0,
        "rejected_count": 0,
        "total_bytes": 0,
    }

    users_stat = db.fetch_one(
        """
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN role = 'user' AND approval_status = 'pending' THEN 1 ELSE 0 END) AS pending_members,
               SUM(CASE WHEN role = 'user' AND approval_status = 'approved' THEN 1 ELSE 0 END) AS approved_members,
               SUM(CASE WHEN role = 'user' AND approval_status = 'rejected' THEN 1 ELSE 0 END) AS rejected_members
        FROM users
        """
    ) or {"total": 0, "pending_members": 0, "approved_members": 0, "rejected_members": 0}

    used_bytes = int(songs_stat.get("total_bytes") or 0)
    limit_bytes = settings.max_storage_bytes
    used_percent = round((used_bytes / limit_bytes) * 100, 2) if limit_bytes > 0 else 0.0

    now_utc = utc_now_iso()
    month_key = now_utc[:7]
    free_tier_bytes = 10 * 1024 * 1024 * 1024
    used_pct_free = round((used_bytes / free_tier_bytes) * 100, 2)
    storage_peak_pct = max(used_percent, used_pct_free)

    # Dat lenh canh bao bat buoc trong ca thang neu cham >= 90% dieu kien tinh tien
    if storage_peak_pct >= 90.0:
        used_gb = round(used_bytes / (1024 * 1024 * 1024), 2)
        cap_gb = round(limit_bytes / (1024 * 1024 * 1024), 1)
        alert_msg = (
            f"CẢNH BÁO THÁNG {month_key}: Dung lượng R2 Object Storage đã chạm {storage_peak_pct}% "
            f"({used_gb} GB / trần {cap_gb} GB — Free Tier 10 GB). Vui lòng dọn bớt file để tránh phát sinh phí!"
        )
        db.execute(
            """
            INSERT INTO monthly_quota_alerts (
                month_key, metric_key, threshold_percent, peak_percent,
                peak_value, limit_value, message, triggered_at, updated_at
            ) VALUES (:m, 'r2_storage', 90, :pct, :val, :lim, :msg, :now, :now)
            ON CONFLICT(month_key, metric_key) DO UPDATE SET
                peak_percent = MAX(monthly_quota_alerts.peak_percent, excluded.peak_percent),
                peak_value = MAX(monthly_quota_alerts.peak_value, excluded.peak_value),
                limit_value = excluded.limit_value,
                message = CASE
                    WHEN excluded.peak_percent >= monthly_quota_alerts.peak_percent THEN excluded.message
                    ELSE monthly_quota_alerts.message
                END,
                updated_at = excluded.updated_at
            """,
            {
                "m": month_key,
                "pct": storage_peak_pct,
                "val": used_bytes,
                "lim": limit_bytes,
                "msg": alert_msg,
                "now": now_utc,
            },
        )

    monthly_alerts = db.fetch_all(
        """
        SELECT month_key, metric_key, threshold_percent, peak_percent,
               peak_value, limit_value, message, triggered_at, updated_at
        FROM monthly_quota_alerts
        WHERE month_key = :m
        ORDER BY triggered_at ASC
        """,
        {"m": month_key},
    )
    monthly_alert_active = len(monthly_alerts) > 0
    guard_status = (
        "blocked"
        if used_bytes >= limit_bytes
        else ("warning" if monthly_alert_active else "safe")
    )

    return {
        "albums": {
            "total": int(albums_stat.get("total") or 0),
            "public": int(albums_stat.get("public_count") or 0),
        },
        "songs": {
            "total": int(songs_stat.get("total") or 0),
            "approved": int(songs_stat.get("approved_count") or 0),
            "public": int(songs_stat.get("public_count") or 0),
            "pending": int(songs_stat.get("pending_count") or 0),
            "rejected": int(songs_stat.get("rejected_count") or 0),
        },
        "users": {
            "total": int(users_stat.get("total") or 0),
            "pending": int(users_stat.get("pending_members") or 0),
            "approved": int(users_stat.get("approved_members") or 0),
            "rejected": int(users_stat.get("rejected_members") or 0),
        },
        "storage": {
            "backend": settings.storage_backend,
            "db_backend": settings.db_backend,
            "used_bytes": used_bytes,
            "limit_bytes": limit_bytes,
            "used_percent": used_percent,
            "max_audio_mb": settings.max_audio_size_bytes // (1024 * 1024),
            "max_image_mb": settings.max_image_size_bytes // (1024 * 1024),
        },
        "cloudflare_usage": {
            "month": month_key,
            "day": now_utc[:10],
            "zero_cost_guard_enabled": True,
            "warning_threshold_percent": 90,
            "monthly_alert_active": monthly_alert_active,
            "monthly_alerts": monthly_alerts,
            "guard_status": guard_status,
            "blocked_reasons": ["Dung lượng lưu trữ chạm trần cấu hình"] if used_bytes >= limit_bytes else [],
            "r2_storage": {
                "used_bytes": used_bytes,
                "hard_cap_bytes": limit_bytes,
                "min_allowed_bytes": 8 * 1024 * 1024 * 1024,
                "free_tier_bytes": free_tier_bytes,
                "used_percent_of_cap": used_percent,
                "used_percent_of_free_tier": used_pct_free,
            },
            "r2_class_a_month": {
                "used": 0,
                "hard_cap": 900_000,
                "free_tier": 1_000_000,
                "used_percent_of_cap": 0.0,
                "used_percent_of_free_tier": 0.0,
            },
            "r2_class_b_month": {
                "used": 0,
                "hard_cap": 9_000_000,
                "free_tier": 10_000_000,
                "used_percent_of_cap": 0.0,
                "used_percent_of_free_tier": 0.0,
            },
            "r2_egress_month_bytes": 0,
            "worker_requests_month": 0,
            "worker_requests_today": {
                "used": 0,
                "hard_cap": 95_000,
                "free_tier": 100_000,
                "used_percent_of_cap": 0.0,
                "used_percent_of_free_tier": 0.0,
            },
        },
    }


# ==========================================================
# 1. DUYET THANH VIEN (MEMBER APPROVAL)
# ==========================================================

@router.get("/members")
def list_members(
    status: str = Query(default="all", pattern="^(all|pending|approved|rejected)$"),
    _admin: dict = Depends(require_admin),
) -> dict:
    """Lay danh sach thanh vien (role = 'user') kem bo dem theo trang thai duyet."""
    where_clause = "u.role = 'user'"
    params: dict = {}
    if status != "all":
        where_clause += " AND u.approval_status = :status"
        params["status"] = status

    rows = db.fetch_all(
        f"""
        SELECT u.id, u.username, u.email, u.role, u.approval_status, u.created_at,
               (SELECT COUNT(*) FROM songs s WHERE s.uploaded_by = u.id) AS upload_count
        FROM users u
        WHERE {where_clause}
        ORDER BY
            CASE u.approval_status
                WHEN 'pending' THEN 0
                WHEN 'approved' THEN 1
                ELSE 2
            END,
            u.created_at DESC
        """,
        params,
    )

    counts_row = db.fetch_one(
        """
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN approval_status = 'pending' THEN 1 ELSE 0 END) AS pending,
               SUM(CASE WHEN approval_status = 'approved' THEN 1 ELSE 0 END) AS approved,
               SUM(CASE WHEN approval_status = 'rejected' THEN 1 ELSE 0 END) AS rejected
        FROM users
        WHERE role = 'user'
        """
    ) or {"total": 0, "pending": 0, "approved": 0, "rejected": 0}

    return {
        "members": [_serialize_member(r) for r in rows],
        "counts": {
            "total": int(counts_row.get("total") or 0),
            "pending": int(counts_row.get("pending") or 0),
            "approved": int(counts_row.get("approved") or 0),
            "rejected": int(counts_row.get("rejected") or 0),
        },
    }


@router.put("/members/{user_id}/approval")
def update_member_approval(
    user_id: int,
    payload: MemberApprovalUpdate,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Phe duyet, tu choi hoac dua ve cho duyet mot tai khoan thanh vien."""
    member = db.fetch_one(
        "SELECT id, username, email, role, approval_status, created_at FROM users WHERE id = :id",
        {"id": user_id},
    )
    if not member:
        raise HTTPException(status_code=404, detail="Khong tim thay thanh vien")
    if member["role"] == "admin":
        raise HTTPException(status_code=400, detail="Khong the thay doi trang thai duyet cua tai khoan Admin")

    db.execute(
        "UPDATE users SET approval_status = :st WHERE id = :id",
        {"st": payload.status, "id": user_id},
    )

    # Neu tu choi hoac huy duyet -> thu hoi toan bo refresh token dang hoat dong cua thanh vien
    if payload.status != "approved":
        db.execute("UPDATE refresh_tokens SET revoked = 1 WHERE user_id = :id", {"id": user_id})

    updated = db.fetch_one(
        """
        SELECT u.id, u.username, u.email, u.role, u.approval_status, u.created_at,
               (SELECT COUNT(*) FROM songs s WHERE s.uploaded_by = u.id) AS upload_count
        FROM users u
        WHERE u.id = :id
        """,
        {"id": user_id},
    )
    assert updated is not None
    return {"member": _serialize_member(updated)}


@router.delete("/members/{user_id}")
def delete_member(
    user_id: int,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Xoa tai khoan thanh vien (khong cho phep xoa Admin)."""
    member = db.fetch_one("SELECT id, role FROM users WHERE id = :id", {"id": user_id})
    if not member:
        raise HTTPException(status_code=404, detail="Khong tim thay thanh vien")
    if member["role"] == "admin":
        raise HTTPException(status_code=400, detail="Khong the xoa tai khoan Admin")

    db.execute("UPDATE songs SET uploaded_by = NULL WHERE uploaded_by = :id", {"id": user_id})
    db.execute("DELETE FROM refresh_tokens WHERE user_id = :id", {"id": user_id})
    db.execute("DELETE FROM users WHERE id = :id", {"id": user_id})
    return {"message": "Da xoa thanh vien thanh cong", "deleted_id": user_id}


# ==========================================================
# 2. DUYET NHAC UPLOAD BOI THANH VIEN (SONG SUBMISSIONS)
# ==========================================================

@router.get("/song-submissions")
def list_song_submissions(
    status: str = Query(default="pending", pattern="^(all|pending|approved|rejected)$"),
    _admin: dict = Depends(require_admin),
) -> dict:
    """Lay danh sach bai hat do thanh vien upload (hoac chua duoc duyet) de Admin kiem duyet."""
    base_scope = "(u.role = 'user' OR s.approval_status != 'approved')"
    clauses = [base_scope]
    params: dict = {}

    if status != "all":
        clauses.append("s.approval_status = :status")
        params["status"] = status

    where_sql = " AND ".join(clauses)
    rows = db.fetch_all(
        f"""
        SELECT s.*,
               a.title AS album_title,
               a.cover_path AS album_cover_path,
               a.updated_at AS album_updated_at,
               u.username AS uploader_username,
               u.email AS uploader_email
        FROM songs s
        LEFT JOIN albums a ON s.album_id = a.id
        LEFT JOIN users u ON s.uploaded_by = u.id
        WHERE {where_sql}
        ORDER BY
            CASE s.approval_status
                WHEN 'pending' THEN 0
                WHEN 'rejected' THEN 1
                ELSE 2
            END,
            s.created_at DESC
        """,
        params,
    )

    counts_row = db.fetch_one(
        f"""
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN s.approval_status = 'pending' THEN 1 ELSE 0 END) AS pending,
               SUM(CASE WHEN s.approval_status = 'approved' THEN 1 ELSE 0 END) AS approved,
               SUM(CASE WHEN s.approval_status = 'rejected' THEN 1 ELSE 0 END) AS rejected
        FROM songs s
        LEFT JOIN users u ON s.uploaded_by = u.id
        WHERE {base_scope}
        """
    ) or {"total": 0, "pending": 0, "approved": 0, "rejected": 0}

    return {
        "songs": [serialize_song(r) for r in rows],
        "counts": {
            "total": int(counts_row.get("total") or 0),
            "pending": int(counts_row.get("pending") or 0),
            "approved": int(counts_row.get("approved") or 0),
            "rejected": int(counts_row.get("rejected") or 0),
        },
    }


@router.put("/song-submissions/{song_id}/approval")
def update_song_submission_approval(
    song_id: int,
    payload: SongApprovalUpdate,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Admin duyet (cong khai) hoac tu choi bai hat do thanh vien upload."""
    song = db.fetch_one("SELECT * FROM songs WHERE id = :id", {"id": song_id})
    if not song:
        raise HTTPException(status_code=404, detail="Khong tim thay bai hat")

    new_album_id = song["album_id"]
    if payload.clear_album:
        new_album_id = None
    elif payload.album_id is not None:
        album = db.fetch_one("SELECT id FROM albums WHERE id = :id", {"id": payload.album_id})
        if not album:
            raise HTTPException(status_code=404, detail="Album dich khong ton tai")
        new_album_id = payload.album_id

    new_is_public = 1 if payload.status == "approved" else 0

    db.execute(
        """
        UPDATE songs
        SET approval_status = :approval_status,
            is_public = :is_public,
            title = :title,
            artist = :artist,
            album_id = :album_id
        WHERE id = :id
        """,
        {
            "id": song_id,
            "approval_status": payload.status,
            "is_public": new_is_public,
            "title": payload.title.strip() if payload.title is not None else song["title"],
            "artist": payload.artist.strip() if payload.artist is not None else song["artist"],
            "album_id": new_album_id,
        },
    )

    updated = db.fetch_one(
        """
        SELECT s.*,
               a.title AS album_title,
               a.cover_path AS album_cover_path,
               a.updated_at AS album_updated_at,
               u.username AS uploader_username,
               u.email AS uploader_email
        FROM songs s
        LEFT JOIN albums a ON s.album_id = a.id
        LEFT JOIN users u ON s.uploaded_by = u.id
        WHERE s.id = :id
        """,
        {"id": song_id},
    )
    assert updated is not None
    return {"song": serialize_song(updated)}


# ==========================================================
# 3. CAU THOAI CHAO KHI MO MUSIC & IMPORT GIONG NOI
# ==========================================================

@router.put("/greeting")
def update_greeting_settings(
    payload: GreetingSettingsUpdate,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Admin chinh sua cau thoai chao, bat/tat loi chao va chon che do giong noi (TTS / file import)."""
    cfg = load_greeting_config()

    if payload.enabled is not None:
        cfg["enabled"] = bool(payload.enabled)
    if payload.message is not None:
        cfg["message"] = payload.message.strip()
    if payload.tts_voice_name is not None:
        cfg["tts_voice_name"] = payload.tts_voice_name.strip()
    if payload.tts_rate is not None:
        cfg["tts_rate"] = round(float(payload.tts_rate), 2)
    if payload.tts_pitch is not None:
        cfg["tts_pitch"] = round(float(payload.tts_pitch), 2)
    if payload.voice_mode is not None:
        if payload.voice_mode == "audio" and not cfg.get("voice_file_path"):
            raise HTTPException(
                status_code=400,
                detail="Vui lòng import file giọng nói trước khi chọn chế độ phát giọng nói đã import",
            )
        cfg["voice_mode"] = payload.voice_mode

    saved = save_greeting_config(cfg)
    return {"greeting": serialize_greeting_config(saved)}


@router.post("/greeting/voice")
async def import_greeting_voice(
    file: UploadFile = File(...),
    _admin: dict = Depends(require_admin),
) -> dict:
    """Admin import file giong noi (MP3, WAV, FLAC, M4A, OGG, WEBM <= 20MB) lam loi chao khi mo music."""
    data = await file.read()
    raw_name = Path(file.filename or "greeting_voice").name[:160]
    ext, mime = validate_voice_upload(raw_name, file.content_type, data)

    # Kiem tra han muc tong 5GB cua kho luu tru
    used_row = db.fetch_one("SELECT COALESCE(SUM(file_size), 0) AS total FROM songs")
    used_bytes = int(used_row["total"]) if used_row else 0
    if used_bytes + len(data) > settings.max_storage_bytes:
        raise HTTPException(status_code=507, detail="Kho lưu trữ đã đạt giới hạn dung lượng 5GB")

    cfg = load_greeting_config()
    old_key = cfg.get("voice_file_path")

    new_key = generate_storage_key("voices", ext)
    storage.put_object(new_key, data, mime)

    try:
        cfg["voice_file_path"] = new_key
        cfg["voice_file_name"] = raw_name
        cfg["voice_file_format"] = ext.lstrip(".").upper()
        cfg["voice_file_size"] = len(data)
        cfg["voice_mode"] = "audio"
        saved = save_greeting_config(cfg)
    except Exception:
        storage.delete_object(new_key)
        raise

    if old_key and old_key != new_key:
        storage.delete_object(old_key)

    return {"greeting": serialize_greeting_config(saved)}


@router.delete("/greeting/voice")
def delete_greeting_voice(_admin: dict = Depends(require_admin)) -> dict:
    """Xoa file giong noi da import va chuyen ve che do doc cau thoai (TTS)."""
    cfg = load_greeting_config()
    old_key = cfg.get("voice_file_path")

    cfg["voice_file_path"] = None
    cfg["voice_file_name"] = ""
    cfg["voice_file_format"] = ""
    cfg["voice_file_size"] = 0
    cfg["voice_mode"] = "tts"
    saved = save_greeting_config(cfg)

    if old_key:
        storage.delete_object(old_key)

    return {"greeting": serialize_greeting_config(saved)}


@router.post("/greeting/preview-tts")
def preview_greeting_tts(
    payload: GreetingSettingsUpdate,
    admin: dict = Depends(require_admin),
):
    """Admin nghe thu nhanh cau thoai chao dang soan bang giong AI tieng Viet (Edge Neural TTS)."""
    from desktop_voice import (
        AI_FEMALE_VOICE,
        DEFAULT_GREETING_TEMPLATE,
        SUPPORTED_AI_VOICES,
        ensure_greeting_audio,
        format_edge_tts_rate,
    )

    display_name = admin.get("username") or "bạn"
    raw_msg = (payload.message or "").strip() or DEFAULT_GREETING_TEMPLATE
    rendered = raw_msg.replace("{name}", display_name).replace("{username}", display_name)

    raw_voice = (payload.tts_voice_name or "").strip()
    ai_voice = raw_voice if raw_voice in SUPPORTED_AI_VOICES else AI_FEMALE_VOICE
    ai_rate = format_edge_tts_rate(payload.tts_rate if payload.tts_rate is not None else 1.0)

    mp3_path = ensure_greeting_audio(text=rendered, voice=ai_voice, rate=ai_rate)
    if mp3_path is None or not mp3_path.exists():
        raise HTTPException(status_code=503, detail="Không thể tổng hợp giọng AI lúc này")

    return Response(
        content=mp3_path.read_bytes(),
        media_type="audio/mpeg",
        headers={"Cache-Control": "no-store"},
    )
