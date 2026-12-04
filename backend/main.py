"""
Diem khoi chay chinh cua Backend FastAPI (Local Playlist Music).
Ket noi cac router: auth, albums, songs, media, admin, search va phuc vu giao dien HTML/CSS/JS.
"""

from contextlib import asynccontextmanager
from pathlib import Path
from fastapi import Depends, FastAPI, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from backend.config import ROOT_DIR, settings
from backend.database import db
from backend.routers import admin, albums, auth, media, songs
from backend.routers.admin import load_greeting_config, serialize_greeting_config
from backend.routers.albums import serialize_album
from backend.routers.songs import serialize_song
from backend.security import get_optional_user, rate_limiter


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Khoi tao bang database tu dong khi server bat dau chay."""
    db.init_schema()
    yield


# Khoi tao ung dung FastAPI kem mo ta Swagger ro rang de de noi API
app = FastAPI(
    title="Local Playlist Music API",
    description="API kho phat nhac ca nhan voi Cloudflare R2/D1, JWT Auth & HTTP Range Streaming.",
    version="1.0.0",
    lifespan=lifespan,
)

# Cau hinh CORS cho phep frontend goi API an toan
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "Range"],
    expose_headers=["Content-Range", "Accept-Ranges", "Content-Length"],
)


@app.middleware("http")
async def rate_limit_middleware(request: Request, call_next):
    """Middleware ap dung gioi han tan suat request (Rate Limit) cho nhom /api/*."""
    try:
        rate_limiter.check(request)
    except Exception as exc:
        # Chuyen HTTPException 429 thanh JSONResponse ro rang
        status_code = getattr(exc, "status_code", 429)
        detail = getattr(exc, "detail", "Qua nhieu yeu cau")
        return JSONResponse(status_code=status_code, content={"detail": detail})
    return await call_next(request)


# Dang ky cac nhom router chinh
app.include_router(auth.router)
app.include_router(albums.router)
app.include_router(songs.router)
app.include_router(media.router)
app.include_router(admin.router)


@app.get("/api/health", tags=["System"])
def health_check() -> dict:
    """Endpoint kiem tra tinh trang hoat dong cua server."""
    return {"status": "ok"}


@app.get("/api/greeting", tags=["System"])
def get_public_greeting() -> dict:
    """Tra ve cau hinh cau thoai chao khi mo music (bat/tat, noi dung, che do giong noi & URL giong noi)."""
    return {"greeting": serialize_greeting_config(load_greeting_config())}


@app.get("/api/search", tags=["Search"])
def unified_search(
    q: str = Query(default="", max_length=100),
    user: dict | None = Depends(get_optional_user),
) -> dict:
    """Tim kiem nhanh dong thoi ca Album va Bai hat (tu dong loc theo quyen public/admin)."""
    is_admin = bool(user and user.get("role") == "admin")
    query_str = q.strip()
    kw = f"%{query_str.lower()}%"

    album_where = "1 = 1" if is_admin else "a.is_public = 1"
    song_cnt_filter = (
        "AND s.approval_status = 'approved'"
        if is_admin
        else "AND s.is_public = 1 AND s.approval_status = 'approved'"
    )
    album_rows = db.fetch_all(
        f"""
        SELECT a.*,
               (SELECT COUNT(*) FROM songs s WHERE s.album_id = a.id {song_cnt_filter}) AS song_count
        FROM albums a
        WHERE {album_where}
          AND (:q = '' OR LOWER(a.title) LIKE :kw OR LOWER(a.artist) LIKE :kw)
        ORDER BY a.created_at DESC
        """,
        {"q": query_str, "kw": kw},
    )

    song_where = (
        "s.approval_status = 'approved'"
        if is_admin
        else "s.is_public = 1 AND s.approval_status = 'approved' AND (s.album_id IS NULL OR a.is_public = 1)"
    )
    song_rows = db.fetch_all(
        f"""
        SELECT s.*,
               a.title AS album_title,
               a.cover_path AS album_cover_path,
               a.updated_at AS album_updated_at
        FROM songs s
        LEFT JOIN albums a ON s.album_id = a.id
        WHERE {song_where}
          AND (:q = '' OR LOWER(s.title) LIKE :kw OR LOWER(s.artist) LIKE :kw OR LOWER(COALESCE(a.title, '')) LIKE :kw)
        ORDER BY s.created_at DESC
        """,
        {"q": query_str, "kw": kw},
    )

    return {
        "albums": [serialize_album(r) for r in album_rows],
        "songs": [serialize_song(r) for r in song_rows],
    }


# Phuc vu giao dien HTML/CSS/JS tu thu muc frontend/ va icon tu assets/
FRONTEND_DIR: Path = ROOT_DIR / "frontend"
ASSETS_DIR: Path = ROOT_DIR / "assets"
if (FRONTEND_DIR / "css").exists():
    app.mount("/css", StaticFiles(directory=str(FRONTEND_DIR / "css")), name="css")
if (FRONTEND_DIR / "js").exists():
    app.mount("/js", StaticFiles(directory=str(FRONTEND_DIR / "js")), name="js")
if ASSETS_DIR.exists():
    app.mount("/assets", StaticFiles(directory=str(ASSETS_DIR)), name="assets")


@app.get("/favicon.ico", include_in_schema=False)
def serve_favicon():
    """Tra ve bieu tuong ung dung cho cua so va tab."""
    ico_file = ASSETS_DIR / "app_icon.ico"
    if ico_file.exists():
        return FileResponse(str(ico_file), media_type="image/x-icon")
    png_file = ASSETS_DIR / "app_icon.png"
    if png_file.exists():
        return FileResponse(str(png_file), media_type="image/png")
    return JSONResponse(status_code=404, content={"detail": "Favicon khong ton tai"})


@app.get("/", include_in_schema=False)
def serve_index():
    """Tra ve trang chu giao dien nghe nhac."""
    index_file = FRONTEND_DIR / "index.html"
    if not index_file.exists():
        return JSONResponse(status_code=404, content={"detail": "Frontend chua duoc khoi tao"})
    return FileResponse(str(index_file))
