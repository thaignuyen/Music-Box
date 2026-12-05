"""
Quan ly cau hinh tap trung tu file .env.
Tuyet doi khong hardcode tai khoan Admin hay secret trong ma nguon.
"""

from dataclasses import dataclass
from pathlib import Path
import os
from dotenv import load_dotenv

# Thu muc goc cua project (c:\Work\Storage Playlist)
ROOT_DIR = Path(__file__).resolve().parent.parent

# Tai bien moi truong tu file .env (neu ton tai)
load_dotenv(ROOT_DIR / ".env")


@dataclass
class Settings:
    """Chua toan bo tham so cau hinh cua he thong."""

    # Cau hinh server & moi truong
    app_env: str
    app_host: str
    app_port: int

    # Cau hinh JWT
    jwt_secret_key: str
    jwt_access_expire_minutes: int
    jwt_refresh_expire_days: int
    cors_origins: list[str]

    # Cau hinh Database (sqlalchemy hoac d1)
    db_backend: str
    database_url: str
    cf_account_id: str
    cf_api_token: str
    cf_d1_database_id: str

    # Cau hinh Storage (r2 hoac local) & gioi han dung luong (5GB mac dinh)
    storage_backend: str
    local_storage_dir: Path
    max_storage_bytes: int
    max_audio_size_bytes: int
    max_image_size_bytes: int

    # Thong tin ket noi Cloudflare R2 (S3-compatible)
    r2_account_id: str
    r2_access_key_id: str
    r2_secret_access_key: str
    r2_bucket_name: str

    # Gioi han tan suat goi API (Rate limit)
    rate_limit_auth_per_min: int
    rate_limit_api_per_min: int

    # Cau hinh cookies cho yt-dlp (xac thuc YouTube chong loi anti-bot)
    ytdlp_cookies_file: Path | None = None
    ytdlp_cookies_from_browser: str = ""


def load_settings() -> Settings:
    """Doc bien moi truong va chuyen sang doi tuong Settings."""
    # Xu ly danh sach CORS origins tu chuoi phan cach bang dau phay
    raw_origins = os.getenv("CORS_ORIGINS", "http://127.0.0.1:8000,http://localhost:8000")
    cors_list = [o.strip() for o in raw_origins.split(",") if o.strip()]

    # Chuan hoa thu muc luu tru local (neu dung duong dan tuong doi thi tinh tu ROOT_DIR)
    raw_storage_dir = os.getenv("LOCAL_STORAGE_DIR", "./data/storage")
    storage_path = Path(raw_storage_dir)
    if not storage_path.is_absolute():
        storage_path = (ROOT_DIR / storage_path).resolve()

    # Chuan hoa duong dan file cookies yt-dlp (neu co cau hinh)
    raw_cookies_file = os.getenv("YTDLP_COOKIES_FILE", "").strip()
    cookies_file_path: Path | None = None
    if raw_cookies_file:
        cookies_file_path = Path(raw_cookies_file).expanduser()
        if not cookies_file_path.is_absolute():
            cookies_file_path = (ROOT_DIR / cookies_file_path).resolve()

    cookies_from_browser = os.getenv("YTDLP_COOKIES_FROM_BROWSER", "").strip()

    # Chuan hoa duong dan SQLite tuong doi de luon on dinh bat ke chay tu thu muc nao
    db_url = os.getenv("DATABASE_URL", "sqlite:///./data/local_playlist.db")
    if db_url.startswith("sqlite:///./"):
        rel_db = db_url.replace("sqlite:///./", "", 1)
        abs_db = (ROOT_DIR / rel_db).resolve()
        db_url = f"sqlite:///{abs_db.as_posix()}"

    return Settings(
        app_env=os.getenv("APP_ENV", "development").strip().lower(),
        app_host=os.getenv("APP_HOST", "127.0.0.1").strip(),
        app_port=int(os.getenv("APP_PORT", "8000")),
        jwt_secret_key=os.getenv("JWT_SECRET_KEY", "dev-only-change-me-in-env-min-32-chars"),
        jwt_access_expire_minutes=int(os.getenv("JWT_ACCESS_EXPIRE_MINUTES", "30")),
        jwt_refresh_expire_days=int(os.getenv("JWT_REFRESH_EXPIRE_DAYS", "90")),
        cors_origins=cors_list,
        db_backend=os.getenv("DB_BACKEND", "sqlalchemy").strip().lower(),
        database_url=db_url,
        cf_account_id=os.getenv("CF_ACCOUNT_ID", "").strip(),
        cf_api_token=os.getenv("CF_API_TOKEN", "").strip(),
        cf_d1_database_id=os.getenv("CF_D1_DATABASE_ID", "").strip(),
        storage_backend=os.getenv("STORAGE_BACKEND", "local").strip().lower(),
        local_storage_dir=storage_path,
        max_storage_bytes=max(
            int(os.getenv("MAX_STORAGE_BYTES", str(8 * 1024 * 1024 * 1024))),
            8 * 1024 * 1024 * 1024,
        ),
        max_audio_size_bytes=int(os.getenv("MAX_AUDIO_SIZE_BYTES", str(150 * 1024 * 1024))),
        max_image_size_bytes=int(os.getenv("MAX_IMAGE_SIZE_BYTES", str(5 * 1024 * 1024))),
        r2_account_id=os.getenv("R2_ACCOUNT_ID", "").strip(),
        r2_access_key_id=os.getenv("R2_ACCESS_KEY_ID", "").strip(),
        r2_secret_access_key=os.getenv("R2_SECRET_ACCESS_KEY", "").strip(),
        r2_bucket_name=os.getenv("R2_BUCKET_NAME", "local-playlist-media").strip(),
        rate_limit_auth_per_min=int(os.getenv("RATE_LIMIT_AUTH_PER_MIN", "20")),
        rate_limit_api_per_min=int(os.getenv("RATE_LIMIT_API_PER_MIN", "180")),
        ytdlp_cookies_file=cookies_file_path,
        ytdlp_cookies_from_browser=cookies_from_browser,
    )


# Doi tuong cau hinh dung chung cho toan bo backend
settings = load_settings()
