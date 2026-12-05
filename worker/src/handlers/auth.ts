/**
 * Authentication routes: /api/auth/*
 * - Strictly enforces a single Admin account (app check + DB unique partial index idx_users_single_admin).
 * - Password hashing: PBKDF2-SHA256 (100,000 iterations) with constant-time verification.
 * - DB-backed refresh tokens (SHA-256 hashed, revocable, sliding rotation).
 * - HttpOnly Secure SameSite=Lax browser cookies + Remember Device (90-day sliding session).
 */

import {
  HttpError,
  asTrimmedString,
  jsonResponse,
  jsonResponseWithCookies,
  readJsonBody,
  readOptionalJsonBody,
  utcNowIso,
} from "../http.ts";
import {
  type AuthenticatedUser,
  REFRESH_COOKIE_NAME,
  buildAuthCookies,
  buildClearAuthCookies,
  createAccessToken,
  createRefreshToken,
  decodeJwt,
  getCookie,
  getOptionalUser,
  hashPassword,
  hashToken,
  requireCurrentUser,
  verifyPassword,
} from "../security.ts";

function formatPublicUser(user: AuthenticatedUser) {
  return {
    id: Number(user.id),
    username: user.username,
    email: user.email,
    role: user.role,
    approval_status: user.approval_status || "approved",
    created_at: user.created_at,
  };
}

async function issueTokenPair(user: AuthenticatedUser, env: Env, rememberDevice = true) {
  const accessToken = await createAccessToken(user.id, user.username, user.role, env);
  const { rawToken, tokenHash, expiresAtIso } = await createRefreshToken(user.id, env, rememberDevice);

  await env.DB.prepare(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at, revoked, created_at)
     VALUES (?, ?, ?, 0, ?)`,
  )
    .bind(user.id, tokenHash, expiresAtIso, utcNowIso())
    .run();

  return {
    access_token: accessToken,
    refresh_token: rawToken,
    token_type: "bearer" as const,
    remember_device: rememberDevice,
    user: formatPublicUser(user),
  };
}

/**
 * Validate a refresh token against JWT signature + DB refresh_tokens row,
 * rotate it (revoke old hash, store new hash), and return fresh pair + cookies.
 */
async function rotateRefreshSession(
  request: Request,
  env: Env,
  rawRefreshToken: string,
): Promise<{
  payload: {
    access_token: string;
    refresh_token: string;
    token_type: "bearer";
    remember_device: boolean;
    user: ReturnType<typeof formatPublicUser>;
  };
  cookies: string[];
}> {
  const decoded = await decodeJwt(rawRefreshToken, env, "refresh");
  const tHash = await hashToken(rawRefreshToken);

  const tokenRow = await env.DB.prepare(
    "SELECT id, user_id, expires_at, revoked FROM refresh_tokens WHERE token_hash = ?",
  )
    .bind(tHash)
    .first<{ id: number; user_id: number; expires_at: string; revoked: number }>();

  if (!tokenRow || Number(tokenRow.revoked) === 1) {
    throw new HttpError(401, "Refresh token da bi thu hoi hoac khong ton tai");
  }

  if (Date.parse(tokenRow.expires_at) < Date.now()) {
    throw new HttpError(401, "Refresh token da het han");
  }

  const user = await env.DB.prepare(
    "SELECT id, username, email, role, approval_status, created_at FROM users WHERE id = ?",
  )
    .bind(Number.parseInt(decoded.sub, 10))
    .first<AuthenticatedUser>();

  if (!user) {
    throw new HttpError(401, "Tai khoan khong ton tai");
  }
  if (user.role !== "admin" && user.approval_status !== "approved") {
    throw new HttpError(403, "Tài khoản chưa được Admin phê duyệt hoặc đã bị khóa");
  }

  // Sliding refresh token rotation: revoke previous token hash & issue fresh 90d/session pair
  const rememberDevice = decoded.rem !== false;
  await env.DB.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE id = ?")
    .bind(tokenRow.id)
    .run();

  const pair = await issueTokenPair(user, env, rememberDevice);
  const cookies = buildAuthCookies(request, pair.access_token, pair.refresh_token, env, rememberDevice);
  return { payload: pair, cookies };
}

export async function handleAuthRoutes(
  request: Request,
  env: Env,
  subpath: string,
): Promise<Response | null> {
  const method = request.method;

  if (subpath === "/status" && method === "GET") {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'",
    ).first<{ cnt: number }>();
    const adminCount = Number(row?.cnt ?? 0);
    return jsonResponse({
      has_admin: adminCount > 0,
      max_admins: 1,
      cookie_auth: true,
    });
  }

  // GET /api/auth/session — silent cookie-based auto-login on browser return (zero 401 noise for guests)
  if (subpath === "/session" && method === "GET") {
    const existingUser = await getOptionalUser(request, env);
    if (existingUser) {
      return jsonResponse(
        {
          authenticated: true,
          user: formatPublicUser(existingUser),
        },
        200,
        { "Cache-Control": "no-store" },
      );
    }

    const cookieRefresh = getCookie(request, REFRESH_COOKIE_NAME);
    if (cookieRefresh) {
      try {
        const { payload, cookies } = await rotateRefreshSession(request, env, cookieRefresh);
        return jsonResponseWithCookies(
          {
            authenticated: true,
            refreshed: true,
            remember_device: payload.remember_device,
            user: payload.user,
          },
          200,
          cookies,
        );
      } catch {
        return jsonResponseWithCookies(
          { authenticated: false, user: null },
          200,
          buildClearAuthCookies(request),
        );
      }
    }

    return jsonResponse(
      { authenticated: false, user: null },
      200,
      { "Cache-Control": "no-store" },
    );
  }

  if (subpath === "/setup-admin" && method === "POST") {
    const countRow = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'",
    ).first<{ cnt: number }>();
    if (countRow && Number(countRow.cnt) > 0) {
      throw new HttpError(403, "Hệ thống chỉ cho phép duy nhất 1 tài khoản Admin.");
    }

    const body = await readJsonBody(request);
    const username = asTrimmedString(body.username, "username", 3, 50);
    const email = asTrimmedString(body.email, "email", 5, 150).toLowerCase();
    const password = asTrimmedString(body.password, "password", 8, 128);
    const rememberDevice = body.remember_device === undefined ? true : Boolean(body.remember_device);
    if (!email.includes("@")) {
      throw new HttpError(400, "Email khong hop le");
    }

    const exists = await env.DB.prepare(
      "SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)",
    )
      .bind(username, email)
      .first<{ id: number }>();
    if (exists) {
      throw new HttpError(409, "Username hoac email da duoc su dung");
    }

    const pwHash = await hashPassword(password);
    let user: AuthenticatedUser | null = null;
    try {
      user = await env.DB.prepare(
        `INSERT INTO users (username, email, password_hash, role, approval_status, created_at)
         VALUES (?, ?, ?, 'admin', 'approved', ?)
         RETURNING id, username, email, role, approval_status, created_at`,
      )
        .bind(username, email, pwHash, utcNowIso())
        .first<AuthenticatedUser>();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("idx_users_single_admin") || msg.includes("UNIQUE constraint failed: users.role")) {
        throw new HttpError(403, "Hệ thống chỉ cho phép duy nhất 1 tài khoản Admin.");
      }
      throw err;
    }

    if (!user) {
      throw new HttpError(500, "Khong the tao tai khoan Admin");
    }
    const pair = await issueTokenPair(user, env, rememberDevice);
    const cookies = buildAuthCookies(request, pair.access_token, pair.refresh_token, env, rememberDevice);
    return jsonResponseWithCookies(pair, 201, cookies);
  }

  if (subpath === "/register" && method === "POST") {
    const body = await readJsonBody(request);
    const username = asTrimmedString(body.username, "username", 3, 50);
    const email = asTrimmedString(body.email, "email", 5, 150).toLowerCase();
    const password = asTrimmedString(body.password, "password", 6, 128);
    if (!email.includes("@")) {
      throw new HttpError(400, "Email khong hop le");
    }

    const exists = await env.DB.prepare(
      "SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)",
    )
      .bind(username, email)
      .first<{ id: number }>();
    if (exists) {
      throw new HttpError(409, "Username hoac email da ton tai");
    }

    const pwHash = await hashPassword(password);
    const user = await env.DB.prepare(
      `INSERT INTO users (username, email, password_hash, role, approval_status, created_at)
       VALUES (?, ?, ?, 'user', 'pending', ?)
       RETURNING id, username, email, role, approval_status, created_at`,
    )
      .bind(username, email, pwHash, utcNowIso())
      .first<AuthenticatedUser>();

    if (!user) {
      throw new HttpError(500, "Khong the dang ky tai khoan");
    }
    return jsonResponse(
      {
        pending_approval: true,
        message: "Đăng ký thành công! Tài khoản của bạn đang chờ Admin phê duyệt trước khi đăng nhập.",
        user: formatPublicUser(user),
      },
      201,
    );
  }

  if (subpath === "/login" && method === "POST") {
    const body = await readJsonBody(request);
    const identifier = asTrimmedString(body.identifier, "identifier", 1, 150);
    const password = asTrimmedString(body.password, "password", 1, 128);
    const expectedRole = typeof body.expected_role === "string" ? body.expected_role : null;
    const rememberDevice = body.remember_device === undefined ? true : Boolean(body.remember_device);

    const user = await env.DB.prepare(
      `SELECT id, username, email, password_hash, role, approval_status, created_at
       FROM users
       WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)`,
    )
      .bind(identifier, identifier)
      .first<AuthenticatedUser & { password_hash: string }>();

    if (!user || !(await verifyPassword(password, user.password_hash))) {
      throw new HttpError(401, "Sai tai khoan hoac mat khau");
    }

    if (expectedRole === "admin" && user.role !== "admin") {
      throw new HttpError(403, "Tai khoan nay khong co quyen Admin");
    }

    if (user.role !== "admin") {
      const approval = user.approval_status || "approved";
      if (approval === "pending") {
        throw new HttpError(
          403,
          "Tài khoản của bạn đang chờ Admin phê duyệt. Vui lòng thử lại sau.",
        );
      }
      if (approval !== "approved") {
        throw new HttpError(403, "Tài khoản của bạn đã bị từ chối hoặc tạm khóa bởi Admin.");
      }
    }

    const pair = await issueTokenPair(user, env, rememberDevice);
    const cookies = buildAuthCookies(request, pair.access_token, pair.refresh_token, env, rememberDevice);
    return jsonResponseWithCookies(pair, 200, cookies);
  }

  if (subpath === "/refresh" && method === "POST") {
    const body = await readOptionalJsonBody<{ refresh_token?: string }>(request);
    const rawFromBody = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
    const refreshToken = rawFromBody || getCookie(request, REFRESH_COOKIE_NAME) || "";
    if (refreshToken.length < 10 || refreshToken.length > 4096) {
      return jsonResponseWithCookies(
        { detail: "Thieu refresh token hop le" },
        401,
        buildClearAuthCookies(request),
      );
    }

    try {
      const { payload, cookies } = await rotateRefreshSession(request, env, refreshToken);
      return jsonResponseWithCookies(payload, 200, cookies);
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonResponseWithCookies(
          { detail: err.message },
          err.status,
          buildClearAuthCookies(request),
        );
      }
      throw err;
    }
  }

  if (subpath === "/logout" && method === "POST") {
    const body = await readOptionalJsonBody<{ refresh_token?: string }>(request);
    const rawFromBody = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
    const rawFromCookie = getCookie(request, REFRESH_COOKIE_NAME) || "";
    const toRevoke = new Set<string>();
    if (rawFromBody.length >= 10) toRevoke.add(rawFromBody);
    if (rawFromCookie.length >= 10) toRevoke.add(rawFromCookie);

    for (const raw of toRevoke) {
      const tHash = await hashToken(raw);
      await env.DB.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = ?")
        .bind(tHash)
        .run();
    }

    return jsonResponseWithCookies(
      { message: "Da dang xuat thanh cong" },
      200,
      buildClearAuthCookies(request),
    );
  }

  if (subpath === "/me" && method === "GET") {
    const currentUser = await requireCurrentUser(request, env);
    return jsonResponse({ user: currentUser }, 200, { "Cache-Control": "no-store" });
  }

  return null;
}
