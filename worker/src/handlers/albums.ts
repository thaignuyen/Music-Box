/**
 * Album routes: /api/albums/*
 */

import {
  type AlbumRow,
  type SongRow,
  serializeAlbum,
} from "../db.ts";
import {
  HttpError,
  asOptionalString,
  asTrimmedString,
  jsonResponse,
  parseEnvInt,
  parsePositiveInt,
  readJsonBody,
  utcNowIso,
} from "../http.ts";
import {
  generateStorageKey,
  getOptionalUser,
  requireAdmin,
  validateImageUpload,
} from "../security.ts";
import { deleteMediaObject, putMediaObject } from "../storage.ts";

export async function handleAlbumRoutes(
  request: Request,
  env: Env,
  subpath: string,
): Promise<Response | null> {
  const method = request.method;
  const url = new URL(request.url);

  // GET /api/albums
  if ((subpath === "" || subpath === "/") && method === "GET") {
    const user = await getOptionalUser(request, env);
    const isAdmin = Boolean(user && user.role === "admin");
    const includePrivate = url.searchParams.get("include_private") === "true";
    const showAll = isAdmin && includePrivate;
    const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
    const kw = `%${q.toLowerCase()}%`;

    const songFilter = showAll
      ? "AND s.approval_status = 'approved'"
      : "AND s.is_public = 1 AND s.approval_status = 'approved'";
    const albumFilter = showAll ? "1 = 1" : "a.is_public = 1";

    const { results } = await env.DB.prepare(
      `SELECT a.*,
              (SELECT COUNT(*) FROM songs s WHERE s.album_id = a.id ${songFilter}) AS song_count
       FROM albums a
       WHERE ${albumFilter}
         AND (? = '' OR LOWER(a.title) LIKE ? OR LOWER(a.artist) LIKE ?)
       ORDER BY a.created_at DESC`,
    )
      .bind(q, kw, kw)
      .all<AlbumRow>();

    return jsonResponse({ albums: results.map(serializeAlbum) });
  }

  // POST /api/albums
  if ((subpath === "" || subpath === "/") && method === "POST") {
    await requireAdmin(request, env);
    const body = await readJsonBody(request);
    const title = asTrimmedString(body.title, "title", 1, 200);
    const artist = asTrimmedString(body.artist, "artist", 1, 200);
    const description =
      typeof body.description === "string" ? body.description.trim().slice(0, 1000) : "";
    const isPublic = body.is_public === undefined ? true : Boolean(body.is_public);
    const now = utcNowIso();

    const row = await env.DB.prepare(
      `INSERT INTO albums (title, artist, description, cover_path, is_public, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?)
       RETURNING *`,
    )
      .bind(title, artist, description, isPublic ? 1 : 0, now, now)
      .first<AlbumRow>();

    if (!row) {
      throw new HttpError(500, "Khong the tao album");
    }
    row.song_count = 0;
    return jsonResponse({ album: serializeAlbum(row) }, 201);
  }

  // POST /api/albums/:id/cover
  const coverMatch = /^\/(\d+)\/cover$/.exec(subpath);
  if (coverMatch && method === "POST") {
    await requireAdmin(request, env);
    const albumId = parsePositiveInt(coverMatch[1], "album_id");
    const album = await env.DB.prepare("SELECT * FROM albums WHERE id = ?")
      .bind(albumId)
      .first<AlbumRow>();
    if (!album) {
      throw new HttpError(404, "Khong tim thay album");
    }

    const form = await request.formData();
    const fileEntry = form.get("file");
    if (!(fileEntry instanceof File)) {
      throw new HttpError(400, "Thieu file anh bia");
    }

    const data = new Uint8Array(await fileEntry.arrayBuffer());
    const maxImageBytes = parseEnvInt(env.MAX_IMAGE_SIZE_BYTES, 5 * 1024 * 1024);
    const { ext, mime } = validateImageUpload(fileEntry.name, fileEntry.type, data, maxImageBytes);

    const newKey = generateStorageKey("covers", ext);
    await putMediaObject(env, newKey, data, mime, "cover");

    let updated: AlbumRow | null = null;
    try {
      updated = await env.DB.prepare(
        "UPDATE albums SET cover_path = ?, updated_at = ? WHERE id = ? RETURNING *",
      )
        .bind(newKey, utcNowIso(), albumId)
        .first<AlbumRow>();
    } catch (err) {
      await deleteMediaObject(env, newKey);
      throw err;
    }

    if (album.cover_path && album.cover_path !== newKey) {
      await deleteMediaObject(env, album.cover_path);
    }

    if (!updated) {
      throw new HttpError(404, "Khong tim thay album");
    }
    const cnt = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM songs WHERE album_id = ? AND approval_status = 'approved'",
    )
      .bind(albumId)
      .first<{ c: number }>();
    updated.song_count = Number(cnt?.c ?? 0);
    return jsonResponse({ album: serializeAlbum(updated) });
  }

  // /api/albums/:id (GET, PUT, DELETE)
  const idMatch = /^\/(\d+)$/.exec(subpath);
  if (!idMatch) return null;
  const albumId = parsePositiveInt(idMatch[1], "album_id");

  if (method === "GET") {
    const user = await getOptionalUser(request, env);
    const isAdmin = Boolean(user && user.role === "admin");
    const album = await env.DB.prepare("SELECT * FROM albums WHERE id = ?")
      .bind(albumId)
      .first<AlbumRow>();
    if (!album) {
      throw new HttpError(404, "Khong tim thay album");
    }
    if (!Boolean(album.is_public) && !isAdmin) {
      throw new HttpError(403, "Ban khong co quyen xem album rieng tu nay");
    }

    const songWhere = isAdmin
      ? "album_id = ? AND approval_status = 'approved'"
      : "album_id = ? AND is_public = 1 AND approval_status = 'approved'";
    const { results: songs } = await env.DB.prepare(
      `SELECT * FROM songs WHERE ${songWhere} ORDER BY created_at DESC`,
    )
      .bind(albumId)
      .all<SongRow>();

    album.song_count = songs.length;
    const albumCoverUrl = album.cover_path
      ? `/api/media/covers/${album.id}?v=${album.updated_at}`
      : null;

    return jsonResponse({
      album: serializeAlbum(album),
      songs: songs.map((s) => {
        const songCover = s.cover_path;
        const songCoverVer = s.cover_updated_at || s.created_at || "";
        const songCoverUrl = songCover
          ? `/api/media/song-covers/${s.id}?v=${songCoverVer}`
          : null;
        return {
          id: Number(s.id),
          album_id: Number(s.album_id),
          album_title: album.title,
          title: s.title,
          artist: s.artist,
          duration: Number(s.duration),
          file_format: s.file_format,
          file_size: Number(s.file_size),
          is_public: Boolean(s.is_public),
          stream_url: `/api/stream/${s.id}`,
          cover_url: songCoverUrl || albumCoverUrl,
          song_cover_url: songCoverUrl,
          has_custom_cover: Boolean(songCover),
          created_at: s.created_at,
        };
      }),
    });
  }

  if (method === "PUT") {
    await requireAdmin(request, env);
    const album = await env.DB.prepare("SELECT * FROM albums WHERE id = ?")
      .bind(albumId)
      .first<AlbumRow>();
    if (!album) {
      throw new HttpError(404, "Khong tim thay album");
    }

    const body = await readJsonBody(request);
    const newTitle = asOptionalString(body.title, "title", 1, 200) ?? album.title;
    const newArtist = asOptionalString(body.artist, "artist", 1, 200) ?? album.artist;
    const newDesc =
      body.description !== undefined && body.description !== null
        ? String(body.description).trim().slice(0, 1000)
        : album.description;
    const newPublic =
      body.is_public !== undefined && body.is_public !== null
        ? body.is_public
          ? 1
          : 0
        : album.is_public;

    const updated = await env.DB.prepare(
      `UPDATE albums
       SET title = ?, artist = ?, description = ?, is_public = ?, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    )
      .bind(newTitle, newArtist, newDesc, newPublic, utcNowIso(), albumId)
      .first<AlbumRow>();

    if (!updated) {
      throw new HttpError(404, "Khong tim thay album");
    }
    const cnt = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM songs WHERE album_id = ? AND approval_status = 'approved'",
    )
      .bind(albumId)
      .first<{ c: number }>();
    updated.song_count = Number(cnt?.c ?? 0);
    return jsonResponse({ album: serializeAlbum(updated) });
  }

  if (method === "DELETE") {
    await requireAdmin(request, env);
    const album = await env.DB.prepare("SELECT * FROM albums WHERE id = ?")
      .bind(albumId)
      .first<AlbumRow>();
    if (!album) {
      throw new HttpError(404, "Khong tim thay album");
    }

    await env.DB.batch([
      env.DB.prepare("UPDATE songs SET album_id = NULL WHERE album_id = ?").bind(albumId),
      env.DB.prepare("DELETE FROM albums WHERE id = ?").bind(albumId),
    ]);

    if (album.cover_path) {
      await deleteMediaObject(env, album.cover_path);
    }

    return jsonResponse({ message: "Da xoa album thanh cong", deleted_id: albumId });
  }

  return null;
}
