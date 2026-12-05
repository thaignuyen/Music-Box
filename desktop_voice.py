"""
Module giong noi AI chao mung khi mo ung dung desktop Local Playlist Music (Musicbox).
- Su dung giong nu AI tieng Viet tu nhien Microsoft Edge Neural TTS (`vi-VN-HoaiMyNeural`).
- Tu dong luu cache file MP3 theo ten user trong `data/voice_cache/` de phat tuc thi va dung duoc offline.
- Phat am thanh native tren Windows qua `winmm.dll` (MCI) khong mo cua so console, khong bi chan autoplay.
- Co fallback sang Windows SpeechSynthesizer (giong nu) neu lan dau khong co mang.
"""

from __future__ import annotations

import asyncio
import ctypes
from datetime import datetime, timezone
import getpass
import hashlib
import json
import logging
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import time

if os.name == "nt":
    from ctypes import wintypes
else:
    wintypes = None

ROOT_DIR = Path(__file__).resolve().parent
VOICE_CACHE_DIR = ROOT_DIR / "data" / "voice_cache"
DEFAULT_DB_PATH = ROOT_DIR / "data" / "local_playlist.db"
DEFAULT_GREETING_TEMPLATE = "Chào {name}, quay lại musicbox"

# Danh sach giong AI tieng Viet ho tro boi Microsoft Edge Neural TTS
AI_FEMALE_VOICE = "vi-VN-HoaiMyNeural"
AI_MALE_VOICE = "vi-VN-NamMinhNeural"
SUPPORTED_AI_VOICES = {AI_FEMALE_VOICE, AI_MALE_VOICE}
AI_VOICE_RATE = "+0%"
TTS_TIMEOUT_SECONDS = 12.0

if os.name == "nt" and hasattr(ctypes, "WinDLL"):
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _winmm = ctypes.WinDLL("winmm", use_last_error=True)

    _kernel32.GetShortPathNameW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
    _kernel32.GetShortPathNameW.restype = wintypes.DWORD

    _winmm.mciSendStringW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.LPWSTR,
        wintypes.UINT,
        wintypes.HANDLE,
    ]
    _winmm.mciSendStringW.restype = wintypes.DWORD
else:
    _kernel32 = None
    _winmm = None


def get_windows_username() -> str:
    """Lay ten user Windows hien tai lam gia tri du phong khi chua dang nhap trong app."""
    env_name = (os.environ.get("USERNAME") or "").strip()
    if env_name:
        return env_name
    try:
        return (getpass.getuser() or "").strip()
    except Exception:
        return ""


def resolve_display_name(app_username: str | None = None) -> str:
    """
    Chon ten user de doc trong cau chao theo thu tu uu tien:
    1. Ten tai khoan dang dang nhap trong app Music.
    2. Ten user Windows cua may.
    3. Mac dinh 'bạn'.
    """
    cleaned_app = (app_username or "").strip()
    if cleaned_app:
        return cleaned_app

    win_user = get_windows_username()
    if win_user:
        return win_user

    return "bạn"


def build_greeting_text(app_username: str | None = None, template: str | None = None) -> str:
    """Tao cau thoai chao mung tu mau tuy chinh (ho tro bien {name} / {username})."""
    name = resolve_display_name(app_username)
    raw = (template if template is not None else DEFAULT_GREETING_TEMPLATE).strip()
    if not raw:
        raw = DEFAULT_GREETING_TEMPLATE
    return raw.replace("{name}", name).replace("{username}", name)


def format_edge_tts_rate(rate: float | str | None) -> str:
    """Chuyen he so toc do (0.5..2.0) sang chuoi % cua edge-tts (vi du 1.2 -> '+20%')."""
    if isinstance(rate, str) and rate.endswith("%"):
        return rate
    try:
        val = float(rate if rate is not None else 1.0)
    except (TypeError, ValueError):
        return AI_VOICE_RATE
    pct = max(-50, min(100, int(round((val - 1.0) * 100))))
    return f"{pct:+d}%"


def load_greeting_config_from_db(db_path: Path = DEFAULT_DB_PATH) -> dict | None:
    """Doc cau hinh loi chao (bat/tat, cau thoai, che do giong noi, file import) tu SQLite."""
    if not db_path.exists():
        return None
    try:
        conn = sqlite3.connect(str(db_path), timeout=2.0)
        try:
            row = conn.execute(
                "SELECT value FROM app_settings WHERE key = 'greeting_config'"
            ).fetchone()
            if row and row[0]:
                parsed = json.loads(row[0])
                if isinstance(parsed, dict):
                    return parsed
        finally:
            conn.close()
    except Exception:
        return None
    return None


def get_cache_file_path(
    text: str,
    voice: str = AI_FEMALE_VOICE,
    rate: str = AI_VOICE_RATE,
    cache_dir: Path = VOICE_CACHE_DIR,
) -> Path:
    """Tinh duong dan file MP3 cache on dinh theo noi dung cau thoai va giong doc."""
    digest = hashlib.sha256(f"{voice}|{rate}|{text}".encode("utf-8")).hexdigest()[:16]
    return cache_dir / f"greeting_{digest}.mp3"


def get_last_logged_in_username_from_db(db_path: Path = DEFAULT_DB_PATH) -> str | None:
    """
    Du phong: doc username cua phien dang nhap gan nhat con hieu luc trong SQLite local
    trong truong hop frontend chua kip goi cau noi JS -> Python.
    """
    if not db_path.exists():
        return None
    try:
        conn = sqlite3.connect(str(db_path), timeout=2.0)
        try:
            cur = conn.execute(
                """
                SELECT u.username, rt.expires_at
                FROM refresh_tokens rt
                JOIN users u ON u.id = rt.user_id
                WHERE rt.revoked = 0
                ORDER BY rt.id DESC
                LIMIT 10
                """
            )
            now = datetime.now(timezone.utc)
            for username, expires_at in cur.fetchall():
                if not username:
                    continue
                if expires_at:
                    try:
                        exp_dt = datetime.fromisoformat(str(expires_at))
                        if exp_dt.tzinfo is None:
                            exp_dt = exp_dt.replace(tzinfo=timezone.utc)
                        if exp_dt < now:
                            continue
                    except ValueError:
                        pass
                return str(username).strip()
        finally:
            conn.close()
    except Exception:
        return None
    return None


async def _synthesize_edge_tts_async(text: str, out_path: Path, voice: str, rate: str) -> None:
    """Tao file MP3 bang Microsoft Edge Neural TTS voi ghi tam atomic."""
    import edge_tts

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        communicator = edge_tts.Communicate(text=text, voice=voice, rate=rate)
        await asyncio.wait_for(communicator.save(str(tmp_path)), timeout=TTS_TIMEOUT_SECONDS)
        if not tmp_path.exists() or tmp_path.stat().st_size < 512:
            raise RuntimeError("File am thanh AI tao ra bi rong hoac khong hop le")
        os.replace(tmp_path, out_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def ensure_greeting_audio(
    text: str,
    voice: str = AI_FEMALE_VOICE,
    rate: str = AI_VOICE_RATE,
    cache_dir: Path = VOICE_CACHE_DIR,
    logger: logging.Logger | None = None,
) -> Path | None:
    """
    Tra ve duong dan file MP3 cho cau chao:
    - Neu da co trong cache -> tra ve ngay lap tuc (khong can mang).
    - Neu chua co -> goi edge-tts tao file MP3 va luu cache.
    """
    cache_path = get_cache_file_path(text=text, voice=voice, rate=rate, cache_dir=cache_dir)
    if cache_path.exists() and cache_path.stat().st_size >= 512:
        return cache_path

    try:
        asyncio.run(_synthesize_edge_tts_async(text=text, out_path=cache_path, voice=voice, rate=rate))
        return cache_path
    except Exception as exc:
        if logger:
            logger.warning("Khong the tao giong AI edge-tts (%s), se thu fallback offline.", exc)
        return None


def _to_windows_short_path(path: Path) -> str:
    """Chuyen duong dan co khoang trang/Unicode sang dang 8.3 neu Windows ho tro."""
    raw = str(path.resolve())
    buf_len = _kernel32.GetShortPathNameW(raw, None, 0)
    if buf_len <= 0:
        return raw
    buf = ctypes.create_unicode_buffer(buf_len + 1)
    written = _kernel32.GetShortPathNameW(raw, buf, buf_len + 1)
    return buf.value if written > 0 and buf.value else raw


def _mci_command(cmd: str) -> tuple[int, str]:
    """Gui 1 lenh den Windows MCI (winmm.dll) va tra ve (error_code, response_text)."""
    buf = ctypes.create_unicode_buffer(256)
    rc = int(_winmm.mciSendStringW(cmd, buf, 255, None))
    return rc, buf.value


def play_mp3_windows(
    mp3_path: Path,
    *,
    volume: int | None = None,
    alias: str | None = None,
    stop_event: threading.Event | None = None,
    logger: logging.Logger | None = None,
) -> bool:
    """
    Phat file MP3 tren Windows bang Win32 MCI (chay ngam, khong cua so console).
    - `volume`: tu 0..1000 (de None se giu am luong mac dinh 1000).
    - Ho tro dung som neu `stop_event` duoc bat (khi nguoi dung dong app).
    """
    if not mp3_path.exists():
        return False

    device_alias = alias or f"lpm_greet_{os.getpid()}_{threading.get_ident()}"
    candidate_paths = [str(mp3_path.resolve())]
    short_path = _to_windows_short_path(mp3_path)
    if short_path not in candidate_paths:
        candidate_paths.append(short_path)

    opened = False
    try:
        last_rc = -1
        for path_str in candidate_paths:
            rc, _ = _mci_command(f'open "{path_str}" type mpegvideo alias {device_alias}')
            last_rc = rc
            if rc == 0:
                opened = True
                break

        if not opened:
            if logger:
                logger.warning("MCI khong the mo file am thanh %s (rc=%s)", mp3_path, last_rc)
            return False

        if volume is not None:
            clamped = max(0, min(1000, int(volume)))
            _mci_command(f"setaudio {device_alias} volume to {clamped}")

        if stop_event is None:
            rc, _ = _mci_command(f"play {device_alias} wait")
            return rc == 0

        # Phat khong chan va theo doi trang thai de dung ngay neu nguoi dung tat ung dung
        rc, _ = _mci_command(f"play {device_alias}")
        if rc != 0:
            return False

        while not stop_event.is_set():
            rc_mode, mode = _mci_command(f"status {device_alias} mode")
            if rc_mode != 0 or mode.strip().lower() != "playing":
                break
            stop_event.wait(0.1)

        if stop_event.is_set():
            _mci_command(f"stop {device_alias}")
        return True
    except Exception as exc:
        if logger:
            logger.warning("Loi khi phat am thanh MCI: %s", exc)
        return False
    finally:
        if opened:
            _mci_command(f"close {device_alias}")


def speak_fallback_windows_sapi(text: str, logger: logging.Logger | None = None) -> bool:
    """
    Fallback offline dung Windows System.Speech (chon giong nu) neu chua co file cache
    va may dang mat mang khong goi duoc edge-tts.
    """
    try:
        safe_text = text.replace("'", "''")
        ps_script = (
            "Add-Type -AssemblyName System.Speech; "
            "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
            "$s.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::Female); "
            f"$s.Speak('{safe_text}');"
        )
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        res = subprocess.run(
            ["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps_script],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
            creationflags=creationflags,
            check=False,
        )
        return res.returncode == 0
    except Exception as exc:
        if logger:
            logger.warning("Fallback SAPI khong kha dung: %s", exc)
        return False


def _play_imported_voice(
    voice_file_path: str,
    *,
    volume: int | None = None,
    stop_event: threading.Event | None = None,
    logger: logging.Logger | None = None,
) -> bool:
    """Phat file giong noi da import tu Storage (local hoac R2) bang Windows MCI."""
    ext = Path(voice_file_path).suffix.lower()
    if ext not in (".mp3", ".wav", ".m4a"):
        return False

    try:
        from backend.storage import storage as app_storage

        if app_storage.backend == "local":
            local_file = app_storage._resolve_local_path(voice_file_path)
            if local_file.exists():
                return play_mp3_windows(local_file, volume=volume, stop_event=stop_event, logger=logger)
            return False

        # Neu luu tren Cloudflare R2 -> tai tam vao file roi phat va xoa ngay
        data = app_storage.read_bytes(voice_file_path)
        if not data:
            return False
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tf:
                tf.write(data)
                tmp_path = Path(tf.name)
            return play_mp3_windows(tmp_path, volume=volume, stop_event=stop_event, logger=logger)
        finally:
            if tmp_path and tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
    except Exception as exc:
        if logger:
            logger.warning("Khong the phat file giong noi import bang MCI: %s", exc)
        return False


def speak_greeting(
    app_username: str | None = None,
    *,
    cache_dir: Path = VOICE_CACHE_DIR,
    volume: int | None = None,
    stop_event: threading.Event | None = None,
    logger: logging.Logger | None = None,
    db_path: Path = DEFAULT_DB_PATH,
) -> bool:
    """Tao (hoac lay cache) va phat cau thoai chao mung (tuan thu bat/tat, cau thoai va giong noi import)."""
    cfg = load_greeting_config_from_db(db_path)
    if cfg is not None:
        if cfg.get("enabled") is False:
            if logger:
                logger.info("Loi chao khoi dong dang tat trong Cai dat -> bo qua.")
            return False

        if cfg.get("voice_mode") == "audio" and cfg.get("voice_file_path"):
            if _play_imported_voice(
                str(cfg["voice_file_path"]),
                volume=volume,
                stop_event=stop_event,
                logger=logger,
            ):
                return True
            # Neu dinh dang file import khong phat duoc bang MCI (ogg/webm/flac) -> nhuong WebView <audio>
            return False

    template = (cfg.get("message") if isinstance(cfg, dict) else None)
    text = build_greeting_text(app_username, template=template)

    raw_voice = str(cfg.get("tts_voice_name") or "").strip() if isinstance(cfg, dict) else ""
    ai_voice = raw_voice if raw_voice in SUPPORTED_AI_VOICES else AI_FEMALE_VOICE
    ai_rate = format_edge_tts_rate(cfg.get("tts_rate") if isinstance(cfg, dict) else 1.0)

    if logger:
        logger.info("Chuan bi doc loi chao AI (%s): %s", ai_voice, text)

    mp3_path = ensure_greeting_audio(
        text=text, voice=ai_voice, rate=ai_rate, cache_dir=cache_dir, logger=logger
    )
    if stop_event is not None and stop_event.is_set():
        return False

    if mp3_path is not None:
        if play_mp3_windows(mp3_path, volume=volume, stop_event=stop_event, logger=logger):
            return True

    if stop_event is not None and stop_event.is_set():
        return False

    # Chi chay fallback SAPI khi khong yeu cau tat tieng (volume != 0)
    if volume == 0:
        return False
    return speak_fallback_windows_sapi(text, logger=logger)


class StartupGreetingController:
    """
    Dieu phoi loi chao AI luc mo app:
    - Dam bao chi doc DUY NHAT 1 lan moi lan khoi dong ung dung desktop.
    - Uu tien nhan username chinh xac tu frontend (qua pywebview js_api).
    - Co hen gio du phong (fallback timer) phong truong hop frontend tai cham.
    """

    def __init__(
        self,
        logger: logging.Logger | None = None,
        cache_dir: Path = VOICE_CACHE_DIR,
        db_path: Path = DEFAULT_DB_PATH,
    ) -> None:
        self._logger = logger
        self._cache_dir = cache_dir
        self._db_path = db_path
        self._lock = threading.Lock()
        self._triggered = False
        self._stop_event = threading.Event()
        self._fallback_timer: threading.Timer | None = None
        self._worker_thread: threading.Thread | None = None

    @property
    def triggered(self) -> bool:
        with self._lock:
            return self._triggered

    def trigger(self, username: str | None = None, source: str = "frontend") -> bool:
        """Kich hoat doc loi chao AI 1 lan duy nhat tren luong nen."""
        with self._lock:
            if self._triggered or self._stop_event.is_set():
                return False
            self._triggered = True
            timer = self._fallback_timer
            self._fallback_timer = None

        if timer is not None:
            timer.cancel()

        cleaned = (username or "").strip() or None
        if self._logger:
            self._logger.info("Kich hoat loi chao AI tu '%s' (user=%s)", source, cleaned or "<fallback>")

        def _worker() -> None:
            try:
                speak_greeting(
                    app_username=cleaned,
                    cache_dir=self._cache_dir,
                    stop_event=self._stop_event,
                    logger=self._logger,
                    db_path=self._db_path,
                )
            except Exception as exc:
                if self._logger:
                    self._logger.warning("Khong the phat loi chao khoi dong: %s", exc)

        self._worker_thread = threading.Thread(
            target=_worker, name="MusicboxWelcomeVoice", daemon=True
        )
        self._worker_thread.start()
        return True

    def schedule_fallback(self, delay_seconds: float = 3.5) -> None:
        """Hen gio du phong neu frontend khong goi bridge trong vai giay dau."""
        with self._lock:
            if self._triggered or self._stop_event.is_set() or self._fallback_timer is not None:
                return

            def _on_timeout() -> None:
                fallback_user = get_last_logged_in_username_from_db(self._db_path)
                self.trigger(username=fallback_user, source="fallback_timer")

            timer = threading.Timer(delay_seconds, _on_timeout)
            timer.daemon = True
            self._fallback_timer = timer
            timer.start()

    def shutdown(self) -> None:
        """Dung timer va ngat am thanh gon gang khi dong cua so ung dung."""
        self._stop_event.set()
        with self._lock:
            timer = self._fallback_timer
            self._fallback_timer = None
        if timer is not None:
            timer.cancel()
        if self._worker_thread is not None and self._worker_thread.is_alive():
            self._worker_thread.join(timeout=1.0)
