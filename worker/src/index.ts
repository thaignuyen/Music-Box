/**
 * Cloudflare Worker entrypoint for Music-Box (`mob`) with Cloudflare R2 (8 GB cap)
 * and strict 0d Free Tier circuit breakers.
 */

import {
  type AlbumRow,
  type SongRow,
  ensureSchema,
  loadGreetingConfig,
  serializeAlbum,
  serializeGreetingConfig,
  serializeSong,
} from "./db.ts";
import { handleAdminRoutes } from "./handlers/admin.ts";
import { handleAlbumRoutes } from "./handlers/albums.ts";
import { handleAuthRoutes } from "./handlers/auth.ts";
import { handleMediaRoutes } from "./handlers/media.ts";
import { handleSongRoutes } from "./handlers/songs.ts";
import { HttpError, jsonResponse } from "./http.ts";
import { assertAndTrackWorkerRequest } from "./quota.ts";
import { getOptionalUser } from "./security.ts";

function buildCorsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Range",
    "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length",
    Vary: "Origin",
  };
}

function attachCors(response: Response, request: Request): Response {
  const cors = buildCorsHeaders(request);
  if (Object.keys(cors).length === 0) return response;
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(cors)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleApiRequest(
  request: Request,
  env: Env,
  url: URL,
  ctx: ExecutionContext,
): Promise<Response> {
  const { pathname } = url;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: buildCorsHeaders(request) });
  }

  if (pathname === "/api/health" && request.method === "GET") {
    return jsonResponse({ status: "ok", runtime: "cloudflare-workers", storage: "r2", zero_cost_guard: true });
  }

  await ensureSchema(env.DB);

  // Track daily & monthly Worker API requests; allow Admin stats & auth endpoints even if daily cap tripped
  const isAdminOrAuth = pathname === "/api/admin/stats" || pathname.startsWith("/api/auth/");
  await assertAndTrackWorkerRequest(env, isAdminOrAuth);

  // GET /api/greeting
  if (pathname === "/api/greeting" && request.method === "GET") {
    const cfg = await loadGreetingConfig(env.DB);
    return jsonResponse({ greeting: serializeGreetingConfig(cfg) });
  }

  // GET /api/search
  if (pathname === "/api/search" && request.method === "GET") {
    const user = await getOptionalUser(request, env);
    const isAdmin = Boolean(user && user.role === "admin");
    const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
    const kw = `%${q.toLowerCase()}%`;

    const albumWhere = isAdmin ? "1 = 1" : "a.is_public = 1";
    const songCntFilter = isAdmin
      ? "AND s.approval_status = 'approved'"
      : "AND s.is_public = 1 AND s.approval_status = 'approved'";

    const songWhere = isAdmin
      ? "s.approval_status = 'approved'"
      : "s.is_public = 1 AND s.approval_status = 'approved' AND (s.album_id IS NULL OR a.is_public = 1)";

    const [albumRes, songRes] = await Promise.all([
      env.DB.prepare(
        `SELECT a.*,
                (SELECT COUNT(*) FROM songs s WHERE s.album_id = a.id ${songCntFilter}) AS song_count
         FROM albums a
         WHERE ${albumWhere}
           AND (? = '' OR LOWER(a.title) LIKE ? OR LOWER(a.artist) LIKE ?)
         ORDER BY a.created_at DESC`,
      )
        .bind(q, kw, kw)
        .all<AlbumRow>(),
      env.DB.prepare(
        `SELECT s.*,
                a.title AS album_title,
                a.cover_path AS album_cover_path,
                a.updated_at AS album_updated_at
         FROM songs s
         LEFT JOIN albums a ON s.album_id = a.id
         WHERE ${songWhere}
           AND (? = '' OR LOWER(s.title) LIKE ? OR LOWER(s.artist) LIKE ? OR LOWER(COALESCE(a.title, '')) LIKE ?)
         ORDER BY s.created_at DESC`,
      )
        .bind(q, kw, kw, kw)
        .all<SongRow>(),
    ]);

    return jsonResponse({
      albums: albumRes.results.map(serializeAlbum),
      songs: songRes.results.map(serializeSong),
    });
  }

  if (pathname.startsWith("/api/auth")) {
    const res = await handleAuthRoutes(request, env, pathname.slice("/api/auth".length));
    if (res) return res;
  }

  if (pathname.startsWith("/api/albums")) {
    const res = await handleAlbumRoutes(request, env, pathname.slice("/api/albums".length));
    if (res) return res;
  }

  if (pathname.startsWith("/api/songs")) {
    const res = await handleSongRoutes(request, env, pathname.slice("/api/songs".length));
    if (res) return res;
  }

  if (pathname.startsWith("/api/stream/") || pathname.startsWith("/api/media/")) {
    const res = await handleMediaRoutes(request, env, pathname, ctx);
    if (res) return res;
  }

  if (pathname.startsWith("/api/admin")) {
    const res = await handleAdminRoutes(request, env, pathname.slice("/api/admin".length));
    if (res) return res;
  }

  throw new HttpError(404, "Endpoint khong ton tai");
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    try {
      const response = await handleApiRequest(request, env, url, ctx);
      console.log(
        JSON.stringify({
          event: "api_request",
          method: request.method,
          path: url.pathname,
          status: response.status,
        }),
      );
      return attachCors(response, request);
    } catch (err) {
      if (err instanceof HttpError) {
        console.log(
          JSON.stringify({
            event: "api_http_error",
            method: request.method,
            path: url.pathname,
            status: err.status,
            detail: err.message,
          }),
        );
        return attachCors(jsonResponse({ detail: err.message }, err.status, err.headers), request);
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          event: "api_unhandled_error",
          method: request.method,
          path: url.pathname,
          error: errMsg,
        }),
      );
      return attachCors(jsonResponse({ detail: "Loi he thong noi bo" }, 500), request);
    }
  },
} satisfies ExportedHandler<Env>;
