/**
 * Database models, schema guard, serializers (including per-song PNG covers), and greeting config helpers.
 */

import { utcNowIso } from "./http.ts";

export interface AlbumRow {
  id: number;
  title: string;
  artist: string;
  description: string;
  cover_path: string | null;
  is_public: number;
  song_count?: number;
  created_at: string;
  updated_at: string;
}

export interface SongRow {
  id: number;
  album_id: number | null;
  uploaded_by: number | null;
  title: string;
  artist: string;
  file_path: string;
  cover_path: string | null;
  cover_updated_at: string | null;
  duration: number;
  file_format: string;
  file_size: number;
  is_public: number;
  approval_status: string;
  created_at: string;
  album_title?: string | null;
  album_cover_path?: string | null;
  album_updated_at?: string | null;
  album_is_public?: number | null;
  uploader_username?: string | null;
  uploader_email?: string | null;
}

export interface MemberRow {
  id: number;
  username: string;
  email: string;
  role: string;
  approval_status: string;
  upload_count?: number;
  created_at: string;
}

export interface GreetingConfig {
  enabled: boolean;
  message: string;
  voice_mode: "tts" | "audio";
  tts_voice_name: string;
  tts_rate: number;
  tts_pitch: number;
  voice_file_path: string | null;
  voice_file_name: string;
  voice_file_format: string;
  voice_file_size: number;
  updated_at: string;
}

export const GREETING_SETTING_KEY = "greeting_config";

export const DEFAULT_GREETING_CONFIG: GreetingConfig = {
  enabled: true,
  message: "Chào {name}, quay lại musicbox",
  voice_mode: "tts",
  tts_voice_name: "vi-VN-HoaiMyNeural",
  tts_rate: 1.0,
  tts_pitch: 1.0,
  voice_file_path: null,
  voice_file_name: "",
  voice_file_format: "",
  voice_file_size: 0,
  updated_at: "",
};

let schemaInitialized = false;

export async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaInitialized) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
      approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
      created_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS albums (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      cover_path TEXT DEFAULT NULL,
      is_public INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS songs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      album_id INTEGER DEFAULT NULL,
      uploaded_by INTEGER DEFAULT NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      file_path TEXT NOT NULL,
      cover_path TEXT DEFAULT NULL,
      cover_updated_at TEXT DEFAULT NULL,
      duration INTEGER NOT NULL DEFAULT 0,
      file_format TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      is_public INTEGER NOT NULL DEFAULT 1,
      approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
      created_at TEXT NOT NULL,
      FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE SET NULL,
      FOREIGN KEY (uploaded_by) REFERENCES users(id) ON DELETE SET NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS refresh_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS r2_objects_ledger (
      storage_key TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS usage_monthly (
      month_key TEXT PRIMARY KEY,
      r2_class_a INTEGER NOT NULL DEFAULT 0,
      r2_class_b INTEGER NOT NULL DEFAULT 0,
      r2_egress_bytes INTEGER NOT NULL DEFAULT 0,
      worker_requests INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS usage_daily (
      day_key TEXT PRIMARY KEY,
      worker_requests INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS multipart_uploads (
      upload_id TEXT PRIMARY KEY,
      storage_key TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      filename TEXT NOT NULL,
      content_type TEXT NOT NULL,
      expected_size INTEGER NOT NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album_id INTEGER DEFAULT NULL,
      duration INTEGER NOT NULL DEFAULT 0,
      is_public INTEGER NOT NULL DEFAULT 1,
      parts_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS monthly_quota_alerts (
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
    )`),
    db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_admin ON users(role) WHERE role = 'admin'`),
  ]);
  schemaInitialized = true;
}

export function serializeAlbum(row: AlbumRow) {
  const hasCover = Boolean(row.cover_path);
  const coverUrl = hasCover ? `/api/media/covers/${row.id}?v=${row.updated_at}` : null;
  return {
    id: Number(row.id),
    title: row.title,
    artist: row.artist,
    description: row.description || "",
    cover_url: coverUrl,
    is_public: Boolean(row.is_public),
    song_count: Number(row.song_count ?? 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function serializeSong(row: SongRow) {
  const albumId = row.album_id !== null && row.album_id !== undefined ? Number(row.album_id) : null;
  const albumCoverUrl =
    albumId && row.album_cover_path
      ? `/api/media/covers/${albumId}?v=${row.album_updated_at ?? ""}`
      : null;

  const songCover = row.cover_path;
  const songCoverVer = row.cover_updated_at || row.created_at || "";
  const songCoverUrl = songCover ? `/api/media/song-covers/${row.id}?v=${songCoverVer}` : null;

  return {
    id: Number(row.id),
    album_id: albumId,
    album_title: row.album_title || "Single",
    title: row.title,
    artist: row.artist,
    duration: Number(row.duration ?? 0),
    file_format: row.file_format,
    file_size: Number(row.file_size ?? 0),
    is_public: Boolean(row.is_public),
    approval_status: row.approval_status || "approved",
    uploaded_by:
      row.uploaded_by !== null && row.uploaded_by !== undefined ? Number(row.uploaded_by) : null,
    uploader_username: row.uploader_username ?? null,
    uploader_email: row.uploader_email ?? null,
    stream_url: `/api/stream/${row.id}`,
    cover_url: songCoverUrl || albumCoverUrl,
    song_cover_url: songCoverUrl,
    has_custom_cover: Boolean(songCover),
    created_at: row.created_at,
  };
}

export function serializeMember(row: MemberRow) {
  return {
    id: Number(row.id),
    username: row.username,
    email: row.email,
    role: row.role,
    approval_status: row.approval_status || "approved",
    upload_count: Number(row.upload_count ?? 0),
    created_at: row.created_at,
  };
}

export async function loadGreetingConfig(db: D1Database): Promise<GreetingConfig> {
  const cfg: GreetingConfig = { ...DEFAULT_GREETING_CONFIG };
  const row = await db
    .prepare("SELECT value, updated_at FROM app_settings WHERE key = ?")
    .bind(GREETING_SETTING_KEY)
    .first<{ value: string; updated_at: string }>();

  if (row?.value) {
    try {
      const saved = JSON.parse(row.value) as Partial<GreetingConfig>;
      if (saved && typeof saved === "object") {
        Object.assign(cfg, saved);
      }
    } catch {
      // Fall back to default
    }
    if (row.updated_at) {
      cfg.updated_at = row.updated_at;
    }
  }
  return cfg;
}

export async function saveGreetingConfig(db: D1Database, cfg: GreetingConfig): Promise<GreetingConfig> {
  const now = utcNowIso();
  cfg.updated_at = now;
  const payload = JSON.stringify(cfg);
  await db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(GREETING_SETTING_KEY, payload, now)
    .run();
  return cfg;
}

export function serializeGreetingConfig(cfg: GreetingConfig) {
  const hasVoice = Boolean(cfg.voice_file_path);
  const version = cfg.updated_at || "1";
  const voiceUrl = hasVoice ? `/api/media/greeting-voice?v=${encodeURIComponent(version)}` : null;
  let mode: "tts" | "audio" = cfg.voice_mode || "tts";
  if (mode === "audio" && !hasVoice) {
    mode = "tts";
  }

  return {
    enabled: Boolean(cfg.enabled),
    message: String(cfg.message || ""),
    voice_mode: mode,
    tts_voice_name: String(cfg.tts_voice_name || ""),
    tts_rate: Number(cfg.tts_rate || 1.0),
    tts_pitch: Number(cfg.tts_pitch || 1.0),
    has_voice_file: hasVoice,
    voice_file_name: String(cfg.voice_file_name || ""),
    voice_file_format: String(cfg.voice_file_format || ""),
    voice_file_size: Number(cfg.voice_file_size || 0),
    voice_url: voiceUrl,
    updated_at: String(cfg.updated_at || ""),
  };
}
