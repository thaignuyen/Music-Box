r"""
Di chuyen toan bo kho nhac local (M4A/MP3/WAV/FLAC + anh bia + metadata + cau hinh loi chao)
len Cloudflare R2 (bucket local-playlist-media) va Cloudflare D1 (local-playlist-db).

Co che bao ve chi phi 0d:
- Kiem tra tong dung luong <= 8 GB truoc khi upload bat ky byte nao.
- Dung S3 Multipart Upload (boto3) cho cac file > 50 MB (vi du file M4A 109 MB) de tranh loi timeout/size.
- Ghi day du dung luong vao bang r2_objects_ledger & so luot ghi vao usage_monthly tren D1.

Cach chay (sau khi bat R2 trong Cloudflare Dashboard va dien thong tin R2/CF vao .env):
    .\.venv\Scripts\python.exe scripts/migrate_local_to_r2.py
"""

from __future__ import annotations

from datetime import datetime, timezone
import mimetypes
import os
from pathlib import Path
import sqlite3
import sys

import boto3
from boto3.s3.transfer import TransferConfig
from botocore.config import Config
from dotenv import load_dotenv
import httpx

ROOT_DIR = Path(__file__).resolve().parent.parent
load_dotenv(ROOT_DIR / ".env")

HARD_CAP_8GB = 8 * 1024 * 1024 * 1024
CF_API_BASE = "https://api.cloudflare.com/client/v4"


def guess_content_type(rel_key: str) -> str:
    ext = Path(rel_key).suffix.lower()
    mapping = {
        ".m4a": "audio/mp4",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".flac": "audio/flac",
        ".ogg": "audio/ogg",
        ".webm": "audio/webm",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
    }
    if ext in mapping:
        return mapping[ext]
    guessed, _ = mimetypes.guess_type(rel_key)
    return guessed or "application/octet-stream"


def d1_query(
    client: httpx.Client,
    account_id: str,
    db_id: str,
    sql: str,
    params: list | None = None,
) -> list[dict]:
    url = f"{CF_API_BASE}/accounts/{account_id}/d1/database/{db_id}/query"
    payload: dict = {"sql": sql}
    if params:
        payload["params"] = params
    resp = client.post(url, json=payload)
    data = resp.json()
    if resp.status_code != 200 or not data.get("success"):
        raise RuntimeError(f"D1 query error: {data}")
    result_blocks = data.get("result") or []
    return result_blocks[0].get("results", []) if result_blocks else []


def main() -> None:
    dry_run = "--dry-run" in sys.argv

    cf_account_id = os.getenv("CF_ACCOUNT_ID", "").strip()
    cf_api_token = os.getenv("CF_API_TOKEN", "").strip()
    cf_d1_id = os.getenv("CF_D1_DATABASE_ID", "").strip()
    r2_account_id = os.getenv("R2_ACCOUNT_ID", cf_account_id).strip()
    r2_access_key = os.getenv("R2_ACCESS_KEY_ID", "").strip()
    r2_secret_key = os.getenv("R2_SECRET_ACCESS_KEY", "").strip()
    r2_bucket = os.getenv("R2_BUCKET_NAME", "local-playlist-media").strip()

    local_db_path = ROOT_DIR / "data" / "local_playlist.db"
    local_storage_dir = ROOT_DIR / "data" / "storage"
    if not local_db_path.exists():
        print(f"[LOI] Khong tim thay database local tai {local_db_path}")
        sys.exit(1)

    conn = sqlite3.connect(str(local_db_path))
    conn.row_factory = sqlite3.Row
    albums = [dict(r) for r in conn.execute("SELECT * FROM albums ORDER BY id ASC").fetchall()]
    songs = [dict(r) for r in conn.execute("SELECT * FROM songs ORDER BY id ASC").fetchall()]
    settings_rows = [dict(r) for r in conn.execute("SELECT * FROM app_settings").fetchall()]
    conn.close()

    # Thu thap danh sach file can upload & kiem tra tran cung 8 GB truoc khi lam bat cu gi
    upload_plan: list[tuple[str, Path, str, int]] = []
    seen_keys: set[str] = set()

    def queue_file(rel_key: str | None, category: str) -> None:
        if not rel_key or rel_key in seen_keys:
            return
        full_path = (local_storage_dir / rel_key).resolve()
        if not full_path.exists():
            print(f"[CANH BAO] Bo qua file thieu tren o dia: {rel_key}")
            return
        size = full_path.stat().st_size
        seen_keys.add(rel_key)
        upload_plan.append((rel_key, full_path, category, size))

    for a in albums:
        queue_file(a.get("cover_path"), "cover")
    for s in songs:
        queue_file(s.get("file_path"), "song")
        queue_file(s.get("cover_path"), "song_cover")

    total_bytes = sum(item[3] for item in upload_plan)
    print(f"=== KE HOACH DI CHUYEN DU LIEU LOCAL -> CLOUDFLARE R2 & D1 ===")
    print(f"  Albums : {len(albums)}")
    print(f"  Songs  : {len(songs)}")
    print(f"  Files  : {len(upload_plan)} (Tong dung luong: {total_bytes / (1024 * 1024):.2f} MB / 8192.00 MB)")

    if total_bytes > HARD_CAP_8GB:
        print(
            f"[DUNG KHAN CAP - BAO VE 0d] Tong dung luong ({total_bytes} bytes) vuot tran cung 8 GB ({HARD_CAP_8GB} bytes)."
        )
        sys.exit(2)

    if dry_run:
        for rel_key, _, cat, size in upload_plan:
            print(f"  [DRY-RUN] {cat:10s} | {size / (1024 * 1024):7.2f} MB | {rel_key}")
        print("[OK] Dry-run hoan tat, an toan 100% duoi tran 8 GB.")
        return

    missing_env = [
        name
        for name, val in [
            ("CF_ACCOUNT_ID", cf_account_id),
            ("CF_API_TOKEN", cf_api_token),
            ("CF_D1_DATABASE_ID", cf_d1_id),
            ("R2_ACCESS_KEY_ID", r2_access_key),
            ("R2_SECRET_ACCESS_KEY", r2_secret_key),
        ]
        if not val
    ]
    if missing_env:
        print(f"[LOI] Thieu bien moi truong trong .env: {', '.join(missing_env)}")
        sys.exit(1)

    s3 = boto3.client(
        "s3",
        endpoint_url=f"https://{r2_account_id}.r2.cloudflarestorage.com",
        aws_access_key_id=r2_access_key,
        aws_secret_access_key=r2_secret_key,
        region_name="auto",
        config=Config(signature_version="s3v4"),
    )
    transfer_cfg = TransferConfig(
        multipart_threshold=32 * 1024 * 1024,
        multipart_chunksize=32 * 1024 * 1024,
        max_concurrency=3,
    )

    now_iso = datetime.now(timezone.utc).isoformat()
    month_key = now_iso[:7]
    class_a_used = 0

    with httpx.Client(
        headers={"Authorization": f"Bearer {cf_api_token}", "Content-Type": "application/json"},
        timeout=60.0,
    ) as client:
        # 1. Kiem tra dung luong hien co tren D1 ledger truoc khi upload
        cur_rows = d1_query(
            client, cf_account_id, cf_d1_id, "SELECT COALESCE(SUM(byte_size), 0) AS total FROM r2_objects_ledger"
        )
        existing_bytes = int(cur_rows[0].get("total") or 0) if cur_rows else 0
        if existing_bytes + total_bytes > HARD_CAP_8GB:
            print("[DUNG KHAN CAP - BAO VE 0d] Dung luong hien tai + du lieu moi vuot tran 8 GB!")
            sys.exit(2)

        # 2. Upload tung file len Cloudflare R2 (tu dong multipart cho file > 32 MB)
        for idx, (rel_key, full_path, category, size) in enumerate(upload_plan, start=1):
            ctype = guess_content_type(rel_key)
            print(f"[{idx}/{len(upload_plan)}] Uploading {rel_key} ({size / (1024 * 1024):.2f} MB) -> r2://{r2_bucket}/{rel_key}")
            s3.upload_file(
                str(full_path),
                r2_bucket,
                rel_key,
                ExtraArgs={"ContentType": ctype},
                Config=transfer_cfg,
            )
            # Uoc tinh so luot Class A da dung (1 cho put thuong; 2 + ceil(size/32MB) cho multipart)
            if size > 32 * 1024 * 1024:
                parts = (size + 32 * 1024 * 1024 - 1) // (32 * 1024 * 1024)
                class_a_used += 2 + parts
            else:
                class_a_used += 1

            d1_query(
                client,
                cf_account_id,
                cf_d1_id,
                """INSERT INTO r2_objects_ledger (storage_key, category, byte_size, created_at)
                   VALUES (?, ?, ?, ?)
                   ON CONFLICT(storage_key) DO UPDATE SET byte_size = excluded.byte_size, created_at = excluded.created_at""",
                [rel_key, category, size, now_iso],
            )

        # 3. Dong bo Albums len D1 (giu nguyen ID de khop album_id cua songs)
        for a in albums:
            d1_query(
                client,
                cf_account_id,
                cf_d1_id,
                """INSERT INTO albums (id, title, artist, description, cover_path, is_public, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     title = excluded.title, artist = excluded.artist, description = excluded.description,
                     cover_path = excluded.cover_path, is_public = excluded.is_public, updated_at = excluded.updated_at""",
                [
                    a["id"],
                    a["title"],
                    a["artist"],
                    a.get("description") or "",
                    a.get("cover_path"),
                    int(a.get("is_public", 1)),
                    a["created_at"],
                    a["updated_at"],
                ],
            )

        # 4. Dong bo Songs len D1 (uploaded_by = NULL vi tai khoan Admin se khoi tao PBKDF2 tren web)
        for s in songs:
            d1_query(
                client,
                cf_account_id,
                cf_d1_id,
                """INSERT INTO songs (
                     id, album_id, uploaded_by, title, artist, file_path, cover_path, cover_updated_at,
                     duration, file_format, file_size, is_public, approval_status, created_at
                   ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     album_id = excluded.album_id, title = excluded.title, artist = excluded.artist,
                     file_path = excluded.file_path, cover_path = excluded.cover_path,
                     cover_updated_at = excluded.cover_updated_at, duration = excluded.duration,
                     file_format = excluded.file_format, file_size = excluded.file_size,
                     is_public = excluded.is_public, approval_status = excluded.approval_status""",
                [
                    s["id"],
                    s.get("album_id"),
                    s["title"],
                    s["artist"],
                    s["file_path"],
                    s.get("cover_path"),
                    s.get("cover_updated_at"),
                    int(s.get("duration") or 0),
                    s["file_format"],
                    int(s.get("file_size") or 0),
                    int(s.get("is_public", 1)),
                    s.get("approval_status") or "approved",
                    s["created_at"],
                ],
            )

        # 5. Dong bo app_settings (cau hinh loi chao)
        for st in settings_rows:
            d1_query(
                client,
                cf_account_id,
                cf_d1_id,
                """INSERT INTO app_settings (key, value, updated_at)
                   VALUES (?, ?, ?)
                   ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at""",
                [st["key"], st["value"], st["updated_at"]],
            )

        # 6. Cap nhat so luot ghi R2 Class A thang nay vao usage_monthly
        d1_query(
            client,
            cf_account_id,
            cf_d1_id,
            """INSERT INTO usage_monthly (month_key, r2_class_a, r2_class_b, r2_egress_bytes, worker_requests, updated_at)
               VALUES (?, ?, 0, 0, 0, ?)
               ON CONFLICT(month_key) DO UPDATE SET
                 r2_class_a = r2_class_a + excluded.r2_class_a,
                 updated_at = excluded.updated_at""",
            [month_key, class_a_used, now_iso],
        )

    print(f"\n[HOAN TAT] Da upload {len(upload_plan)} file ({total_bytes / (1024 * 1024):.2f} MB) len R2 & dong bo D1!")
    print(f"           So luot ghi Class A da ghi nhan: {class_a_used} / 900,000 mien phi/thang.")


if __name__ == "__main__":
    main()
