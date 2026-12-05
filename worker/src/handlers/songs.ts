/**
 * Song management & upload routes: /api/songs/*
 * - Standard single-request upload (/api/songs/upload) for files <= 85 MB
 * - R2 Multipart chunked upload (/api/songs/upload/init, /part, /complete, /abort) for 85–150 MB files
 * - Per-song PNG cover art (POST/DELETE /api/songs/:id/cover)
 * - Direct audio URL import (POST /api/songs/import-url)
 */

import { type SongRow, serializeSong } from "../db.ts";
import {
  HttpError,
  asOptionalString,
  jsonResponse,
  parseEnvInt,
  parsePositiveInt,
  readJsonBody,
  utcNowIso,
} from "../http.ts";
import {
  checkAudioMagic,
  extractAudioDuration,
  generateStorageKey,
  getFileExtension,
  getOptionalUser,
  requireAdmin,
  requireApprovedUser,
  validateAudioMetadata,
  validateAudioUpload,
  validatePngUpload,
} from "../security.ts";
import {
  abortR2Multipart,
  completeR2Multipart,
  createR2Multipart,
  deleteMediaObject,
  putMediaObject,
  uploadR2MultipartPart,
} from "../storage.ts";

const SONG_SELECT_SQL = `
  SELECT s.*,
         a.title AS album_title,
         a.cover_path AS album_cover_path,
         a.updated_at AS album_updated_at,
         a.is_public AS album_is_public,
         u.username AS uploader_username,
         u.email AS uploader_email
  FROM songs s
  LEFT JOIN albums a ON s.album_id = a.id
  LEFT JOIN users u ON s.uploaded_by = u.id
`;

const MIME_TO_EXT: Record<string, string> = {
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/wave": ".wav",
  "audio/flac": ".flac",
  "audio/x-flac": ".flac",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/m4a": ".m4a",
  "audio/aac": ".m4a",
};

interface MultipartRow {
  upload_id: string;
  storage_key: string;
  user_id: number;
  filename: string;
  content_type: string;
  expected_size: number;
  title: string;
  artist: string;
  album_id: number | null;
  duration: number;
  is_public: number;
  parts_json: string;
  created_at: string;
}

function isBlockedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    h === "localhost" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".localhost")
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  if (h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) {
    return true;
  }
  return false;
}

async function readResponseBytesWithLimit(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = res.headers.get("Content-Length");
  if (declared && Number.parseInt(declared, 10) > maxBytes) {
    const maxMb = Math.floor(maxBytes / (1024 * 1024));
    throw new HttpError(413, `File nhac vuot qua gioi han ${maxMb}MB`);
  }
  if (!res.body) {
    throw new HttpError(400, "Không đọc được nội dung file từ đường link");
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      const maxMb = Math.floor(maxBytes / (1024 * 1024));
      throw new HttpError(413, `File nhac vuot qua gioi han ${maxMb}MB`);
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function handleSongRoutes(
  request: Request,
  env: Env,
  subpath: string,
): Promise<Response | null> {
  const method = request.method;
  const url = new URL(request.url);

  // GET /api/songs
  if ((subpath === "" || subpath === "/") && method === "GET") {
    const user = await getOptionalUser(request, env);
    const isAdmin = Boolean(user && user.role === "admin");
    const includePrivate = url.searchParams.get("include_private") === "true";
    const showAll = isAdmin && includePrivate;
    const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
    const albumIdParam = url.searchParams.get("album_id");

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (!showAll) {
      clauses.push(
        "s.is_public = 1 AND s.approval_status = 'approved' AND (s.album_id IS NULL OR a.is_public = 1)",
      );
    } else {
      clauses.push("s.approval_status = 'approved'");
    }

    if (albumIdParam !== null && albumIdParam.trim() !== "") {
      clauses.push("s.album_id = ?");
      params.push(parsePositiveInt(albumIdParam.trim(), "album_id"));
    }

    if (q) {
      const kw = `%${q.toLowerCase()}%`;
      clauses.push(
        "(LOWER(s.title) LIKE ? OR LOWER(s.artist) LIKE ? OR LOWER(COALESCE(a.title, '')) LIKE ?)",
      );
      params.push(kw, kw, kw);
    }

    const whereSql = clauses.join(" AND ");
    const { results } = await env.DB.prepare(
      `${SONG_SELECT_SQL} WHERE ${whereSql} ORDER BY s.created_at DESC`,
    )
      .bind(...params)
      .all<SongRow>();

    return jsonResponse({ songs: results.map(serializeSong) });
  }

  // GET /api/songs/my-uploads
  if (subpath === "/my-uploads" && method === "GET") {
    const currentUser = await requireApprovedUser(request, env);
    const { results } = await env.DB.prepare(
      `${SONG_SELECT_SQL} WHERE s.uploaded_by = ? ORDER BY s.created_at DESC`,
    )
      .bind(currentUser.id)
      .all<SongRow>();
    return jsonResponse({ songs: results.map(serializeSong) });
  }

  // DELETE /api/songs/my-uploads/:id
  const myUploadDel = /^\/my-uploads\/(\d+)$/.exec(subpath);
  if (myUploadDel && method === "DELETE") {
    const currentUser = await requireApprovedUser(request, env);
    const songId = parsePositiveInt(myUploadDel[1], "song_id");
    const song = await env.DB.prepare(
      "SELECT id, file_path, cover_path, uploaded_by, approval_status FROM songs WHERE id = ?",
    )
      .bind(songId)
      .first<{
        id: number;
        file_path: string;
        cover_path: string | null;
        uploaded_by: number | null;
        approval_status: string;
      }>();
    if (!song) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }

    const isAdmin = currentUser.role === "admin";
    const isOwner = song.uploaded_by !== null && Number(song.uploaded_by) === Number(currentUser.id);
    if (!isAdmin && !isOwner) {
      throw new HttpError(403, "Ban khong co quyen xoa bai hat nay");
    }
    if (!isAdmin && song.approval_status === "approved") {
      throw new HttpError(403, "Bai hat da duoc duyet cong khai, khong the tu xoa");
    }

    await env.DB.prepare("DELETE FROM songs WHERE id = ?").bind(songId).run();
    await deleteMediaObject(env, song.file_path);
    if (song.cover_path) {
      await deleteMediaObject(env, song.cover_path);
    }
    return jsonResponse({ message: "Da go bai hat thanh cong", deleted_id: songId });
  }

  // ==========================================================
  // R2 MULTIPART UPLOAD FOR LARGE FILES (80 MB – 150 MB)
  // ==========================================================

  // POST /api/songs/upload/init
  if (subpath === "/upload/init" && method === "POST") {
    const currentUser = await requireApprovedUser(request, env);
    const isAdmin = currentUser.role === "admin";
    const body = await readJsonBody(request);

    const filename = typeof body.filename === "string" ? body.filename.trim() : "";
    const contentType = typeof body.content_type === "string" ? body.content_type : null;
    const expectedSize = Number(body.file_size ?? 0);
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const artist = typeof body.artist === "string" ? body.artist.trim() : "";
    const duration = Math.max(0, Math.floor(Number(body.duration ?? 0) || 0));
    const requestedPublic = body.is_public === undefined ? true : Boolean(body.is_public);

    if (title.length < 1 || title.length > 200) {
      throw new HttpError(422, "Tên bài hát phải từ 1 đến 200 ký tự");
    }
    if (artist.length < 1 || artist.length > 200) {
      throw new HttpError(422, "Tên nghệ sĩ phải từ 1 đến 200 ký tự");
    }

    let parsedAlbumId: number | null = null;
    if (body.album_id !== undefined && body.album_id !== null && String(body.album_id).trim() !== "") {
      parsedAlbumId = parsePositiveInt(String(body.album_id).trim(), "album_id");
      const album = await env.DB.prepare("SELECT id, is_public FROM albums WHERE id = ?")
        .bind(parsedAlbumId)
        .first<{ id: number; is_public: number }>();
      if (!album) {
        throw new HttpError(404, "Album duoc chon khong ton tai");
      }
      if (!isAdmin && !Boolean(album.is_public)) {
        throw new HttpError(403, "Khong the tai nhac vao album rieng tu");
      }
    }

    const maxAudioBytes = parseEnvInt(env.MAX_AUDIO_SIZE_BYTES, 150 * 1024 * 1024);
    const { ext, mime } = validateAudioMetadata(filename, contentType, expectedSize, maxAudioBytes);

    const storageKey = generateStorageKey("songs", ext);
    const uploadId = await createR2Multipart(env, storageKey, mime, expectedSize);

    await env.DB.prepare(
      `INSERT INTO multipart_uploads (
        upload_id, storage_key, user_id, filename, content_type, expected_size,
        title, artist, album_id, duration, is_public, parts_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
    )
      .bind(
        uploadId,
        storageKey,
        currentUser.id,
        filename.slice(0, 200),
        mime,
        expectedSize,
        title,
        artist,
        parsedAlbumId,
        duration,
        isAdmin ? (requestedPublic ? 1 : 0) : 0,
        utcNowIso(),
      )
      .run();

    return jsonResponse({ upload_id: uploadId, chunk_size: 32 * 1024 * 1024 }, 201);
  }

  // POST /api/songs/upload/part?upload_id=...&part_number=...
  if (subpath === "/upload/part" && method === "POST") {
    const currentUser = await requireApprovedUser(request, env);
    const uploadId = url.searchParams.get("upload_id")?.trim() ?? "";
    const partNumber = parsePositiveInt(url.searchParams.get("part_number") ?? "", "part_number");

    const session = await env.DB.prepare("SELECT * FROM multipart_uploads WHERE upload_id = ?")
      .bind(uploadId)
      .first<MultipartRow>();
    if (!session) {
      throw new HttpError(404, "Không tìm thấy phiên upload multipart");
    }
    if (Number(session.user_id) !== Number(currentUser.id) && currentUser.role !== "admin") {
      throw new HttpError(403, "Không có quyền truy cập phiên upload này");
    }

    const chunkBytes = new Uint8Array(await request.arrayBuffer());
    if (chunkBytes.byteLength === 0) {
      throw new HttpError(400, "Mảnh dữ liệu upload rỗng");
    }

    // Validate magic bytes & extract duration on Part 1
    let detectedDuration = Number(session.duration || 0);
    if (partNumber === 1) {
      const ext = getFileExtension(session.filename);
      if (!checkAudioMagic(ext, chunkBytes)) {
        await abortR2Multipart(env, session.storage_key, uploadId);
        await env.DB.prepare("DELETE FROM multipart_uploads WHERE upload_id = ?").bind(uploadId).run();
        throw new HttpError(400, "Noi dung file nhac khong khop voi dinh dang khai bao");
      }
      if (detectedDuration === 0) {
        detectedDuration = extractAudioDuration(chunkBytes, ext);
      }
    }

    const uploadedPart = await uploadR2MultipartPart(
      env,
      session.storage_key,
      uploadId,
      partNumber,
      chunkBytes,
    );

    const existingParts = JSON.parse(session.parts_json || "[]") as R2UploadedPart[];
    const filtered = existingParts.filter((p) => p.partNumber !== partNumber);
    filtered.push({ partNumber: uploadedPart.partNumber, etag: uploadedPart.etag });
    filtered.sort((a, b) => a.partNumber - b.partNumber);

    await env.DB.prepare(
      "UPDATE multipart_uploads SET parts_json = ?, duration = ? WHERE upload_id = ?",
    )
      .bind(JSON.stringify(filtered), detectedDuration, uploadId)
      .run();

    return jsonResponse({ part_number: uploadedPart.partNumber, etag: uploadedPart.etag });
  }

  // POST /api/songs/upload/complete
  if (subpath === "/upload/complete" && method === "POST") {
    const currentUser = await requireApprovedUser(request, env);
    const isAdmin = currentUser.role === "admin";
    const body = await readJsonBody(request);
    const uploadId = typeof body.upload_id === "string" ? body.upload_id.trim() : "";

    const session = await env.DB.prepare("SELECT * FROM multipart_uploads WHERE upload_id = ?")
      .bind(uploadId)
      .first<MultipartRow>();
    if (!session) {
      throw new HttpError(404, "Không tìm thấy phiên upload multipart");
    }
    if (Number(session.user_id) !== Number(currentUser.id) && !isAdmin) {
      throw new HttpError(403, "Không có quyền hoàn tất phiên upload này");
    }

    const parts = JSON.parse(session.parts_json || "[]") as R2UploadedPart[];
    if (parts.length === 0) {
      throw new HttpError(400, "Chưa có mảnh dữ liệu nào được tải lên");
    }

    await completeR2Multipart(env, session.storage_key, uploadId, parts, Number(session.expected_size));

    const ext = getFileExtension(session.filename);
    const approvalStatus = isAdmin ? "approved" : "pending";
    const finalIsPublic = isAdmin ? Number(session.is_public) : 0;

    let insertedId: number;
    try {
      const inserted = await env.DB.prepare(
        `INSERT INTO songs (
          album_id, uploaded_by, title, artist, file_path, duration,
          file_format, file_size, is_public, approval_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING id`,
      )
        .bind(
          session.album_id,
          currentUser.id,
          session.title,
          session.artist,
          session.storage_key,
          Number(session.duration || 0),
          ext.replace(/^\./, "").toUpperCase(),
          Number(session.expected_size),
          finalIsPublic,
          approvalStatus,
          utcNowIso(),
        )
        .first<{ id: number }>();

      if (!inserted) {
        throw new HttpError(500, "Khong the luu metadata bai hat");
      }
      insertedId = Number(inserted.id);
    } catch (err) {
      await deleteMediaObject(env, session.storage_key);
      throw err;
    } finally {
      await env.DB.prepare("DELETE FROM multipart_uploads WHERE upload_id = ?").bind(uploadId).run();
    }

    const fullRow = await env.DB.prepare(`${SONG_SELECT_SQL} WHERE s.id = ?`)
      .bind(insertedId)
      .first<SongRow>();

    return jsonResponse(
      {
        song: fullRow ? serializeSong(fullRow) : null,
        pending_approval: approvalStatus === "pending",
      },
      201,
    );
  }

  // POST /api/songs/upload/abort
  if (subpath === "/upload/abort" && method === "POST") {
    const currentUser = await requireApprovedUser(request, env);
    const body = await readJsonBody(request);
    const uploadId = typeof body.upload_id === "string" ? body.upload_id.trim() : "";
    const session = await env.DB.prepare("SELECT * FROM multipart_uploads WHERE upload_id = ?")
      .bind(uploadId)
      .first<MultipartRow>();
    if (session && (Number(session.user_id) === Number(currentUser.id) || currentUser.role === "admin")) {
      await abortR2Multipart(env, session.storage_key, uploadId);
      await env.DB.prepare("DELETE FROM multipart_uploads WHERE upload_id = ?").bind(uploadId).run();
    }
    return jsonResponse({ aborted: true });
  }

  // POST /api/songs/upload (standard single-request upload <= 85 MB)
  if (subpath === "/upload" && method === "POST") {
    const currentUser = await requireApprovedUser(request, env);
    const isAdmin = currentUser.role === "admin";
    const form = await request.formData();

    const fileEntry = form.get("file");
    if (!(fileEntry instanceof File)) {
      throw new HttpError(400, "Thieu file nhac");
    }

    const rawTitle = String(form.get("title") ?? "").trim();
    const rawArtist = String(form.get("artist") ?? "").trim();
    if (rawTitle.length < 1 || rawTitle.length > 200) {
      throw new HttpError(422, "Tên bài hát phải từ 1 đến 200 ký tự");
    }
    if (rawArtist.length < 1 || rawArtist.length > 200) {
      throw new HttpError(422, "Tên nghệ sĩ phải từ 1 đến 200 ký tự");
    }

    let parsedAlbumId: number | null = null;
    const rawAlbumId = form.get("album_id");
    if (rawAlbumId !== null && String(rawAlbumId).trim() !== "") {
      parsedAlbumId = parsePositiveInt(String(rawAlbumId).trim(), "album_id");
      const album = await env.DB.prepare("SELECT id, is_public FROM albums WHERE id = ?")
        .bind(parsedAlbumId)
        .first<{ id: number; is_public: number }>();
      if (!album) {
        throw new HttpError(404, "Album duoc chon khong ton tai");
      }
      if (!isAdmin && !Boolean(album.is_public)) {
        throw new HttpError(403, "Khong the tai nhac vao album rieng tu");
      }
    }

    const rawDuration = Number.parseInt(String(form.get("duration") ?? "0"), 10);
    const inputDuration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;

    const rawIsPublic = form.get("is_public");
    const requestedPublic =
      rawIsPublic === null
        ? true
        : !["false", "0", "off", "no"].includes(String(rawIsPublic).trim().toLowerCase());

    const data = new Uint8Array(await fileEntry.arrayBuffer());
    const maxAudioBytes = parseEnvInt(env.MAX_AUDIO_SIZE_BYTES, 150 * 1024 * 1024);
    const { ext, mime } = validateAudioUpload(fileEntry.name, fileEntry.type, data, maxAudioBytes);

    const finalDuration = inputDuration > 0 ? inputDuration : extractAudioDuration(data, ext);
    const approvalStatus = isAdmin ? "approved" : "pending";
    const finalIsPublic = isAdmin ? (requestedPublic ? 1 : 0) : 0;
    const storageKey = generateStorageKey("songs", ext);

    await putMediaObject(env, storageKey, data, mime, "song");

    let insertedId: number;
    try {
      const inserted = await env.DB.prepare(
        `INSERT INTO songs (
          album_id, uploaded_by, title, artist, file_path, duration,
          file_format, file_size, is_public, approval_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING id`,
      )
        .bind(
          parsedAlbumId,
          currentUser.id,
          rawTitle,
          rawArtist,
          storageKey,
          finalDuration,
          ext.replace(/^\./, "").toUpperCase(),
          data.byteLength,
          finalIsPublic,
          approvalStatus,
          utcNowIso(),
        )
        .first<{ id: number }>();

      if (!inserted) {
        throw new HttpError(500, "Khong the luu metadata bai hat");
      }
      insertedId = Number(inserted.id);
    } catch (err) {
      await deleteMediaObject(env, storageKey);
      throw err;
    }

    const fullRow = await env.DB.prepare(`${SONG_SELECT_SQL} WHERE s.id = ?`)
      .bind(insertedId)
      .first<SongRow>();

    if (!fullRow) {
      throw new HttpError(500, "Khong the tai lai bai hat vua tao");
    }

    return jsonResponse(
      {
        song: serializeSong(fullRow),
        pending_approval: approvalStatus === "pending",
      },
      201,
    );
  }

  // POST /api/songs/import-url
  if (subpath === "/import-url" && method === "POST") {
    const admin = await requireAdmin(request, env);
    const body = await readJsonBody(request);
    const rawUrl = typeof body.url === "string" ? body.url.trim() : "";

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new HttpError(400, "Đường link không hợp lệ");
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new HttpError(400, "Chỉ hỗ trợ đường link HTTP hoặc HTTPS");
    }
    if (isBlockedHostname(parsedUrl.hostname)) {
      throw new HttpError(400, "Đường link không được phép truy cập địa chỉ nội bộ");
    }

    let albumId: number | null = null;
    if (body.album_id !== undefined && body.album_id !== null && String(body.album_id).trim() !== "") {
      albumId = parsePositiveInt(String(body.album_id), "album_id");
      const album = await env.DB.prepare("SELECT id FROM albums WHERE id = ?")
        .bind(albumId)
        .first<{ id: number }>();
      if (!album) {
        throw new HttpError(404, "Album được chọn không tồn tại");
      }
    }

    const host = parsedUrl.hostname.toLowerCase();
    if (
      host.includes("youtube.com") ||
      host.includes("youtu.be") ||
      host.includes("soundcloud.com")
    ) {
      throw new HttpError(
        400,
        "Cloudflare Workers chỉ hỗ trợ link tải trực tiếp file nhạc (.mp3, .wav, .flac, .m4a). Với link YouTube/SoundCloud, vui lòng tải file lên trực tiếp hoặc dùng bản Desktop.",
      );
    }

    const upstream = await fetch(parsedUrl.toString(), {
      redirect: "follow",
      headers: { "User-Agent": "MusicBox-Worker/1.0" },
    });
    if (!upstream.ok) {
      throw new HttpError(400, `Không thể tải file từ đường link (HTTP ${upstream.status})`);
    }

    const contentType = (upstream.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
    const pathName = decodeURIComponent(parsedUrl.pathname.split("/").pop() || "track");
    const extFromUrl = getFileExtension(pathName);
    const ext = extFromUrl || MIME_TO_EXT[contentType] || "";
    if (!ext) {
      throw new HttpError(
        400,
        "Đường link không trỏ trực tiếp tới file âm thanh hợp lệ (MP3, WAV, FLAC, M4A)",
      );
    }

    // Cap direct in-memory URL fetch at 80 MB inside Worker isolate memory limit
    const maxFetchBytes = Math.min(parseEnvInt(env.MAX_AUDIO_SIZE_BYTES, 80 * 1024 * 1024), 80 * 1024 * 1024);
    const data = await readResponseBytesWithLimit(upstream, maxFetchBytes);
    const filename = extFromUrl ? pathName : `${pathName}${ext}`;
    const validated = validateAudioUpload(filename, contentType || null, data, maxFetchBytes);

    const fallbackTitle = filename.replace(/\.[^.]+$/, "").trim() || "Untitled";
    const title = (typeof body.title === "string" && body.title.trim()) || fallbackTitle;
    const artist = (typeof body.artist === "string" && body.artist.trim()) || "Unknown Artist";
    const isPublic = body.is_public === undefined ? true : Boolean(body.is_public);
    const duration = extractAudioDuration(data, validated.ext);
    const storageKey = generateStorageKey("songs", validated.ext);

    await putMediaObject(env, storageKey, data, validated.mime, "song");

    let insertedId: number;
    try {
      const inserted = await env.DB.prepare(
        `INSERT INTO songs (
          album_id, uploaded_by, title, artist, file_path, duration,
          file_format, file_size, is_public, approval_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?)
        RETURNING id`,
      )
        .bind(
          albumId,
          admin.id,
          title.slice(0, 200),
          artist.slice(0, 200),
          storageKey,
          duration,
          validated.ext.replace(/^\./, "").toUpperCase(),
          data.byteLength,
          isPublic ? 1 : 0,
          utcNowIso(),
        )
        .first<{ id: number }>();

      if (!inserted) {
        throw new HttpError(500, "Khong the luu bai hat");
      }
      insertedId = Number(inserted.id);
    } catch (err) {
      await deleteMediaObject(env, storageKey);
      throw err;
    }

    const fullRow = await env.DB.prepare(`${SONG_SELECT_SQL} WHERE s.id = ?`)
      .bind(insertedId)
      .first<SongRow>();

    return jsonResponse(
      {
        job_id: `song-${insertedId}`,
        stage: "done",
        progress: 100,
        message: "Đã tải nhạc từ đường link thành công",
        song: fullRow ? serializeSong(fullRow) : null,
      },
      202,
    );
  }

  // GET /api/songs/import-status/:jobId
  const importStatusMatch = /^\/import-status\/([^/]+)$/.exec(subpath);
  if (importStatusMatch && method === "GET") {
    await requireAdmin(request, env);
    const jobId = decodeURIComponent(importStatusMatch[1]);
    const idMatch = /^song-(\d+)$/.exec(jobId);
    if (!idMatch) {
      throw new HttpError(404, "Không tìm thấy tiến trình tải nhạc này");
    }
    const songId = parsePositiveInt(idMatch[1], "song_id");
    const fullRow = await env.DB.prepare(`${SONG_SELECT_SQL} WHERE s.id = ?`)
      .bind(songId)
      .first<SongRow>();
    if (!fullRow) {
      throw new HttpError(404, "Không tìm thấy tiến trình tải nhạc này");
    }
    return jsonResponse({
      job_id: jobId,
      stage: "done",
      progress: 100,
      message: "Đã tải nhạc lên kho lưu trữ thành công",
      song: serializeSong(fullRow),
    });
  }

  // POST /api/songs/:id/cover & DELETE /api/songs/:id/cover (Per-song PNG cover art)
  const songCoverMatch = /^\/(\d+)\/cover$/.exec(subpath);
  if (songCoverMatch && method === "POST") {
    await requireAdmin(request, env);
    const songId = parsePositiveInt(songCoverMatch[1], "song_id");
    const song = await env.DB.prepare("SELECT id, cover_path FROM songs WHERE id = ?")
      .bind(songId)
      .first<{ id: number; cover_path: string | null }>();
    if (!song) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }

    const form = await request.formData();
    const fileEntry = form.get("file");
    if (!(fileEntry instanceof File)) {
      throw new HttpError(400, "Thieu file anh PNG");
    }

    const data = new Uint8Array(await fileEntry.arrayBuffer());
    const maxImageBytes = parseEnvInt(env.MAX_IMAGE_SIZE_BYTES, 5 * 1024 * 1024);
    const { ext, mime } = validatePngUpload(fileEntry.name, fileEntry.type, data, maxImageBytes);

    const newKey = generateStorageKey("covers", ext);
    await putMediaObject(env, newKey, data, mime, "song_cover");

    try {
      await env.DB.prepare("UPDATE songs SET cover_path = ?, cover_updated_at = ? WHERE id = ?")
        .bind(newKey, utcNowIso(), songId)
        .run();
    } catch (err) {
      await deleteMediaObject(env, newKey);
      throw err;
    }

    if (song.cover_path && song.cover_path !== newKey) {
      await deleteMediaObject(env, song.cover_path);
    }

    const updated = await env.DB.prepare(`${SONG_SELECT_SQL} WHERE s.id = ?`)
      .bind(songId)
      .first<SongRow>();
    if (!updated) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }
    return jsonResponse({ song: serializeSong(updated) });
  }

  if (songCoverMatch && method === "DELETE") {
    await requireAdmin(request, env);
    const songId = parsePositiveInt(songCoverMatch[1], "song_id");
    const song = await env.DB.prepare("SELECT id, cover_path FROM songs WHERE id = ?")
      .bind(songId)
      .first<{ id: number; cover_path: string | null }>();
    if (!song) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }

    await env.DB.prepare("UPDATE songs SET cover_path = NULL, cover_updated_at = NULL WHERE id = ?")
      .bind(songId)
      .run();
    if (song.cover_path) {
      await deleteMediaObject(env, song.cover_path);
    }

    const updated = await env.DB.prepare(`${SONG_SELECT_SQL} WHERE s.id = ?`)
      .bind(songId)
      .first<SongRow>();
    if (!updated) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }
    return jsonResponse({ song: serializeSong(updated) });
  }

  // /api/songs/:id (GET, PUT, DELETE)
  const idMatch = /^\/(\d+)$/.exec(subpath);
  if (!idMatch) return null;
  const songId = parsePositiveInt(idMatch[1], "song_id");

  if (method === "GET") {
    const user = await getOptionalUser(request, env);
    const isAdmin = Boolean(user && user.role === "admin");
    const row = await env.DB.prepare(`${SONG_SELECT_SQL} WHERE s.id = ?`)
      .bind(songId)
      .first<SongRow>();
    if (!row) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }

    const isOwner = Boolean(
      user && row.uploaded_by !== null && Number(row.uploaded_by) === Number(user.id),
    );
    const albumPrivate = row.album_id !== null && !Boolean(row.album_is_public);
    const notApproved = (row.approval_status || "approved") !== "approved";

    if (notApproved && !(isAdmin || isOwner)) {
      throw new HttpError(403, "Bai hat dang cho Admin phe duyet");
    }
    if ((!Boolean(row.is_public) || albumPrivate) && !(isAdmin || (isOwner && notApproved))) {
      throw new HttpError(403, "Ban khong co quyen truy cap bai hat nay");
    }

    return jsonResponse({ song: serializeSong(row) });
  }

  if (method === "PUT") {
    await requireAdmin(request, env);
    const song = await env.DB.prepare("SELECT * FROM songs WHERE id = ?")
      .bind(songId)
      .first<SongRow>();
    if (!song) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }

    const body = await readJsonBody(request);
    let newAlbumId: number | null = song.album_id;
    if (body.clear_album === true) {
      newAlbumId = null;
    } else if (body.album_id !== undefined && body.album_id !== null) {
      const targetId = parsePositiveInt(String(body.album_id), "album_id");
      const album = await env.DB.prepare("SELECT id FROM albums WHERE id = ?")
        .bind(targetId)
        .first<{ id: number }>();
      if (!album) {
        throw new HttpError(404, "Album dich khong ton tai");
      }
      newAlbumId = targetId;
    }

    const newTitle = asOptionalString(body.title, "title", 1, 200) ?? song.title;
    const newArtist = asOptionalString(body.artist, "artist", 1, 200) ?? song.artist;
    const newDuration =
      typeof body.duration === "number" && Number.isFinite(body.duration) && body.duration >= 0
        ? Math.floor(body.duration)
        : song.duration;
    const newPublic =
      body.is_public !== undefined && body.is_public !== null
        ? body.is_public
          ? 1
          : 0
        : song.is_public;

    await env.DB.prepare(
      `UPDATE songs
       SET title = ?, artist = ?, album_id = ?, duration = ?, is_public = ?
       WHERE id = ?`,
    )
      .bind(newTitle, newArtist, newAlbumId, newDuration, newPublic, songId)
      .run();

    const updated = await env.DB.prepare(`${SONG_SELECT_SQL} WHERE s.id = ?`)
      .bind(songId)
      .first<SongRow>();
    if (!updated) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }
    return jsonResponse({ song: serializeSong(updated) });
  }

  if (method === "DELETE") {
    await requireAdmin(request, env);
    const song = await env.DB.prepare("SELECT id, file_path, cover_path FROM songs WHERE id = ?")
      .bind(songId)
      .first<{ id: number; file_path: string; cover_path: string | null }>();
    if (!song) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }

    await env.DB.prepare("DELETE FROM songs WHERE id = ?").bind(songId).run();
    await deleteMediaObject(env, song.file_path);
    if (song.cover_path) {
      await deleteMediaObject(env, song.cover_path);
    }
    return jsonResponse({ message: "Da xoa bai hat thanh cong", deleted_id: songId });
  }

  return null;
}
