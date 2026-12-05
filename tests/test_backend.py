"""
Bo kiem thu tu dong cho toan bo Backend Local Playlist Music:
- Database SQLite/SQLAlchemy + Adapter Cloudflare D1
- Storage Local + Adapter Cloudflare R2 + Chong Path Traversal
- Auth (Argon2, JWT Access/Refresh, Logout) + RBAC (User vs Admin)
- Album CRUD, Upload anh bia, Song Upload, Validate Magic Bytes & Quota 5GB
- HTTP Range Requests (206 Partial Content), bao ve file private & ben vung sau restart
"""

from io import BytesIO
import math
import struct
from unittest.mock import MagicMock, patch
import wave
from fastapi.testclient import TestClient
import pytest

from backend.config import Settings, settings
from backend.database import Database, convert_named_to_positional
import backend.database as db_mod
import backend.routers.admin as admin_router
import backend.routers.albums as albums_router
import backend.routers.auth as auth_router
import backend.routers.media as media_router
import backend.routers.songs as songs_router
import backend.main as main_mod
import backend.security as sec_mod
from backend.storage import StorageService
import backend.storage as storage_mod


def make_valid_wav(duration_sec: int = 1, freq: float = 440.0) -> bytes:
    """Tao file nhac WAV hop le (song sin 440Hz) trong bo nho de kiem thu upload & stream."""
    sample_rate = 8000
    num_samples = sample_rate * duration_sec
    buf = BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for i in range(num_samples):
            val = int(16000 * math.sin(2.0 * math.pi * freq * i / sample_rate))
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))
    return buf.getvalue()


def make_valid_png() -> bytes:
    """Tao file anh PNG 1x1 hop le (dung chuan magic bytes PNG)."""
    return (
        b"\x89PNG\r\n\x1a\n"
        b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"
        b"\x00\x00\x00\x0cIDATx\x9cc\xf8\x0f\x00\x00\x01\x01\x00\x05\x18\xd8N"
        b"\x00\x00\x00\x00IEND\xaeB`\x82"
    )


@pytest.fixture()
def test_env(tmp_path):
    """Tao moi truong DB SQLite tam va Storage tam tach biet cho moi test case."""
    db_file = tmp_path / "test_playlist.db"
    storage_dir = tmp_path / "storage"

    cfg = Settings(
        app_env="testing",
        app_host="127.0.0.1",
        app_port=8000,
        jwt_secret_key="test-secret-key-very-long-for-unit-tests-only",
        jwt_access_expire_minutes=30,
        jwt_refresh_expire_days=7,
        cors_origins=["http://localhost:8000"],
        db_backend="sqlalchemy",
        database_url=f"sqlite:///{db_file.as_posix()}",
        cf_account_id="",
        cf_api_token="",
        cf_d1_database_id="",
        storage_backend="local",
        local_storage_dir=storage_dir,
        max_storage_bytes=5 * 1024 * 1024 * 1024,
        max_audio_size_bytes=50 * 1024 * 1024,
        max_image_size_bytes=5 * 1024 * 1024,
        r2_account_id="",
        r2_access_key_id="",
        r2_secret_access_key="",
        r2_bucket_name="test-bucket",
        rate_limit_auth_per_min=100,
        rate_limit_api_per_min=500,
    )

    test_db = Database(cfg)
    test_db.init_schema()
    test_storage = StorageService(cfg)

    # Gan test_db va test_storage vao tat ca module dang dung chung
    modules_with_db = [db_mod, sec_mod, auth_router, albums_router, songs_router, media_router, admin_router, main_mod]
    modules_with_storage = [storage_mod, albums_router, songs_router, media_router, admin_router]

    old_dbs = [m.db for m in modules_with_db]
    old_storages = [m.storage for m in modules_with_storage]
    old_secret = settings.jwt_secret_key
    old_max_storage = settings.max_storage_bytes

    for m in modules_with_db:
        m.db = test_db
    for m in modules_with_storage:
        m.storage = test_storage
    settings.jwt_secret_key = cfg.jwt_secret_key
    settings.max_storage_bytes = cfg.max_storage_bytes
    sec_mod.rate_limiter.reset()

    client = TestClient(main_mod.app)
    yield client, cfg, test_db, test_storage

    # Khoi phuc lai trang thai goc sau khi test xong
    for m, old in zip(modules_with_db, old_dbs):
        m.db = old
    for m, old in zip(modules_with_storage, old_storages):
        m.storage = old
    settings.jwt_secret_key = old_secret
    settings.max_storage_bytes = old_max_storage
    if test_db.engine:
        test_db.engine.dispose()


def _bootstrap_admin_and_user(client: TestClient) -> tuple[str, str]:
    """Helper tao nhanh 1 Admin va 1 User da duoc Admin phe duyet cho cac test case nghiep vu."""
    r_admin = client.post(
        "/api/auth/setup-admin",
        json={"username": "admin_test", "email": "admin@test.local", "password": "AdminPassword123!"},
    )
    assert r_admin.status_code == 201
    admin_token = r_admin.json()["access_token"]

    r_user = client.post(
        "/api/auth/register",
        json={"username": "listener1", "email": "user@test.local", "password": "UserPass123!"},
    )
    assert r_user.status_code == 201
    user_id = r_user.json()["user"]["id"]

    # Phe duyet thanh vien qua API Admin roi dang nhap lay access_token
    r_app = client.put(
        f"/api/admin/members/{user_id}/approval",
        json={"status": "approved"},
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert r_app.status_code == 200

    r_login = client.post(
        "/api/auth/login",
        json={"identifier": "listener1", "password": "UserPass123!"},
    )
    assert r_login.status_code == 200
    user_token = r_login.json()["access_token"]
    client.cookies.clear()
    return admin_token, user_token


# ==========================================================
# 1. TEST DATABASE, D1 ADAPTER VA R2 STORAGE ADAPTER
# ==========================================================

def test_convert_named_to_positional_for_cloudflare_d1():
    """Kiem tra chuyen doi SQL :param -> ? cho Cloudflare D1 REST API."""
    sql = "SELECT * FROM songs WHERE title = :t AND artist = :a AND id = :t"
    pos_sql, values = convert_named_to_positional(sql, {"t": "Halo", "a": "Artist"})
    assert pos_sql == "SELECT * FROM songs WHERE title = ? AND artist = ? AND id = ?"
    assert values == ["Halo", "Artist", "Halo"]


def test_cloudflare_d1_http_adapter(tmp_path):
    """Kiem tra Database(db_backend='d1') goi dung endpoint Cloudflare D1 REST API."""
    cfg = Settings(
        app_env="testing",
        app_host="127.0.0.1",
        app_port=8000,
        jwt_secret_key="x" * 32,
        jwt_access_expire_minutes=30,
        jwt_refresh_expire_days=7,
        cors_origins=[],
        db_backend="d1",
        database_url="",
        cf_account_id="acc123",
        cf_api_token="tok456",
        cf_d1_database_id="db789",
        storage_backend="local",
        local_storage_dir=tmp_path,
        max_storage_bytes=5 * 1024**3,
        max_audio_size_bytes=50 * 1024**2,
        max_image_size_bytes=5 * 1024**2,
        r2_account_id="",
        r2_access_key_id="",
        r2_secret_access_key="",
        r2_bucket_name="",
        rate_limit_auth_per_min=20,
        rate_limit_api_per_min=180,
    )
    d1_db = Database(cfg)
    mock_resp = MagicMock(status_code=200)
    mock_resp.json.return_value = {
        "success": True,
        "result": [{"results": [{"id": 1, "title": "D1 Album"}], "meta": {"changes": 1}}],
    }

    with patch("backend.database.httpx.post", return_value=mock_resp) as mock_post:
        row = d1_db.fetch_one("SELECT * FROM albums WHERE id = :id", {"id": 1})
        assert row == {"id": 1, "title": "D1 Album"}
        called_url = mock_post.call_args.args[0]
        assert called_url == "https://api.cloudflare.com/client/v4/accounts/acc123/d1/database/db789/query"
        assert mock_post.call_args.kwargs["json"] == {
            "sql": "SELECT * FROM albums WHERE id = ?",
            "params": [1],
        }


def test_storage_path_traversal_blocked_and_r2_adapter(tmp_path):
    """Kiem tra chong path traversal va kiem tra goi S3 API dung endpoint Cloudflare R2."""
    cfg_local = Settings(
        app_env="testing",
        app_host="127.0.0.1",
        app_port=8000,
        jwt_secret_key="x" * 32,
        jwt_access_expire_minutes=30,
        jwt_refresh_expire_days=7,
        cors_origins=[],
        db_backend="sqlalchemy",
        database_url="sqlite:///:memory:",
        cf_account_id="",
        cf_api_token="",
        cf_d1_database_id="",
        storage_backend="local",
        local_storage_dir=tmp_path / "s",
        max_storage_bytes=5 * 1024**3,
        max_audio_size_bytes=50 * 1024**2,
        max_image_size_bytes=5 * 1024**2,
        r2_account_id="cfacc999",
        r2_access_key_id="ak",
        r2_secret_access_key="sk",
        r2_bucket_name="my-music-bucket",
        rate_limit_auth_per_min=20,
        rate_limit_api_per_min=180,
    )
    local_store = StorageService(cfg_local)
    for bad_key in ["../secret.txt", "/etc/passwd", "songs/../../evil.mp3", "other/12345678.mp3"]:
        with pytest.raises(ValueError):
            local_store.validate_key(bad_key)

    # Kiem tra R2 adapter goi dung endpoint S3 cua Cloudflare R2
    cfg_r2 = Settings(**{**cfg_local.__dict__, "storage_backend": "r2"})
    mock_s3 = MagicMock()
    mock_s3.head_object.return_value = {"ContentLength": 10}
    mock_body = MagicMock()
    mock_body.read.side_effect = [b"01234", b""]
    mock_s3.get_object.return_value = {"Body": mock_body}

    with patch("backend.storage.boto3.client", return_value=mock_s3) as mock_boto:
        r2_store = StorageService(cfg_r2)
        assert mock_boto.call_args.kwargs["endpoint_url"] == "https://cfacc999.r2.cloudflarestorage.com"
        r2_store.put_object("songs/abcdef123456.mp3", b"0123456789", "audio/mpeg")
        assert r2_store.get_size("songs/abcdef123456.mp3") == 10
        chunk = b"".join(r2_store.stream_range("songs/abcdef123456.mp3", 0, 4))
        assert chunk == b"01234"
        mock_s3.get_object.assert_called_with(
            Bucket="my-music-bucket", Key="songs/abcdef123456.mp3", Range="bytes=0-4"
        )


# ==========================================================
# 2. TEST AUTHENTICATION & RBAC
# ==========================================================

def test_auth_lifecycle_and_rbac(test_env):
    """Kiem tra dang ky, dang nhap, refresh token, logout va chan User goi API Admin."""
    client, _, _, _ = test_env

    # Ban dau chua co Admin
    assert client.get("/api/auth/status").json()["has_admin"] is False

    # Setup Admin lan dau thanh cong, lan 2 phai bi khoa 403
    r1 = client.post(
        "/api/auth/setup-admin",
        json={"username": "boss", "email": "boss@local.dev", "password": "StrongPassword99!"},
    )
    assert r1.status_code == 201
    assert client.get("/api/auth/status").json()["has_admin"] is True

    r2 = client.post(
        "/api/auth/setup-admin",
        json={"username": "hacker", "email": "h@local.dev", "password": "StrongPassword99!"},
    )
    assert r2.status_code == 403

    # Dang ky User thuong -> mac dinh cho Admin phe duyet (pending)
    reg = client.post(
        "/api/auth/register",
        json={"username": "nghe_nhac", "email": "u1@local.dev", "password": "UserPass99!"},
    )
    assert reg.status_code == 201
    reg_data = reg.json()
    assert reg_data["user"]["role"] == "user"
    assert reg_data["pending_approval"] is True

    # Truoc khi duoc duyet -> khong dang nhap duoc (403)
    pending_login = client.post(
        "/api/auth/login",
        json={"identifier": "nghe_nhac", "password": "UserPass99!"},
    )
    assert pending_login.status_code == 403

    # Admin duyet tai khoan thanh vien -> dang nhap thanh cong
    admin_token = r1.json()["access_token"]
    app_res = client.put(
        f"/api/admin/members/{reg_data['user']['id']}/approval",
        json={"status": "approved"},
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert app_res.status_code == 200

    login_ok = client.post(
        "/api/auth/login",
        json={"identifier": "nghe_nhac", "password": "UserPass99!"},
    )
    assert login_ok.status_code == 200
    user_data = login_ok.json()

    # User co tinh dang nhap qua cong Admin -> bi chan 403
    bad_role = client.post(
        "/api/auth/login",
        json={"identifier": "nghe_nhac", "password": "UserPass99!", "expected_role": "admin"},
    )
    assert bad_role.status_code == 403

    # Refresh token hoat dong, sau khi logout thi refresh bi thu hoi (401)
    ref_ok = client.post("/api/auth/refresh", json={"refresh_token": user_data["refresh_token"]})
    assert ref_ok.status_code == 200
    assert "access_token" in ref_ok.json()

    out = client.post("/api/auth/logout", json={"refresh_token": user_data["refresh_token"]})
    assert out.status_code == 200

    ref_revoked = client.post("/api/auth/refresh", json={"refresh_token": user_data["refresh_token"]})
    assert ref_revoked.status_code == 401

    # RBAC: Khach (401) va User (403) KHONG the goi API quan tri
    user_headers = {"Authorization": f"Bearer {user_data['access_token']}"}
    assert client.post("/api/albums", json={"title": "X", "artist": "Y"}).status_code == 401
    assert client.post("/api/albums", json={"title": "X", "artist": "Y"}, headers=user_headers).status_code == 403
    assert client.get("/api/admin/stats", headers=user_headers).status_code == 403


# ==========================================================
# 3. TEST ALBUM CRUD, SONG UPLOAD, VALIDATION & STREAMING 206
# ==========================================================

def test_album_song_upload_streaming_and_privacy(test_env):
    """Kiem tra tron quy trinh: Tao album -> Upload anh -> Upload nhac -> Stream 206 -> Chan private."""
    client, _, _, test_storage = test_env
    admin_token, user_token = _bootstrap_admin_and_user(client)
    admin_h = {"Authorization": f"Bearer {admin_token}"}
    user_h = {"Authorization": f"Bearer {user_token}"}

    # 1. Admin tao 1 album public va 1 album private
    pub_alb = client.post(
        "/api/albums",
        json={"title": "Lofi Chill", "artist": "Various", "description": "Nhac chill", "is_public": True},
        headers=admin_h,
    ).json()["album"]
    priv_alb = client.post(
        "/api/albums",
        json={"title": "Secret Vault", "artist": "Private", "is_public": False},
        headers=admin_h,
    ).json()["album"]

    # 2. Upload anh bia hop le & chan anh gia mao
    fake_img = client.post(
        f"/api/albums/{pub_alb['id']}/cover",
        files={"file": ("evil.png", b"not-a-real-png-content", "image/png")},
        headers=admin_h,
    )
    assert fake_img.status_code == 400

    ok_img = client.post(
        f"/api/albums/{pub_alb['id']}/cover",
        files={"file": ("cover.png", make_valid_png(), "image/png")},
        headers=admin_h,
    )
    assert ok_img.status_code == 200
    assert "cover_path" not in ok_img.json()["album"]
    cover_url = ok_img.json()["album"]["cover_url"]
    assert client.get(cover_url).status_code == 200

    # User thuong chi thay album public, khong truy cap duoc album private
    user_albums = client.get("/api/albums?include_private=true", headers=user_h).json()["albums"]
    assert len(user_albums) == 1
    assert user_albums[0]["id"] == pub_alb["id"]
    assert client.get(f"/api/albums/{priv_alb['id']}", headers=user_h).status_code == 403

    # 3. Upload bai hat WAV that & chan file gia mao
    fake_song = client.post(
        "/api/songs/upload",
        data={"title": "Fake", "artist": "Bad", "album_id": str(pub_alb["id"])},
        files={"file": ("hack.mp3", b"hello-this-is-plain-text-not-audio", "audio/mpeg")},
        headers=admin_h,
    )
    assert fake_song.status_code == 400

    wav_bytes = make_valid_wav(duration_sec=1)
    up_pub = client.post(
        "/api/songs/upload",
        data={"title": "Night Changes", "artist": "One Direction", "album_id": str(pub_alb["id"]), "is_public": "true"},
        files={"file": ("night.wav", wav_bytes, "audio/wav")},
        headers=admin_h,
    )
    assert up_pub.status_code == 201
    pub_song = up_pub.json()["song"]
    assert pub_song["duration"] == 1
    assert pub_song["file_format"] == "WAV"
    assert "file_path" not in pub_song  # Khong lo duong dan noi bo

    # Upload 1 bai private trong album private
    up_priv = client.post(
        "/api/songs/upload",
        data={"title": "Draft Demo", "artist": "Admin", "album_id": str(priv_alb["id"]), "is_public": "false"},
        files={"file": ("draft.wav", wav_bytes, "audio/wav")},
        headers=admin_h,
    )
    assert up_priv.status_code == 201
    priv_song = up_priv.json()["song"]

    # 4. Kiem tra HTTP Range Requests (206 Partial Content) de tua nhac
    r_range = client.get(f"/api/stream/{pub_song['id']}", headers={"Range": "bytes=0-1023"})
    assert r_range.status_code == 206
    assert r_range.headers["accept-ranges"] == "bytes"
    assert r_range.headers["content-range"] == f"bytes 0-1023/{len(wav_bytes)}"
    assert len(r_range.content) == 1024
    assert r_range.content == wav_bytes[:1024]

    # Khoang byte vuot gioi han -> 416
    r_bad_range = client.get(f"/api/stream/{pub_song['id']}", headers={"Range": "bytes=9999999-"})
    assert r_bad_range.status_code == 416

    # 5. Kiem tra quyen stream bai hat private
    assert client.get(f"/api/stream/{priv_song['id']}", headers=user_h).status_code == 403
    # Admin nghe thu qua ?token= (dung cho the <audio> HTML5) -> thanh cong 200
    assert client.get(f"/api/stream/{priv_song['id']}?token={admin_token}").status_code == 200

    # 6. Kiem tra tim kiem & thong ke Admin
    search_user = client.get("/api/search?q=Draft", headers=user_h).json()
    assert search_user["songs"] == []  # Khong lo bai private cho User

    search_ok = client.get("/api/search?q=Night", headers=user_h).json()
    assert len(search_ok["songs"]) == 1

    stats = client.get("/api/admin/stats", headers=admin_h).json()
    assert stats["albums"]["total"] == 2
    assert stats["songs"]["total"] == 2
    assert stats["storage"]["used_bytes"] == len(wav_bytes) * 2

    # 7. Kiem tra quota 5GB bi vuot nguong -> tra 507
    settings.max_storage_bytes = len(wav_bytes) * 2 + 10
    over_quota = client.post(
        "/api/songs/upload",
        data={"title": "Too Big", "artist": "Test"},
        files={"file": ("big.wav", wav_bytes, "audio/wav")},
        headers=admin_h,
    )
    assert over_quota.status_code == 507

    # 8. Kiem tra xu ly loi khi file vat ly bi mat khoi storage -> 404 ro rang
    row = songs_router.db.fetch_one("SELECT file_path FROM songs WHERE id = :id", {"id": pub_song["id"]})
    test_storage.delete_object(row["file_path"])
    assert client.get(f"/api/stream/{pub_song['id']}").status_code == 404


def test_data_persists_across_restart(test_env):
    """Kiem tra file nhac va metadata khong bi mat khi khoi dong lai server."""
    client, cfg, _, _ = test_env
    admin_token, _ = _bootstrap_admin_and_user(client)
    admin_h = {"Authorization": f"Bearer {admin_token}"}

    wav_bytes = make_valid_wav(duration_sec=1)
    song = client.post(
        "/api/songs/upload",
        data={"title": "Persistent Track", "artist": "Tester"},
        files={"file": ("persist.wav", wav_bytes, "audio/wav")},
        headers=admin_h,
    ).json()["song"]

    # Mo 1 ket noi Database & Storage moi hoan toan (mo phong restart server)
    fresh_db = Database(cfg)
    fresh_storage = StorageService(cfg)
    row = fresh_db.fetch_one("SELECT * FROM songs WHERE id = :id", {"id": song["id"]})
    assert row is not None
    assert fresh_storage.get_size(row["file_path"]) == len(wav_bytes)
    if fresh_db.engine:
        fresh_db.engine.dispose()


def test_update_delete_move_album_rate_limit_and_frontend_serving(test_env):
    """Kiem tra sua/xoa album & bai hat, doi album, an/hien, rate limit 429 va phuc vu frontend."""
    client, _, _, _ = test_env
    admin_token, user_token = _bootstrap_admin_and_user(client)
    admin_h = {"Authorization": f"Bearer {admin_token}"}
    user_h = {"Authorization": f"Bearer {user_token}"}

    # 1. Phuc vu trang chu HTML, CSS va JS thanh cong
    assert client.get("/").status_code == 200
    assert "Local Playlist" in client.get("/").text
    assert client.get("/css/style.css").status_code == 200
    assert client.get("/js/app.js").status_code == 200

    # 2. Tao 2 album, upload 1 bai hat vao album 1 -> doi sang album 2 -> an bai hat -> xoa album 2
    a1 = client.post("/api/albums", json={"title": "Album A", "artist": "Art A"}, headers=admin_h).json()["album"]
    a2 = client.post("/api/albums", json={"title": "Album B", "artist": "Art B"}, headers=admin_h).json()["album"]
    song = client.post(
        "/api/songs/upload",
        data={"title": "Track 1", "artist": "Art A", "album_id": str(a1["id"])},
        files={"file": ("t1.wav", make_valid_wav(1), "audio/wav")},
        headers=admin_h,
    ).json()["song"]

    # Doi ten, doi sang album 2 va an bai hat
    upd = client.put(
        f"/api/songs/{song['id']}",
        json={"title": "Track 1 Remix", "album_id": a2["id"], "is_public": False},
        headers=admin_h,
    )
    assert upd.status_code == 200
    assert upd.json()["song"]["album_id"] == a2["id"]
    assert upd.json()["song"]["is_public"] is False

    # User thuong khong con thay bai da an
    assert client.get("/api/songs", headers=user_h).json()["songs"] == []

    # Sua album 2 va xoa album 2 -> bai hat van ton tai voi album_id = None
    assert client.put(f"/api/albums/{a2['id']}", json={"title": "Album B2"}, headers=admin_h).status_code == 200
    assert client.delete(f"/api/albums/{a2['id']}", headers=admin_h).status_code == 200
    after_del = client.get(f"/api/songs/{song['id']}", headers=admin_h).json()["song"]
    assert after_del["album_id"] is None

    # Xoa bai hat -> khong con tim thay (404)
    assert client.delete(f"/api/songs/{song['id']}", headers=admin_h).status_code == 200
    assert client.get(f"/api/songs/{song['id']}", headers=admin_h).status_code == 404

    # 3. Kiem tra Rate Limiter chan spam login (429)
    old_limit = settings.rate_limit_auth_per_min
    try:
        settings.rate_limit_auth_per_min = 2
        sec_mod.rate_limiter.reset()
        client.post("/api/auth/login", json={"identifier": "x", "password": "y"})
        client.post("/api/auth/login", json={"identifier": "x", "password": "y"})
        r_limited = client.post("/api/auth/login", json={"identifier": "x", "password": "y"})
        assert r_limited.status_code == 429
    finally:
        settings.rate_limit_auth_per_min = old_limit
        sec_mod.rate_limiter.reset()


def test_url_import_downloads_uploads_and_permanently_deletes_temp(test_env, tmp_path):
    """
    Kiem tra tron quy trinh dan link nhac:
    - Chan SSRF (IP noi bo) va chan User thuong (403)
    - Tai file tu URL ve thu muc tam -> tu dong upload len kho -> xoa vinh vien file tam local
    - Khi file loi -> van xoa sach file tam local (khong de lai rac)
    """
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import threading
    import time
    import backend.url_importer as importer_mod

    client, _, _, _ = test_env
    admin_token, user_token = _bootstrap_admin_and_user(client)
    admin_h = {"Authorization": f"Bearer {admin_token}"}
    user_h = {"Authorization": f"Bearer {user_token}"}

    wav_bytes = make_valid_wav(duration_sec=1)

    class _MockAudioHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/good_song.wav":
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav_bytes)))
                self.end_headers()
                self.wfile.write(wav_bytes)
            elif self.path == "/fake_audio.mp3":
                bad = b"plain-text-spoofing-an-mp3-file"
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Content-Length", str(len(bad)))
                self.end_headers()
                self.wfile.write(bad)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *_args):
            pass

    server = HTTPServer(("127.0.0.1", 0), _MockAudioHandler)
    port = server.server_address[1]
    srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
    srv_thread.start()

    temp_root = tmp_path / "temp_dl"
    old_root = importer_mod.TEMP_DOWNLOAD_ROOT
    old_allow = importer_mod.ALLOW_PRIVATE_HOSTS_FOR_TEST

    try:
        importer_mod.TEMP_DOWNLOAD_ROOT = temp_root

        # 1. User thuong bi chan 403
        r_forbid = client.post(
            "/api/songs/import-url",
            json={"url": f"http://127.0.0.1:{port}/good_song.wav"},
            headers=user_h,
        )
        assert r_forbid.status_code == 403

        # 2. Chong SSRF: mac dinh chan dia chi 127.0.0.1 (400)
        importer_mod.ALLOW_PRIVATE_HOSTS_FOR_TEST = False
        r_ssrf = client.post(
            "/api/songs/import-url",
            json={"url": f"http://127.0.0.1:{port}/good_song.wav"},
            headers=admin_h,
        )
        assert r_ssrf.status_code == 400

        # 3. Bat co test cuc bo -> test luong thanh cong: tai ve -> tu upload -> xoa vinh vien file tam
        importer_mod.ALLOW_PRIVATE_HOSTS_FOR_TEST = True
        r_start = client.post(
            "/api/songs/import-url",
            json={
                "url": f"http://127.0.0.1:{port}/good_song.wav",
                "title": "Imported From URL",
                "artist": "Link Artist",
                "is_public": True,
            },
            headers=admin_h,
        )
        assert r_start.status_code == 202
        job_id = r_start.json()["job_id"]

        # Doi job hoan tat
        status_data = None
        for _ in range(50):
            status_data = client.get(f"/api/songs/import-status/{job_id}", headers=admin_h).json()
            if status_data["stage"] in ("done", "error"):
                break
            time.sleep(0.05)

        assert status_data is not None
        assert status_data["stage"] == "done"
        assert status_data["progress"] == 100
        assert status_data["temp_deleted"] is True
        song = status_data["song"]
        assert song["title"] == "Imported From URL"
        assert song["duration"] == 1
        # File WAV tai tu link phai duoc tu dong convert sang M4A (AAC / mp4a) cho nhe hon
        assert song["file_format"] == "M4A"
        assert song["file_size"] < len(wav_bytes)

        # Xac minh thu muc tam local KHONG CON file nao sot lai (da xoa vinh vien)
        assert not (temp_root / job_id).exists()
        assert list(temp_root.rglob("*")) == []

        # Xac minh bai hat M4A vua convert stream duoc bang HTTP Range 206
        r_stream = client.get(f"/api/stream/{song['id']}", headers={"Range": "bytes=0-511"})
        assert r_stream.status_code == 206
        assert r_stream.headers["content-type"] == "audio/mp4"
        assert len(r_stream.content) == 512

        # 4. File gia mao -> bao loi stage='error' NHUNG file tam local van phai bi xoa sach
        r_bad = client.post(
            "/api/songs/import-url",
            json={"url": f"http://127.0.0.1:{port}/fake_audio.mp3"},
            headers=admin_h,
        )
        assert r_bad.status_code == 202
        bad_job_id = r_bad.json()["job_id"]
        bad_status = None
        for _ in range(50):
            bad_status = client.get(f"/api/songs/import-status/{bad_job_id}", headers=admin_h).json()
            if bad_status["stage"] in ("done", "error"):
                break
            time.sleep(0.05)

        assert bad_status["stage"] == "error"
        assert bad_status["temp_deleted"] is True
        assert list(temp_root.rglob("*")) == []
    finally:
        importer_mod.TEMP_DOWNLOAD_ROOT = old_root
        importer_mod.ALLOW_PRIVATE_HOSTS_FOR_TEST = old_allow
        server.shutdown()
        server.server_close()


# ==========================================================
# 4. TEST DUYET THANH VIEN & DUYET NHAC UPLOAD BOI THANH VIEN
# ==========================================================

def test_member_approval_and_revocation_workflow(test_env):
    """Kiem tra tron luong: Dang ky -> Cho duyet -> Admin duyet -> Dang nhap -> Admin khoa -> Xoa."""
    client, _, _, _ = test_env

    r_admin = client.post(
        "/api/auth/setup-admin",
        json={"username": "admin_mod", "email": "mod@test.local", "password": "AdminPassword123!"},
    )
    assert r_admin.status_code == 201
    admin_id = r_admin.json()["user"]["id"]
    admin_h = {"Authorization": f"Bearer {r_admin.json()['access_token']}"}

    # 1. Thanh vien moi dang ky -> trang thai pending, khong dang nhap duoc ngay
    reg = client.post(
        "/api/auth/register",
        json={"username": "new_member", "email": "new@test.local", "password": "MemberPass123!"},
    )
    assert reg.status_code == 201
    member_id = reg.json()["user"]["id"]
    assert reg.json()["pending_approval"] is True

    assert client.post(
        "/api/auth/login",
        json={"identifier": "new_member", "password": "MemberPass123!"},
    ).status_code == 403

    # 2. Admin xem danh sach cho duyet & thong ke
    pending_list = client.get("/api/admin/members?status=pending", headers=admin_h).json()
    assert pending_list["counts"]["pending"] == 1
    assert len(pending_list["members"]) == 1
    assert pending_list["members"][0]["username"] == "new_member"

    stats = client.get("/api/admin/stats", headers=admin_h).json()
    assert stats["users"]["pending"] == 1

    # 3. Admin duyet thanh vien -> thanh vien dang nhap & goi /api/auth/me thanh cong
    assert client.put(
        f"/api/admin/members/{member_id}/approval",
        json={"status": "approved"},
        headers=admin_h,
    ).status_code == 200

    login_res = client.post(
        "/api/auth/login",
        json={"identifier": "new_member", "password": "MemberPass123!"},
    )
    assert login_res.status_code == 200
    member_access = login_res.json()["access_token"]
    member_refresh = login_res.json()["refresh_token"]
    member_h = {"Authorization": f"Bearer {member_access}"}
    assert client.get("/api/auth/me", headers=member_h).status_code == 200

    # 4. Admin tu choi/khoa lai thanh vien -> thu hoi token cu & chan dang nhap
    assert client.put(
        f"/api/admin/members/{member_id}/approval",
        json={"status": "rejected"},
        headers=admin_h,
    ).status_code == 200
    assert client.get("/api/auth/me", headers=member_h).status_code == 403
    assert client.post("/api/auth/refresh", json={"refresh_token": member_refresh}).status_code in (401, 403)
    assert client.post(
        "/api/auth/login",
        json={"identifier": "new_member", "password": "MemberPass123!"},
    ).status_code == 403

    # 5. Khong cho phep tu choi/xoa tai khoan Admin
    assert client.put(
        f"/api/admin/members/{admin_id}/approval",
        json={"status": "rejected"},
        headers=admin_h,
    ).status_code == 400
    assert client.delete(f"/api/admin/members/{admin_id}", headers=admin_h).status_code == 400

    # 6. Admin xoa thanh vien
    assert client.delete(f"/api/admin/members/{member_id}", headers=admin_h).status_code == 200
    assert client.get("/api/admin/members", headers=admin_h).json()["members"] == []


def test_member_song_upload_and_admin_approval_workflow(test_env):
    """Kiem tra tron luong thanh vien upload nhac -> cho duyet -> Admin nghe thu & duyet/tu choi."""
    client, _, _, _ = test_env
    admin_token, user_token = _bootstrap_admin_and_user(client)
    admin_h = {"Authorization": f"Bearer {admin_token}"}
    user_h = {"Authorization": f"Bearer {user_token}"}

    # Admin tao 1 album public & 1 album private
    pub_alb = client.post(
        "/api/albums",
        json={"title": "Community Mix", "artist": "Various", "is_public": True},
        headers=admin_h,
    ).json()["album"]
    priv_alb = client.post(
        "/api/albums",
        json={"title": "Admin Secret", "artist": "Admin", "is_public": False},
        headers=admin_h,
    ).json()["album"]

    wav_bytes = make_valid_wav(duration_sec=1)

    # 1. Thanh vien khong duoc upload vao album private (403)
    bad_alb = client.post(
        "/api/songs/upload",
        data={"title": "Nope", "artist": "User", "album_id": str(priv_alb["id"])},
        files={"file": ("nope.wav", wav_bytes, "audio/wav")},
        headers=user_h,
    )
    assert bad_alb.status_code == 403

    # 2. Thanh vien upload bai hat vao album public -> pending_approval=True, an voi cong chung
    up1 = client.post(
        "/api/songs/upload",
        data={"title": "Member Track 1", "artist": "Listener One", "album_id": str(pub_alb["id"]), "is_public": "true"},
        files={"file": ("m1.wav", wav_bytes, "audio/wav")},
        headers=user_h,
    )
    assert up1.status_code == 201
    up1_data = up1.json()
    assert up1_data["pending_approval"] is True
    song1 = up1_data["song"]
    assert song1["approval_status"] == "pending"
    assert song1["is_public"] is False
    assert song1["uploader_username"] == "listener1"

    # Khong xuat hien o cong chung / album / search; khach khong stream duoc
    assert client.get("/api/songs").json()["songs"] == []
    assert client.get(f"/api/albums/{pub_alb['id']}").json()["songs"] == []
    assert client.get("/api/search?q=Member").json()["songs"] == []
    assert client.get(f"/api/stream/{song1['id']}").status_code == 403

    # Chinh nguoi upload xem duoc o /api/songs/my-uploads va nghe thu duoc; Admin nghe thu duoc
    my_list = client.get("/api/songs/my-uploads", headers=user_h).json()["songs"]
    assert len(my_list) == 1
    assert my_list[0]["id"] == song1["id"]
    assert client.get(f"/api/stream/{song1['id']}?token={user_token}").status_code == 200
    assert client.get(f"/api/stream/{song1['id']}?token={admin_token}").status_code == 200

    # 3. Admin xem danh sach nhac cho duyet & thong ke
    subs = client.get("/api/admin/song-submissions?status=pending", headers=admin_h).json()
    assert subs["counts"]["pending"] == 1
    assert subs["songs"][0]["id"] == song1["id"]
    assert subs["songs"][0]["uploader_username"] == "listener1"

    stats = client.get("/api/admin/stats", headers=admin_h).json()
    assert stats["songs"]["pending"] == 1

    # 4. Admin duyet bai hat -> hien thi cong khai va stream duoc Range 206
    app_res = client.put(
        f"/api/admin/song-submissions/{song1['id']}/approval",
        json={"status": "approved"},
        headers=admin_h,
    )
    assert app_res.status_code == 200
    assert app_res.json()["song"]["approval_status"] == "approved"
    assert app_res.json()["song"]["is_public"] is True

    assert len(client.get("/api/songs").json()["songs"]) == 1
    assert len(client.get(f"/api/albums/{pub_alb['id']}").json()["songs"]) == 1
    assert client.get(f"/api/stream/{song1['id']}", headers={"Range": "bytes=0-255"}).status_code == 206

    # Bai da duoc duyet -> thanh vien khong tu xoa qua /my-uploads duoc (403)
    assert client.delete(f"/api/songs/my-uploads/{song1['id']}", headers=user_h).status_code == 403

    # 5. Thanh vien upload bai thu 2 -> Admin tu choi -> thanh vien tu go bo duoc
    up2 = client.post(
        "/api/songs/upload",
        data={"title": "Member Track 2", "artist": "Listener One"},
        files={"file": ("m2.wav", wav_bytes, "audio/wav")},
        headers=user_h,
    )
    assert up2.status_code == 201
    song2_id = up2.json()["song"]["id"]

    rej_res = client.put(
        f"/api/admin/song-submissions/{song2_id}/approval",
        json={"status": "rejected"},
        headers=admin_h,
    )
    assert rej_res.status_code == 200
    assert rej_res.json()["song"]["approval_status"] == "rejected"
    assert rej_res.json()["song"]["is_public"] is False

    # Van bi an voi cong chung
    assert len(client.get("/api/songs").json()["songs"]) == 1

    # Thanh vien tu go bai bi tu choi thanh cong
    assert client.delete(f"/api/songs/my-uploads/{song2_id}", headers=user_h).status_code == 200
    assert client.get(f"/api/songs/{song2_id}", headers=admin_h).status_code == 404


# ==========================================================
# 5. TEST CAU THOAI CHAO KHI MO MUSIC (BAT/TAT & IMPORT GIONG NOI)
# ==========================================================

def test_greeting_settings_toggle_and_voice_import_workflow(test_env):
    """Kiem tra chinh cau thoai chao, bat/tat, import giong noi, stream 206 va xoa giong noi."""
    client, _, _, _ = test_env
    admin_token, user_token = _bootstrap_admin_and_user(client)
    admin_h = {"Authorization": f"Bearer {admin_token}"}
    user_h = {"Authorization": f"Bearer {user_token}"}

    # 1. Public doc cau hinh mac dinh
    g0 = client.get("/api/greeting")
    assert g0.status_code == 200
    g_data = g0.json()["greeting"]
    assert g_data["enabled"] is True
    assert g_data["voice_mode"] == "tts"
    assert g_data["has_voice_file"] is False
    assert "voice_file_path" not in g_data

    # 2. Khach & thanh vien thuong khong duoc sua loi chao hay import giong noi
    assert client.put("/api/admin/greeting", json={"enabled": False}).status_code == 401
    assert client.put("/api/admin/greeting", json={"enabled": False}, headers=user_h).status_code == 403
    assert client.post(
        "/api/admin/greeting/voice",
        files={"file": ("voice.wav", make_valid_wav(1), "audio/wav")},
        headers=user_h,
    ).status_code == 403

    # 3. Chua import file giong noi -> khong cho chuyen sang che do audio (400)
    assert client.put(
        "/api/admin/greeting",
        json={"voice_mode": "audio"},
        headers=admin_h,
    ).status_code == 400

    # 4. Admin chinh cau thoai chao & tat bat
    upd = client.put(
        "/api/admin/greeting",
        json={
            "enabled": False,
            "message": "Xin chào! Chào mừng bạn quay lại góc nghe nhạc.",
            "tts_rate": 1.1,
            "tts_pitch": 1.0,
        },
        headers=admin_h,
    )
    assert upd.status_code == 200
    assert upd.json()["greeting"]["enabled"] is False
    assert upd.json()["greeting"]["message"] == "Xin chào! Chào mừng bạn quay lại góc nghe nhạc."
    assert upd.json()["greeting"]["tts_rate"] == 1.1

    # 5. Chan file giong noi gia mao magic bytes (400)
    bad_voice = client.post(
        "/api/admin/greeting/voice",
        files={"file": ("fake.mp3", b"plain-text-not-an-audio-voice-file", "audio/mpeg")},
        headers=admin_h,
    )
    assert bad_voice.status_code == 400

    # 6. Admin import file giong noi WAV hop le -> tu dong chuyen sang che do audio & stream duoc Range 206
    wav_voice = make_valid_wav(duration_sec=1, freq=520.0)
    up_voice = client.post(
        "/api/admin/greeting/voice",
        files={"file": ("chao_mung.wav", wav_voice, "audio/wav")},
        headers=admin_h,
    )
    assert up_voice.status_code == 200
    vg = up_voice.json()["greeting"]
    assert vg["has_voice_file"] is True
    assert vg["voice_mode"] == "audio"
    assert vg["voice_file_name"] == "chao_mung.wav"
    assert vg["voice_file_format"] == "WAV"
    assert vg["voice_url"].startswith("/api/media/greeting-voice")
    assert "voice_file_path" not in vg

    # Stream file giong noi bang HTTP Range 206 thanh cong
    r_voice = client.get(vg["voice_url"], headers={"Range": "bytes=0-511"})
    assert r_voice.status_code == 206
    assert len(r_voice.content) == 512
    assert r_voice.content == wav_voice[:512]

    # 7. Bat lai loi chao -> public API tra ve dung trang thai bat + URL giong noi
    client.put("/api/admin/greeting", json={"enabled": True}, headers=admin_h)
    g_pub = client.get("/api/greeting").json()["greeting"]
    assert g_pub["enabled"] is True
    assert g_pub["voice_mode"] == "audio"
    assert g_pub["has_voice_file"] is True

    # 8. Xoa file giong noi -> quay ve che do TTS va endpoint media tra 404
    del_voice = client.delete("/api/admin/greeting/voice", headers=admin_h)
    assert del_voice.status_code == 200
    assert del_voice.json()["greeting"]["has_voice_file"] is False
    assert del_voice.json()["greeting"]["voice_mode"] == "tts"
    assert client.get("/api/media/greeting-voice").status_code == 404


# ==========================================================
# 6. TEST CAU HINH COOKIES YT-DLP & XU LY LOI ANTI-BOT YOUTUBE
# ==========================================================

def test_ytdlp_cookies_config_and_resolution(tmp_path, monkeypatch):
    """Kiem tra doc bien moi truong cookies, phan tich browser spec, uu tien file va xu ly loi yt-dlp."""
    from backend.config import ROOT_DIR, load_settings
    import backend.url_importer as importer_mod

    # 1. load_settings() chuan hoa duong dan tuong doi YTDLP_COOKIES_FILE & YTDLP_COOKIES_FROM_BROWSER
    monkeypatch.setenv("YTDLP_COOKIES_FILE", "./data/custom_cookies.txt")
    monkeypatch.setenv("YTDLP_COOKIES_FROM_BROWSER", "chrome:Default")
    loaded = load_settings()
    assert loaded.ytdlp_cookies_file == (ROOT_DIR / "data" / "custom_cookies.txt").resolve()
    assert loaded.ytdlp_cookies_from_browser == "chrome:Default"

    # 2. Phan tich cu phap BROWSER[+KEYRING][:PROFILE][::CONTAINER]
    assert importer_mod._parse_cookies_from_browser("") is None
    assert importer_mod._parse_cookies_from_browser("firefox") == ("firefox", None, None, None)
    assert importer_mod._parse_cookies_from_browser("chrome:Default") == ("chrome", "Default", None, None)
    assert importer_mod._parse_cookies_from_browser("chrome+basictext:Profile 1") == (
        "chrome",
        "Profile 1",
        "BASICTEXT",
        None,
    )
    assert importer_mod._parse_cookies_from_browser("firefox:default-release::Personal") == (
        "firefox",
        "default-release",
        None,
        "Personal",
    )
    with pytest.raises(ValueError, match="không được yt-dlp hỗ trợ"):
        importer_mod._parse_cookies_from_browser("unknownbrowser")

    # 3. Nhan dien URL nen tang web (bo qua GET an danh thua truoc yt-dlp)
    assert importer_mod._is_ytdlp_platform_url("https://www.youtube.com/watch?v=G3QhvHy8ToU") is True
    assert importer_mod._is_ytdlp_platform_url("https://youtu.be/G3QhvHy8ToU") is True
    assert importer_mod._is_ytdlp_platform_url("https://music.youtube.com/watch?v=G3QhvHy8ToU") is True
    assert importer_mod._is_ytdlp_platform_url("https://cdn.example.com/audio/song.mp3") is False

    # 4. Uu tien file cookies (ho tro ca dong #HttpOnly_), sao chep tam vao job_dir
    src_cookies = tmp_path / "youtube_cookies.txt"
    src_cookies.write_text(
        "# Netscape HTTP Cookie File\n"
        "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1893456000\tSAPISID\tdummy_value\n",
        encoding="utf-8",
    )
    job_dir = tmp_path / "job1"
    job_dir.mkdir()

    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_file", src_cookies)
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_from_browser", "firefox")
    monkeypatch.setattr(importer_mod, "DEFAULT_COOKIES_FILE", tmp_path / "missing_default.txt")

    opts, mode = importer_mod._resolve_ytdlp_cookie_opts(job_dir)
    assert mode == "file"
    assert opts["cookiefile"] == str(job_dir / "cookies.txt")
    assert (job_dir / "cookies.txt").read_bytes() == src_cookies.read_bytes()

    # 5. Neu file chi chua comment (chua co cookie) -> tu dong fallback sang browser
    empty_cookies = tmp_path / "comment_only.txt"
    empty_cookies.write_text("# Netscape HTTP Cookie File\n# empty\n", encoding="utf-8")
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_file", empty_cookies)
    opts2, mode2 = importer_mod._resolve_ytdlp_cookie_opts(job_dir)
    assert mode2 == "browser"
    assert opts2["cookiesfrombrowser"] == ("firefox", None, None, None)

    # 6. Khong cau hinh trong .env nhung co file mac dinh data/youtube_cookies.txt -> tu dong nhan
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_file", None)
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_from_browser", "")
    monkeypatch.setattr(importer_mod, "DEFAULT_COOKIES_FILE", src_cookies)
    job_dir2 = tmp_path / "job2"
    job_dir2.mkdir()
    opts3, mode3 = importer_mod._resolve_ytdlp_cookie_opts(job_dir2)
    assert mode3 == "file"
    assert opts3["cookiefile"] == str(job_dir2 / "cookies.txt")


def test_download_with_ytdlp_passes_cookies_and_formats_bot_errors(tmp_path, monkeypatch):
    """Kiem tra _download_with_ytdlp truyen dung cookiefile/cookiesfrombrowser va bao loi ro rang."""
    from pathlib import Path
    import yt_dlp
    import backend.url_importer as importer_mod

    src_cookies = tmp_path / "youtube_cookies.txt"
    src_cookies.write_text(
        "# Netscape HTTP Cookie File\n"
        ".youtube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tdummy_sid\n",
        encoding="utf-8",
    )

    captured_opts: list[dict] = []
    wav_bytes = make_valid_wav(duration_sec=1)

    class _FakeYdlSuccess:
        def __init__(self, opts):
            captured_opts.append(dict(opts))

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def extract_info(self, _url, download=True):
            assert download is True
            out_dir = Path(captured_opts[-1]["outtmpl"]).parent
            out_file = out_dir / "track.wav"
            out_file.write_bytes(wav_bytes)
            return {"title": "Test YouTube Song", "uploader": "Test Channel"}

    monkeypatch.setattr(importer_mod, "_get_ffmpeg_path", lambda: None)
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_file", src_cookies)
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_from_browser", "")
    monkeypatch.setattr(yt_dlp, "YoutubeDL", _FakeYdlSuccess)

    job_dir = tmp_path / "job_ok"
    job_dir.mkdir()
    temp_file, title, artist, mime = importer_mod._download_with_ytdlp(
        "https://www.youtube.com/watch?v=G3QhvHy8ToU",
        job_dir,
        lambda _p, _m: None,
    )
    assert temp_file.name == "track.wav"
    assert title == "Test YouTube Song"
    assert artist == "Test Channel"
    assert mime == "audio/wav"
    assert captured_opts[-1]["cookiefile"] == str(job_dir / "cookies.txt")

    # Kiem tra thong bao loi huong dan khi bi YouTube chan bot (khong co cookies vs co cookies het han)
    class _FakeYdlBotErr:
        def __init__(self, opts):
            captured_opts.append(dict(opts))

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def extract_info(self, _url, download=True):
            raise RuntimeError("ERROR: [youtube] G3QhvHy8ToU: Sign in to confirm you’re not a bot.")

    monkeypatch.setattr(yt_dlp, "YoutubeDL", _FakeYdlBotErr)
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_file", tmp_path / "not_found.txt")
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_from_browser", "")
    monkeypatch.setattr(importer_mod, "DEFAULT_COOKIES_FILE", tmp_path / "not_found_default.txt")

    with pytest.raises(RuntimeError, match="Chưa có cookies YouTube hợp lệ"):
        importer_mod._download_with_ytdlp("https://www.youtube.com/watch?v=G3QhvHy8ToU", job_dir, lambda _p, _m: None)

    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_from_browser", "edge")
    with pytest.raises(RuntimeError, match="hết hạn hoặc bị YouTube từ chối"):
        importer_mod._download_with_ytdlp("https://www.youtube.com/watch?v=G3QhvHy8ToU", job_dir, lambda _p, _m: None)
    assert captured_opts[-1]["cookiesfrombrowser"] == ("edge", None, None, None)

    # Kiem tra thong bao loi khi Chrome/Edge tren Windows khoa cookie DB
    class _FakeYdlDbLocked:
        def __init__(self, opts):
            captured_opts.append(dict(opts))

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def extract_info(self, _url, download=True):
            raise RuntimeError("Could not copy Chrome cookie database")

    monkeypatch.setattr(yt_dlp, "YoutubeDL", _FakeYdlDbLocked)
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_from_browser", "chrome")
    with pytest.raises(RuntimeError, match="Chrome/Edge đang mở thường khóa"):
        importer_mod._download_with_ytdlp("https://www.youtube.com/watch?v=G3QhvHy8ToU", job_dir, lambda _p, _m: None)


def test_ytdlp_prefers_m4a_and_convert_to_m4a(tmp_path, monkeypatch):
    """Kiem tra _download_with_ytdlp cau hinh uu tien M4A/AAC (mp4a) 128k + faststart va _convert_to_m4a."""
    from pathlib import Path
    import yt_dlp
    import backend.url_importer as importer_mod

    captured_opts: list[dict] = []
    wav_bytes = make_valid_wav(duration_sec=1)

    # Tao 1 file M4A hop le bang _convert_to_m4a tu WAV mau
    conv_dir = tmp_path / "conv"
    conv_dir.mkdir()
    src_wav = conv_dir / "sample.wav"
    src_wav.write_bytes(wav_bytes)
    m4a_path, m4a_mime = importer_mod._convert_to_m4a(src_wav, conv_dir, lambda _p, _m: None)
    assert m4a_path.suffix == ".m4a"
    assert m4a_mime == "audio/mp4"
    assert not src_wav.exists()
    m4a_bytes = m4a_path.read_bytes()
    assert m4a_bytes[4:8] == b"ftyp"
    assert m4a_bytes.find(b"moov") < m4a_bytes.find(b"mdat")

    # File da la .m4a -> giu nguyen khong nen lai
    same_path, same_mime = importer_mod._convert_to_m4a(m4a_path, conv_dir, lambda _p, _m: None)
    assert same_path == m4a_path
    assert same_mime == "audio/mp4"

    # Khi co ffmpeg -> yt-dlp uu tien luong M4A/AAC (mp4a) va cau hinh FFmpegExtractAudio sang m4a 128k + faststart
    class _FakeYdlWithFfmpeg:
        def __init__(self, opts):
            captured_opts.append(dict(opts))

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def extract_info(self, _url, download=True):
            assert download is True
            out_dir = Path(captured_opts[-1]["outtmpl"]).parent
            out_file = out_dir / "track.m4a"
            out_file.write_bytes(m4a_bytes)
            return {"title": "Native M4A Song", "artist": "M4A Artist"}

    monkeypatch.setattr(importer_mod, "_get_ffmpeg_path", lambda: "/fake/ffmpeg")
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_file", tmp_path / "none.txt")
    monkeypatch.setattr(importer_mod.settings, "ytdlp_cookies_from_browser", "")
    monkeypatch.setattr(importer_mod, "DEFAULT_COOKIES_FILE", tmp_path / "none_default.txt")
    monkeypatch.setattr(yt_dlp, "YoutubeDL", _FakeYdlWithFfmpeg)

    job_dir = tmp_path / "job_m4a"
    job_dir.mkdir()
    temp_file, title, artist, mime = importer_mod._download_with_ytdlp(
        "https://www.youtube.com/watch?v=G3QhvHy8ToU",
        job_dir,
        lambda _p, _m: None,
    )
    assert temp_file.name == "track.m4a"
    assert title == "Native M4A Song"
    assert artist == "M4A Artist"
    assert mime == "audio/mp4"

    opts = captured_opts[-1]
    assert opts["format"].startswith("bestaudio[ext=m4a][acodec^=mp4a]/bestaudio[ext=m4a]/")
    assert opts["postprocessors"] == [
        {
            "key": "FFmpegExtractAudio",
            "preferredcodec": "m4a",
            "preferredquality": "128",
        }
    ]
    assert opts["postprocessor_args"] == {"extractaudio": ["-movflags", "+faststart"]}


# ==========================================================
# 7. TEST ANH PNG RIENG CHO TUNG BAI HAT (SONG PNG COVER)
# ==========================================================

def test_song_png_cover_upload_priority_privacy_and_cleanup(test_env):
    """Kiem tra tron luong anh PNG rieng cho bai hat: validate PNG, uu tien hon album, bao ve private va don rac."""
    client, _, test_db, test_storage = test_env
    admin_token, user_token = _bootstrap_admin_and_user(client)
    admin_h = {"Authorization": f"Bearer {admin_token}"}
    user_h = {"Authorization": f"Bearer {user_token}"}

    # Tao album public co anh bia rieng
    album = client.post(
        "/api/albums",
        json={"title": "Cover Test Album", "artist": "Artist", "is_public": True},
        headers=admin_h,
    ).json()["album"]
    alb_cov_res = client.post(
        f"/api/albums/{album['id']}/cover",
        files={"file": ("album.png", make_valid_png(), "image/png")},
        headers=admin_h,
    )
    assert alb_cov_res.status_code == 200
    album_cover_url = alb_cov_res.json()["album"]["cover_url"]

    # Tao 1 bai public trong album va 1 bai private
    wav_bytes = make_valid_wav(duration_sec=1)
    pub_song = client.post(
        "/api/songs/upload",
        data={"title": "PNG Track", "artist": "Singer", "album_id": str(album["id"]), "is_public": "true"},
        files={"file": ("png_track.wav", wav_bytes, "audio/wav")},
        headers=admin_h,
    ).json()["song"]
    priv_song = client.post(
        "/api/songs/upload",
        data={"title": "Private PNG Track", "artist": "Admin", "is_public": "false"},
        files={"file": ("priv_track.wav", wav_bytes, "audio/wav")},
        headers=admin_h,
    ).json()["song"]

    # Ban dau chua co anh PNG rieng -> ke thua anh album
    assert pub_song["has_custom_cover"] is False
    assert pub_song["song_cover_url"] is None
    assert pub_song["cover_url"] == album_cover_url

    # 1. Chan user thuong upload anh PNG cho bai hat (403)
    png_bytes = make_valid_png()
    assert client.post(
        f"/api/songs/{pub_song['id']}/cover",
        files={"file": ("cover.png", png_bytes, "image/png")},
        headers=user_h,
    ).status_code == 403

    # 2. Chi chap nhan dinh dang PNG (chan JPG va chan file gia mao .png)
    fake_jpg = b"\xff\xd8\xff\xe0" + b"\x00" * 32
    assert client.post(
        f"/api/songs/{pub_song['id']}/cover",
        files={"file": ("photo.jpg", fake_jpg, "image/jpeg")},
        headers=admin_h,
    ).status_code == 400
    assert client.post(
        f"/api/songs/{pub_song['id']}/cover",
        files={"file": ("fake.png", b"not-a-real-png-file-at-all", "image/png")},
        headers=admin_h,
    ).status_code == 400

    # 3. Admin upload anh PNG hop le cho bai hat
    up_png = client.post(
        f"/api/songs/{pub_song['id']}/cover",
        files={"file": ("track_art.png", png_bytes, "image/png")},
        headers=admin_h,
    )
    assert up_png.status_code == 200
    updated_song = up_png.json()["song"]
    assert "cover_path" not in updated_song
    assert updated_song["has_custom_cover"] is True
    assert updated_song["song_cover_url"].startswith(f"/api/media/song-covers/{pub_song['id']}?v=")
    assert updated_song["cover_url"] == updated_song["song_cover_url"]

    # Tai anh PNG qua API media -> 200 image/png dung byte goc
    media_resp = client.get(updated_song["cover_url"])
    assert media_resp.status_code == 200
    assert media_resp.headers["content-type"] == "image/png"
    assert media_resp.content == png_bytes

    # 4. Anh PNG rieng phai duoc uu tien tren ca /api/songs, /api/albums/{id} va /api/search
    list_item = client.get("/api/songs").json()["songs"][0]
    assert list_item["cover_url"] == updated_song["song_cover_url"]

    album_detail = client.get(f"/api/albums/{album['id']}").json()
    assert album_detail["songs"][0]["cover_url"] == updated_song["song_cover_url"]
    assert album_detail["songs"][0]["has_custom_cover"] is True

    search_item = client.get("/api/search?q=PNG").json()["songs"][0]
    assert search_item["cover_url"] == updated_song["song_cover_url"]

    # 5. Thay the anh PNG moi -> xoa file PNG cu tren storage
    old_key = test_db.fetch_one("SELECT cover_path FROM songs WHERE id = :id", {"id": pub_song["id"]})["cover_path"]
    assert test_storage.get_size(old_key) == len(png_bytes)

    up_png_2 = client.post(
        f"/api/songs/{pub_song['id']}/cover",
        files={"file": ("track_art_v2.png", png_bytes, "image/png")},
        headers=admin_h,
    )
    assert up_png_2.status_code == 200
    new_key = test_db.fetch_one("SELECT cover_path FROM songs WHERE id = :id", {"id": pub_song["id"]})["cover_path"]
    assert new_key != old_key
    assert test_storage.get_size(old_key) is None
    assert test_storage.get_size(new_key) == len(png_bytes)

    # 6. Xoa anh PNG rieng -> xoa file tren storage va quay ve ke thua anh bia album
    del_cov = client.delete(f"/api/songs/{pub_song['id']}/cover", headers=admin_h)
    assert del_cov.status_code == 200
    reverted = del_cov.json()["song"]
    assert reverted["has_custom_cover"] is False
    assert reverted["song_cover_url"] is None
    assert reverted["cover_url"] == album_cover_url
    assert test_storage.get_size(new_key) is None
    assert client.get(f"/api/media/song-covers/{pub_song['id']}").status_code == 404

    # 7. Bao ve anh PNG cua bai hat private (User 403, Admin ?token= 200) & don rac khi xoa bai hat
    priv_cov = client.post(
        f"/api/songs/{priv_song['id']}/cover",
        files={"file": ("secret.png", png_bytes, "image/png")},
        headers=admin_h,
    )
    assert priv_cov.status_code == 200
    priv_cover_url = priv_cov.json()["song"]["cover_url"]
    priv_cover_key = test_db.fetch_one("SELECT cover_path FROM songs WHERE id = :id", {"id": priv_song["id"]})["cover_path"]

    assert client.get(priv_cover_url, headers=user_h).status_code == 403
    assert client.get(f"{priv_cover_url}&token={admin_token}").status_code == 200

    assert client.delete(f"/api/songs/{priv_song['id']}", headers=admin_h).status_code == 200
    assert test_storage.get_size(priv_cover_key) is None


# ==========================================================
# 8. TEST 3 DIEU KIEN DU AN: 1 ADMIN DUY NHAT, HTTPONLY COOKIE & CANH BAO 90% THANG
# ==========================================================

def test_single_admin_enforced_at_api_cli_and_db_level(test_env):
    """Dam bao chi co duy nhat 1 tai khoan Admin (chan o API, CLI va SQLite UNIQUE INDEX)."""
    from sqlalchemy.exc import IntegrityError
    from backend import create_admin as create_admin_mod

    client, _, test_db, _ = test_env

    # Tao Admin duy nhat thanh cong
    r1 = client.post(
        "/api/auth/setup-admin",
        json={"username": "only_admin", "email": "only@local.dev", "password": "AdminPassword123!"},
    )
    assert r1.status_code == 201
    assert client.get("/api/auth/status").json()["max_admins"] == 1

    # Lan 2 qua API -> 403
    r2 = client.post(
        "/api/auth/setup-admin",
        json={"username": "second_admin", "email": "second@local.dev", "password": "AdminPassword123!"},
    )
    assert r2.status_code == 403

    # Qua CLI create_admin_account -> bi chan bang ValueError
    old_cli_db = create_admin_mod.db
    create_admin_mod.db = test_db
    try:
        with pytest.raises(ValueError, match="duy nhat 1"):
            create_admin_mod.create_admin_account("cli_admin", "cli@local.dev", "AdminPassword123!")
    finally:
        create_admin_mod.db = old_cli_db

    # Chen truc tiep SQL role='admin' -> bi chan ngay o tang DB boi idx_users_single_admin
    with pytest.raises(IntegrityError):
        test_db.execute(
            """
            INSERT INTO users (username, email, password_hash, role, approval_status, created_at)
            VALUES ('sql_admin', 'sql@local.dev', '$argon2id$fake', 'admin', 'approved', '2026-12-05T00:00:00Z')
            """
        )


def test_httponly_cookie_remember_device_and_silent_auto_login(test_env):
    """Kiem tra luu HttpOnly Cookie, nho thiet bi 90 ngay, tu dong refresh va dang xuat xoa cookie."""
    client, _, test_db, _ = test_env

    r_setup = client.post(
        "/api/auth/setup-admin",
        json={
            "username": "cookie_admin",
            "email": "cookie@local.dev",
            "password": "AdminPassword123!",
            "remember_device": True,
        },
    )
    assert r_setup.status_code == 201

    # Kiem tra mat khau trong DB duoc hash bang Argon2id (tuyet doi khong plaintext)
    row = test_db.fetch_one("SELECT password_hash FROM users WHERE username = 'cookie_admin'")
    assert row["password_hash"].startswith("$argon2id$")
    assert "AdminPassword123!" not in row["password_hash"]

    # Kiem tra Set-Cookie co du HttpOnly, SameSite=lax va Max-Age 90 ngay
    set_cookies = r_setup.headers.get_list("set-cookie")
    assert any("lpm_access=" in c and "HttpOnly" in c for c in set_cookies)
    assert any("lpm_refresh=" in c and "HttpOnly" in c and "Max-Age=7776000" in c for c in set_cookies)

    # Khong can Authorization header: /api/auth/me va /api/auth/session xac thuc bang cookie
    assert client.get("/api/auth/me").json()["user"]["username"] == "cookie_admin"
    sess_ok = client.get("/api/auth/session").json()
    assert sess_ok["authenticated"] is True
    assert sess_ok["user"]["username"] == "cookie_admin"

    # Gia lap Access Cookie het han (xoa lpm_access, giu nguyen lpm_refresh) -> tu dong xoay vong & dang nhap lai
    client.cookies.delete("lpm_access", path="/")
    sess_auto = client.get("/api/auth/session")
    assert sess_auto.status_code == 200
    assert sess_auto.json()["authenticated"] is True
    assert sess_auto.json()["refreshed"] is True
    assert client.get("/api/auth/me").status_code == 200

    # Dang xuat -> thu hoi DB token va xoa cookie, /api/auth/session tro ve authenticated=False
    out = client.post("/api/auth/logout", json={})
    assert out.status_code == 200
    assert client.get("/api/auth/session").json()["authenticated"] is False
    assert client.get("/api/auth/me").status_code == 401


def test_monthly_90_percent_billing_alert_persists_for_whole_month(test_env):
    """Kiem tra dat lenh canh bao bat buoc trong ca thang khi dung luong cham >= 90%."""
    client, _, test_db, _ = test_env
    admin_token, _ = _bootstrap_admin_and_user(client)
    client.cookies.clear()
    admin_h = {"Authorization": f"Bearer {admin_token}"}

    # Dat tran nho (100 KB) trong test de mo phong cham 90% dung luong
    settings.max_storage_bytes = 100_000
    wav_95kb = make_valid_wav(duration_sec=1)
    wav_95kb = wav_95kb + b"\x00" * (95_000 - len(wav_95kb))

    up = client.post(
        "/api/songs/upload",
        data={"title": "Big Track", "artist": "Tester", "is_public": "true"},
        files={"file": ("big.wav", wav_95kb, "audio/wav")},
        headers=admin_h,
    )
    assert up.status_code == 201
    song_id = up.json()["song"]["id"]

    # Kiem tra /api/admin/stats dat lenh canh bao thang (>= 90%)
    stats_warn = client.get("/api/admin/stats", headers=admin_h).json()
    cf = stats_warn["cloudflare_usage"]
    assert cf["warning_threshold_percent"] == 90
    assert cf["monthly_alert_active"] is True
    assert cf["guard_status"] == "warning"
    assert len(cf["monthly_alerts"]) == 1
    assert cf["monthly_alerts"][0]["metric_key"] == "r2_storage"

    # Xoa bai hat (dung luong ve 0%), nhung lenh canh bao thang PHAI duoc duy tri het thang do
    assert client.delete(f"/api/songs/{song_id}", headers=admin_h).status_code == 200
    stats_after = client.get("/api/admin/stats", headers=admin_h).json()
    assert stats_after["storage"]["used_bytes"] == 0
    assert stats_after["cloudflare_usage"]["monthly_alert_active"] is True
    assert len(stats_after["cloudflare_usage"]["monthly_alerts"]) == 1







