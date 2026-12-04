/**
 * Authentication routes: /api/auth/*
 */

import {
  HttpError,
  asTrimmedString,
  jsonResponse,
  readJsonBody,
  utcNowIso,
} from "../http.ts";
import {
  type AuthenticatedUser,
  createAccessToken,
  createRefreshToken,
  decodeJwt,
  hashPassword,
  hashToken,
  requireCurrentUser,
  verifyPassword,
} from "../security.ts";

async function issueTokenPair(user: AuthenticatedUser, env: Env) {
  const accessToken = await createAccessToken(user.id, user.username, user.role, env);
  const { rawToken, tokenHash, expiresAtIso } = await createRefreshToken(user.id, env);

  await env.DB.prepare(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at, revoked, created_at)
     VALUES (?, ?, ?, 0, ?)`,
  )
    .bind(user.id, tokenHash, expiresAtIso, utcNowIso())
    .run();

  return {
    access_token: accessToken,
    refresh_token: rawToken,
    token_type: "bearer",
    user: {
      id: Number(user.id),
      username: user.username,
      email: user.email,
      role: user.role,
      approval_status: user.approval_status || "approved",
      created_at: user.created_at,
    },
  };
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
    return jsonResponse({ has_admin: Boolean(row && Number(row.cnt) > 0) });
  }

  if (subpath === "/setup-admin" && method === "POST") {
    const countRow = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'",
    ).first<{ cnt: number }>();
    if (countRow && Number(countRow.cnt) > 0) {
      throw new HttpError(403, "He thong da co Admin. Khong the khoi tao lai.");
    }

    const body = await readJsonBody(request);
    const username = asTrimmedString(body.username, "username", 3, 50);
    const email = asTrimmedString(body.email, "email", 5, 150).toLowerCase();
    const password = asTrimmedString(body.password, "password", 8, 128);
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
    const user = await env.DB.prepare(
      `INSERT INTO users (username, email, password_hash, role, approval_status, created_at)
       VALUES (?, ?, ?, 'admin', 'approved', ?)
       RETURNING id, username, email, role, approval_status, created_at`,
    )
      .bind(username, email, pwHash, utcNowIso())
      .first<AuthenticatedUser>();

    if (!user) {
      throw new HttpError(500, "Khong the tao tai khoan Admin");
    }
    return jsonResponse(await issueTokenPair(user, env), 201);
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
        user: {
          id: Number(user.id),
          username: user.username,
          email: user.email,
          role: user.role,
          approval_status: user.approval_status,
          created_at: user.created_at,
        },
      },
      201,
    );
  }

  if (subpath === "/login" && method === "POST") {
    const body = await readJsonBody(request);
    const identifier = asTrimmedString(body.identifier, "identifier", 1, 150);
    const password = asTrimmedString(body.password, "password", 1, 128);
    const expectedRole = typeof body.expected_role === "string" ? body.expected_role : null;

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

    return jsonResponse(await issueTokenPair(user, env));
  }

  if (subpath === "/refresh" && method === "POST") {
    const body = await readJsonBody(request);
    const refreshToken = asTrimmedString(body.refresh_token, "refresh_token", 10, 4096);
    const decoded = await decodeJwt(refreshToken, env, "refresh");
    const tHash = await hashToken(refreshToken);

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

    const newAccess = await createAccessToken(user.id, user.username, user.role, env);
    return jsonResponse({
      access_token: newAccess,
      token_type: "bearer",
      user: {
        id: Number(user.id),
        username: user.username,
        email: user.email,
        role: user.role,
        approval_status: user.approval_status,
        created_at: user.created_at,
      },
    });
  }

  if (subpath === "/logout" && method === "POST") {
    const body = await readJsonBody(request);
    const refreshToken = asTrimmedString(body.refresh_token, "refresh_token", 10, 4096);
    const tHash = await hashToken(refreshToken);
    await env.DB.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = ?")
      .bind(tHash)
      .run();
    return jsonResponse({ message: "Da dang xuat thanh cong" });
  }

  if (subpath === "/me" && method === "GET") {
    const currentUser = await requireCurrentUser(request, env);
    return jsonResponse({ user: currentUser });
  }

  return null;
}
