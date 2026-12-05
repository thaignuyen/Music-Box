"""
Router quan ly Album:
- Public / User: xem danh sach album public, xem chi tiet album public & bai hat trong album.
- Admin: tao, sua, xoa album, upload anh bia album len R2/Storage, bat/tat Public/Private.
"""

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile, status

from backend.config import settings
from backend.database import db
from backend.schemas import AlbumCreate, AlbumUpdate
from backend.security import (
    generate_storage_key,
    get_optional_user,
    require_admin,
    utc_now_iso,
    validate_image_upload,
)
from backend.storage import storage

router = APIRouter(prefix="/api/albums", tags=["Albums"])


def serialize_album(row: dict) -> dict:
    """
    Chuan hoa du lieu Album tra ve cho client.
    Tuyet doi KHONG tra ve 'cover_path' noi bo cua R2/Storage de tranh lo thong tin ha tang.
    """
    has_cover = bool(row.get("cover_path"))
    # Them tham so phien ban (updated_at) de trinh duyet cap nhat anh bia ngay khi Admin doi anh
    cover_url = f"/api/media/covers/{row['id']}?v={row['updated_at']}" if has_cover else None
    return {
        "id": row["id"],
        "title": row["title"],
        "artist": row["artist"],
        "description": row["description"] or "",
        "cover_url": cover_url,
        "is_public": bool(row["is_public"]),
        "song_count": int(row.get("song_count", 0)),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _current_storage_used() -> int:
    """Tinh tong dung luong (byte) cac file nhac da luu de kiem soat quota 5GB."""
    row = db.fetch_one("SELECT COALESCE(SUM(file_size), 0) AS total FROM songs")
    return int(row["total"]) if row else 0


@router.get("")
def list_albums(
    q: str = Query(default="", max_length=100),
    include_private: bool = Query(default=False),
    user: dict | None = Depends(get_optional_user),
) -> dict:
    """Lay danh sach album. Chi Admin moi xem duoc album private khi bat include_private=true."""
    is_admin = bool(user and user.get("role") == "admin")
    show_all = is_admin and include_private
    keyword = f"%{q.strip().lower()}%"

    # Dem so luong bai hat da duyet hien thi duoc trong moi album
    song_filter = (
        "AND s.approval_status = 'approved'"
        if show_all
        else "AND s.is_public = 1 AND s.approval_status = 'approved'"
    )
    album_filter = "1 = 1" if show_all else "a.is_public = 1"

    rows = db.fetch_all(
        f"""
        SELECT a.*,
               (SELECT COUNT(*) FROM songs s WHERE s.album_id = a.id {song_filter}) AS song_count
        FROM albums a
        WHERE {album_filter}
          AND (:q = '' OR LOWER(a.title) LIKE :kw OR LOWER(a.artist) LIKE :kw)
        ORDER BY a.created_at DESC
        """,
        {"q": q.strip(), "kw": keyword},
    )
    return {"albums": [serialize_album(r) for r in rows]}


@router.get("/{album_id}")
def get_album_detail(
    album_id: int,
    user: dict | None = Depends(get_optional_user),
) -> dict:
    """Xem chi tiet 1 album va danh sach bai hat thuoc album do."""
    is_admin = bool(user and user.get("role") == "admin")
    album = db.fetch_one("SELECT * FROM albums WHERE id = :id", {"id": album_id})
    if not album:
        raise HTTPException(status_code=404, detail="Khong tim thay album")

    # Chan truy cap trai phep vao album private
    if not bool(album["is_public"]) and not is_admin:
        raise HTTPException(status_code=403, detail="Ban khong co quyen xem album rieng tu nay")

    song_where = (
        "album_id = :aid AND approval_status = 'approved'"
        if is_admin
        else "album_id = :aid AND is_public = 1 AND approval_status = 'approved'"
    )
    songs = db.fetch_all(
        f"SELECT * FROM songs WHERE {song_where} ORDER BY created_at DESC",
        {"aid": album_id},
    )

    album["song_count"] = len(songs)
    album_cover_url = f"/api/media/covers/{album['id']}?v={album['updated_at']}" if album.get("cover_path") else None

    serialized_songs = []
    for s in songs:
        song_cover = s.get("cover_path")
        song_cover_ver = s.get("cover_updated_at") or s.get("created_at") or ""
        song_cover_url = f"/api/media/song-covers/{s['id']}?v={song_cover_ver}" if song_cover else None
        serialized_songs.append(
            {
                "id": s["id"],
                "album_id": s["album_id"],
                "album_title": album["title"],
                "title": s["title"],
                "artist": s["artist"],
                "duration": int(s["duration"]),
                "file_format": s["file_format"],
                "file_size": int(s["file_size"]),
                "is_public": bool(s["is_public"]),
                "stream_url": f"/api/stream/{s['id']}",
                "cover_url": song_cover_url or album_cover_url,
                "song_cover_url": song_cover_url,
                "has_custom_cover": bool(song_cover),
                "created_at": s["created_at"],
            }
        )

    return {
        "album": serialize_album(album),
        "songs": serialized_songs,
    }


@router.post("", status_code=status.HTTP_201_CREATED)
def create_album(
    payload: AlbumCreate,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Tao album moi (chi Admin)."""
    now = utc_now_iso()
    row = db.fetch_one(
        """
        INSERT INTO albums (title, artist, description, cover_path, is_public, created_at, updated_at)
        VALUES (:title, :artist, :description, NULL, :is_public, :created_at, :updated_at)
        RETURNING *
        """,
        {
            "title": payload.title.strip(),
            "artist": payload.artist.strip(),
            "description": payload.description.strip(),
            "is_public": 1 if payload.is_public else 0,
            "created_at": now,
            "updated_at": now,
        },
    )
    assert row is not None
    row["song_count"] = 0
    return {"album": serialize_album(row)}


@router.put("/{album_id}")
def update_album(
    album_id: int,
    payload: AlbumUpdate,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Cap nhat thong tin album (ten, nghe si, mo ta, trang thai public/private) - chi Admin."""
    album = db.fetch_one("SELECT * FROM albums WHERE id = :id", {"id": album_id})
    if not album:
        raise HTTPException(status_code=404, detail="Khong tim thay album")

    new_title = payload.title.strip() if payload.title is not None else album["title"]
    new_artist = payload.artist.strip() if payload.artist is not None else album["artist"]
    new_desc = payload.description.strip() if payload.description is not None else album["description"]
    new_public = (1 if payload.is_public else 0) if payload.is_public is not None else album["is_public"]

    updated = db.fetch_one(
        """
        UPDATE albums
        SET title = :title, artist = :artist, description = :description,
            is_public = :is_public, updated_at = :updated_at
        WHERE id = :id
        RETURNING *
        """,
        {
            "id": album_id,
            "title": new_title,
            "artist": new_artist,
            "description": new_desc,
            "is_public": new_public,
            "updated_at": utc_now_iso(),
        },
    )
    assert updated is not None
    cnt = db.fetch_one(
        "SELECT COUNT(*) AS c FROM songs WHERE album_id = :id AND approval_status = 'approved'",
        {"id": album_id},
    )
    updated["song_count"] = int(cnt["c"]) if cnt else 0
    return {"album": serialize_album(updated)}


@router.post("/{album_id}/cover")
async def upload_album_cover(
    album_id: int,
    file: UploadFile = File(...),
    _admin: dict = Depends(require_admin),
) -> dict:
    """Upload anh bia album len Cloudflare R2 / Storage (chi Admin)."""
    album = db.fetch_one("SELECT * FROM albums WHERE id = :id", {"id": album_id})
    if not album:
        raise HTTPException(status_code=404, detail="Khong tim thay album")

    data = await file.read()
    ext, mime = validate_image_upload(file.filename or "", file.content_type, data)

    # Kiem tra quota tong 5GB truoc khi luu file
    if _current_storage_used() + len(data) > settings.max_storage_bytes:
        raise HTTPException(status_code=507, detail="Kho luu tru da dat gioi han dung luong 5GB")

    new_key = generate_storage_key("covers", ext)
    storage.put_object(new_key, data, mime)

    # Luu duong dan moi vao DB; neu loi thi xoa file vua tai de tranh rac
    try:
        updated = db.fetch_one(
            "UPDATE albums SET cover_path = :cp, updated_at = :u WHERE id = :id RETURNING *",
            {"cp": new_key, "u": utc_now_iso(), "id": album_id},
        )
    except Exception:
        storage.delete_object(new_key)
        raise

    # Xoa anh bia cu tren R2/Storage sau khi cap nhat DB thanh cong
    old_key = album.get("cover_path")
    if old_key and old_key != new_key:
        storage.delete_object(old_key)

    assert updated is not None
    cnt = db.fetch_one(
        "SELECT COUNT(*) AS c FROM songs WHERE album_id = :id AND approval_status = 'approved'",
        {"id": album_id},
    )
    updated["song_count"] = int(cnt["c"]) if cnt else 0
    return {"album": serialize_album(updated)}


@router.delete("/{album_id}")
def delete_album(
    album_id: int,
    _admin: dict = Depends(require_admin),
) -> dict:
    """Xoa album va anh bia tren R2/Storage (bai hat trong album se duoc giu lai voi album_id=NULL)."""
    album = db.fetch_one("SELECT * FROM albums WHERE id = :id", {"id": album_id})
    if not album:
        raise HTTPException(status_code=404, detail="Khong tim thay album")

    # Go lien ket bai hat truoc de tuong thich 100% voi ca D1 va SQLite/PostgreSQL
    db.execute("UPDATE songs SET album_id = NULL WHERE album_id = :id", {"id": album_id})
    db.execute("DELETE FROM albums WHERE id = :id", {"id": album_id})

    # Xoa anh bia tren R2/Storage neu co
    if album.get("cover_path"):
        storage.delete_object(album["cover_path"])

    return {"message": "Da xoa album thanh cong", "deleted_id": album_id}
