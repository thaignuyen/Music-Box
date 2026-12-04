"""
Router xac thuc & phan quyen (Authentication):
- Kiem tra trang thai khoi tao Admin lan dau (/api/auth/status, /api/auth/setup-admin)
- Dang ky User (/api/auth/register)
- Dang nhap User/Admin (/api/auth/login)
- Lam moi Access Token (/api/auth/refresh)
- Dang xuat & thu hoi Refresh Token (/api/auth/logout)
- Lay thong tin tai khoan hien tai (/api/auth/me)
"""

from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, status

from backend.database import db
from backend.schemas import LoginRequest, RefreshRequest, RegisterRequest, SetupAdminRequest
from backend.security import (
    create_access_token,
    create_refresh_token,
    decode_token,
    get_current_user,
    hash_password,
    hash_token,
    utc_now_iso,
    verify_password,
)

router = APIRouter(prefix="/api/auth", tags=["Authentication"])


def _issue_token_pair(user: dict) -> dict:
    """Tao cap Access Token + Refresh Token va luu hash Refresh Token vao DB."""
    access_token = create_access_token(user["id"], user["username"], user["role"])
    refresh_token, refresh_hash, expires_at = create_refresh_token(user["id"])

    db.execute(
        """
        INSERT INTO refresh_tokens (user_id, token_hash, expires_at, revoked, created_at)
        VALUES (:user_id, :token_hash, :expires_at, 0, :created_at)
        """,
        {
            "user_id": user["id"],
            "token_hash": refresh_hash,
            "expires_at": expires_at,
            "created_at": utc_now_iso(),
        },
    )

    return {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "token_type": "bearer",
        "user": {
            "id": user["id"],
            "username": user["username"],
            "email": user["email"],
            "role": user["role"],
            "approval_status": user.get("approval_status", "approved"),
            "created_at": user["created_at"],
        },
    }


@router.get("/status")
def auth_status() -> dict:
    """Cho biet he thong da co tai khoan Admin nao hay chua (de ho tro thiet lap lan dau)."""
    row = db.fetch_one("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'")
    has_admin = bool(row and int(row["cnt"]) > 0)
    return {"has_admin": has_admin}


@router.post("/setup-admin", status_code=status.HTTP_201_CREATED)
def setup_first_admin(payload: SetupAdminRequest) -> dict:
    """
    Tao tai khoan Admin dau tien khi database chua co Admin.
    Sau khi da co Admin, endpoint nay tu dong khoa (403) de dam bao an toan.
    """
    row = db.fetch_one("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'")
    if row and int(row["cnt"]) > 0:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="He thong da co Admin. Hay dung CLI 'python -m backend.create_admin' de tao them.",
        )

    username = payload.username.strip()
    email = payload.email.strip().lower()
    if "@" not in email:
        raise HTTPException(status_code=400, detail="Email khong hop le")

    # Kiem tra trung username hoac email
    exists = db.fetch_one(
        "SELECT id FROM users WHERE LOWER(username) = LOWER(:u) OR LOWER(email) = LOWER(:e)",
        {"u": username, "e": email},
    )
    if exists:
        raise HTTPException(status_code=409, detail="Username hoac email da duoc su dung")

    user = db.fetch_one(
        """
        INSERT INTO users (username, email, password_hash, role, approval_status, created_at)
        VALUES (:username, :email, :password_hash, 'admin', 'approved', :created_at)
        RETURNING id, username, email, role, approval_status, created_at
        """,
        {
            "username": username,
            "email": email,
            "password_hash": hash_password(payload.password),
            "created_at": utc_now_iso(),
        },
    )
    assert user is not None
    return _issue_token_pair(user)


@router.post("/register", status_code=status.HTTP_201_CREATED)
def register_user(payload: RegisterRequest) -> dict:
    """Dang ky tai khoan thanh vien (role = 'user', mac dinh cho Admin phe duyet)."""
    username = payload.username.strip()
    email = payload.email.strip().lower()
    if "@" not in email:
        raise HTTPException(status_code=400, detail="Email khong hop le")

    exists = db.fetch_one(
        "SELECT id FROM users WHERE LOWER(username) = LOWER(:u) OR LOWER(email) = LOWER(:e)",
        {"u": username, "e": email},
    )
    if exists:
        raise HTTPException(status_code=409, detail="Username hoac email da ton tai")

    user = db.fetch_one(
        """
        INSERT INTO users (username, email, password_hash, role, approval_status, created_at)
        VALUES (:username, :email, :password_hash, 'user', 'pending', :created_at)
        RETURNING id, username, email, role, approval_status, created_at
        """,
        {
            "username": username,
            "email": email,
            "password_hash": hash_password(payload.password),
            "created_at": utc_now_iso(),
        },
    )
    assert user is not None
    return {
        "pending_approval": True,
        "message": "Đăng ký thành công! Tài khoản của bạn đang chờ Admin phê duyệt trước khi đăng nhập.",
        "user": {
            "id": user["id"],
            "username": user["username"],
            "email": user["email"],
            "role": user["role"],
            "approval_status": user["approval_status"],
            "created_at": user["created_at"],
        },
    }


@router.post("/login")
def login(payload: LoginRequest) -> dict:
    """Dang nhap bang username hoac email, xac thuc mat khau Argon2, trang thai duyet va cap JWT."""
    identifier = payload.identifier.strip()
    user = db.fetch_one(
        """
        SELECT id, username, email, password_hash, role, approval_status, created_at
        FROM users
        WHERE LOWER(username) = LOWER(:id) OR LOWER(email) = LOWER(:id)
        """,
        {"id": identifier},
    )
    if not user or not verify_password(payload.password, user["password_hash"]):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Sai tai khoan hoac mat khau",
        )

    # Neu giao dien chon cong dang nhap Admin ma tai khoan khong phai Admin -> tu choi ro rang
    if payload.expected_role == "admin" and user["role"] != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tai khoan nay khong co quyen Admin",
        )

    # Kiem tra trang thai phe duyet doi voi thanh vien thuong
    if user["role"] != "admin":
        approval = user.get("approval_status", "approved")
        if approval == "pending":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Tài khoản của bạn đang chờ Admin phê duyệt. Vui lòng thử lại sau.",
            )
        if approval != "approved":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Tài khoản của bạn đã bị từ chối hoặc tạm khóa bởi Admin.",
            )

    return _issue_token_pair(user)


@router.post("/refresh")
def refresh_access_token(payload: RefreshRequest) -> dict:
    """Cap lai Access Token moi tu Refresh Token hop le va chua bi thu hoi."""
    decoded = decode_token(payload.refresh_token, expected_type="refresh")
    t_hash = hash_token(payload.refresh_token)

    token_row = db.fetch_one(
        "SELECT id, user_id, expires_at, revoked FROM refresh_tokens WHERE token_hash = :h",
        {"h": t_hash},
    )
    if not token_row or int(token_row["revoked"]) == 1:
        raise HTTPException(status_code=401, detail="Refresh token da bi thu hoi hoac khong ton tai")

    # Kiem tra han su dung luu trong DB
    exp_dt = datetime.fromisoformat(token_row["expires_at"])
    if exp_dt < datetime.now(timezone.utc):
        raise HTTPException(status_code=401, detail="Refresh token da het han")

    user = db.fetch_one(
        "SELECT id, username, email, role, approval_status, created_at FROM users WHERE id = :id",
        {"id": int(decoded["sub"])},
    )
    if not user:
        raise HTTPException(status_code=401, detail="Tai khoan khong ton tai")
    if user.get("role") != "admin" and user.get("approval_status") != "approved":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tài khoản chưa được Admin phê duyệt hoặc đã bị khóa",
        )

    new_access = create_access_token(user["id"], user["username"], user["role"])
    return {
        "access_token": new_access,
        "token_type": "bearer",
        "user": user,
    }


@router.post("/logout")
def logout(payload: RefreshRequest) -> dict:
    """Thu hoi Refresh Token khi nguoi dung dang xuat."""
    t_hash = hash_token(payload.refresh_token)
    db.execute("UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = :h", {"h": t_hash})
    return {"message": "Da dang xuat thanh cong"}


@router.get("/me")
def get_me(current_user: dict = Depends(get_current_user)) -> dict:
    """Tra ve thong tin nguoi dung dang dang nhap."""
    return {"user": current_user}
