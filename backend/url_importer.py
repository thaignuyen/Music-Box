"""
Module xu ly tai nhac tu duong link (URL) cho Admin:
1. Kiem tra URL an toan (chong SSRF - chan IP noi bo/private).
2. Truy cap duong link va tai file nhac tam ve local:
   - Link file nhac truc tiep (MP3, WAV, FLAC, M4A): tai bang httpx stream (tu dong convert sang M4A/AAC neu chua phai M4A).
   - Link nen tang web (YouTube, SoundCloud, TikTok...): tai bang yt-dlp + Node JS runtime + ffmpeg (uu tien luong M4A/AAC goc hoac chuyen sang M4A/AAC 128kbps chuan).
3. Tu dong upload file vua tai len Cloudflare R2 / Storage va luu metadata vao Database.
4. Sau khi upload xong (ke ca khi loi), tu dong truy cap file tam vua tai va xoa vinh vien khoi o dia local.
"""

from collections import OrderedDict
import ipaddress
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
from urllib.parse import unquote, urljoin, urlparse
import uuid
import httpx

from backend.config import ROOT_DIR, settings
import backend.database as db_mod
from backend.security import (
    ALLOWED_AUDIO,
    extract_audio_duration,
    generate_storage_key,
    utc_now_iso,
    validate_audio_upload,
)
import backend.storage as storage_mod

# Thu muc tam nam o Temp he thong (NGOAI thu muc du an) de KHONG kich hoat uvicorn --reload lam mat tien trinh
TEMP_DOWNLOAD_ROOT = Path(tempfile.gettempdir()) / "local_playlist_music_tmp"

# File cookies mac dinh neu nguoi dung dat san trong thu muc data/
DEFAULT_COOKIES_FILE = ROOT_DIR / "data" / "youtube_cookies.txt"

# Cac ten mien nen tang video/nhac web -> bo qua buoc GET truc tiep de tranh gui request an danh thua
YTDLP_PLATFORM_HOSTS = (
    "youtube.com",
    "youtu.be",
    "soundcloud.com",
    "tiktok.com",
    "vimeo.com",
    "twitch.tv",
    "bilibili.com",
    "dailymotion.com",
    "fb.watch",
    "facebook.com",
    "instagram.com",
)

# Bieu thuc phan tich chuoi cau hinh BROWSER[+KEYRING][:PROFILE][::CONTAINER] theo chuan yt-dlp
_COOKIES_FROM_BROWSER_RE = re.compile(
    r"""(?x)
    ^(?P<name>[^+:]+)
    (?:\s*\+\s*(?P<keyring>[^:]+))?
    (?:\s*:\s*(?!:)(?P<profile>.+?))?
    (?:\s*::\s*(?P<container>.+))?$
    """
)

# Chi bat True trong unit test de kiem thu tren mock HTTP server cuc bo
ALLOW_PRIVATE_HOSTS_FOR_TEST = False

# Luu trang thai tien trinh cua toi da 100 job import gan nhat trong bo nho
_jobs_lock = threading.Lock()
_import_jobs: OrderedDict[str, dict] = OrderedDict()

# Anh xa Content-Type sang duoi file nhac pho bien
MIME_TO_EXT = {
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/wave": ".wav",
    "audio/flac": ".flac",
    "audio/x-flac": ".flac",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/m4a": ".m4a",
    "audio/aac": ".m4a",
}


class _YdlLogger:
    """Thu thap thong bao loi/canh bao tu yt-dlp de hien thi nguyen nhan ro rang cho Admin."""

    def __init__(self) -> None:
        self.warnings: list[str] = []
        self.errors: list[str] = []

    def debug(self, _msg: str) -> None:
        pass

    def info(self, _msg: str) -> None:
        pass

    def warning(self, msg: str) -> None:
        self.warnings.append(str(msg))

    def error(self, msg: str) -> None:
        self.errors.append(str(msg))


def _update_job(job_id: str, **fields) -> None:
    """Cap nhat trang thai & phan tram tien trinh cua job import mot cach an toan thread."""
    with _jobs_lock:
        if job_id in _import_jobs:
            _import_jobs[job_id].update(fields)


def get_job_status(job_id: str) -> dict | None:
    """Tra ve ban sao trang thai hien tai cua job import."""
    with _jobs_lock:
        job = _import_jobs.get(job_id)
        return dict(job) if job else None


def validate_public_url(raw_url: str) -> str:
    """Kiem tra URL chi dung http/https va khong tro vao mang noi bo (chong SSRF)."""
    url = raw_url.strip()
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Đường link không hợp lệ (chỉ hỗ trợ http:// hoặc https://)")

    if ALLOW_PRIVATE_HOSTS_FOR_TEST:
        return url

    # Phan giai ten mien sang IP va chan moi IP noi bo / loopback / link-local
    try:
        infos = socket.getaddrinfo(parsed.hostname, None)
    except socket.gaierror:
        raise ValueError("Không thể phân giải tên miền từ đường link này")

    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise ValueError("Không cho phép tải từ địa chỉ mạng nội bộ")

    return url


def _get_ffmpeg_path() -> str | None:
    """Tim file thuc thi ffmpeg (uu tien he thong, du phong tu goi imageio-ffmpeg trong .venv)."""
    sys_ffmpeg = shutil.which("ffmpeg")
    if sys_ffmpeg:
        return sys_ffmpeg
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def _try_direct_audio_download(
    url: str,
    job_dir: Path,
    on_progress,
) -> tuple[Path, str, str, str] | None:
    """
    Thu tai truc tiep neu URL la link file nhac (MP3, WAV, FLAC, M4A).
    Tra ve None neu day la trang web (YouTube/SoundCloud...) hoac server chan HTTP don gian de nhuong cho yt-dlp.
    """
    current_url = url
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
    }

    try:
        with httpx.Client(timeout=httpx.Timeout(15.0, read=60.0), follow_redirects=False) as client:
            # Tu theo doi toi da 5 lan chuyen huong va kiem tra SSRF o tung buoc
            for _ in range(5):
                validate_public_url(current_url)
                with client.stream("GET", current_url, headers=headers) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308) and resp.headers.get("location"):
                        current_url = urljoin(current_url, resp.headers["location"])
                        continue

                    # Neu server tra loi 4xx/5xx -> nhuong yt-dlp thu xu ly (tranh chan som YouTube/TikTok/SoundCloud)
                    if resp.status_code >= 400:
                        return None

                    ctype = (resp.headers.get("content-type") or "").split(";")[0].strip().lower()
                    url_path = unquote(urlparse(current_url).path)
                    url_ext = Path(url_path).suffix.lower()

                    # Neu la trang HTML -> nhuong cho yt-dlp xu ly
                    if ctype.startswith("text/") or "html" in ctype or "json" in ctype:
                        return None

                    ext = url_ext if url_ext in ALLOWED_AUDIO else MIME_TO_EXT.get(ctype, "")
                    if ext not in ALLOWED_AUDIO:
                        return None

                    content_length = int(resp.headers.get("content-length") or 0)
                    if content_length > settings.max_audio_size_bytes:
                        max_mb = settings.max_audio_size_bytes // (1024 * 1024)
                        raise ValueError(f"File nhạc từ đường link vượt quá giới hạn {max_mb}MB")

                    temp_file = job_dir / f"downloaded{ext}"
                    downloaded = 0
                    with temp_file.open("wb") as f:
                        for chunk in resp.iter_bytes(chunk_size=65536):
                            if not chunk:
                                continue
                            downloaded += len(chunk)
                            if downloaded > settings.max_audio_size_bytes:
                                max_mb = settings.max_audio_size_bytes // (1024 * 1024)
                                raise ValueError(f"File nhạc vượt quá giới hạn {max_mb}MB")
                            f.write(chunk)
                            if content_length > 0:
                                pct = 5 + int((downloaded / content_length) * 60)
                                on_progress(
                                    min(65, pct),
                                    f"Đang tải file nhạc từ link: {min(100, int((downloaded / content_length) * 100))}%",
                                )

                    inferred_title = Path(url_path).stem.replace("_", " ").replace("-", " ").strip() or "Untitled Track"
                    return temp_file, inferred_title, "Unknown Artist", ctype
    except ValueError:
        # Nem lai ngay loi dung luong hoac SSRF (khong nuot loi)
        raise
    except Exception:
        # Loi ket noi HTTP truc tiep -> cho yt-dlp thu tiep
        return None

    return None


def _is_ytdlp_platform_url(url: str) -> bool:
    """Nhan dien link nen tang web (YouTube, SoundCloud, TikTok...) de goi thang yt-dlp."""
    host = (urlparse(url).hostname or "").lower().rstrip(".")
    return any(host == domain or host.endswith(f".{domain}") for domain in YTDLP_PLATFORM_HOSTS)


def _has_cookie_entries(path: Path) -> bool:
    """Kiem tra file cookies.txt co ton tai va chua it nhat mot dong cookie thuc te."""
    if not path.is_file() or path.stat().st_size == 0:
        return False
    try:
        raw = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return False
    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if not stripped.startswith("#") or stripped.startswith("#HttpOnly_"):
            return True
    return False


def _parse_cookies_from_browser(spec: str) -> tuple[str, str | None, str | None, str | None] | None:
    """
    Phan tich chuoi YTDLP_COOKIES_FROM_BROWSER (BROWSER[+KEYRING][:PROFILE][::CONTAINER])
    thanh tuple (browser_name, profile, keyring, container) dung chuan Python API cua yt-dlp.
    """
    cleaned = (spec or "").strip()
    if not cleaned:
        return None

    mobj = _COOKIES_FROM_BROWSER_RE.fullmatch(cleaned)
    if mobj is None:
        raise ValueError(
            "Giá trị YTDLP_COOKIES_FROM_BROWSER không đúng định dạng "
            "(ví dụ hợp lệ: firefox, edge, chrome, chrome:Default)"
        )

    browser_name = mobj.group("name").strip().lower()
    keyring = mobj.group("keyring").strip().upper() if mobj.group("keyring") else None
    profile = mobj.group("profile").strip() if mobj.group("profile") else None
    container = mobj.group("container").strip() if mobj.group("container") else None

    try:
        from yt_dlp.cookies import SUPPORTED_BROWSERS, SUPPORTED_KEYRINGS
    except Exception:
        SUPPORTED_BROWSERS = {"brave", "chrome", "chromium", "edge", "firefox", "opera", "safari", "vivaldi", "whale"}
        SUPPORTED_KEYRINGS = {"BASICTEXT", "GNOMEKEYRING", "KWALLET", "KWALLET5", "KWALLET6"}

    if browser_name not in SUPPORTED_BROWSERS:
        supported = ", ".join(sorted(SUPPORTED_BROWSERS))
        raise ValueError(
            f"Trình duyệt '{browser_name}' không được yt-dlp hỗ trợ đọc cookies (hỗ trợ: {supported})"
        )
    if keyring is not None and keyring not in SUPPORTED_KEYRINGS:
        supported_kr = ", ".join(sorted(SUPPORTED_KEYRINGS))
        raise ValueError(f"Keyring '{keyring}' không được hỗ trợ (hỗ trợ: {supported_kr})")

    return (browser_name, profile, keyring, container)


def _resolve_ytdlp_cookie_opts(job_dir: Path) -> tuple[dict, str]:
    """
    Xac dinh cau hinh cookies cho yt-dlp theo thu tu uu tien:
    1. File cookies cau hinh qua YTDLP_COOKIES_FILE (neu ton tai va co noi dung cookie).
    2. Trinh duyet cau hinh qua YTDLP_COOKIES_FROM_BROWSER.
    3. File mac dinh ./data/youtube_cookies.txt (neu ton tai va co noi dung cookie).
    File cookies duoc sao chep tam vao job_dir de an toan da luong va khong ghi de file goc.
    """
    configured_file = settings.ytdlp_cookies_file
    if configured_file is not None and _has_cookie_entries(configured_file):
        job_cookies = job_dir / "cookies.txt"
        job_cookies.write_bytes(configured_file.read_bytes())
        return {"cookiefile": str(job_cookies)}, "file"

    browser_spec = (settings.ytdlp_cookies_from_browser or "").strip()
    if browser_spec:
        parsed_browser = _parse_cookies_from_browser(browser_spec)
        if parsed_browser is not None:
            return {"cookiesfrombrowser": parsed_browser}, "browser"

    if configured_file is None and _has_cookie_entries(DEFAULT_COOKIES_FILE):
        job_cookies = job_dir / "cookies.txt"
        job_cookies.write_bytes(DEFAULT_COOKIES_FILE.read_bytes())
        return {"cookiefile": str(job_cookies)}, "file"

    return {}, "none"


def _format_ytdlp_error(detail: str, cookie_source: str) -> str:
    """Chuan hoa thong bao loi yt-dlp kem huong dan xu ly cookies cu the."""
    normalized = detail.replace("’", "'").lower()

    if "sign in to confirm" in normalized and "not a bot" in normalized:
        if cookie_source == "none":
            return (
                f"Không thể tải từ đường link: {detail} — "
                "Chưa có cookies YouTube hợp lệ. Hãy xuất file cookies YouTube (định dạng Netscape) "
                "lưu vào data/youtube_cookies.txt hoặc cấu hình YTDLP_COOKIES_FROM_BROWSER trong file .env rồi thử lại."
            )
        return (
            f"Không thể tải từ đường link: {detail} — "
            "Cookies YouTube đang dùng có thể đã hết hạn hoặc bị YouTube từ chối. "
            "Hãy xuất lại file data/youtube_cookies.txt mới (nên xuất từ tab ẩn danh rồi đóng tab) và thử lại."
        )

    if cookie_source == "browser" and any(
        token in normalized
        for token in ("could not copy", "cookie database", "failed to decrypt", "dpapi", "permission denied")
    ):
        return (
            f"Không thể tải từ đường link: {detail} — "
            "Không thể đọc cookies trực tiếp từ trình duyệt (trên Windows, Chrome/Edge đang mở thường khóa hoặc mã hóa file cookies). "
            "Hãy đóng hoàn toàn trình duyệt, chuyển sang Firefox, hoặc xuất file data/youtube_cookies.txt (YTDLP_COOKIES_FILE)."
        )

    return f"Không thể tải từ đường link: {detail}"


def _download_with_ytdlp(url: str, job_dir: Path, on_progress) -> tuple[Path, str, str, str]:
    """
    Dung yt-dlp + Node JS runtime + ffmpeg (neu co) tai am thanh tu YouTube, SoundCloud, TikTok...
    Neu co ffmpeg -> uu tien giu nguyen luong M4A/AAC goc (neu co) hoac trich xuat sang file M4A (AAC 128kbps / mp4a)
    kem faststart de phat muot tren moi trinh duyet.
    """
    try:
        import yt_dlp
    except ImportError:
        raise RuntimeError("Chưa cài thư viện yt-dlp để tải nhạc từ nền tảng web")

    logger = _YdlLogger()
    ffmpeg_exe = _get_ffmpeg_path()
    final_paths: list[Path] = []

    def _download_hook(d: dict) -> None:
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            if total > 0:
                raw_pct = min(100, int((done / total) * 100))
                on_progress(10 + int(raw_pct * 0.45), f"Đang tải âm thanh từ đường link: {raw_pct}%")
        elif d.get("status") == "finished":
            if d.get("filename"):
                final_paths.append(Path(d["filename"]))
            on_progress(58, "Đã tải xong luồng âm thanh, đang xử lý sang M4A (AAC)...")

    def _postprocessor_hook(d: dict) -> None:
        if d.get("status") == "finished":
            fp = (d.get("info_dict") or {}).get("filepath")
            if fp:
                final_paths.append(Path(fp))
            on_progress(66, "Đã chuyển đổi âm thanh sang M4A (AAC) hoàn tất...")

    # Cau hinh JS runtime (bat Node neu may co cai Node.js de giai ma YouTube day du)
    js_runtimes = {"node": {}} if shutil.which("node") else {}

    ydl_opts: dict = {
        "format": (
            "bestaudio[ext=m4a][acodec^=mp4a]/bestaudio[ext=m4a]/bestaudio/best"
            if ffmpeg_exe
            else "bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio[ext=wav]/bestaudio[ext=flac]/bestaudio"
        ),
        "outtmpl": str(job_dir / "track.%(ext)s"),
        "noplaylist": True,
        "playlist_items": "1",
        "quiet": True,
        "no_warnings": False,
        "logger": logger,
        "progress_hooks": [_download_hook],
        "postprocessor_hooks": [_postprocessor_hook],
    }

    if js_runtimes:
        ydl_opts["js_runtimes"] = js_runtimes

    # Nap cookies cho yt-dlp (tu file YTDLP_COOKIES_FILE hoac trinh duyet YTDLP_COOKIES_FROM_BROWSER)
    try:
        cookie_opts, cookie_source = _resolve_ytdlp_cookie_opts(job_dir)
    except ValueError as exc:
        raise RuntimeError(f"Cấu hình cookies yt-dlp không hợp lệ: {exc}")
    ydl_opts.update(cookie_opts)

    # Neu co ffmpeg -> giu nguyen M4A/AAC goc (khong nen lai) hoac trich xuat sang M4A (AAC 128kbps) + faststart
    if ffmpeg_exe:
        ydl_opts["ffmpeg_location"] = ffmpeg_exe
        ydl_opts["postprocessors"] = [
            {
                "key": "FFmpegExtractAudio",
                "preferredcodec": "m4a",
                "preferredquality": "128",
            }
        ]
        ydl_opts["postprocessor_args"] = {
            "extractaudio": ["-movflags", "+faststart"],
        }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
    except Exception as exc:
        detail = str(exc).strip()
        raise RuntimeError(_format_ytdlp_error(detail, cookie_source))

    if not info:
        err_hint = logger.errors[-1] if logger.errors else "Đường link không chứa nội dung âm thanh hợp lệ"
        raise RuntimeError(f"Không thể trích xuất âm thanh: {err_hint}")

    # Neu nguoi dung dan link playlist -> lay thong tin cua muc dau tien da tai
    if isinstance(info.get("entries"), list) and info["entries"]:
        info = next((e for e in info["entries"] if e), info)

    # Tim file am thanh cuoi cung (uu tien file tu postprocessor -> file hop le trong job_dir)
    temp_file: Path | None = None
    for candidate in reversed(final_paths):
        if candidate.is_file() and candidate.suffix.lower() in ALLOWED_AUDIO:
            temp_file = candidate
            break

    if temp_file is None:
        all_files = sorted(
            [
                p
                for p in job_dir.iterdir()
                if p.is_file() and p.name != "cookies.txt" and not p.name.endswith((".part", ".ytdl"))
            ],
            key=lambda p: p.stat().st_size,
            reverse=True,
        )
        # Uu tien file co duoi thuoc ALLOWED_AUDIO
        supported = [p for p in all_files if p.suffix.lower() in ALLOWED_AUDIO]
        temp_file = supported[0] if supported else (all_files[0] if all_files else None)

    if temp_file is None or not temp_file.exists():
        hint = logger.errors[-1] if logger.errors else (logger.warnings[-1] if logger.warnings else "")
        raise RuntimeError(
            f"Không tìm thấy file âm thanh sau khi tải về{': ' + hint if hint else ''}"
        )

    ext = temp_file.suffix.lower()
    if ext not in ALLOWED_AUDIO:
        raise ValueError(f"Định dạng tải về ({ext}) chưa được hỗ trợ (cần MP3, WAV, FLAC hoặc M4A)")

    # Kiem tra dung luong file sau khi trich xuat (khong de yt-dlp bo qua am tham)
    if temp_file.stat().st_size > settings.max_audio_size_bytes:
        max_mb = settings.max_audio_size_bytes // (1024 * 1024)
        raise ValueError(f"File âm thanh sau khi tải vượt quá giới hạn {max_mb}MB")

    inferred_title = str(info.get("title") or temp_file.stem).strip()[:200]
    inferred_artist = str(
        info.get("artist") or info.get("creator") or info.get("uploader") or "Unknown Artist"
    ).strip()[:200]
    mime = ALLOWED_AUDIO[ext][0]
    return temp_file, inferred_title, inferred_artist, mime


def _convert_to_m4a(source_file: Path, job_dir: Path, on_progress) -> tuple[Path, str]:
    """
    Chuyen doi file am thanh (MP3, WAV, FLAC...) sang M4A (AAC 128kbps / mp4a) bang ffmpeg.
    Su dung -movflags +faststart de dat moov atom o dau file, giup stream HTTP Range 206 muot ma.
    Sau khi chuyen doi thanh cong -> xoa ngay file goc trong thu muc tam.
    """
    if source_file.suffix.lower() == ".m4a":
        return source_file, "audio/mp4"

    ffmpeg_exe = _get_ffmpeg_path()
    if not ffmpeg_exe:
        # Khong co ffmpeg -> giu nguyen dinh dang goc
        return source_file, ALLOWED_AUDIO.get(source_file.suffix.lower(), ("application/octet-stream",))[0]

    on_progress(66, "Đang chuyển đổi âm thanh sang M4A (AAC) cho nhẹ...")
    m4a_file = job_dir / "converted.m4a"

    # Chay ffmpeg nen am thanh sang M4A (AAC / mp4a) 128kbps, bo luong video/anh thua (-vn) va bat faststart
    cmd = [
        ffmpeg_exe,
        "-y",
        "-i",
        str(source_file),
        "-vn",
        "-codec:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        str(m4a_file),
    ]
    # An cua so cmd khi goi ffmpeg tren Windows (tranh nhay cua so khi chay desktop_app)
    run_kwargs = {"capture_output": True, "text": True, "timeout": 600}
    if sys.platform == "win32":
        run_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    proc = subprocess.run(cmd, **run_kwargs)
    if proc.returncode != 0 or not m4a_file.exists() or m4a_file.stat().st_size == 0:
        raise RuntimeError("Không thể chuyển đổi file âm thanh sang M4A")

    # Xoa ngay file goc chua nen de tiet kiem o dia tam
    source_file.unlink(missing_ok=True)
    on_progress(70, "Đã chuyển đổi sang M4A (AAC) thành công!")
    return m4a_file, "audio/mp4"


def _run_import_worker(
    job_id: str,
    url: str,
    title: str,
    artist: str,
    album_id: int | None,
    is_public: bool,
    serialize_song_fn,
    uploaded_by: int | None = None,
    approval_status: str = "approved",
) -> None:
    """
    Luong chay nen thuc hien tron 3 buoc:
    Buoc 1: Tai file tu duong link ve thu muc tam local.
    Buoc 2: Tu dong upload len Cloudflare R2 / Storage va luu DB.
    Buoc 3: Truy cap file tam vua tai va xoa vinh vien khoi local (trong khoi finally).
    """
    job_dir = TEMP_DOWNLOAD_ROOT / job_id
    temp_file: Path | None = None

    def _progress(pct: int, msg: str) -> None:
        _update_job(job_id, progress=pct, message=msg)

    try:
        job_dir.mkdir(parents=True, exist_ok=True)

        # --- BUOC 1: TRUY CAP DUONG LINK VA TAI VE LOCAL TAM ---
        _update_job(job_id, stage="downloading", progress=5, message="Đang kết nối và tải âm thanh từ đường link...")
        direct_res = None if _is_ytdlp_platform_url(url) else _try_direct_audio_download(url, job_dir, _progress)
        if direct_res is not None:
            temp_file, inferred_title, inferred_artist, mime = direct_res
        else:
            temp_file, inferred_title, inferred_artist, mime = _download_with_ytdlp(url, job_dir, _progress)

        # --- BUOC 2: KIEM TRA FILE & TU DONG CONVERT SANG M4A (AAC) ---
        _update_job(job_id, stage="uploading", progress=64, message="Đã tải xong! Đang kiểm tra định dạng âm thanh...")
        raw_data = temp_file.read_bytes()
        validate_audio_upload(temp_file.name, mime, raw_data)

        # Neu file tai ve chua phai M4A (MP3, WAV, FLAC...) -> tu dong convert sang M4A (AAC 128kbps) cho nhe
        if temp_file.suffix.lower() != ".m4a":
            temp_file, mime = _convert_to_m4a(temp_file, job_dir, _progress)

        _update_job(job_id, stage="uploading", progress=74, message="Đang chuẩn bị tải file M4A lên kho lưu trữ...")
        data = temp_file.read_bytes()
        ext, canonical_mime = validate_audio_upload(temp_file.name, mime, data)

        # Kiem tra han muc tong dung luong 5GB
        used_row = db_mod.db.fetch_one("SELECT COALESCE(SUM(file_size), 0) AS total FROM songs")
        used_bytes = int(used_row["total"]) if used_row else 0
        if used_bytes + len(data) > settings.max_storage_bytes:
            raise ValueError("Kho lưu trữ đã vượt giới hạn 5GB. Vui lòng xóa bớt file cũ.")

        final_title = title.strip() or inferred_title
        final_artist = artist.strip() or inferred_artist
        final_duration = extract_audio_duration(data, ext)

        _update_job(job_id, progress=86, message="Đang đẩy file nhạc lên kho lưu trữ...")
        storage_key = generate_storage_key("songs", ext)
        storage_mod.storage.put_object(storage_key, data, canonical_mime)

        try:
            inserted = db_mod.db.fetch_one(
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
                    "album_id": album_id,
                    "uploaded_by": uploaded_by,
                    "title": final_title,
                    "artist": final_artist,
                    "file_path": storage_key,
                    "duration": final_duration,
                    "file_format": ext.lstrip(".").upper(),
                    "file_size": len(data),
                    "is_public": 1 if is_public else 0,
                    "approval_status": approval_status,
                    "created_at": utc_now_iso(),
                },
            )
        except Exception:
            storage_mod.storage.delete_object(storage_key)
            raise

        assert inserted is not None
        full_row = db_mod.db.fetch_one(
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
        serialized_song = serialize_song_fn(full_row)

        # --- BUOC 3: XOA VINH VIEN FILE TAM VUA TAI KHOI LOCAL ---
        _update_job(job_id, stage="cleaning", progress=96, message="Upload xong! Đang xóa vĩnh viễn file tạm khỏi local...")
        if temp_file and temp_file.exists():
            temp_file.unlink(missing_ok=True)
        shutil.rmtree(job_dir, ignore_errors=True)
        deleted_ok = not job_dir.exists()

        _update_job(
            job_id,
            stage="done",
            progress=100,
            message="Hoàn tất tải lên và đã xóa vĩnh viễn file tạm local!",
            temp_deleted=deleted_ok,
            song=serialized_song,
        )
    except Exception as exc:
        err_msg = getattr(exc, "detail", None) or str(exc) or "Lỗi không xác định khi tải từ đường link"
        _update_job(job_id, stage="error", message=err_msg)
    finally:
        # Dam bao 100% file tam va thu muc tam LUON bi xoa vinh vien khoi o dia local du thanh cong hay that bai
        if temp_file and temp_file.exists():
            temp_file.unlink(missing_ok=True)
        if job_dir.exists():
            shutil.rmtree(job_dir, ignore_errors=True)
        _update_job(job_id, temp_deleted=not job_dir.exists())


def start_url_import_job(
    url: str,
    title: str,
    artist: str,
    album_id: int | None,
    is_public: bool,
    serialize_song_fn,
    uploaded_by: int | None = None,
    approval_status: str = "approved",
) -> dict:
    """Khoi tao job import tu duong link va chay o thread nen de tra tien trinh theo thoi gian thuc."""
    safe_url = validate_public_url(url)
    job_id = uuid.uuid4().hex

    initial = {
        "job_id": job_id,
        "stage": "downloading",
        "progress": 2,
        "message": "Đã tiếp nhận đường link, chuẩn bị tải về...",
        "temp_deleted": False,
        "song": None,
    }

    with _jobs_lock:
        _import_jobs[job_id] = initial
        while len(_import_jobs) > 100:
            _import_jobs.popitem(last=False)

    worker = threading.Thread(
        target=_run_import_worker,
        args=(job_id, safe_url, title, artist, album_id, is_public, serialize_song_fn, uploaded_by, approval_status),
        daemon=True,
    )
    worker.start()
    return dict(initial)
