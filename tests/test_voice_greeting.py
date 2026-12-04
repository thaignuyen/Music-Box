"""
Bo kiem thu cho module giong noi AI chao mung khi mo ung dung desktop (desktop_voice.py).
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
import sqlite3
import threading
from unittest.mock import patch

import desktop_voice as dv


def test_resolve_display_name_priority():
    """Uu tien username trong app -> username Windows -> 'bạn'."""
    with patch.object(dv, "get_windows_username", return_value="DatNG"):
        assert dv.resolve_display_name("ngthai06") == "ngthai06"
        assert dv.resolve_display_name("  ngthai06  ") == "ngthai06"
        assert dv.resolve_display_name("") == "DatNG"
        assert dv.resolve_display_name(None) == "DatNG"

    with patch.object(dv, "get_windows_username", return_value=""):
        assert dv.resolve_display_name(None) == "bạn"


def test_build_greeting_text_exact_format():
    """Kiem tra cau thoai chao mung dung format 'Chào <tên user>, quay lại musicbox'."""
    assert dv.build_greeting_text("ngthai06") == "Chào ngthai06, quay lại musicbox"
    with patch.object(dv, "get_windows_username", return_value="DatNG"):
        assert dv.build_greeting_text("") == "Chào DatNG, quay lại musicbox"


def test_ensure_greeting_audio_uses_existing_cache(tmp_path: Path):
    """Neu file MP3 cache da ton tai va hop le thi tra ve ngay, khong goi lai edge-tts."""
    text = "Chào ngthai06, quay lại musicbox"
    cached = dv.get_cache_file_path(text, cache_dir=tmp_path)
    cached.parent.mkdir(parents=True, exist_ok=True)
    cached.write_bytes(b"ID3" + b"\x00" * 1024)

    with patch.object(dv, "_synthesize_edge_tts_async") as mock_synth:
        result = dv.ensure_greeting_audio(text, cache_dir=tmp_path)
        assert result == cached
        mock_synth.assert_not_called()


def test_get_last_logged_in_username_from_db(tmp_path: Path):
    """Doc dung username dang dang nhap gan nhat con han va chua bi thu hoi."""
    db_file = tmp_path / "test.db"
    conn = sqlite3.connect(str(db_file))
    conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT)")
    conn.execute(
        "CREATE TABLE refresh_tokens (id INTEGER PRIMARY KEY, user_id INTEGER, expires_at TEXT, revoked INTEGER)"
    )
    conn.execute("INSERT INTO users VALUES (1, 'old_user'), (2, 'ngthai06')")
    future = (datetime.now(timezone.utc) + timedelta(days=5)).isoformat()
    past = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
    conn.execute("INSERT INTO refresh_tokens VALUES (1, 1, ?, 0)", (future,))
    conn.execute("INSERT INTO refresh_tokens VALUES (2, 2, ?, 0)", (future,))
    # Token moi nhat da bi revoke va token da het han phai bi bo qua
    conn.execute("INSERT INTO refresh_tokens VALUES (3, 1, ?, 1)", (future,))
    conn.execute("INSERT INTO refresh_tokens VALUES (4, 1, ?, 0)", (past,))
    conn.commit()
    conn.close()

    assert dv.get_last_logged_in_username_from_db(db_file) == "ngthai06"


def test_startup_greeting_controller_runs_only_once(tmp_path: Path):
    """Dam bao loi chao AI chi phat duy nhat 1 lan moi lan mo ung dung."""
    called = []
    done = threading.Event()

    def fake_speak(app_username=None, **_kwargs):
        called.append(app_username)
        done.set()
        return True

    controller = dv.StartupGreetingController(cache_dir=tmp_path)
    with patch.object(dv, "speak_greeting", side_effect=fake_speak):
        assert controller.trigger(username="ngthai06", source="frontend") is True
        assert controller.trigger(username="ngthai06", source="fallback_timer") is False
        assert done.wait(timeout=2.0)

    controller.shutdown()
    assert called == ["ngthai06"]


def test_desktop_voice_respects_custom_template_and_disabled_toggle(tmp_path: Path):
    """Kiem tra desktop_voice doc cau hinh tu bang app_settings (bat/tat & cau thoai tuy chinh)."""
    import json

    db_file = tmp_path / "greeting.db"
    conn = sqlite3.connect(str(db_file))
    conn.execute("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)")

    # 1. Tat loi chao -> speak_greeting phai bo qua va tra ve False
    conn.execute(
        "INSERT INTO app_settings VALUES ('greeting_config', ?, '2026-12-04T00:00:00Z')",
        (json.dumps({"enabled": False, "message": "Chào {name}!"}),),
    )
    conn.commit()

    with patch.object(dv, "ensure_greeting_audio") as mock_tts:
        assert dv.speak_greeting("ngthai06", cache_dir=tmp_path, db_path=db_file) is False
        mock_tts.assert_not_called()

    # 2. Bat loi chao + doi cau thoai tuy chinh + chon giong nam -> doc dung noi dung & giong moi
    conn.execute(
        "UPDATE app_settings SET value = ? WHERE key = 'greeting_config'",
        (
            json.dumps(
                {
                    "enabled": True,
                    "message": "Xin chào {name}, nghe nhạc vui nhé!",
                    "voice_mode": "tts",
                    "tts_voice_name": "vi-VN-NamMinhNeural",
                    "tts_rate": 1.2,
                }
            ),
        ),
    )
    conn.commit()
    conn.close()

    fake_mp3 = tmp_path / "out.mp3"
    fake_mp3.write_bytes(b"ID3" + b"\x00" * 600)

    with (
        patch.object(dv, "ensure_greeting_audio", return_value=fake_mp3) as mock_tts,
        patch.object(dv, "play_mp3_windows", return_value=True) as mock_play,
    ):
        assert dv.speak_greeting("ngthai06", cache_dir=tmp_path, db_path=db_file) is True
        mock_tts.assert_called_once()
        kwargs = mock_tts.call_args.kwargs
        assert kwargs["text"] == "Xin chào ngthai06, nghe nhạc vui nhé!"
        assert kwargs["voice"] == "vi-VN-NamMinhNeural"
        assert kwargs["rate"] == "+20%"
        mock_play.assert_called_once()

