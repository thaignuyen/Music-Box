-- ==========================================================
-- SCHEMA DATABASE CHO CLOUDFLARE D1 (SQLite)
-- Chay bang: cf d1 execute <DB_NAME> --file=cloudflare/schema.sql
-- Hoac tu dong khoi tao qua: python cloudflare/setup_cloudflare.py
-- ==========================================================

-- 1. Bang nguoi dung (User & Admin)
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
    created_at TEXT NOT NULL
);

-- 2. Bang album nhac
CREATE TABLE IF NOT EXISTS albums (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    cover_path TEXT DEFAULT NULL,
    is_public INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 3. Bang bai hat (chi luu duong dan file trong R2/Storage va metadata, KHONG luu Base64)
CREATE TABLE IF NOT EXISTS songs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    album_id INTEGER DEFAULT NULL,
    uploaded_by INTEGER DEFAULT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    file_path TEXT NOT NULL,
    cover_path TEXT DEFAULT NULL,
    cover_updated_at TEXT DEFAULT NULL,
    duration INTEGER NOT NULL DEFAULT 0,
    file_format TEXT NOT NULL,
    file_size INTEGER NOT NULL DEFAULT 0,
    is_public INTEGER NOT NULL DEFAULT 1,
    approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
    created_at TEXT NOT NULL,
    FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE SET NULL,
    FOREIGN KEY (uploaded_by) REFERENCES users(id) ON DELETE SET NULL
);

-- 4. Bang luu Refresh Token (ho tro dang xuat va thu hoi token)
CREATE TABLE IF NOT EXISTS refresh_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 5. Bang cau hinh ung dung (luu cau thoai chao, bat/tat, thong tin file giong noi import)
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 6. Bang luu tru media du phong tren D1 (khi Cloudflare R2 chua duoc bat)
CREATE TABLE IF NOT EXISTS media_objects (
    storage_key TEXT PRIMARY KEY,
    content_type TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    chunk_size INTEGER NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_chunks (
    storage_key TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (storage_key, chunk_index),
    FOREIGN KEY (storage_key) REFERENCES media_objects(storage_key) ON DELETE CASCADE
);

-- 7. Bang theo doi dung luong R2 & han muc mien phi 0d (chong phat sinh chi phi)
CREATE TABLE IF NOT EXISTS r2_objects_ledger (
    storage_key TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_monthly (
    month_key TEXT PRIMARY KEY,
    r2_class_a INTEGER NOT NULL DEFAULT 0,
    r2_class_b INTEGER NOT NULL DEFAULT 0,
    r2_egress_bytes INTEGER NOT NULL DEFAULT 0,
    worker_requests INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_daily (
    day_key TEXT PRIMARY KEY,
    worker_requests INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS multipart_uploads (
    upload_id TEXT PRIMARY KEY,
    storage_key TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    expected_size INTEGER NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album_id INTEGER DEFAULT NULL,
    duration INTEGER NOT NULL DEFAULT 0,
    is_public INTEGER NOT NULL DEFAULT 1,
    parts_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);

-- 8. Bang luu lenh canh bao bat buoc trong ca thang khi cham >= 90% dieu kien tinh tien
CREATE TABLE IF NOT EXISTS monthly_quota_alerts (
    month_key TEXT NOT NULL,
    metric_key TEXT NOT NULL,
    threshold_percent INTEGER NOT NULL DEFAULT 90,
    peak_percent REAL NOT NULL,
    peak_value INTEGER NOT NULL,
    limit_value INTEGER NOT NULL,
    message TEXT NOT NULL,
    triggered_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (month_key, metric_key)
);

-- Rang buoc cung o tang DB: CHI CHO PHEP DUY NHAT 1 TAI KHOAN ADMIN
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_admin ON users(role) WHERE role = 'admin';

-- Chi muc tang toc tim kiem va loc du lieu public / phe duyet
CREATE INDEX IF NOT EXISTS idx_users_approval ON users(approval_status);
CREATE INDEX IF NOT EXISTS idx_albums_public ON albums(is_public);
CREATE INDEX IF NOT EXISTS idx_songs_album ON songs(album_id);
CREATE INDEX IF NOT EXISTS idx_songs_public ON songs(is_public);
CREATE INDEX IF NOT EXISTS idx_songs_approval ON songs(approval_status);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_hash ON refresh_tokens(token_hash);
