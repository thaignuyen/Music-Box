"""
Router xac thuc & phan quyen (Authentication):
- Rang buoc chi cho phep duy nhat 1 tai khoan Admin (app + DB unique index).
- Luu phien dang nhap bang HttpOnly Secure SameSite=Lax cookies + ghi nho thiet bi 90 ngay.
- Tu dong phuc hoi & xoay vong phien dang nhap (/api/auth/session, /api/auth/refresh).
- Dang ky User (/api/auth/register), Dang nhap (/api/auth/login), Dang xuat (/api/auth/logout), /api/auth/me.
"""

from datetime import datetime, timezone
from fastapi import APIRouter, Body, Depends, HTTPException, Request, Response, status
from sqlalchemy.exc import IntegrityError

from backend.database import db
from backend.schemas import LoginRequest, RefreshRequest, RegisterRequest, SetupAdminRequest
from backend.security import (
    REFRESH_COOKIE_NAME,
    clear_auth_cookies,
    create_access_token,
    create_refresh_token,
    decode_token,
    get_current_user,
    get_optional_user,
    hash_password,
    hash_token,
    set_auth_cookies,
    utc_now_iso,
    verify_password,
)

router = APIRouter(prefix="/api/auth", tags=["Authentication"])


def _issue_token_pair(user: dict, remember_device: bool = True) -> dict:
    """Tao cap Access Token + Refresh Token va luu hash Refresh Token vao DB."""
    access_token = create_access_token(user["id"], user["username"], user["role"])
    refresh_token, refresh_hash, expires_at = create_refresh_token(user["id"], remember_device=remember_device)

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
        "remember_device": remember_device,
        "user": {
            "id": user["id"],
            "username": user["username"],
            "email": user["email"],
            "role": user["role"],
            "approval_status": user.get("approval_status", "approved"),
            "created_at": user["created_at"],
        },
    }


def _rotate_refresh_session(raw_refresh: str, request: Request, response: Response) -> dict:
    """Xac thuc refresh token trong DB, thu hoi token cu va cap cap token + cookie moi (sliding session)."""
    decoded = decode_token(raw_refresh, expected_type="refresh")
    t_hash = hash_token(raw_refresh)

    token_row = db.fetch_one(
        "SELECT id, user_id, expires_at, revoked FROM refresh_tokens WHERE token_hash = :h",
        {"h": t_hash},
    )
    if not token_row or int(token_row["revoked"]) == 1:
        raise HTTPException(status_code=401, detail="Refresh token da bi thu hoi hoac khong ton tai")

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

    remember_device = decoded.get("rem") is not False
    db.execute("UPDATE refresh_tokens SET revoked = 1 WHERE id = :id", {"id": token_row["id"]})
    pair = _issue_token_pair(user, remember_device=remember_device)
    set_auth_cookies(response, request, pair["access_token"], pair["refresh_token"], remember_device=remember_device)
    return pair


@router.get("/status")
def auth_status() -> dict:
    """Cho biet he thong da co tai khoan Admin duy nhat hay chua."""
    row = db.fetch_one("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'")
    has_admin = bool(row and int(row["cnt"]) > 0)
    return {"has_admin": has_admin, "max_admins": 1, "cookie_auth": True}


@router.get("/session")
def auth_session(
    request: Request,
    response: Response,
    current_user: dict | None = Depends(get_optional_user),
) -> dict:
    """Tu dong khoi phuc phien dang nhap bang HttpOnly cookie khi nguoi dung quay lai trang."""
    response.headers["Cache-Control"] = "no-store"
    if current_user:
        return {"authenticated": True, "user": current_user}

    cookie_refresh = request.cookies.get(REFRESH_COOKIE_NAME)
    if cookie_refresh:
        try:
            pair = _rotate_refresh_session(cookie_refresh, request, response)
            return {
                "authenticated": True,
                "refreshed": True,
                "remember_device": pair["remember_device"],
                "user": pair["user"],
            }
        except HTTPException:
            clear_auth_cookies(response, request)
            return {"authenticated": False, "user": None}

    return {"authenticated": False, "user": None}


@router.post("/setup-admin", status_code=status.HTTP_201_CREATED)
def setup_first_admin(payload: SetupAdminRequest, request: Request, response: Response) -> dict:
    """
    Tao tai khoan Admin duy nhat khi database chua co Admin.
    Sau khi da co 1 Admin, moi yeu cau tao them deu bi tu choi (403) ca o tang API lan DB index.
    """
    row = db.fetch_one("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'")
    if row and int(row["cnt"]) > 0:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Hệ thống chỉ cho phép duy nhất 1 tài khoản Admin.",
        )

    username = payload.username.strip()
    email = payload.email.strip().lower()
    if "@" not in email:
        raise HTTPException(status_code=400, detail="Email khong hop le")

    exists = db.fetch_one(
        "SELECT id FROM users WHERE LOWER(username) = LOWER(:u) OR LOWER(email) = LOWER(:e)",
        {"u": username, "e": email},
    )
    if exists:
        raise HTTPException(status_code=409, detail="Username hoac email da duoc su dung")

    try:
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
    except IntegrityError as exc:
        if "idx_users_single_admin" in str(exc) or "users.role" in str(exc):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Hệ thống chỉ cho phép duy nhất 1 tài khoản Admin.",
            )
        raise HTTPException(status_code=409, detail="Username hoac email da duoc su dung")

    assert user is not None
    pair = _issue_token_pair(user, remember_device=payload.remember_device)
    set_auth_cookies(
        response,
        request,
        pair["access_token"],
        pair["refresh_token"],
        remember_device=payload.remember_device,
    )
    response.headers["Cache-Control"] = "no-store"
    return pair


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
def login(payload: LoginRequest, request: Request, response: Response) -> dict:
    """Dang nhap bang username/email, xac thuc mat khau hash, cap JWT & HttpOnly cookie nho thiet bi."""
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

    if payload.expected_role == "admin" and user["role"] != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tai khoan nay khong co quyen Admin",
        )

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

    pair = _issue_token_pair(user, remember_device=payload.remember_device)
    set_auth_cookies(
        response,
        request,
        pair["access_token"],
        pair["refresh_token"],
        remember_device=payload.remember_device,
    )
    response.headers["Cache-Control"] = "no-store"
    return pair


@router.post("/refresh")
def refresh_access_token(
    request: Request,
    response: Response,
    payload: RefreshRequest | None = Body(default=None),
) -> dict:
    """Cap lai Access Token & xoay vong Refresh Token tu HttpOnly cookie hoac body JSON."""
    raw_token = (payload.refresh_token if payload and payload.refresh_token else None) or request.cookies.get(
        REFRESH_COOKIE_NAME
    )
    if not raw_token:
        clear_auth_cookies(response, request)
        raise HTTPException(status_code=401, detail="Thieu refresh token hop le")

    response.headers["Cache-Control"] = "no-store"
    try:
        return _rotate_refresh_session(raw_token, request, response)
    except HTTPException:
        clear_auth_cookies(response, request)
        raise


@router.post("/logout")
def logout(
    request: Request,
    response: Response,
    payload: RefreshRequest | None = Body(default=None),
) -> dict:
    """Thu hoi Refresh Token trong DB va xoa sach HttpOnly cookie tren trinh duyet."""
    tokens_to_revoke = set()
    if payload and payload.refresh_token:
        tokens_to_revoke.add(payload.refresh_token)
    cookie_refresh = request.cookies.get(REFRESH_COOKIE_NAME)
    if cookie_refresh:
        tokens_to_revoke.add(cookie_refresh)

    for raw in tokens_to_revoke:
        t_hash = hash_token(raw)
        db.execute("UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = :h", {"h": t_hash})

    clear_auth_cookies(response, request)
    response.headers["Cache-Control"] = "no-store"
    return {"message": "Da dang xuat thanh cong"}


@router.get("/me")
def get_me(response: Response, current_user: dict = Depends(get_current_user)) -> dict:
    """Tra ve thong tin nguoi dung dang dang nhap."""
    response.headers["Cache-Control"] = "no-store"
    return {"user": current_user}
