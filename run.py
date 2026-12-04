"""
File khoi chay nhanh server Local Playlist Music.
Chay lenh: python run.py
"""

import os
import uvicorn
from backend.config import settings

if __name__ == "__main__":
    # Mac dinh tat reload de server chay on dinh, khong bao gio bi restart giua chung
    # khi dang tai/convert nhac tu link hoac khi desktop_app/WebView2 ghi file trong data/.
    # Chi bat reload khi lap trinh vien chu dong dat APP_RELOAD=true trong .env.
    reload_enabled = os.getenv("APP_RELOAD", "false").strip().lower() == "true"
    uvicorn.run(
        "backend.main:app",
        host=settings.app_host,
        port=settings.app_port,
        reload=reload_enabled,
        reload_dirs=["backend"] if reload_enabled else None,
        reload_excludes=["data", "data/*", "*.db", "*.log"] if reload_enabled else None,
    )
