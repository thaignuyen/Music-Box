"""
File moi truong Alembic: doc DATABASE_URL tu backend.config
va gan target_metadata tu backend.models.Base.
"""

from logging.config import fileConfig
from pathlib import Path
from alembic import context
from sqlalchemy import engine_from_config, pool

from backend.config import settings
from backend.models import Base

config = context.config

# Ghi de URL database tu .env / backend.config thay vi hardcode trong alembic.ini
config.set_main_option("sqlalchemy.url", settings.database_url)

# Dam bao thu muc chua SQLite ton tai truoc khi chay migration
if settings.database_url.startswith("sqlite:///"):
    db_file = Path(settings.database_url.replace("sqlite:///", "", 1))
    db_file.parent.mkdir(parents=True, exist_ok=True)

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    """Chay migration o che do offline (xuat SQL)."""
    url = config.get_main_option("sqlalchemy.url")
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    """Chay migration truc tiep len database dang ket noi."""
    connectable = engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )
    with connectable.connect() as connection:
        context.configure(connection=connection, target_metadata=target_metadata)
        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
