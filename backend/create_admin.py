"""
Cong cu CLI tao tai khoan Admin an toan (KHONG hardcode mat khau trong source code).

Cach dung:
    python -m backend.create_admin
Hoac truyen qua tham so dong lenh / bien moi truong:
    python -m backend.create_admin --username admin --email admin@local.test --password <mat-khau>
"""

import argparse
import getpass
import sys

from backend.database import db
from backend.security import hash_password, utc_now_iso


def create_admin_account(username: str, email: str, password: str) -> dict:
    """Tao tai khoan Admin moi trong database (kiem tra trung username/email)."""
    db.init_schema()
    username = username.strip()
    email = email.strip().lower()

    if len(username) < 3:
        raise ValueError("Username phai tu 3 ky tu tro len")
    if "@" not in email:
        raise ValueError("Email khong hop le")
    if len(password) < 8:
        raise ValueError("Mat khau Admin phai tu 8 ky tu tro len")

    # Rang buoc nghiem ngat: chi cho phep duy nhat 1 tai khoan Admin
    existing_admin = db.fetch_one("SELECT id, username FROM users WHERE role = 'admin'")
    if existing_admin:
        raise ValueError(
            f"He thong chi cho phep duy nhat 1 tai khoan Admin (hien da ton tai: {existing_admin['username']})"
        )

    # Kiem tra ton tai truoc khi chen
    existing = db.fetch_one(
        "SELECT id FROM users WHERE LOWER(username) = LOWER(:u) OR LOWER(email) = LOWER(:e)",
        {"u": username, "e": email},
    )
    if existing:
        raise ValueError("Username hoac email da ton tai trong he thong")

    row = db.fetch_one(
        """
        INSERT INTO users (username, email, password_hash, role, approval_status, created_at)
        VALUES (:username, :email, :password_hash, 'admin', 'approved', :created_at)
        RETURNING id, username, email, role, approval_status, created_at
        """,
        {
            "username": username,
            "email": email,
            "password_hash": hash_password(password),
            "created_at": utc_now_iso(),
        },
    )
    assert row is not None
    return row


def main() -> None:
    """Doc tham so CLI hoac hoi truc tiep tren terminal de tao Admin."""
    parser = argparse.ArgumentParser(description="Tao tai khoan Admin cho Local Playlist Music")
    parser.add_argument("--username", help="Ten dang nhap Admin")
    parser.add_argument("--email", help="Email Admin")
    parser.add_argument("--password", help="Mat khau Admin (>= 8 ky tu)")
    args = parser.parse_args()

    username = args.username or input("Nhap username Admin: ").strip()
    email = args.email or input("Nhap email Admin: ").strip()
    password = args.password or getpass.getpass("Nhap mat khau Admin (>= 8 ky tu): ")

    try:
        user = create_admin_account(username, email, password)
        print(f"[OK] Da tao tai khoan Admin: {user['username']} ({user['email']}) - ID: {user['id']}")
    except Exception as exc:
        print(f"[LOI] {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
