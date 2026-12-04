/**
 * Admin Dashboard routes: /api/admin/*
 */

import {
  type MemberRow,
  type SongRow,
  getCurrentStorageUsed,
  loadGreetingConfig,
  saveGreetingConfig,
  serializeGreetingConfig,
  serializeMember,
  serializeSong,
} from "../db.ts";
import {
  HttpError,
  asOptionalString,
  jsonResponse,
  parseEnvInt,
  parsePositiveInt,
  readJsonBody,
} from "../http.ts";
import {
  generateStorageKey,
  requireAdmin,
  validateVoiceUpload,
} from "../security.ts";
import {
  deleteMediaObject,
  getActiveStorageBackendName,
  putMediaObject,
} from "../storage.ts";

const ALLOWED_STATUSES = new Set(["all", "pending", "approved", "rejected"]);
const ALLOWED_APPROVAL_TARGETS = new Set(["approved", "rejected", "pending"]);

export async function handleAdminRoutes(
  request: Request,
  env: Env,
  subpath: string,
): Promise<Response | null> {
  const method = request.method;
  const url = new URL(request.url);

  // GET /api/admin/stats
  if (subpath === "/stats" && method === "GET") {
    await requireAdmin(request, env);

    const [albumsStat, songsStat, usersStat] = await Promise.all([
      env.DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN is_public = 1 THEN 1 ELSE 0 END) AS public_count
         FROM albums`,
      ).first<{ total: number; public_count: number | null }>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN is_public = 1 AND approval_status = 'approved' THEN 1 ELSE 0 END) AS public_count,
                SUM(CASE WHEN approval_status = 'approved' THEN 1 ELSE 0 END) AS approved_count,
                SUM(CASE WHEN approval_status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
                SUM(CASE WHEN approval_status = 'rejected' THEN 1 ELSE 0 END) AS rejected_count,
                COALESCE(SUM(file_size), 0) AS total_bytes
         FROM songs`,
      ).first<{
        total: number;
        public_count: number | null;
        approved_count: number | null;
        pending_count: number | null;
        rejected_count: number | null;
        total_bytes: number | null;
      }>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN role = 'user' AND approval_status = 'pending' THEN 1 ELSE 0 END) AS pending_members,
                SUM(CASE WHEN role = 'user' AND approval_status = 'approved' THEN 1 ELSE 0 END) AS approved_members,
                SUM(CASE WHEN role = 'user' AND approval_status = 'rejected' THEN 1 ELSE 0 END) AS rejected_members
         FROM users`,
      ).first<{
        total: number;
        pending_members: number | null;
        approved_members: number | null;
        rejected_members: number | null;
      }>(),
    ]);

    const usedBytes = Number(songsStat?.total_bytes ?? 0);
    const limitBytes = parseEnvInt(env.MAX_STORAGE_BYTES, 471_859_200);
    const maxAudioBytes = parseEnvInt(env.MAX_AUDIO_SIZE_BYTES, 25 * 1024 * 1024);
    const maxImageBytes = parseEnvInt(env.MAX_IMAGE_SIZE_BYTES, 5 * 1024 * 1024);
    const usedPercent =
      limitBytes > 0 ? Math.round((usedBytes / limitBytes) * 10000) / 100 : 0;

    return jsonResponse({
      albums: {
        total: Number(albumsStat?.total ?? 0),
        public: Number(albumsStat?.public_count ?? 0),
      },
      songs: {
        total: Number(songsStat?.total ?? 0),
        approved: Number(songsStat?.approved_count ?? 0),
        public: Number(songsStat?.public_count ?? 0),
        pending: Number(songsStat?.pending_count ?? 0),
        rejected: Number(songsStat?.rejected_count ?? 0),
      },
      users: {
        total: Number(usersStat?.total ?? 0),
        pending: Number(usersStat?.pending_members ?? 0),
        approved: Number(usersStat?.approved_members ?? 0),
        rejected: Number(usersStat?.rejected_members ?? 0),
      },
      storage: {
        backend: getActiveStorageBackendName(env),
        db_backend: "d1",
        used_bytes: usedBytes,
        limit_bytes: limitBytes,
        used_percent: usedPercent,
        max_audio_mb: Math.floor(maxAudioBytes / (1024 * 1024)),
        max_image_mb: Math.floor(maxImageBytes / (1024 * 1024)),
      },
    });
  }

  // GET /api/admin/members
  if (subpath === "/members" && method === "GET") {
    await requireAdmin(request, env);
    const statusFilter = url.searchParams.get("status") ?? "all";
    if (!ALLOWED_STATUSES.has(statusFilter)) {
      throw new HttpError(422, "Trang thai loc thanh vien khong hop le");
    }

    const whereClause =
      statusFilter === "all" ? "u.role = 'user'" : "u.role = 'user' AND u.approval_status = ?";
    const stmt = env.DB.prepare(
      `SELECT u.id, u.username, u.email, u.role, u.approval_status, u.created_at,
              (SELECT COUNT(*) FROM songs s WHERE s.uploaded_by = u.id) AS upload_count
       FROM users u
       WHERE ${whereClause}
       ORDER BY
         CASE u.approval_status
           WHEN 'pending' THEN 0
           WHEN 'approved' THEN 1
           ELSE 2
         END,
         u.created_at DESC`,
    );

    const [{ results }, countsRow] = await Promise.all([
      statusFilter === "all" ? stmt.all<MemberRow>() : stmt.bind(statusFilter).all<MemberRow>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN approval_status = 'pending' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN approval_status = 'approved' THEN 1 ELSE 0 END) AS approved,
                SUM(CASE WHEN approval_status = 'rejected' THEN 1 ELSE 0 END) AS rejected
         FROM users
         WHERE role = 'user'`,
      ).first<{
        total: number;
        pending: number | null;
        approved: number | null;
        rejected: number | null;
      }>(),
    ]);

    return jsonResponse({
      members: results.map(serializeMember),
      counts: {
        total: Number(countsRow?.total ?? 0),
        pending: Number(countsRow?.pending ?? 0),
        approved: Number(countsRow?.approved ?? 0),
        rejected: Number(countsRow?.rejected ?? 0),
      },
    });
  }

  // PUT /api/admin/members/:userId/approval
  const memberApprovalMatch = /^\/members\/(\d+)\/approval$/.exec(subpath);
  if (memberApprovalMatch && method === "PUT") {
    await requireAdmin(request, env);
    const userId = parsePositiveInt(memberApprovalMatch[1], "user_id");
    const body = await readJsonBody(request);
    const targetStatus = typeof body.status === "string" ? body.status : "";
    if (!ALLOWED_APPROVAL_TARGETS.has(targetStatus)) {
      throw new HttpError(422, "Trang thai phe duyet khong hop le");
    }

    const member = await env.DB.prepare("SELECT id, role FROM users WHERE id = ?")
      .bind(userId)
      .first<{ id: number; role: string }>();
    if (!member) {
      throw new HttpError(404, "Khong tim thay thanh vien");
    }
    if (member.role === "admin") {
      throw new HttpError(400, "Khong the thay doi trang thai duyet cua tai khoan Admin");
    }

    const ops = [env.DB.prepare("UPDATE users SET approval_status = ? WHERE id = ?").bind(targetStatus, userId)];
    if (targetStatus !== "approved") {
      ops.push(env.DB.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?").bind(userId));
    }
    await env.DB.batch(ops);

    const updated = await env.DB.prepare(
      `SELECT u.id, u.username, u.email, u.role, u.approval_status, u.created_at,
              (SELECT COUNT(*) FROM songs s WHERE s.uploaded_by = u.id) AS upload_count
       FROM users u
       WHERE u.id = ?`,
    )
      .bind(userId)
      .first<MemberRow>();
    if (!updated) {
      throw new HttpError(404, "Khong tim thay thanh vien");
    }
    return jsonResponse({ member: serializeMember(updated) });
  }

  // DELETE /api/admin/members/:userId
  const memberDeleteMatch = /^\/members\/(\d+)$/.exec(subpath);
  if (memberDeleteMatch && method === "DELETE") {
    await requireAdmin(request, env);
    const userId = parsePositiveInt(memberDeleteMatch[1], "user_id");
    const member = await env.DB.prepare("SELECT id, role FROM users WHERE id = ?")
      .bind(userId)
      .first<{ id: number; role: string }>();
    if (!member) {
      throw new HttpError(404, "Khong tim thay thanh vien");
    }
    if (member.role === "admin") {
      throw new HttpError(400, "Khong the xoa tai khoan Admin");
    }

    await env.DB.batch([
      env.DB.prepare("UPDATE songs SET uploaded_by = NULL WHERE uploaded_by = ?").bind(userId),
      env.DB.prepare("DELETE FROM refresh_tokens WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
    ]);
    return jsonResponse({ message: "Da xoa thanh vien thanh cong", deleted_id: userId });
  }

  // GET /api/admin/song-submissions
  if (subpath === "/song-submissions" && method === "GET") {
    await requireAdmin(request, env);
    const statusFilter = url.searchParams.get("status") ?? "pending";
    if (!ALLOWED_STATUSES.has(statusFilter)) {
      throw new HttpError(422, "Trang thai loc bai hat khong hop le");
    }

    const baseScope = "(u.role = 'user' OR s.approval_status != 'approved')";
    const whereSql =
      statusFilter === "all" ? baseScope : `${baseScope} AND s.approval_status = ?`;

    const stmt = env.DB.prepare(
      `SELECT s.*,
              a.title AS album_title,
              a.cover_path AS album_cover_path,
              a.updated_at AS album_updated_at,
              u.username AS uploader_username,
              u.email AS uploader_email
       FROM songs s
       LEFT JOIN albums a ON s.album_id = a.id
       LEFT JOIN users u ON s.uploaded_by = u.id
       WHERE ${whereSql}
       ORDER BY
         CASE s.approval_status
           WHEN 'pending' THEN 0
           WHEN 'rejected' THEN 1
           ELSE 2
         END,
         s.created_at DESC`,
    );

    const [{ results }, countsRow] = await Promise.all([
      statusFilter === "all" ? stmt.all<SongRow>() : stmt.bind(statusFilter).all<SongRow>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN s.approval_status = 'pending' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN s.approval_status = 'approved' THEN 1 ELSE 0 END) AS approved,
                SUM(CASE WHEN s.approval_status = 'rejected' THEN 1 ELSE 0 END) AS rejected
         FROM songs s
         LEFT JOIN users u ON s.uploaded_by = u.id
         WHERE ${baseScope}`,
      ).first<{
        total: number;
        pending: number | null;
        approved: number | null;
        rejected: number | null;
      }>(),
    ]);

    return jsonResponse({
      songs: results.map(serializeSong),
      counts: {
        total: Number(countsRow?.total ?? 0),
        pending: Number(countsRow?.pending ?? 0),
        approved: Number(countsRow?.approved ?? 0),
        rejected: Number(countsRow?.rejected ?? 0),
      },
    });
  }

  // PUT /api/admin/song-submissions/:songId/approval
  const songApprovalMatch = /^\/song-submissions\/(\d+)\/approval$/.exec(subpath);
  if (songApprovalMatch && method === "PUT") {
    await requireAdmin(request, env);
    const songId = parsePositiveInt(songApprovalMatch[1], "song_id");
    const song = await env.DB.prepare("SELECT * FROM songs WHERE id = ?")
      .bind(songId)
      .first<SongRow>();
    if (!song) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }

    const body = await readJsonBody(request);
    const targetStatus = typeof body.status === "string" ? body.status : "";
    if (!ALLOWED_APPROVAL_TARGETS.has(targetStatus)) {
      throw new HttpError(422, "Trang thai phe duyet bai hat khong hop le");
    }

    let newAlbumId: number | null = song.album_id;
    if (body.clear_album === true) {
      newAlbumId = null;
    } else if (body.album_id !== undefined && body.album_id !== null) {
      const aid = parsePositiveInt(String(body.album_id), "album_id");
      const album = await env.DB.prepare("SELECT id FROM albums WHERE id = ?")
        .bind(aid)
        .first<{ id: number }>();
      if (!album) {
        throw new HttpError(404, "Album dich khong ton tai");
      }
      newAlbumId = aid;
    }

    const newTitle = asOptionalString(body.title, "title", 1, 200) ?? song.title;
    const newArtist = asOptionalString(body.artist, "artist", 1, 200) ?? song.artist;
    const newIsPublic = targetStatus === "approved" ? 1 : 0;

    await env.DB.prepare(
      `UPDATE songs
       SET approval_status = ?, is_public = ?, title = ?, artist = ?, album_id = ?
       WHERE id = ?`,
    )
      .bind(targetStatus, newIsPublic, newTitle, newArtist, newAlbumId, songId)
      .run();

    const updated = await env.DB.prepare(
      `SELECT s.*,
              a.title AS album_title,
              a.cover_path AS album_cover_path,
              a.updated_at AS album_updated_at,
              u.username AS uploader_username,
              u.email AS uploader_email
       FROM songs s
       LEFT JOIN albums a ON s.album_id = a.id
       LEFT JOIN users u ON s.uploaded_by = u.id
       WHERE s.id = ?`,
    )
      .bind(songId)
      .first<SongRow>();
    if (!updated) {
      throw new HttpError(404, "Khong tim thay bai hat");
    }
    return jsonResponse({ song: serializeSong(updated) });
  }

  // PUT /api/admin/greeting
  if (subpath === "/greeting" && method === "PUT") {
    await requireAdmin(request, env);
    const body = await readJsonBody(request);
    const cfg = await loadGreetingConfig(env.DB);

    if (body.enabled !== undefined && body.enabled !== null) {
      cfg.enabled = Boolean(body.enabled);
    }
    if (body.message !== undefined && body.message !== null) {
      cfg.message = String(body.message).trim().slice(0, 500);
    }
    if (body.tts_voice_name !== undefined && body.tts_voice_name !== null) {
      cfg.tts_voice_name = String(body.tts_voice_name).trim().slice(0, 200);
    }
    if (typeof body.tts_rate === "number" && Number.isFinite(body.tts_rate)) {
      const rate = Math.min(2.0, Math.max(0.5, body.tts_rate));
      cfg.tts_rate = Math.round(rate * 100) / 100;
    }
    if (typeof body.tts_pitch === "number" && Number.isFinite(body.tts_pitch)) {
      const pitch = Math.min(2.0, Math.max(0.5, body.tts_pitch));
      cfg.tts_pitch = Math.round(pitch * 100) / 100;
    }
    if (body.voice_mode === "tts" || body.voice_mode === "audio") {
      if (body.voice_mode === "audio" && !cfg.voice_file_path) {
        throw new HttpError(
          400,
          "Vui lòng import file giọng nói trước khi chọn chế độ phát giọng nói đã import",
        );
      }
      cfg.voice_mode = body.voice_mode;
    }

    const saved = await saveGreetingConfig(env.DB, cfg);
    return jsonResponse({ greeting: serializeGreetingConfig(saved) });
  }

  // POST /api/admin/greeting/voice
  if (subpath === "/greeting/voice" && method === "POST") {
    await requireAdmin(request, env);
    const form = await request.formData();
    const fileEntry = form.get("file");
    if (!(fileEntry instanceof File)) {
      throw new HttpError(400, "Thiếu file giọng nói");
    }

    const data = new Uint8Array(await fileEntry.arrayBuffer());
    const rawName = (fileEntry.name.split(/[\\/]/).pop() || "greeting_voice").slice(0, 160);
    const { ext, mime } = validateVoiceUpload(rawName, fileEntry.type, data);

    const maxStorageBytes = parseEnvInt(env.MAX_STORAGE_BYTES, 471_859_200);
    const used = await getCurrentStorageUsed(env.DB);
    if (used + data.byteLength > maxStorageBytes) {
      throw new HttpError(507, "Kho lưu trữ đã đạt giới hạn dung lượng");
    }

    const cfg = await loadGreetingConfig(env.DB);
    const oldKey = cfg.voice_file_path;
    const newKey = generateStorageKey("voices", ext);

    await putMediaObject(env, newKey, data, mime);

    let saved;
    try {
      cfg.voice_file_path = newKey;
      cfg.voice_file_name = rawName;
      cfg.voice_file_format = ext.replace(/^\./, "").toUpperCase();
      cfg.voice_file_size = data.byteLength;
      cfg.voice_mode = "audio";
      saved = await saveGreetingConfig(env.DB, cfg);
    } catch (err) {
      await deleteMediaObject(env, newKey);
      throw err;
    }

    if (oldKey && oldKey !== newKey) {
      await deleteMediaObject(env, oldKey);
    }

    return jsonResponse({ greeting: serializeGreetingConfig(saved) });
  }

  // DELETE /api/admin/greeting/voice
  if (subpath === "/greeting/voice" && method === "DELETE") {
    await requireAdmin(request, env);
    const cfg = await loadGreetingConfig(env.DB);
    const oldKey = cfg.voice_file_path;

    cfg.voice_file_path = null;
    cfg.voice_file_name = "";
    cfg.voice_file_format = "";
    cfg.voice_file_size = 0;
    cfg.voice_mode = "tts";
    const saved = await saveGreetingConfig(env.DB, cfg);

    if (oldKey) {
      await deleteMediaObject(env, oldKey);
    }
    return jsonResponse({ greeting: serializeGreetingConfig(saved) });
  }

  // POST /api/admin/greeting/preview-tts
  if (subpath === "/greeting/preview-tts" && method === "POST") {
    await requireAdmin(request, env);
    throw new HttpError(503, "Chế độ web sử dụng giọng đọc trình duyệt hoặc file giọng nói đã import");
  }

  return null;
}
