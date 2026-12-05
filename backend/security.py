"""
Module bao mat cot loi cho Local Playlist Music:
1. Bam mat khau bang Argon2.
2. Tao/xac thuc JWT Access Token & Refresh Token.
3. Phan quyen RBAC o tang Backend (User / Admin).
4. Kiem tra file upload (extension, MIME, magic bytes, dung luong).
5. Gioi han tan suat request (Rate Limiter) theo IP.
"""

from collections import defaultdict, deque
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
from io import BytesIO
from pathlib import Path
import time
import uuid
import wave
from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from fastapi import Depends, HTTPException, Query, Request, Response, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
import jwt
from mutagen import File as MutagenFile

from backend.config import settings
from backend.database import db

# Khoi tao bo bam mat khau Argon2id chuan OWASP
_ph = PasswordHasher()

# Security scheme doc Bearer token tu header Authorization
_bearer = HTTPBearer(auto_error=False)

# Danh sach dinh dang am thanh hop le: extension -> (MIME chuan, cac MIME chap nhan)
ALLOWED_AUDIO: dict[str, tuple[str, set[str]]] = {
    ".mp3": ("audio/mpeg", {"audio/mpeg", "audio/mp3", "application/octet-stream", ""}),
    ".wav": ("audio/wav", {"audio/wav", "audio/x-wav", "audio/wave", "application/octet-stream", ""}),
    ".flac": ("audio/flac", {"audio/flac", "audio/x-flac", "application/octet-stream", ""}),
    ".m4a": ("audio/mp4", {"audio/mp4", "audio/x-m4a", "audio/m4a", "audio/aac", "application/octet-stream", ""}),
}

# Danh sach dinh dang file giong noi (Greeting Voice Import) hop le
ALLOWED_VOICE: dict[str, tuple[str, set[str]]] = {
    **ALLOWED_AUDIO,
    ".ogg": ("audio/ogg", {"audio/ogg", "application/ogg", "application/octet-stream", ""}),
    ".webm": ("audio/webm", {"audio/webm", "video/webm", "application/octet-stream", ""}),
}

MAX_VOICE_SIZE_BYTES = 20 * 1024 * 1024  # Toi da 20MB cho 1 file giong noi loi chao

# Danh sach dinh dang anh bia hop le
ALLOWED_IMAGE: dict[str, tuple[str, set[str]]] = {
    ".jpg": ("image/jpeg", {"image/jpeg", "image/jpg", "application/octet-stream", ""}),
    ".jpeg": ("image/jpeg", {"image/jpeg", "image/jpg", "application/octet-stream", ""}),
    ".png": ("image/png", {"image/png", "application/octet-stream", ""}),
    ".webp": ("image/webp", {"image/webp", "application/octet-stream", ""}),
}


def utc_now_iso() -> str:
    """Tra ve moc thoi gian UTC hien tai theo chuan ISO-8601."""
    return datetime.now(timezone.utc).isoformat()


# ==========================================================
# 1. BAM VA KIEM TRA MAT KHAU (ARGON2)
# ==========================================================

def hash_password(password: str) -> str:
    """Bam mat khau goc bang Argon2 truoc khi luu vao database."""
    return _ph.hash(password)


def verify_password(password: str, password_hash: str) -> bool:
    """So khop mat khau nguoi dung nhap voi chuoi hash Argon2 hoac PBKDF2-SHA256 (Cloudflare Worker)."""
    try:
        if password_hash.startswith("$pbkdf2-sha256$"):
            parts = password_hash.split("$")
            if len(parts) != 5:
                return False
            iterations = int(parts[2])
            salt = base64.b64decode(parts[3])
            expected = base64.b64decode(parts[4])
            derived = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=len(expected))
            return hmac.compare_digest(derived, expected)
        return _ph.verify(password_hash, password)
    except VerifyMismatchError:
        return False
    except Exception:
        return False


# ==========================================================
# 2. TAO VA XAC THUC JWT ACCESS / REFRESH TOKEN
# ==========================================================

def hash_token(raw_token: str) -> str:
    """Bam refresh token bang SHA-256 truoc khi luu vao DB de tang bao mat."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def create_access_token(user_id: int, username: str, role: str) -> str:
    """Tao JWT Access Token ngan han chua thong tin dinh danh va vai tro."""
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(user_id),
        "username": username,
        "role": role,
        "type": "access",
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=settings.jwt_access_expire_minutes)).timestamp()),
    }
    return jwt.encode(payload, settings.jwt_secret_key, algorithm="HS256")


ACCESS_COOKIE_NAME = "lpm_access"
REFRESH_COOKIE_NAME = "lpm_refresh"
REMEMBER_DEVICE_DAYS = 90
SESSION_ONLY_REFRESH_DAYS = 1


def _is_secure_request(request: Request) -> bool:
    """Chi dat co Secure cho cookie khi truy cap qua HTTPS (ho tro ca localhost HTTP)."""
    fwd = request.headers.get("x-forwarded-proto", "")
    if fwd:
        return fwd.split(",")[0].strip().lower() == "https"
    return request.url.scheme == "https"


def set_auth_cookies(
    response: Response,
    request: Request,
    access_token: str,
    refresh_token: str,
    remember_device: bool = True,
) -> None:
    """Gan cap cookie HttpOnly SameSite=Lax de nho thiet bi & tu dong dang nhap."""
    secure = _is_secure_request(request)
    access_max_age = settings.jwt_access_expire_minutes * 60 if remember_device else None
    refresh_days = max(settings.jwt_refresh_expire_days, REMEMBER_DEVICE_DAYS)
    refresh_max_age = refresh_days * 86_400 if remember_device else None

    response.set_cookie(
        key=ACCESS_COOKIE_NAME,
        value=access_token,
        max_age=access_max_age,
        path="/",
        httponly=True,
        secure=secure,
        samesite="lax",
    )
    response.set_cookie(
        key=REFRESH_COOKIE_NAME,
        value=refresh_token,
        max_age=refresh_max_age,
        path="/api/auth",
        httponly=True,
        secure=secure,
        samesite="lax",
    )


def clear_auth_cookies(response: Response, request: Request) -> None:
    """Xoa sach cookie dang nhap tren trinh duyet khi dang xuat."""
    secure = _is_secure_request(request)
    response.delete_cookie(key=ACCESS_COOKIE_NAME, path="/", httponly=True, secure=secure, samesite="lax")
    response.delete_cookie(key=REFRESH_COOKIE_NAME, path="/api/auth", httponly=True, secure=secure, samesite="lax")


def create_refresh_token(user_id: int, remember_device: bool = True) -> tuple[str, str, str]:
    """
    Tao JWT Refresh Token dai han kem ma ngau nhien jti va co ghi nho thiet bi.
    Tra ve (raw_token, token_hash_de_luu_db, expires_at_iso).
    """
    now = datetime.now(timezone.utc)
    expire_days = (
        max(settings.jwt_refresh_expire_days, REMEMBER_DEVICE_DAYS)
        if remember_device
        else SESSION_ONLY_REFRESH_DAYS
    )
    exp_dt = now + timedelta(days=expire_days)
    payload = {
        "sub": str(user_id),
        "jti": uuid.uuid4().hex,
        "rem": bool(remember_device),
        "type": "refresh",
        "iat": int(now.timestamp()),
        "exp": int(exp_dt.timestamp()),
    }
    raw_token = jwt.encode(payload, settings.jwt_secret_key, algorithm="HS256")
    return raw_token, hash_token(raw_token), exp_dt.isoformat()


def decode_token(token: str, expected_type: str = "access") -> dict:
    """Giai ma JWT, kiem tra chu ky, han su dung va dung loai token."""
    try:
        payload = jwt.decode(token, settings.jwt_secret_key, algorithms=["HS256"])
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Token da het han")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Token khong hop le")

    if payload.get("type") != expected_type:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Loai token khong hop le")
    return payload


# ==========================================================
# 3. PHAN QUYEN RBAC O TANG BACKEND
# ==========================================================

def _load_user_from_token(token: str) -> dict:
    """Giai ma access token va lay thong tin user moi nhat tu database."""
    payload = decode_token(token, expected_type="access")
    user_id = int(payload["sub"])
    user = db.fetch_one(
        "SELECT id, username, email, role, approval_status, created_at FROM users WHERE id = :id",
        {"id": user_id},
    )
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Tai khoan khong ton tai")
    if user.get("role") != "admin" and user.get("approval_status") != "approved":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tài khoản của bạn chưa được Admin phê duyệt hoặc đã bị khóa",
        )
    return user


def get_current_user(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> dict:
    """Bat buoc nguoi dung phai dang nhap hop le (tu header Bearer hoac HttpOnly cookie)."""
    raw = credentials.credentials if credentials and credentials.credentials else request.cookies.get(ACCESS_COOKIE_NAME)
    if not raw:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Vui long dang nhap")
    return _load_user_from_token(raw)


def require_approved_user(user: dict = Depends(get_current_user)) -> dict:
    """Cho phep thanh vien da duoc Admin phe duyet hoac Admin thuc hien thao tac (vi du upload nhac)."""
    if user.get("role") != "admin" and user.get("approval_status") != "approved":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tài khoản của bạn chưa được Admin phê duyệt",
        )
    return user


def get_optional_user(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    token: str | None = Query(default=None),
) -> dict | None:
    """
    Lay thong tin nguoi dung neu co token (tu header Bearer, HttpOnly cookie hoac ?token= cho the <audio>/<img>).
    Tra ve None neu la khach chua dang nhap.
    """
    raw = (
        (credentials.credentials if credentials and credentials.credentials else None)
        or token
        or request.cookies.get(ACCESS_COOKIE_NAME)
    )
    if not raw:
        return None
    try:
        return _load_user_from_token(raw)
    except HTTPException:
        return None


def require_admin(user: dict = Depends(get_current_user)) -> dict:
    """Chi cho phep tai khoan co role = 'admin' truy cap API quan tri."""
    if user.get("role") != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Ban khong co quyen Admin de thuc hien thao tac nay",
        )
    return user


# ==========================================================
# 4. KIEM TRA FILE UPLOAD (EXTENSION + MIME + MAGIC BYTES)
# ==========================================================

def _check_audio_magic(ext: str, data: bytes) -> bool:
    """Kiem tra byte dau (magic bytes) cua file nhac de chong gia mao duoi file."""
    if len(data) < 12:
        return False
    if ext == ".mp3":
        # MP3 bat dau bang tag ID3 hoac MPEG frame sync (0xFF 0xE0..0xFF)
        return data[:3] == b"ID3" or (data[0] == 0xFF and (data[1] & 0xE0) == 0xE0)
    if ext == ".wav":
        return data[:4] == b"RIFF" and data[8:12] == b"WAVE"
    if ext == ".flac":
        return data[:4] == b"fLaC"
    if ext == ".m4a":
        return data[4:8] == b"ftyp"
    return False


def _check_image_magic(ext: str, data: bytes) -> bool:
    """Kiem tra byte dau cua file anh bia de chong gia mao file doc hai."""
    if len(data) < 12:
        return False
    if ext in (".jpg", ".jpeg"):
        return data[:3] == b"\xff\xd8\xff"
    if ext == ".png":
        return data[:8] == b"\x89PNG\r\n\x1a\n"
    if ext == ".webp":
        return data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    return False


def validate_audio_upload(filename: str, content_type: str | None, data: bytes) -> tuple[str, str]:
    """Xac thuc file nhac truoc khi luu: dung luong, duoi file, MIME va magic bytes."""
    if not data:
        raise HTTPException(status_code=400, detail="File nhac rong")
    if len(data) > settings.max_audio_size_bytes:
        max_mb = settings.max_audio_size_bytes // (1024 * 1024)
        raise HTTPException(status_code=413, detail=f"File nhac vuot qua gioi han {max_mb}MB")

    ext = Path(filename or "").suffix.lower()
    if ext not in ALLOWED_AUDIO:
        raise HTTPException(status_code=400, detail="Chi ho tro dinh dang nhac: MP3, WAV, FLAC, M4A")

    canonical_mime, allowed_mimes = ALLOWED_AUDIO[ext]
    mime = (content_type or "").split(";")[0].strip().lower()
    if mime not in allowed_mimes:
        raise HTTPException(status_code=400, detail=f"MIME type khong hop le cho file {ext}")

    if not _check_audio_magic(ext, data):
        raise HTTPException(status_code=400, detail="Noi dung file nhac khong khop voi dinh dang khai bao")

    return ext, canonical_mime


def _check_voice_magic(ext: str, data: bytes) -> bool:
    """Kiem tra magic bytes cho file giong noi (ho tro MP3, WAV, FLAC, M4A, OGG, WEBM)."""
    if ext in ALLOWED_AUDIO:
        return _check_audio_magic(ext, data)
    if len(data) < 12:
        return False
    if ext == ".ogg":
        return data[:4] == b"OggS"
    if ext == ".webm":
        return data[:4] == b"\x1a\x45\xdf\xa3"
    return False


def validate_voice_upload(filename: str, content_type: str | None, data: bytes) -> tuple[str, str]:
    """Xac thuc file giong noi import truoc khi luu vao Storage (R2/Local)."""
    if not data:
        raise HTTPException(status_code=400, detail="File giọng nói rỗng")
    if len(data) > MAX_VOICE_SIZE_BYTES:
        raise HTTPException(status_code=413, detail="File giọng nói vượt quá giới hạn 20MB")

    ext = Path(filename or "").suffix.lower()
    if ext not in ALLOWED_VOICE:
        raise HTTPException(
            status_code=400,
            detail="Chỉ hỗ trợ file giọng nói: MP3, WAV, FLAC, M4A, OGG, WEBM",
        )

    canonical_mime, allowed_mimes = ALLOWED_VOICE[ext]
    mime = (content_type or "").split(";")[0].strip().lower()
    if mime not in allowed_mimes:
        raise HTTPException(status_code=400, detail=f"MIME type không hợp lệ cho file giọng nói {ext}")

    if not _check_voice_magic(ext, data):
        raise HTTPException(status_code=400, detail="Nội dung file giọng nói không khớp với định dạng khai báo")

    return ext, canonical_mime


def validate_image_upload(filename: str, content_type: str | None, data: bytes) -> tuple[str, str]:
    """Xac thuc anh bia album truoc khi luu: dung luong, duoi file, MIME va magic bytes."""
    if not data:
        raise HTTPException(status_code=400, detail="File anh rong")
    if len(data) > settings.max_image_size_bytes:
        max_mb = settings.max_image_size_bytes // (1024 * 1024)
        raise HTTPException(status_code=413, detail=f"Anh bia vuot qua gioi han {max_mb}MB")

    ext = Path(filename or "").suffix.lower()
    if ext not in ALLOWED_IMAGE:
        raise HTTPException(status_code=400, detail="Chi ho tro anh bia: JPG, PNG, WEBP")

    canonical_mime, allowed_mimes = ALLOWED_IMAGE[ext]
    mime = (content_type or "").split(";")[0].strip().lower()
    if mime not in allowed_mimes:
        raise HTTPException(status_code=400, detail=f"MIME type khong hop le cho anh {ext}")

    if not _check_image_magic(ext, data):
        raise HTTPException(status_code=400, detail="Noi dung anh bia khong hop le")

    return ext, canonical_mime


def validate_png_upload(filename: str, content_type: str | None, data: bytes) -> tuple[str, str]:
    """Xac thuc anh PNG rieng cho bai hat: bat buoc dinh dang .png, dung MIME & magic bytes PNG."""
    if not data:
        raise HTTPException(status_code=400, detail="File ảnh PNG rỗng")
    if len(data) > settings.max_image_size_bytes:
        max_mb = settings.max_image_size_bytes // (1024 * 1024)
        raise HTTPException(status_code=413, detail=f"Ảnh PNG vượt quá giới hạn {max_mb}MB")

    ext = Path(filename or "").suffix.lower()
    if ext != ".png":
        raise HTTPException(status_code=400, detail="Chỉ hỗ trợ định dạng ảnh PNG (.png)")

    canonical_mime, allowed_mimes = ALLOWED_IMAGE[".png"]
    mime = (content_type or "").split(";")[0].strip().lower()
    if mime not in allowed_mimes:
        raise HTTPException(status_code=400, detail="MIME type không hợp lệ cho ảnh PNG")

    if not _check_image_magic(".png", data):
        raise HTTPException(status_code=400, detail="Nội dung file không phải ảnh PNG hợp lệ")

    return ext, canonical_mime


def extract_audio_duration(data: bytes, ext: str) -> int:
    """Tu dong doc thoi luong bai hat (tinh bang giay) tu metadata file nhac."""
    # Thu doc bang thu vien mutagen (ho tro MP3, FLAC, M4A, WAV)
    try:
        audio = MutagenFile(BytesIO(data))
        if audio is not None and getattr(audio, "info", None) and audio.info.length:
            return max(0, int(round(audio.info.length)))
    except Exception:
        pass

    # Du phong: doc truc tiep header WAV bang thu vien chuan Python
    if ext == ".wav":
        try:
            with wave.open(BytesIO(data), "rb") as wf:
                frames = wf.getnframes()
                rate = wf.getframerate()
                if rate > 0:
                    return max(0, int(round(frames / float(rate))))
        except Exception:
            pass
    return 0


def generate_storage_key(folder: str, ext: str) -> str:
    """Sinh storage key an toan bang UUID (chong path traversal va trung ten file)."""
    clean_ext = ext.lstrip(".").lower()
    return f"{folder}/{uuid.uuid4().hex}.{clean_ext}"


# ==========================================================
# 5. RATE LIMITER TOI GIAN (SLIDING WINDOW TRONG BO NHO)
# ==========================================================

class RateLimiter:
    """Gioi han so request moi phut cho tung IP de chong spam/brute-force."""

    def __init__(self) -> None:
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def check(self, request: Request) -> None:
        """Kiem tra tan suat request cua IP hien tai; nem loi 429 neu vuot nguong."""
        path = request.url.path
        # Bo qua file giao dien tinh, stream media va polling tien trinh import URL
        if (
            not path.startswith("/api/")
            or path.startswith("/api/stream/")
            or path.startswith("/api/media/")
            or path.startswith("/api/songs/import-status/")
        ):
            return

        client_ip = request.client.host if request.client else "unknown"
        is_auth = path.startswith("/api/auth/login") or path.startswith("/api/auth/register")
        limit = settings.rate_limit_auth_per_min if is_auth else settings.rate_limit_api_per_min
        bucket = f"{client_ip}:{'auth' if is_auth else 'api'}"

        now = time.monotonic()
        window_start = now - 60.0
        timestamps = self._hits[bucket]

        # Xoa cac moc thoi gian cu hon 60 giay
        while timestamps and timestamps[0] < window_start:
            timestamps.popleft()

        if len(timestamps) >= limit:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Gui qua nhieu yeu cau. Vui long thu lai sau 1 phut.",
            )

        timestamps.append(now)

    def reset(self) -> None:
        """Xoa bo dem (huu ich trong qua trinh chay test)."""
        self._hits.clear()


rate_limiter = RateLimiter()
