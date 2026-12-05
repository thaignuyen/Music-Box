/**
 * Media streaming & cover routes backed by Cloudflare R2 (+ Edge Cache for public covers):
 * - GET /api/stream/:songId (HTTP Range 206, 1 Class B op per request)
 * - GET /api/media/covers/:albumId (Edge cached for public albums -> 0 R2 ops on cache HIT)
 * - GET /api/media/song-covers/:songId (Per-song PNG cover, Edge cached when public)
 * - GET /api/media/greeting-voice (HTTP Range 206)
 * - GET /api/media/greeting-tts (503 graceful fallback to browser Web Speech TTS)
 */

import { GREETING_SETTING_KEY, type GreetingConfig } from "../db.ts";
import { HttpError, parsePositiveInt } from "../http.ts";
import { getFileExtension, getOptionalUser } from "../security.ts";
import { buildCachedImageResponse, buildMediaStreamResponse } from "../storage.ts";

const AUDIO_MIME_MAP: Record<string, string> = {
  MP3: "audio/mpeg",
  WAV: "audio/wav",
  FLAC: "audio/flac",
  M4A: "audio/mp4",
  OGG: "audio/ogg",
  WEBM: "audio/webm",
};

const IMAGE_MIME_MAP: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

export async function handleMediaRoutes(
  request: Request,
  env: Env,
  pathname: string,
  ctx: ExecutionContext,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  // GET /api/stream/:songId
  const streamMatch = /^\/api\/stream\/(\d+)$/.exec(pathname);
  if (streamMatch) {
    const songId = parsePositiveInt(streamMatch[1], "song_id");
    const user = await getOptionalUser(request, env);

    const row = await env.DB.prepare(
      `SELECT s.id, s.file_path, s.file_format, s.is_public,
              s.approval_status, s.uploaded_by,
              s.album_id, a.is_public AS album_is_public
       FROM songs s
       LEFT JOIN albums a ON s.album_id = a.id
       WHERE s.id = ?`,
    )
      .bind(songId)
      .first<{
        id: number;
        file_path: string;
        file_format: string;
        is_public: number;
        approval_status: string;
        uploaded_by: number | null;
        album_id: number | null;
        album_is_public: number | null;
      }>();

    if (!row) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }

    const isAdmin = Boolean(user && user.role === "admin");
    const isOwner = Boolean(
      user && row.uploaded_by !== null && Number(row.uploaded_by) === Number(user.id),
    );
    const notApproved = (row.approval_status || "approved") !== "approved";
    const isPrivate =
      !Boolean(row.is_public) || (row.album_id !== null && !Boolean(row.album_is_public));

    if (notApproved && !(isAdmin || isOwner)) {
      throw new HttpError(403, "Bai hat dang cho Admin phe duyet");
    }
    if (isPrivate && !(isAdmin || (isOwner && notApproved))) {
      throw new HttpError(403, "Khong co quyen phat bai hat rieng tu nay");
    }

    const mediaType =
      AUDIO_MIME_MAP[String(row.file_format).toUpperCase()] ?? "application/octet-stream";
    const cacheControl = isPrivate ? "private, no-store" : "public, max-age=3600";
    return buildMediaStreamResponse(env, row.file_path, request, mediaType, cacheControl, ctx);
  }

  // GET /api/media/covers/:albumId
  const coverMatch = /^\/api\/media\/covers\/(\d+)$/.exec(pathname);
  if (coverMatch) {
    const albumId = parsePositiveInt(coverMatch[1], "album_id");
    const user = await getOptionalUser(request, env);

    const album = await env.DB.prepare("SELECT id, cover_path, is_public FROM albums WHERE id = ?")
      .bind(albumId)
      .first<{ id: number; cover_path: string | null; is_public: number }>();

    if (!album || !album.cover_path) {
      throw new HttpError(404, "Khong tim thay anh bia album");
    }

    const isAdmin = Boolean(user && user.role === "admin");
    const isPrivate = !Boolean(album.is_public);
    if (isPrivate && !isAdmin) {
      throw new HttpError(403, "Khong co quyen xem anh bia album rieng tu");
    }

    const ext = getFileExtension(album.cover_path);
    const mime = IMAGE_MIME_MAP[ext] ?? "image/jpeg";
    return buildCachedImageResponse(env, album.cover_path, request, mime, isPrivate, ctx);
  }

  // GET /api/media/song-covers/:songId
  const songCoverMatch = /^\/api\/media\/song-covers\/(\d+)$/.exec(pathname);
  if (songCoverMatch) {
    const songId = parsePositiveInt(songCoverMatch[1], "song_id");
    const user = await getOptionalUser(request, env);

    const row = await env.DB.prepare(
      `SELECT s.id, s.cover_path, s.is_public, s.approval_status, s.uploaded_by,
              s.album_id, a.is_public AS album_is_public
       FROM songs s
       LEFT JOIN albums a ON s.album_id = a.id
       WHERE s.id = ?`,
    )
      .bind(songId)
      .first<{
        id: number;
        cover_path: string | null;
        is_public: number;
        approval_status: string;
        uploaded_by: number | null;
        album_id: number | null;
        album_is_public: number | null;
      }>();

    if (!row || !row.cover_path) {
      throw new HttpError(404, "Khong tim thay anh PNG cua bai hat");
    }

    const isAdmin = Boolean(user && user.role === "admin");
    const isOwner = Boolean(
      user && row.uploaded_by !== null && Number(row.uploaded_by) === Number(user.id),
    );
    const notApproved = (row.approval_status || "approved") !== "approved";
    const isPrivate =
      !Boolean(row.is_public) || (row.album_id !== null && !Boolean(row.album_is_public));

    if (notApproved && !(isAdmin || isOwner)) {
      throw new HttpError(403, "Bai hat dang cho Admin phe duyet");
    }
    if (isPrivate && !(isAdmin || (isOwner && notApproved))) {
      throw new HttpError(403, "Khong co quyen xem anh bai hat rieng tu nay");
    }

    const ext = getFileExtension(row.cover_path);
    const mime = IMAGE_MIME_MAP[ext] ?? "image/png";
    return buildCachedImageResponse(env, row.cover_path, request, mime, isPrivate || notApproved, ctx);
  }

  // GET /api/media/greeting-voice
  if (pathname === "/api/media/greeting-voice") {
    const row = await env.DB.prepare("SELECT value FROM app_settings WHERE key = ?")
      .bind(GREETING_SETTING_KEY)
      .first<{ value: string }>();

    if (!row?.value) {
      throw new HttpError(404, "Chưa có file giọng nói lời chào");
    }

    let cfg: Partial<GreetingConfig>;
    try {
      cfg = JSON.parse(row.value) as Partial<GreetingConfig>;
    } catch {
      throw new HttpError(404, "Cấu hình lời chào không hợp lệ");
    }

    const voiceKey = cfg.voice_file_path;
    if (!voiceKey) {
      throw new HttpError(404, "Chưa có file giọng nói lời chào");
    }

    const fmt = String(cfg.voice_file_format || getFileExtension(voiceKey).replace(/^\./, "")).toUpperCase();
    const mediaType = AUDIO_MIME_MAP[fmt] ?? "audio/mpeg";
    return buildMediaStreamResponse(env, voiceKey, request, mediaType, "public, max-age=3600", ctx);
  }

  // GET /api/media/greeting-tts (client automatically falls back to browser Web Speech TTS)
  if (pathname === "/api/media/greeting-tts") {
    throw new HttpError(503, "Chế độ web sử dụng giọng đọc trình duyệt hoặc file giọng nói đã import");
  }

  return null;
}
