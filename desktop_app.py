"""
Trinh khoi chay ung dung desktop doc lap cho Local Playlist Music.
- Nhung truc tiep FastAPI (uvicorn) chay ngam tai local, khong can mo trinh duyet web.
- Hien thi giao dien trong cua so native Windows (Edge WebView2 qua pywebview).
- Tu dong luu phien dang nhap (localStorage), ho tro icon rieng, dark titlebar,
  va co che single-instance (click lai icon se focus cua so dang mo).
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import logging
import os
from pathlib import Path
import socket
import sys
import threading
import time
import traceback
from urllib.error import URLError
from urllib.request import urlopen

# 1. Dam bao thu muc goc du an luon dung khi chay tu shortcut Desktop
ROOT_DIR = Path(__file__).resolve().parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))
os.chdir(ROOT_DIR)

APP_TITLE = "Local Playlist Music"
APP_USER_MODEL_ID = "LocalPlaylistMusic.DesktopApp.1"
MUTEX_NAME = "Local\\LocalPlaylistMusic_DesktopApp_SingleInstance"

DATA_DIR = ROOT_DIR / "data"
ASSETS_DIR = ROOT_DIR / "assets"
ICON_ICO_PATH = ASSETS_DIR / "app_icon.ico"
WEBVIEW_PROFILE_DIR = DATA_DIR / "webview_profile"
LOG_FILE_PATH = DATA_DIR / "desktop_app.log"

# Win32 API bindings chuan 64-bit (tranh loi tran con tro HANDLE/HWND)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_user32 = ctypes.WinDLL("user32", use_last_error=True)
_shell32 = ctypes.WinDLL("shell32", use_last_error=True)
_dwmapi = ctypes.WinDLL("dwmapi", use_last_error=True)

_kernel32.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
_kernel32.CreateMutexW.restype = wintypes.HANDLE
_kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
_kernel32.CloseHandle.restype = wintypes.BOOL

_user32.MessageBoxW.argtypes = [wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.UINT]
_user32.MessageBoxW.restype = ctypes.c_int
_user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
_user32.FindWindowW.restype = wintypes.HWND
_user32.IsIconic.argtypes = [wintypes.HWND]
_user32.IsIconic.restype = wintypes.BOOL
_user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
_user32.ShowWindow.restype = wintypes.BOOL
_user32.SetForegroundWindow.argtypes = [wintypes.HWND]
_user32.SetForegroundWindow.restype = wintypes.BOOL
_user32.LoadImageW.argtypes = [
    wintypes.HINSTANCE,
    wintypes.LPCWSTR,
    wintypes.UINT,
    ctypes.c_int,
    ctypes.c_int,
    wintypes.UINT,
]
_user32.LoadImageW.restype = wintypes.HANDLE
_user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
_user32.SendMessageW.restype = ctypes.c_ssize_t
_user32.SetWindowPos.argtypes = [
    wintypes.HWND,
    wintypes.HWND,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_int,
    wintypes.UINT,
]
_user32.SetWindowPos.restype = wintypes.BOOL

_shell32.SetCurrentProcessExplicitAppUserModelID.argtypes = [wintypes.LPCWSTR]
_shell32.SetCurrentProcessExplicitAppUserModelID.restype = ctypes.c_long

_dwmapi.DwmSetWindowAttribute.argtypes = [
    wintypes.HWND,
    wintypes.DWORD,
    wintypes.LPCVOID,
    wintypes.DWORD,
]
_dwmapi.DwmSetWindowAttribute.restype = ctypes.c_long


def setup_windowless_io_and_logging() -> logging.Logger:
    """
    Khi chay bang pythonw.exe (khong co console), sys.stdout va sys.stderr la None.
    Chuyen huong sang file log trong data/ de uvicorn va Python khong bi loi isatty().
    """
    DATA_DIR.mkdir(parents=True, exist_ok=True)

    # Cat bot file log neu qua 2MB
    if LOG_FILE_PATH.exists() and LOG_FILE_PATH.stat().st_size > 2 * 1024 * 1024:
        try:
            LOG_FILE_PATH.unlink()
        except OSError:
            pass

    if sys.stdout is None or sys.stderr is None:
        log_stream = open(LOG_FILE_PATH, "a", encoding="utf-8", buffering=1)
        if sys.stdout is None:
            sys.stdout = log_stream
        if sys.stderr is None:
            sys.stderr = log_stream

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        handlers=[logging.FileHandler(LOG_FILE_PATH, encoding="utf-8")],
        force=True,
    )
    return logging.getLogger("desktop_app")


def show_error_dialog(message: str, title: str = APP_TITLE) -> None:
    """Hien thi hop thoai loi Windows neu ung dung khong the khoi dong."""
    try:
        _user32.MessageBoxW(None, message, title, 0x10)  # MB_ICONERROR
    except Exception:
        pass


def set_windows_app_id() -> None:
    """Dat AppUserModelID de thanh Taskbar Windows hien dung icon rieng cua app."""
    try:
        _shell32.SetCurrentProcessExplicitAppUserModelID(APP_USER_MODEL_ID)
    except Exception:
        pass


def acquire_single_instance_mutex():
    """
    Khoa single-instance bang Windows Named Mutex.
    Neu app da chay san -> dua cua so cu len phia truoc va tra ve None.
    """
    ERROR_ALREADY_EXISTS = 183
    mutex_handle = _kernel32.CreateMutexW(None, False, MUTEX_NAME)
    if not mutex_handle:
        return None

    if ctypes.get_last_error() == ERROR_ALREADY_EXISTS:
        _kernel32.CloseHandle(mutex_handle)
        hwnd = _user32.FindWindowW(None, APP_TITLE)
        if hwnd:
            SW_RESTORE = 9
            if _user32.IsIconic(hwnd):
                _user32.ShowWindow(hwnd, SW_RESTORE)
            _user32.SetForegroundWindow(hwnd)
        return None

    return mutex_handle


def is_health_ok(host: str, port: int, timeout: float = 0.5) -> bool:
    """Kiem tra FastAPI local server da san sang phan hoi /api/health chua."""
    url = f"http://{host}:{port}/api/health"
    try:
        with urlopen(url, timeout=timeout) as resp:
            if resp.status == 200:
                body = resp.read().decode("utf-8", errors="ignore")
                return '"status":"ok"' in body.replace(" ", "")
    except (URLError, OSError):
        return False
    return False


def is_port_free(host: str, port: int) -> bool:
    """Kiem tra cong local co dang trong de bind server khong."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((host, port))
            return True
        except OSError:
            return False


def pick_free_port(host: str) -> int:
    """Lay 1 cong trong ngau nhien tren loopback neu cong mac dinh bi app khac chiem."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


def apply_windows_window_polish(window_title: str, icon_path: Path, logger: logging.Logger) -> None:
    """
    Ap dung Dark Title Bar (Windows 10/11) va gan lai Win32 WM_SETICON
    de tieu de & thanh tac vu dong bo voi giao dien Dark Minimalist.
    """
    try:
        hwnd = None
        for _ in range(40):
            hwnd = _user32.FindWindowW(None, window_title)
            if hwnd:
                break
            time.sleep(0.1)

        if not hwnd:
            return

        # Bat Immersive Dark Mode cho thanh tieu de (Windows 11 / Windows 10 20H1+)
        dark_val = ctypes.c_int(1)
        for attr in (20, 19):  # DWMWA_USE_IMMERSIVE_DARK_MODE
            _dwmapi.DwmSetWindowAttribute(
                hwnd, attr, ctypes.byref(dark_val), ctypes.sizeof(dark_val)
            )

        # Gan mau nen thanh tieu de den (#000000) tren Windows 11 (attr 35 = DWMWA_CAPTION_COLOR)
        caption_color = ctypes.c_int(0x00000000)
        _dwmapi.DwmSetWindowAttribute(
            hwnd, 35, ctypes.byref(caption_color), ctypes.sizeof(caption_color)
        )

        # Gan Win32 icon (Small + Big) cho cua so & Alt-Tab
        if icon_path.exists():
            IMAGE_ICON = 1
            LR_LOADFROMFILE = 0x0010
            WM_SETICON = 0x0080
            ICON_SMALL = 0
            ICON_BIG = 1

            hicon_big = _user32.LoadImageW(None, str(icon_path), IMAGE_ICON, 256, 256, LR_LOADFROMFILE)
            hicon_small = _user32.LoadImageW(None, str(icon_path), IMAGE_ICON, 32, 32, LR_LOADFROMFILE)
            if hicon_big:
                _user32.SendMessageW(hwnd, WM_SETICON, ICON_BIG, hicon_big)
            if hicon_small:
                _user32.SendMessageW(hwnd, WM_SETICON, ICON_SMALL, hicon_small)

        # Cap nhat lai khung cua so de ap dung ngay lap tuc
        SWP_NOMOVE = 0x0002
        SWP_NOSIZE = 0x0001
        SWP_NOZORDER = 0x0004
        SWP_FRAMECHANGED = 0x0020
        _user32.SetWindowPos(
            hwnd, None, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED
        )
    except Exception as exc:
        logger.warning("Khong the ap dung dark titlebar/icon Win32: %s", exc)


class EmbeddedBackendServer:
    """Quan ly vong doi FastAPI server chay ngam trong cung tien trinh desktop."""

    def __init__(self, host: str, port: int, logger: logging.Logger) -> None:
        self.host = host
        self.port = port
        self.logger = logger
        self.server = None
        self.thread: threading.Thread | None = None
        self.startup_error: BaseException | None = None
        self.owns_server = False

    def start(self) -> str:
        """Khoi dong server local (hoac dung lai server Local Playlist dang chay san)."""
        connect_host = "127.0.0.1" if self.host in ("0.0.0.0", "::", "") else self.host

        # Neu server Local Playlist Music da chay san o cong nay -> dung truc tiep
        if is_health_ok(connect_host, self.port):
            self.logger.info("Su dung server local dang chay tai http://%s:%s", connect_host, self.port)
            self.owns_server = False
            return f"http://{connect_host}:{self.port}"

        # Neu cong mac dinh dang bi ung dung khac chiem -> tu dong chon cong trong
        bind_port = self.port
        if not is_port_free(connect_host, bind_port):
            bind_port = pick_free_port(connect_host)
            self.logger.warning(
                "Cong %s dang ban, chuyen sang cong local trong %s", self.port, bind_port
            )

        import uvicorn
        from backend.main import app as fastapi_app

        config = uvicorn.Config(
            app=fastapi_app,
            host=connect_host,
            port=bind_port,
            log_config=None,
            access_log=False,
            timeout_graceful_shutdown=2,
        )
        server = uvicorn.Server(config)
        # Tat signal handler cua uvicorn vi dang chay trong background thread
        server.install_signal_handlers = lambda: None

        self.server = server
        self.port = bind_port
        self.owns_server = True

        def _run_server() -> None:
            try:
                server.run()
            except BaseException as exc:  # pragma: no cover
                self.startup_error = exc
                self.logger.exception("Loi khi chay FastAPI server nhung: %s", exc)

        self.thread = threading.Thread(target=_run_server, name="LocalPlaylistServer", daemon=True)
        self.thread.start()

        # Cho server san sang (toi da 15 giay)
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            if self.startup_error is not None:
                raise RuntimeError(f"Khong the khoi dong server local: {self.startup_error}")
            if is_health_ok(connect_host, bind_port, timeout=0.3):
                self.logger.info("FastAPI server nhung da san sang tai http://%s:%s", connect_host, bind_port)
                return f"http://{connect_host}:{bind_port}"
            time.sleep(0.05)

        raise TimeoutError(f"Server local tai http://{connect_host}:{bind_port} phan hoi qua cham.")

    def stop(self) -> None:
        """Tat gon server khi dong cua so ung dung."""
        if self.owns_server and self.server is not None:
            self.logger.info("Dang tat FastAPI server nhung...")
            self.server.should_exit = True
            if self.thread is not None and self.thread.is_alive():
                self.thread.join(timeout=3.0)


from desktop_voice import StartupGreetingController


class DesktopBridge:
    """Cau noi JS <-> Python cho cua so pywebview (khong chan giao dien)."""

    def __init__(self, greeting_controller: StartupGreetingController) -> None:
        # Dung tien to '_' de pywebview khong serialize doi tuong Python noi bo sang JS
        self._greeting = greeting_controller

    def trigger_startup_greeting(self, username: str = "") -> dict[str, bool]:
        """Nhan ten user dang dang nhap tu frontend va doc loi chao AI giong nu 1 lan."""
        started = self._greeting.trigger(username=username, source="frontend")
        return {"triggered": started}


def main() -> int:
    logger = setup_windowless_io_and_logging()
    set_windows_app_id()

    mutex_handle = acquire_single_instance_mutex()
    if mutex_handle is None:
        logger.info("Ung dung da duoc mo truoc do -> focus cua so hien tai.")
        return 0

    backend_server: EmbeddedBackendServer | None = None
    greeting_controller = StartupGreetingController(logger=logger)
    try:
        from backend.config import settings
        import webview

        backend_server = EmbeddedBackendServer(settings.app_host, settings.app_port, logger)
        app_url = backend_server.start()

        WEBVIEW_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
        webview.settings["ALLOW_DOWNLOADS"] = True
        webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True

        desktop_bridge = DesktopBridge(greeting_controller)
        webview.create_window(
            title=APP_TITLE,
            url=app_url,
            js_api=desktop_bridge,
            width=1280,
            height=820,
            min_size=(900, 600),
            resizable=True,
            background_color="#000000",
            text_select=True,
        )

        def _on_started() -> None:
            apply_windows_window_polish(APP_TITLE, ICON_ICO_PATH, logger)
            # Du phong: neu frontend khong kip goi bridge trong 3.5s, tu dong chao theo DB/Windows
            greeting_controller.schedule_fallback(delay_seconds=3.5)

        icon_arg = str(ICON_ICO_PATH) if ICON_ICO_PATH.exists() else None
        webview.start(
            func=_on_started,
            gui="edgechromium",
            private_mode=False,
            storage_path=str(WEBVIEW_PROFILE_DIR),
            icon=icon_arg,
            debug=False,
        )
        return 0
    except Exception as exc:
        logger.error("Loi nghiem trong khi mo Local Playlist Music:\n%s", traceback.format_exc())
        show_error_dialog(
            f"Không thể mở {APP_TITLE}.\n\nChi tiết: {exc}\n\nXem log tại:\n{LOG_FILE_PATH}"
        )
        return 1
    finally:
        greeting_controller.shutdown()
        if backend_server is not None:
            backend_server.stop()
        try:
            _kernel32.CloseHandle(mutex_handle)
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
