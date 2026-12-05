# Local Playlist Music

Nền tảng nghe nhạc cá nhân tối giản (Dark Minimalist Theme) sử dụng **Python FastAPI**, **HTML/CSS/JS thuần**, hỗ trợ **Cloudflare R2** (lưu trữ nhạc & ảnh bìa với hạn mức 5GB) và **Cloudflare D1** (hoặc SQLite/PostgreSQL qua SQLAlchemy + Alembic).

---

## 1. Cấu trúc thư mục

```text
Storage Playlist/
├── backend/
│   ├── config.py           # Đọc cấu hình từ .env (không hardcode mật khẩu/key)
│   ├── models.py           # Model SQLAlchemy (users, albums, songs, refresh_tokens)
│   ├── database.py         # Lớp truy vấn chung cho SQLAlchemy (SQLite/PostgreSQL) & Cloudflare D1
│   ├── storage.py          # Lớp lưu trữ cho Cloudflare R2 (S3 API) & Local + HTTP Range Streaming
│   ├── security.py         # Argon2, JWT Access/Refresh, RBAC, validate magic bytes & Rate Limiter
│   ├── schemas.py          # Pydantic request/response schemas
│   ├── create_admin.py     # CLI tạo tài khoản Admin (không hardcode trong code)
│   ├── main.py             # Entry point FastAPI + CORS + Rate Limit + Static Frontend
│   └── routers/
│       ├── auth.py         # /api/auth/* (status, setup-admin, register, login, refresh, logout, me)
│       ├── albums.py       # /api/albums/* (CRUD + upload cover)
│       ├── songs.py        # /api/songs/* (CRUD + upload audio)
│       ├── media.py        # /api/stream/{id} (Range 206) & /api/media/covers/{id}
│       └── admin.py        # /api/admin/stats (thống kê & hạn mức 5GB)
├── frontend/
│   ├── index.html          # Giao diện chính
│   ├── css/style.css       # Dark theme (#000000, #111111, #242424, Inter, Responsive)
│   └── js/
│       ├── api.js          # Client REST API (tự động refresh token + XHR progress)
│       ├── utils.js        # Tiện ích định dạng, chống XSS, SVG icons, toast
│       ├── app.js          # Điều phối chính + Hash Routing không làm ngắt nhạc
│       └── components/     # 10 component tách biệt:
│           ├── AlbumCard.js
│           ├── AlbumCarousel.js
│           ├── SongRow.js
│           ├── MusicPlayer.js
│           ├── AudioProgressBar.js
│           ├── VolumeControl.js
│           ├── AdminSidebar.js
│           ├── AlbumForm.js
│           ├── MusicUpload.js
│           └── LoginForm.js
├── cloudflare/
│   ├── schema.sql          # Schema DDL cho Cloudflare D1
│   └── setup_cloudflare.py # Script tự động tạo mới Cloudflare D1 + chạy schema + tạo R2 bucket
├── alembic/                # Migration cho SQLite / PostgreSQL
├── tests/test_backend.py   # Bộ test tự động (pytest)
├── .env.example            # Mẫu cấu hình môi trường
├── requirements.txt        # Thư viện Python tối giản
└── run.py                  # Lệnh chạy server nhanh
```

---

## 2. Chạy nhanh ở Local

### Bước 1: Tạo file `.env`
```powershell
Copy-Item .env.example .env
```
Mở `.env` và đổi `JWT_SECRET_KEY` thành một chuỗi ngẫu nhiên dài ít nhất 32 ký tự.

### Bước 2: Cài thư viện & chạy Migration
```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\alembic.exe upgrade head
```

### Bước 3: Khởi động server
```powershell
.\.venv\Scripts\python.exe run.py
```
- Giao diện Web: `http://127.0.0.1:8000`
- Tài liệu API (Swagger): `http://127.0.0.1:8000/docs`

### Bước 4: Tạo tài khoản Admin đầu tiên (không hardcode)
- **Cách 1 (trên Web)**: Bấm **Đăng nhập → Đăng nhập bằng Admin**. Khi hệ thống chưa có Admin, form **Khởi tạo tài khoản Admin đầu tiên** sẽ tự động hiện ra (và tự khóa sau khi tạo xong).
- **Cách 2 (qua CLI)**:
  ```powershell
  .\.venv\Scripts\python.exe -m backend.create_admin
  ```

---

## 3. Kết nối Cloudflare D1 (DB mới) & Cloudflare R2 (Storage 5GB)

> **Lưu ý cấu hình Cloudflare:**
> - **Cloudflare D1 Database**: Chạy `python cloudflare/setup_cloudflare.py` để tạo mới database `local-playlist-db` và khởi tạo các bảng trong `cloudflare/schema.sql`, sau đó điền `CF_D1_DATABASE_ID` vào file `.env`.
> - **Cloudflare R2**: Cần bật R2 một lần trong **Cloudflare Dashboard → R2 Object Storage**, sau đó chạy `python cloudflare/setup_cloudflare.py` để tự động tạo bucket `local-playlist-media`.

### Cách 1: Tự động bằng script Python có sẵn
1. Trong Cloudflare Dashboard, lấy `Account ID` và tạo 1 **API Token** có quyền `D1:Edit` và `Workers R2 Storage:Edit`.
2. Điền vào `.env`:
   ```env
   CF_ACCOUNT_ID=your_account_id
   CF_API_TOKEN=your_api_token
   CF_D1_DATABASE_NAME=local-playlist-db
   R2_BUCKET_NAME=local-playlist-media
   ```
3. Chạy lệnh tạo mới D1 database + áp schema + tạo mới R2 bucket:
   ```powershell
   .\.venv\Scripts\python.exe cloudflare/setup_cloudflare.py
   ```
4. Tạo thêm **R2 API Token** trong Cloudflare Dashboard (`R2 → Manage R2 API Tokens`) để lấy `R2_ACCESS_KEY_ID` và `R2_SECRET_ACCESS_KEY`, sau đó bật trong `.env`:
   ```env
   DB_BACKEND=d1
   CF_D1_DATABASE_ID=<uuid-in-ra-tu-buoc-3>

   STORAGE_BACKEND=r2
   R2_ACCOUNT_ID=<your_account_id>
   R2_ACCESS_KEY_ID=<your_r2_access_key>
   R2_SECRET_ACCESS_KEY=<your_r2_secret_key>
   R2_BUCKET_NAME=local-playlist-media
   MAX_STORAGE_BYTES=5368709120
   ```

### Cách 2: Tạo bằng Cloudflare CLI (`cf`)
```powershell
npm install -g cf
cf auth login
cf d1 create local-playlist-db
cf d1 execute local-playlist-db --remote --file=cloudflare/schema.sql
cf r2 bucket create local-playlist-media
```

---

## 4. Danh sách API chính (dễ tích hợp)

| Nhóm | Endpoint | Quyền | Chức năng |
|---|---|---|---|
| Auth | `GET /api/auth/status` | Public | Kiểm tra đã có Admin hay chưa |
| Auth | `POST /api/auth/setup-admin` | Public (1 lần) | Tạo Admin đầu tiên |
| Auth | `POST /api/auth/register` | Public | Đăng ký tài khoản User |
| Auth | `POST /api/auth/login` | Public | Đăng nhập (trả Access + Refresh JWT) |
| Auth | `POST /api/auth/refresh` | Public | Làm mới Access Token |
| Auth | `POST /api/auth/logout` | Public | Thu hồi Refresh Token |
| Auth | `GET /api/auth/me` | User/Admin | Lấy thông tin người dùng hiện tại |
| Albums | `GET /api/albums` | Public/Admin | Danh sách album (Admin thêm `?include_private=true`) |
| Albums | `GET /api/albums/{id}` | Public/Admin | Chi tiết album + bài hát |
| Albums | `POST /api/albums` | **Admin** | Tạo album mới |
| Albums | `PUT /api/albums/{id}` | **Admin** | Sửa album / đổi Public-Private |
| Albums | `POST /api/albums/{id}/cover` | **Admin** | Upload ảnh bìa lên R2/Storage |
| Albums | `DELETE /api/albums/{id}` | **Admin** | Xóa album & ảnh bìa |
| Songs | `GET /api/songs` | Public/Admin | Danh sách bài hát (lọc `?q=`, `?album_id=`) |
| Songs | `POST /api/songs/upload` | **Admin** | Upload file nhạc (MP3/WAV/FLAC/M4A) |
| Songs | `PUT /api/songs/{id}` | **Admin** | Sửa metadata, đổi album, ẩn/hiện |
| Songs | `DELETE /api/songs/{id}` | **Admin** | Xóa bài hát khỏi DB và Storage |
| Stream | `GET /api/stream/{id}` | Public/Admin | Phát nhạc hỗ trợ HTTP Range Requests (`206`) |
| Media | `GET /api/media/covers/{id}` | Public/Admin | Phục vụ ảnh bìa album |
| Search | `GET /api/search?q=` | Public/Admin | Tìm kiếm đồng thời Album & Bài hát |
| Admin | `GET /api/admin/stats` | **Admin** | Thống kê kho nhạc & dung lượng / 5GB |

---

## 5. Cấu hình Cookies YouTube cho `yt-dlp` (khắc phục lỗi chống bot)

Khi import nhạc từ link YouTube, nếu YouTube trả về lỗi `Sign in to confirm you're not a bot`, bạn có thể cấu hình cookies theo 1 trong 2 cách sau:

### Cách 1 (khuyên dùng): Dùng file `cookies.txt` (định dạng Netscape)
1. Mở tab ẩn danh, đăng nhập YouTube (nên dùng tài khoản phụ), sau đó xuất file cookies YouTube (ví dụ bằng tiện ích trình duyệt xuất Netscape `cookies.txt`) rồi đóng tab ẩn danh.
2. Lưu file vào `./data/youtube_cookies.txt` (khớp với `YTDLP_COOKIES_FILE=./data/youtube_cookies.txt` trong `.env`).
3. Hệ thống tự động đọc file mới ở mỗi lần tải (không cần khởi động lại server). Thư mục `data/` và `*cookies*.txt` đã được `.gitignore` loại trừ.

### Cách 2 (dự phòng ở local): Đọc trực tiếp từ trình duyệt
Trong `.env`, đặt biến `YTDLP_COOKIES_FROM_BROWSER` (và để trống hoặc không tạo file `data/youtube_cookies.txt`):
```env
YTDLP_COOKIES_FROM_BROWSER=firefox
```
- Hỗ trợ cú pháp `BROWSER[+KEYRING][:PROFILE][::CONTAINER]` (ví dụ: `firefox`, `edge`, `chrome`, `chrome:Default`).
- **Lưu ý trên Windows**: Chrome/Edge khi đang mở thường khóa hoặc mã hóa cơ sở dữ liệu cookies, nên **Cách 1** hoặc `firefox` ổn định hơn.

---

## 6. Chạy kiểm thử tự động

```powershell
.\.venv\Scripts\python.exe -m pytest -v
```
