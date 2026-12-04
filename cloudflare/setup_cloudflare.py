"""
Script tu dong tao tai nguyen tren Cloudflare:
1. Tao moi 1 database Cloudflare D1 va chay schema (users, albums, songs, refresh_tokens).
2. Tao moi 1 bucket Cloudflare R2 (luu tru nhac va anh bia, gioi han quota 5GB o tang app).

Cach chay:
    python cloudflare/setup_cloudflare.py
Yeu cau bien moi truong trong .env:
    CF_ACCOUNT_ID, CF_API_TOKEN, CF_D1_DATABASE_NAME, R2_BUCKET_NAME
"""

import os
import sys
from pathlib import Path
import httpx
from dotenv import load_dotenv

# Tai cau hinh tu file .env o thu muc goc
ROOT_DIR = Path(__file__).resolve().parent.parent
load_dotenv(ROOT_DIR / ".env")

CF_API_BASE = "https://api.cloudflare.com/client/v4"


def get_headers(api_token: str) -> dict:
    """Tao header xac thuc Bearer Token cho Cloudflare REST API."""
    return {
        "Authorization": f"Bearer {api_token}",
        "Content-Type": "application/json",
    }


def create_or_get_d1_database(client: httpx.Client, account_id: str, db_name: str) -> str:
    """Tao moi database Cloudflare D1 (hoac lay UUID neu ten DB da ton tai)."""
    url = f"{CF_API_BASE}/accounts/{account_id}/d1/database"
    resp = client.post(url, json={"name": db_name})
    data = resp.json()

    # Neu tao thanh cong -> tra ve UUID database moi
    if resp.status_code in (200, 201) and data.get("success"):
        db_id = data["result"]["uuid"]
        print(f"[OK] Da tao Cloudflare D1 database '{db_name}' -> ID: {db_id}")
        return db_id

    # Neu DB da ton tai -> tim trong danh sach D1 hien co
    list_resp = client.get(url, params={"name": db_name})
    list_data = list_resp.json()
    if list_resp.status_code == 200 and list_data.get("success"):
        for item in list_data.get("result", []):
            if item.get("name") == db_name:
                print(f"[INFO] D1 database '{db_name}' da ton tai -> ID: {item['uuid']}")
                return item["uuid"]

    raise RuntimeError(f"Khong the tao D1 database: {data}")


def apply_d1_schema(client: httpx.Client, account_id: str, db_id: str) -> None:
    """Doc file cloudflare/schema.sql va thuc thi tung cau lenh DDL len D1."""
    schema_path = ROOT_DIR / "cloudflare" / "schema.sql"
    sql_text = schema_path.read_text(encoding="utf-8")

    # Loai bo dong comment '--' va tach tung cau lenh SQL bang dau ';'
    cleaned_lines = [
        line for line in sql_text.splitlines() if not line.strip().startswith("--")
    ]
    statements = [s.strip() for s in "\n".join(cleaned_lines).split(";") if s.strip()]

    query_url = f"{CF_API_BASE}/accounts/{account_id}/d1/database/{db_id}/query"
    for stmt in statements:
        resp = client.post(query_url, json={"sql": stmt})
        data = resp.json()
        if resp.status_code != 200 or not data.get("success"):
            raise RuntimeError(f"Loi khi chay SQL tren D1: {stmt}\nChi tiet: {data}")

    print(f"[OK] Da khoi tao thanh cong {len(statements)} cau lenh schema tren D1.")


def create_r2_bucket(client: httpx.Client, account_id: str, bucket_name: str) -> None:
    """Tao moi Cloudflare R2 bucket de luu tru file nhac va anh bia."""
    url = f"{CF_API_BASE}/accounts/{account_id}/r2/buckets"
    resp = client.post(url, json={"name": bucket_name})
    data = resp.json()

    if resp.status_code in (200, 201) and data.get("success"):
        print(f"[OK] Da tao Cloudflare R2 bucket: '{bucket_name}'")
        return

    # Truong hop bucket da ton tai (ma loi 409 hoac thong bao already exists)
    errors = data.get("errors", [])
    if resp.status_code == 409 or any("exist" in str(e).lower() for e in errors):
        print(f"[INFO] R2 bucket '{bucket_name}' da ton tai.")
        return

    raise RuntimeError(f"Khong the tao R2 bucket: {data}")


def main() -> None:
    """Ham dieu phoi qua trinh khoi tao D1 + R2 tren Cloudflare."""
    account_id = os.getenv("CF_ACCOUNT_ID", "").strip()
    api_token = os.getenv("CF_API_TOKEN", "").strip()
    db_name = os.getenv("CF_D1_DATABASE_NAME", "local-playlist-db").strip()
    bucket_name = os.getenv("R2_BUCKET_NAME", "local-playlist-media").strip()

    # Kiem tra bien moi truong bat buoc truoc khi goi API
    if not account_id or not api_token:
        print("[LOI] Vui long dien CF_ACCOUNT_ID va CF_API_TOKEN trong file .env")
        sys.exit(1)

    with httpx.Client(headers=get_headers(api_token), timeout=30.0) as client:
        db_id = create_or_get_d1_database(client, account_id, db_name)
        apply_d1_schema(client, account_id, db_id)
        create_r2_bucket(client, account_id, bucket_name)

    print("\n=== HOAN TAT THIET LAP CLOUDFLARE ===")
    print("Cap nhat cac gia tri sau vao file .env de su dung Cloudflare D1 + R2:")
    print("DB_BACKEND=d1")
    print(f"CF_D1_DATABASE_ID={db_id}")
    print("STORAGE_BACKEND=r2")
    print(f"R2_ACCOUNT_ID={account_id}")
    print(f"R2_BUCKET_NAME={bucket_name}")
    print("(Tao them R2 API Token trong Cloudflare Dashboard -> R2 -> Manage R2 API Tokens")
    print(" de dien R2_ACCESS_KEY_ID va R2_SECRET_ACCESS_KEY vao .env)")


if __name__ == "__main__":
    main()
