"""
Lop luu tru file nhac va anh bia tach biet khoi Database.
Ho tro song song 2 che do qua STORAGE_BACKEND:
- 'r2': Cloudflare R2 (thong qua S3-compatible API cua boto3).
- 'local': Luu tren o dia local (dung cho phat trien/kiem thu truoc khi noi R2).

Tat ca file duoc truy cap bang storage key an toan (chong path traversal)
va ho tro doc theo byte range (HTTP Range Requests 206) de tua nhac muot ma.
"""

from pathlib import Path
import re
from typing import Iterator
import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import ClientError

from backend.config import Settings, settings

# Chi cho phep key theo dung dinh dang: songs/<uuid>.<ext>, covers/<uuid>.<ext> hoac voices/<uuid>.<ext>
SAFE_KEY_RE = re.compile(r"^(songs|covers|voices)/[a-f0-9-]{8,64}\.[a-z0-9]{2,5}$")

# Kich thuoc moi chunk khi stream audio (64 KB)
STREAM_CHUNK_SIZE = 64 * 1024


class StorageService:
    """Quan ly luu, xoa, kiem tra va stream file tu Cloudflare R2 hoac Local."""

    def __init__(self, cfg: Settings):
        self.cfg = cfg
        self.backend = cfg.storage_backend
        self.s3_client = None

        if self.backend == "r2":
            self._init_r2_client()
        elif self.backend == "local":
            # Dam bao thu muc con songs/, covers/ va voices/ ton tai tren dia
            (self.cfg.local_storage_dir / "songs").mkdir(parents=True, exist_ok=True)
            (self.cfg.local_storage_dir / "covers").mkdir(parents=True, exist_ok=True)
            (self.cfg.local_storage_dir / "voices").mkdir(parents=True, exist_ok=True)
        else:
            raise ValueError(f"STORAGE_BACKEND khong hop le: {self.backend}")

    def _init_r2_client(self) -> None:
        """Khoi tao boto3 S3 client ket noi toi Cloudflare R2 endpoint."""
        if not (
            self.cfg.r2_account_id
            and self.cfg.r2_access_key_id
            and self.cfg.r2_secret_access_key
            and self.cfg.r2_bucket_name
        ):
            raise RuntimeError("Thieu thong tin ket noi Cloudflare R2 trong file .env")

        endpoint_url = f"https://{self.cfg.r2_account_id}.r2.cloudflarestorage.com"
        self.s3_client = boto3.client(
            service_name="s3",
            endpoint_url=endpoint_url,
            aws_access_key_id=self.cfg.r2_access_key_id,
            aws_secret_access_key=self.cfg.r2_secret_access_key,
            region_name="auto",
            config=BotoConfig(signature_version="s3v4"),
        )

    def validate_key(self, key: str) -> str:
        """Kiem tra key de chong path traversal (../, duong dan tuyet doi)."""
        if not key or not SAFE_KEY_RE.match(key):
            raise ValueError("Storage key khong hop le")
        return key

    def _resolve_local_path(self, key: str) -> Path:
        """Chuyen storage key sang duong dan local va xac nhan nam trong thu muc goc."""
        safe_key = self.validate_key(key)
        base_dir = self.cfg.local_storage_dir.resolve()
        target = (base_dir / safe_key).resolve()
        # Dam bao file khong bao gio vuot ra khoi thu muc luu tru goc
        if base_dir not in target.parents:
            raise ValueError("Phat hien duong dan khong an toan")
        return target

    def put_object(self, key: str, data: bytes, content_type: str) -> None:
        """Tai file len Cloudflare R2 hoac ghi xuong o dia local."""
        safe_key = self.validate_key(key)

        if self.backend == "r2":
            assert self.s3_client is not None
            self.s3_client.put_object(
                Bucket=self.cfg.r2_bucket_name,
                Key=safe_key,
                Body=data,
                ContentType=content_type,
            )
            return

        target = self._resolve_local_path(safe_key)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)

    def delete_object(self, key: str) -> None:
        """Xoa file khoi R2 hoac local (bo qua em ai neu file khong con ton tai)."""
        if not key or not SAFE_KEY_RE.match(key):
            return

        if self.backend == "r2":
            assert self.s3_client is not None
            try:
                self.s3_client.delete_object(Bucket=self.cfg.r2_bucket_name, Key=key)
            except ClientError:
                pass
            return

        target = self._resolve_local_path(key)
        if target.exists():
            target.unlink()

    def get_size(self, key: str) -> int | None:
        """Lay dung luong file (byte) hoac tra ve None neu file khong ton tai."""
        if not key or not SAFE_KEY_RE.match(key):
            return None

        if self.backend == "r2":
            assert self.s3_client is not None
            try:
                meta = self.s3_client.head_object(Bucket=self.cfg.r2_bucket_name, Key=key)
                return int(meta["ContentLength"])
            except ClientError:
                return None

        target = self._resolve_local_path(key)
        return target.stat().st_size if target.exists() else None

    def stream_range(self, key: str, start: int, end: int) -> Iterator[bytes]:
        """
        Doc va stream tung chunk 64KB trong khoang byte [start, end] (bao gom ca 2 dau).
        Ho tro HTTP Range Requests cho ca Cloudflare R2 va Local disk.
        """
        safe_key = self.validate_key(key)
        total_to_read = end - start + 1

        if self.backend == "r2":
            assert self.s3_client is not None
            obj = self.s3_client.get_object(
                Bucket=self.cfg.r2_bucket_name,
                Key=safe_key,
                Range=f"bytes={start}-{end}",
            )
            body = obj["Body"]
            try:
                while True:
                    chunk = body.read(STREAM_CHUNK_SIZE)
                    if not chunk:
                        break
                    yield chunk
            finally:
                body.close()
            return

        # Che do local: di chuyen con tro toi vi tri start va doc dung so byte yeu cau
        target = self._resolve_local_path(safe_key)
        with target.open("rb") as f:
            f.seek(start)
            remaining = total_to_read
            while remaining > 0:
                chunk = f.read(min(STREAM_CHUNK_SIZE, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk

    def read_bytes(self, key: str) -> bytes | None:
        """Doc toan bo noi dung file nho (dung cho anh bia album)."""
        size = self.get_size(key)
        if size is None:
            return None
        return b"".join(self.stream_range(key, 0, size - 1)) if size > 0 else b""


# Khoi tao doi tuong storage dung chung cho toan bo backend
storage = StorageService(settings)
