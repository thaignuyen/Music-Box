"""
Router quan ly Bai Hat (Songs) & Upload Nhac:
- Public / User: xem va tim kiem bai hat public.
- Admin: upload file nhac (MP3, WAV, FLAC, M4A) truc tiep len Cloudflare R2/Storage,
  cap nhat metadata, doi album, an/hien bai hat va xoa bai hat.
"""

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status

from backend.config import settings
from backend.database import db
from backend.schemas import SongUpdate, SongUrlImportRequest
from backend.security import (
    extract_audio_duration,
    generate_storage_key,
    get_optional_user,
    require_admin,
    require_approved_user,
    utc_now_iso,
    validate_audio_upload,
    validate_png_upload,
)
from backend.storage import storage
from backend.url_importer import get_job_status, start_url_import_job

router = APIRouter(prefix="/api/songs", tags=["Songs"])


def serialize_song(row: dict) -> dict:
    """
    Chuan hoa du lieu bai hat tra ve cho client.
    Tuyet doi KHONG lo 'file_path' va 'cover_path' noi bo; chi cung cap API stream & media.
    """
    album_id = row.get("album_id")
    album_cover = row.get("album_cover_path")
    album_updated = row.get("album_updated_at") or ""
    album_cover_url = f"/api/media/covers/{album_id}?v={album_updated}" if (album_id and album_cover) else None

    song_cover = row.get("cover_path")
    song_cover_ver = row.get("cover_updated_at") or row.get("created_at") or ""
    song_cover_url = f"/api/media/song-covers/{row['id']}?v={song_cover_ver}" if song_cover else None

    cover_url = song_cover_url or album_cover_url

    return {
        "id": row["id"],
        "album_id": album_id,
        "album_title": row.get("album_title") or "Single",
        "title": row["title"],
        "artist": row["artist"],
        "duration": int(row["duration"]),
        "file_format": row["file_format"],
        "file_size": int(row["file_size"]),
        "is_public": bool(row["is_public"]),
        "approval_status": row.get("approval_status") or "approved",
        "uploaded_by": row.get("uploaded_by"),
        "uploader_username": row.get("uploader_username"),
        "uploader_email": row.get("uploader_email"),
        "stream_url": f"/api/stream/{row['id']}",
        "cover_url": cover_url,
        "song_cover_url": song_cover_url,
        "has_custom_cover": bool(song_cover),
        "created_at": row["created_at"],
    }


def _fetch_song_with_joins(song_id: int) -> dict | None:
    """Doc day du thong tin 1 bai hat kem ten/anh bia album va thong tin nguoi upload."""
    return db.fetch_one(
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


def _current_storage_used() -> int:
    """Tinh tong dung luong (byte) cac bai hat hien co trong he thong."""
    row = db.fetch_one("SELECT COALESCE(SUM(file_size), 0) AS total FROM songs")
    return int(row["total"]) if row else 0


@router.get("")
def list_songs(
    q: str = Query(default="", max_length=100),
    album_id: int | None = Query(default=None),
    include_private: bool = Query(default=False),
    user: dict | None = Depends(get_optional_user),
) -> dict:
    """
    Lay danh sach bai hat co ho tro tim kiem theo ten/nghe si/album va loc theo album.
    Nguoi dung thuong chi thay bai hat public thuoc album public (hoac chua gan album).
    """
    is_admin = bool(user and user.get("role") == "admin")
    show_all = is_admin and include_private

    clauses: list[str] = []
    params: dict = {}

    if not show_all:
        clauses.append("s.is_public = 1 AND s.approval_status = 'approved' AND (s.album_id IS NULL OR a.is_public = 1)")
    else:
        clauses.append("s.approval_status = 'approved'")

    if album_id is not None:
        clauses.append("s.album_id = :album_id")
        params["album_id"] = album_id

    if q.strip():
        clauses.append(
            "(LOWER(s.title) LIKE :kw OR LOWER(s.artist) LIKE :kw OR LOWER(COALESCE(a.title, '')) LIKE :kw)"
        )
        params["kw"] = f"%{q.strip().lower()}%"

    where_sql = " AND ".join(clauses) if clauses else "1 = 1"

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
        ORDER BY s.created_at DESC
        """,
        params,
    )
    return {"songs": [serialize_song(r) for r in rows]}


@router.get("/my-uploads")
def list_my_uploads(
    current_user: dict = Depends(require_approved_user),
) -> dict:
    """Lay danh sach cac bai hat do chinh thanh vien dang dang nhap tai len (kem trang thai duyet)."""
    rows = db.fetch_all(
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
        WHERE s.uploaded_by = :uid
        ORDER BY s.created_at DESC
        """,
        {"uid": current_user["id"]},
    )
    return {"songs": [serialize_song(r) for r in rows]}


@router.delete("/my-uploads/{song_id}")
def delete_my_upload(
    song_id: int,
    current_user: dict = Depends(require_approved_user),
) -> dict:
    """Cho phep thanh vien tu go bai hat dang cho duyet hoac bi tu choi cua chinh minh."""
    song = db.fetch_one(
        "SELECT id, file_path, cover_path, uploaded_by, approval_status FROM songs WHERE id = :id",
        {"id": song_id},
    )
    if not song:
        raise HTTPException(status_code=404, detail="Khong tim thay bai hat")

    is_admin = current_user.get("role") == "admin"
    is_owner = song.get("uploaded_by") is not None and int(song["uploaded_by"]) == int(current_user["id"])
    if not is_admin and not is_owner:
        raise HTTPException(status_code=403, detail="Ban khong co quyen xoa bai hat nay")
    if not is_admin and song.get("approval_status") == "approved":
        raise HTTPException(status_code=403, detail="Bai hat da duoc duyet cong khai, khong the tu xoa")

    db.execute("DELETE FROM songs WHERE id = :id", {"id": song_id})
    storage.delete_object(song["file_path"])
    if song.get("cover_path"):
        storage.delete_object(song["cover_path"])
    return {"message": "Da go bai hat thanh cong", "deleted_id": song_id}


@router.post("/import-url", status_code=status.HTTP_202_ACCEPTED)
def import_song_from_url(
    payload: SongUrlImportRequest,
    admin: dict = Depends(require_admin),
) -> dict:
    """
    Tiep nhan duong link nhac tu Admin:
    1. Tai file nhac tam ve local
    2. Tu dong upload len kho luu tru (R2 / Storage)
    3. Tu dong xoa vinh vien file tam khoi local
    """
    # Kiem tra album ton tai neu Admin co chon album
    if payload.album_id is not None:
        album_exists = db.fetch_one("SELECT id FROM albums WHERE id = :id", {"id": payload.album_id})
        if not album_exists:
            raise HTTPException(status_code=404, detail="Album được chọn không tồn tại")

    try:
        job = start_url_import_job(
            url=payload.url,
            title=payload.title,
            artist=payload.artist,
            album_id=payload.album_id,
            is_public=payload.is_public,
            serialize_song_fn=serialize_song,
            uploaded_by=admin["id"],
            approval_status="approved",
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    return job


@router.get("/import-status/{job_id}")
def get_url_import_status(
    job_id: str,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Theo doi tien trinh (%) qua trinh tai link -> upload -> xoa file tam local."""
    job = get_job_status(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Không tìm thấy tiến trình tải nhạc này")
    return job


@router.get("/{song_id}")
def get_song(
    song_id: int,
    user: dict | None = Depends(get_optional_user),
) -> dict:
    """Lay chi tiet 1 bai hat (kiem tra quyen truy cap neu bai hat/album dang private hoac cho duyet)."""
    is_admin = bool(user and user.get("role") == "admin")
    row = db.fetch_one(
        """
        SELECT s.*,
               a.title AS album_title,
               a.cover_path AS album_cover_path,
               a.updated_at AS album_updated_at,
               a.is_public AS album_is_public,
               u.username AS uploader_username,
               u.email AS uploader_email
        FROM songs s
        LEFT JOIN albums a ON s.album_id = a.id
        LEFT JOIN users u ON s.uploaded_by = u.id
        WHERE s.id = :id
        """,
        {"id": song_id},
    )
    if not row:
        raise HTTPException(status_code=404, detail="Khong tim thay bai hat")

    is_owner = bool(user and row.get("uploaded_by") is not None and int(row["uploaded_by"]) == int(user["id"]))
    album_private = row["album_id"] is not None and not bool(row["album_is_public"])
    not_approved = row.get("approval_status", "approved") != "approved"

    if not_approved and not (is_admin or is_owner):
        raise HTTPException(status_code=403, detail="Bai hat dang cho Admin phe duyet")
    if (not bool(row["is_public"]) or album_private) and not (is_admin or (is_owner and not_approved)):
        raise HTTPException(status_code=403, detail="Ban khong co quyen truy cap bai hat nay")

    return {"song": serialize_song(row)}


@router.post("/upload", status_code=status.HTTP_201_CREATED)
async def upload_song(
    file: UploadFile = File(...),
    title: str = Form(..., min_length=1, max_length=200),
    artist: str = Form(..., min_length=1, max_length=200),
    album_id: str | None = Form(default=None),
    duration: int = Form(default=0, ge=0),
    is_public: bool = Form(default=True),
    current_user: dict = Depends(require_approved_user),
) -> dict:
    """
    Upload truc tiep file nhac len Cloudflare R2 / Storage va luu metadata vao Database.
    - Admin upload -> duyet ngay lap tuc (approval_status='approved').
    - Thanh vien da duyet upload -> vao hang cho duyet (approval_status='pending', is_public=0).
    """
    is_admin = current_user.get("role") == "admin"

    # Chuyen doi album_id (form gui chuoi rong "" neu khong chon album)
    parsed_album_id: int | None = None
    if album_id is not None and str(album_id).strip() != "":
        try:
            parsed_album_id = int(str(album_id).strip())
        except ValueError:
            raise HTTPException(status_code=400, detail="album_id khong hop le")

        album_exists = db.fetch_one("SELECT id, is_public FROM albums WHERE id = :id", {"id": parsed_album_id})
        if not album_exists:
            raise HTTPException(status_code=404, detail="Album duoc chon khong ton tai")
        if not is_admin and not bool(album_exists["is_public"]):
            raise HTTPException(status_code=403, detail="Khong the tai nhac vao album rieng tu")

    # Doc noi dung file va kiem tra dinh dang (extension + MIME + magic bytes + size)
    data = await file.read()
    ext, mime = validate_audio_upload(file.filename or "", file.content_type, data)

    # Kiem tra han muc tong dung luong luu tru 5GB
    if _current_storage_used() + len(data) > settings.max_storage_bytes:
        raise HTTPException(
            status_code=507,
            detail="Kho luu tru da vuot gioi han 5GB. Vui long xoa bot file cu.",
        )

    # Tu dong doc thoi luong bai hat tu metadata neu khong nhap tay
    final_duration = duration if duration > 0 else extract_audio_duration(data, ext)

    # Admin duoc phat hanh ngay; thanh vien phai cho Admin duyet
    approval_status = "approved" if is_admin else "pending"
    final_is_public = (1 if is_public else 0) if is_admin else 0

    # Sinh storage key an toan va tai file len R2 / Local storage
    storage_key = generate_storage_key("songs", ext)
    storage.put_object(storage_key, data, mime)

    # Luu metadata vao DB; neu ghi DB that bai thi xoa ngay file vua tai
    try:
        inserted = db.fetch_one(
            """
            INSERT INTO songs (
                album_id, uploaded_by, title, artist, file_path, duration,
                file_format, file_size, is_public, approval_status, created_at
            )
            VALUES (
                :album_id, :uploaded_by, :title, :artist, :file_path, :duration,
                :file_format, :file_size, :is_public, :approval_status, :created_at
            )
            RETURNING id
            """,
            {
                "album_id": parsed_album_id,
                "uploaded_by": current_user["id"],
                "title": title.strip(),
                "artist": artist.strip(),
                "file_path": storage_key,
                "duration": final_duration,
                "file_format": ext.lstrip(".").upper(),
                "file_size": len(data),
                "is_public": final_is_public,
                "approval_status": approval_status,
                "created_at": utc_now_iso(),
            },
        )
    except Exception:
        storage.delete_object(storage_key)
        raise

    assert inserted is not None
    full_row = db.fetch_one(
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
        {"id": inserted["id"]},
    )
    assert full_row is not None
    return {
        "song": serialize_song(full_row),
        "pending_approval": approval_status == "pending",
    }


@router.put("/{song_id}")
def update_song(
    song_id: int,
    payload: SongUpdate,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Cap nhat metadata bai hat: ten, nghe si, doi album, thoi luong, an/hien (chi Admin)."""
    song = db.fetch_one("SELECT * FROM songs WHERE id = :id", {"id": song_id})
    if not song:
        raise HTTPException(status_code=404, detail="Khong tim thay bai hat")

    # Xu ly thay doi album (hoac go khoi album neu clear_album=True)
    new_album_id = song["album_id"]
    if payload.clear_album:
        new_album_id = None
    elif payload.album_id is not None:
        album = db.fetch_one("SELECT id FROM albums WHERE id = :id", {"id": payload.album_id})
        if not album:
            raise HTTPException(status_code=404, detail="Album dich khong ton tai")
        new_album_id = payload.album_id

    db.execute(
        """
        UPDATE songs
        SET title = :title,
            artist = :artist,
            album_id = :album_id,
            duration = :duration,
            is_public = :is_public
        WHERE id = :id
        """,
        {
            "id": song_id,
            "title": payload.title.strip() if payload.title is not None else song["title"],
            "artist": payload.artist.strip() if payload.artist is not None else song["artist"],
            "album_id": new_album_id,
            "duration": payload.duration if payload.duration is not None else song["duration"],
            "is_public": (1 if payload.is_public else 0) if payload.is_public is not None else song["is_public"],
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


@router.post("/{song_id}/cover")
async def upload_song_cover(
    song_id: int,
    file: UploadFile = File(...),
    _admin: dict = Depends(require_admin),
) -> dict:
    """Upload hoac thay the anh PNG rieng cho mot bai hat (chi Admin, bat buoc dinh dang PNG)."""
    song = db.fetch_one("SELECT id, cover_path FROM songs WHERE id = :id", {"id": song_id})
    if not song:
        raise HTTPException(status_code=404, detail="Khong tim thay bai hat")

    data = await file.read()
    ext, mime = validate_png_upload(file.filename or "", file.content_type, data)

    if _current_storage_used() + len(data) > settings.max_storage_bytes:
        raise HTTPException(status_code=507, detail="Kho luu tru da dat gioi han dung luong 5GB")

    new_key = generate_storage_key("covers", ext)
    storage.put_object(new_key, data, mime)

    try:
        db.execute(
            "UPDATE songs SET cover_path = :cp, cover_updated_at = :u WHERE id = :id",
            {"cp": new_key, "u": utc_now_iso(), "id": song_id},
        )
    except Exception:
        storage.delete_object(new_key)
        raise

    old_key = song.get("cover_path")
    if old_key and old_key != new_key:
        storage.delete_object(old_key)

    updated = _fetch_song_with_joins(song_id)
    assert updated is not None
    return {"song": serialize_song(updated)}


@router.delete("/{song_id}/cover")
def delete_song_cover(
    song_id: int,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Xoa anh PNG rieng cua bai hat (quay ve dung anh bia album neu co) - chi Admin."""
    song = db.fetch_one("SELECT id, cover_path FROM songs WHERE id = :id", {"id": song_id})
    if not song:
        raise HTTPException(status_code=404, detail="Khong tim thay bai hat")

    db.execute(
        "UPDATE songs SET cover_path = NULL, cover_updated_at = NULL WHERE id = :id",
        {"id": song_id},
    )
    if song.get("cover_path"):
        storage.delete_object(song["cover_path"])

    updated = _fetch_song_with_joins(song_id)
    assert updated is not None
    return {"song": serialize_song(updated)}


@router.delete("/{song_id}")
def delete_song(
    song_id: int,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Xoa bai hat khoi Database va xoa file nhac + anh PNG rieng tren Cloudflare R2 / Storage (chi Admin)."""
    song = db.fetch_one("SELECT id, file_path, cover_path FROM songs WHERE id = :id", {"id": song_id})
    if not song:
        raise HTTPException(status_code=404, detail="Khong tim thay bai hat")

    db.execute("DELETE FROM songs WHERE id = :id", {"id": song_id})
    storage.delete_object(song["file_path"])
    if song.get("cover_path"):
        storage.delete_object(song["cover_path"])
    return {"message": "Da xoa bai hat thanh cong", "deleted_id": song_id}
