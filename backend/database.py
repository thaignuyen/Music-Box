"""
Lop truy van Database thong nhat, toi gian.
Ho tro song song 2 che do qua bien moi truong DB_BACKEND:
- 'sqlalchemy': SQLite local hoac PostgreSQL (dung kem Alembic migration).
- 'd1': Cloudflare D1 Database thong qua REST Query API (truyen tham so ? an toan).
"""

from pathlib import Path
import re
from typing import Any
import httpx
from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.engine import Engine

from backend.config import Settings, settings
from backend.models import Base

# Regex nhan dien tham so co ten dang :param_name (khong bat ::type cua PostgreSQL)
NAMED_PARAM_RE = re.compile(r"(?<!:):([a-zA-Z_][a-zA-Z0-9_]*)")


def convert_named_to_positional(sql: str, params: dict[str, Any] | None) -> tuple[str, list[Any]]:
    """
    Chuyen cau lenh SQL dung :param sang dau ? va danh sach gia tri theo thu tu.
    Dung cho Cloudflare D1 REST API de tranh SQL Injection 100%.
    """
    values: list[Any] = []
    param_map = params or {}

    def _replace(match: re.Match) -> str:
        key = match.group(1)
        if key not in param_map:
            raise KeyError(f"Thieu tham so SQL: {key}")
        values.append(param_map[key])
        return "?"

    converted_sql = NAMED_PARAM_RE.sub(_replace, sql)
    return converted_sql, values


class Database:
    """Wrapper toi gian gom 3 ham chinh: fetch_one, fetch_all, execute."""

    def __init__(self, cfg: Settings):
        self.cfg = cfg
        self.backend = cfg.db_backend
        self.engine: Engine | None = None

        # Neu dung SQLAlchemy -> khoi tao engine cho SQLite hoac PostgreSQL
        if self.backend == "sqlalchemy":
            self._init_sqlalchemy_engine()
        elif self.backend != "d1":
            raise ValueError(f"DB_BACKEND khong hop le: {self.backend} (chi ho tro 'sqlalchemy' hoac 'd1')")

    def _init_sqlalchemy_engine(self) -> None:
        """Tao SQLAlchemy Engine va bat khoa ngoai (PRAGMA foreign_keys) cho SQLite."""
        url = self.cfg.database_url
        connect_args = {}

        if url.startswith("sqlite:///"):
            # Dam bao thu muc chua file .db ton tai truoc khi mo ket noi
            db_file = Path(url.replace("sqlite:///", "", 1))
            db_file.parent.mkdir(parents=True, exist_ok=True)
            connect_args = {"check_same_thread": False}

        self.engine = create_engine(url, future=True, connect_args=connect_args)

        # Bat ho tro ON DELETE SET NULL / CASCADE tren SQLite
        if url.startswith("sqlite:///"):
            @event.listens_for(self.engine, "connect")
            def _enable_sqlite_fk(dbapi_conn, _connection_record):
                cursor = dbapi_conn.cursor()
                cursor.execute("PRAGMA foreign_keys=ON")
                cursor.close()

    def init_schema(self) -> None:
        """Khoi tao bang neu chua ton tai va tu dong bo sung cot moi cho DB cu (SQLAlchemy)."""
        if self.backend == "sqlalchemy" and self.engine is not None:
            Base.metadata.create_all(bind=self.engine)
            self._ensure_moderation_columns()
        elif self.backend == "d1":
            if not (self.cfg.cf_account_id and self.cfg.cf_api_token and self.cfg.cf_d1_database_id):
                raise RuntimeError("Thieu CF_ACCOUNT_ID, CF_API_TOKEN hoac CF_D1_DATABASE_ID khi dung DB_BACKEND=d1")

    def _ensure_moderation_columns(self) -> None:
        """Tu dong bo sung cot phe duyet thanh vien & nhac upload neu DB da tao tu phien ban cu."""
        assert self.engine is not None
        insp = inspect(self.engine)
        with self.engine.begin() as conn:
            if insp.has_table("users"):
                user_cols = {c["name"] for c in insp.get_columns("users")}
                if "approval_status" not in user_cols:
                    conn.execute(
                        text("ALTER TABLE users ADD COLUMN approval_status VARCHAR(20) NOT NULL DEFAULT 'approved'")
                    )
                conn.execute(
                    text("CREATE INDEX IF NOT EXISTS idx_users_approval ON users (approval_status)")
                )
                # Rang buoc cung o tang DB: CHI CHO PHEP DUY NHAT 1 TAI KHOAN ADMIN
                conn.execute(
                    text(
                        "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_admin "
                        "ON users (role) WHERE role = 'admin'"
                    )
                )

            conn.execute(
                text(
                    """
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
                    )
                    """
                )
            )

            if insp.has_table("songs"):
                song_cols = {c["name"] for c in insp.get_columns("songs")}
                if "uploaded_by" not in song_cols:
                    conn.execute(text("ALTER TABLE songs ADD COLUMN uploaded_by INTEGER DEFAULT NULL"))
                if "approval_status" not in song_cols:
                    conn.execute(
                        text("ALTER TABLE songs ADD COLUMN approval_status VARCHAR(20) NOT NULL DEFAULT 'approved'")
                    )
                if "cover_path" not in song_cols:
                    conn.execute(text("ALTER TABLE songs ADD COLUMN cover_path VARCHAR(300) DEFAULT NULL"))
                if "cover_updated_at" not in song_cols:
                    conn.execute(text("ALTER TABLE songs ADD COLUMN cover_updated_at VARCHAR(40) DEFAULT NULL"))
                conn.execute(
                    text("CREATE INDEX IF NOT EXISTS idx_songs_approval ON songs (approval_status)")
                )

    def _query_d1(self, sql: str, params: dict[str, Any] | None = None) -> tuple[list[dict[str, Any]], int]:
        """Gui truy van SQL co tham so len Cloudflare D1 HTTP Query API."""
        pos_sql, values = convert_named_to_positional(sql, params)
        url = (
            f"https://api.cloudflare.com/client/v4/accounts/"
            f"{self.cfg.cf_account_id}/d1/database/{self.cfg.cf_d1_database_id}/query"
        )
        headers = {
            "Authorization": f"Bearer {self.cfg.cf_api_token}",
            "Content-Type": "application/json",
        }
        resp = httpx.post(url, headers=headers, json={"sql": pos_sql, "params": values}, timeout=20.0)
        payload = resp.json()

        if resp.status_code != 200 or not payload.get("success"):
            raise RuntimeError(f"Loi truy van Cloudflare D1: {payload}")

        # Lay ket qua tu phan tu dau tien trong mang result cua D1 API
        first = (payload.get("result") or [{}])[0]
        rows = first.get("results") or []
        changes = int((first.get("meta") or {}).get("changes", 0))
        return rows, changes

    def fetch_all(self, sql: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        """Tra ve danh sach cac dong ket qua dang dict."""
        if self.backend == "d1":
            rows, _ = self._query_d1(sql, params)
            return rows

        assert self.engine is not None
        with self.engine.begin() as conn:
            result = conn.execute(text(sql), params or {})
            return [dict(row._mapping) for row in result.fetchall()]

    def fetch_one(self, sql: str, params: dict[str, Any] | None = None) -> dict[str, Any] | None:
        """Tra ve 1 dong ket qua dang dict hoac None neu khong tim thay."""
        rows = self.fetch_all(sql, params)
        return rows[0] if rows else None

    def execute(self, sql: str, params: dict[str, Any] | None = None) -> int:
        """Thuc thi cau lenh INSERT/UPDATE/DELETE va tra ve so dong bi anh huong."""
        if self.backend == "d1":
            _, changes = self._query_d1(sql, params)
            return changes

        assert self.engine is not None
        with self.engine.begin() as conn:
            result = conn.execute(text(sql), params or {})
            return int(result.rowcount or 0)


# Khoi tao doi tuong db dung chung cho toan bo ung dung
db = Database(settings)
