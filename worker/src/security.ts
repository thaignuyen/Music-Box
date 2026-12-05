/**
 * Security utilities built on Web Crypto API for Cloudflare Workers:
 * - PBKDF2-SHA256 password hashing (100,000 iterations, constant-time verify)
 * - JWT HS256 access/refresh token signing & verification
 * - SHA-256 refresh token hashing
 * - Upload validation (size, extension, MIME, magic bytes) for audio, voice, album cover, and PNG song cover
 * - Pure-TypeScript audio duration parser (WAV, FLAC, MP3, M4A)
 * - RBAC helpers matching backend/security.py
 */

import { HttpError, parseEnvInt } from "./http.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_HASH_BYTES = 32;
const PBKDF2_SALT_BYTES = 16;

export const MAX_VOICE_SIZE_BYTES = 20 * 1024 * 1024;

export interface AuthenticatedUser {
  id: number;
  username: string;
  email: string;
  role: "admin" | "user";
  approval_status: "pending" | "approved" | "rejected";
  created_at: string;
}

export const ACCESS_COOKIE_NAME = "lpm_access";
export const REFRESH_COOKIE_NAME = "lpm_refresh";
export const REMEMBER_DEVICE_DAYS = 90;
export const SESSION_ONLY_REFRESH_DAYS = 1;

export interface JwtPayload {
  sub: string;
  username?: string;
  role?: string;
  jti?: string;
  rem?: boolean;
  type: "access" | "refresh";
  iat: number;
  exp: number;
}

export const ALLOWED_AUDIO: Record<string, { canonical: string; mimes: Set<string> }> = {
  ".mp3": {
    canonical: "audio/mpeg",
    mimes: new Set(["audio/mpeg", "audio/mp3", "application/octet-stream", ""]),
  },
  ".wav": {
    canonical: "audio/wav",
    mimes: new Set(["audio/wav", "audio/x-wav", "audio/wave", "application/octet-stream", ""]),
  },
  ".flac": {
    canonical: "audio/flac",
    mimes: new Set(["audio/flac", "audio/x-flac", "application/octet-stream", ""]),
  },
  ".m4a": {
    canonical: "audio/mp4",
    mimes: new Set(["audio/mp4", "audio/x-m4a", "audio/m4a", "audio/aac", "application/octet-stream", ""]),
  },
};

const ALLOWED_VOICE: Record<string, { canonical: string; mimes: Set<string> }> = {
  ...ALLOWED_AUDIO,
  ".ogg": {
    canonical: "audio/ogg",
    mimes: new Set(["audio/ogg", "application/ogg", "application/octet-stream", ""]),
  },
  ".webm": {
    canonical: "audio/webm",
    mimes: new Set(["audio/webm", "video/webm", "application/octet-stream", ""]),
  },
};

const ALLOWED_IMAGE: Record<string, { canonical: string; mimes: Set<string> }> = {
  ".jpg": {
    canonical: "image/jpeg",
    mimes: new Set(["image/jpeg", "image/jpg", "application/octet-stream", ""]),
  },
  ".jpeg": {
    canonical: "image/jpeg",
    mimes: new Set(["image/jpeg", "image/jpg", "application/octet-stream", ""]),
  },
  ".png": {
    canonical: "image/png",
    mimes: new Set(["image/png", "application/octet-stream", ""]),
  },
  ".webp": {
    canonical: "image/webp",
    mimes: new Set(["image/webp", "application/octet-stream", ""]),
  },
};

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return base64ToBytes(normalized + pad);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: BufferSource, y: BufferSource) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function derivePbkdf2(password: string, salt: Uint8Array, iterations: number, length: number): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    keyMaterial,
    length * 8,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(PBKDF2_SALT_BYTES));
  const derived = await derivePbkdf2(password, salt, PBKDF2_ITERATIONS, PBKDF2_HASH_BYTES);
  return `$pbkdf2-sha256$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(derived)}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash.startsWith("$pbkdf2-sha256$")) {
    return false;
  }
  const parts = storedHash.split("$");
  if (parts.length !== 5) return false;
  const iterations = Number.parseInt(parts[2], 10);
  if (!Number.isFinite(iterations) || iterations < 10_000 || iterations > 100_000) {
    return false;
  }
  try {
    const salt = base64ToBytes(parts[3]);
    const expected = base64ToBytes(parts[4]);
    const derived = await derivePbkdf2(password, salt, iterations, expected.byteLength);
    return timingSafeEqualBytes(derived, expected);
  } catch {
    return false;
  }
}

export async function hashToken(rawToken: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(rawToken));
  return bytesToHex(new Uint8Array(digest));
}

function requireJwtSecret(env: Env): string {
  const secret = env.JWT_SECRET_KEY;
  if (!secret || secret.trim().length < 16) {
    throw new HttpError(500, "Máy chủ chưa được cấu hình JWT_SECRET_KEY hợp lệ");
  }
  return secret;
}

async function importHmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

async function signJwt(payload: JwtPayload, secret: string): Promise<string> {
  const headerB64 = bytesToBase64Url(textEncoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payloadB64 = bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await importHmacKey(secret, "sign");
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(signingInput));
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

export async function decodeJwt(
  token: string,
  env: Env,
  expectedType: "access" | "refresh" = "access",
): Promise<JwtPayload> {
  const secret = requireJwtSecret(env);
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new HttpError(401, "Token khong hop le");
  }

  const [headerB64, payloadB64, sigB64] = parts;
  let header: { alg?: string };
  let payload: JwtPayload;
  let sigBytes: Uint8Array;

  try {
    header = JSON.parse(textDecoder.decode(base64UrlToBytes(headerB64))) as { alg?: string };
    payload = JSON.parse(textDecoder.decode(base64UrlToBytes(payloadB64))) as JwtPayload;
    sigBytes = base64UrlToBytes(sigB64);
  } catch {
    throw new HttpError(401, "Token khong hop le");
  }

  if (header.alg !== "HS256") {
    throw new HttpError(401, "Token khong hop le");
  }

  const key = await importHmacKey(secret, "verify");
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    textEncoder.encode(`${headerB64}.${payloadB64}`),
  );
  if (!valid) {
    throw new HttpError(401, "Token khong hop le");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp < nowSec) {
    throw new HttpError(401, "Token da het han");
  }
  if (payload.type !== expectedType) {
    throw new HttpError(401, "Loai token khong hop le");
  }
  return payload;
}

export async function createAccessToken(
  userId: number,
  username: string,
  role: string,
  env: Env,
): Promise<string> {
  const secret = requireJwtSecret(env);
  const expireMinutes = parseEnvInt(env.JWT_ACCESS_EXPIRE_MINUTES, 30);
  const nowSec = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      sub: String(userId),
      username,
      role,
      type: "access",
      iat: nowSec,
      exp: nowSec + expireMinutes * 60,
    },
    secret,
  );
}

export async function createRefreshToken(
  userId: number,
  env: Env,
  rememberDevice = true,
): Promise<{ rawToken: string; tokenHash: string; expiresAtIso: string; maxAgeSeconds: number }> {
  const secret = requireJwtSecret(env);
  const configuredDays = parseEnvInt(env.JWT_REFRESH_EXPIRE_DAYS, REMEMBER_DEVICE_DAYS);
  const expireDays = rememberDevice
    ? Math.max(configuredDays, REMEMBER_DEVICE_DAYS)
    : SESSION_ONLY_REFRESH_DAYS;
  const nowMs = Date.now();
  const maxAgeSeconds = expireDays * 86_400;
  const expMs = nowMs + maxAgeSeconds * 1000;
  const rawToken = await signJwt(
    {
      sub: String(userId),
      jti: crypto.randomUUID().replace(/-/g, ""),
      rem: rememberDevice,
      type: "refresh",
      iat: Math.floor(nowMs / 1000),
      exp: Math.floor(expMs / 1000),
    },
    secret,
  );
  const tokenHash = await hashToken(rawToken);
  return { rawToken, tokenHash, expiresAtIso: new Date(expMs).toISOString(), maxAgeSeconds };
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function getCookie(request: Request, name: string): string | null {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const val = cookies[name];
  return val && val.length > 0 ? val : null;
}

function isSecureRequest(request: Request): boolean {
  const proto = request.headers.get("X-Forwarded-Proto");
  if (proto) return proto.toLowerCase() === "https";
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return true;
  }
}

function serializeCookie(
  name: string,
  value: string,
  options: {
    path: string;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: "Lax" | "Strict" | "None";
    maxAge?: number;
  },
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path}`];
  if (options.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  }
  if (options.httpOnly !== false) {
    parts.push("HttpOnly");
  }
  if (options.sameSite) {
    parts.push(`SameSite=${options.sameSite}`);
  }
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildAuthCookies(
  request: Request,
  accessToken: string,
  refreshToken: string,
  env: Env,
  rememberDevice: boolean,
): string[] {
  const secure = isSecureRequest(request);
  const accessMaxAge = parseEnvInt(env.JWT_ACCESS_EXPIRE_MINUTES, 30) * 60;
  const refreshDays = Math.max(parseEnvInt(env.JWT_REFRESH_EXPIRE_DAYS, REMEMBER_DEVICE_DAYS), REMEMBER_DEVICE_DAYS);
  const refreshMaxAge = refreshDays * 86_400;

  return [
    serializeCookie(ACCESS_COOKIE_NAME, accessToken, {
      path: "/",
      httpOnly: true,
      secure,
      sameSite: "Lax",
      maxAge: rememberDevice ? accessMaxAge : undefined,
    }),
    serializeCookie(REFRESH_COOKIE_NAME, refreshToken, {
      path: "/api/auth",
      httpOnly: true,
      secure,
      sameSite: "Lax",
      maxAge: rememberDevice ? refreshMaxAge : undefined,
    }),
  ];
}

export function buildClearAuthCookies(request: Request): string[] {
  const secure = isSecureRequest(request);
  return [
    serializeCookie(ACCESS_COOKIE_NAME, "", {
      path: "/",
      httpOnly: true,
      secure,
      sameSite: "Lax",
      maxAge: 0,
    }),
    serializeCookie(REFRESH_COOKIE_NAME, "", {
      path: "/api/auth",
      httpOnly: true,
      secure,
      sameSite: "Lax",
      maxAge: 0,
    }),
  ];
}

function extractBearerToken(request: Request, allowQueryToken: boolean): string | null {
  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  if (allowQueryToken) {
    const url = new URL(request.url);
    const qToken = url.searchParams.get("token")?.trim();
    if (qToken) return qToken;
  }
  const cookieToken = getCookie(request, ACCESS_COOKIE_NAME);
  if (cookieToken) {
    return cookieToken;
  }
  return null;
}

async function loadUserFromToken(token: string, env: Env): Promise<AuthenticatedUser> {
  const payload = await decodeJwt(token, env, "access");
  const userId = Number.parseInt(payload.sub, 10);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new HttpError(401, "Token khong hop le");
  }
  const user = await env.DB.prepare(
    "SELECT id, username, email, role, approval_status, created_at FROM users WHERE id = ?",
  )
    .bind(userId)
    .first<AuthenticatedUser>();

  if (!user) {
    throw new HttpError(401, "Tai khoan khong ton tai");
  }
  if (user.role !== "admin" && user.approval_status !== "approved") {
    throw new HttpError(403, "Tài khoản của bạn chưa được Admin phê duyệt hoặc đã bị khóa");
  }
  return user;
}

export async function getOptionalUser(request: Request, env: Env): Promise<AuthenticatedUser | null> {
  const raw = extractBearerToken(request, true);
  if (!raw) return null;
  try {
    return await loadUserFromToken(raw, env);
  } catch {
    return null;
  }
}

export async function requireCurrentUser(request: Request, env: Env): Promise<AuthenticatedUser> {
  const raw = extractBearerToken(request, false);
  if (!raw) {
    throw new HttpError(401, "Vui long dang nhap");
  }
  return loadUserFromToken(raw, env);
}

export async function requireApprovedUser(request: Request, env: Env): Promise<AuthenticatedUser> {
  const user = await requireCurrentUser(request, env);
  if (user.role !== "admin" && user.approval_status !== "approved") {
    throw new HttpError(403, "Tài khoản của bạn chưa được Admin phê duyệt");
  }
  return user;
}

export async function requireAdmin(request: Request, env: Env): Promise<AuthenticatedUser> {
  const user = await requireCurrentUser(request, env);
  if (user.role !== "admin") {
    throw new HttpError(403, "Ban khong co quyen Admin de thuc hien thao tac nay");
  }
  return user;
}

export function getFileExtension(filename: string): string {
  const clean = filename.split(/[\\/]/).pop() ?? "";
  const idx = clean.lastIndexOf(".");
  return idx >= 0 ? clean.slice(idx).toLowerCase() : "";
}

function matchesAscii(data: Uint8Array, offset: number, text: string): boolean {
  if (data.byteLength < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (data[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

export function checkAudioMagic(ext: string, data: Uint8Array): boolean {
  if (data.byteLength < 12) return false;
  if (ext === ".mp3") {
    return matchesAscii(data, 0, "ID3") || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0);
  }
  if (ext === ".wav") {
    return matchesAscii(data, 0, "RIFF") && matchesAscii(data, 8, "WAVE");
  }
  if (ext === ".flac") {
    return matchesAscii(data, 0, "fLaC");
  }
  if (ext === ".m4a") {
    return matchesAscii(data, 4, "ftyp");
  }
  return false;
}

export function checkVoiceMagic(ext: string, data: Uint8Array): boolean {
  if (ext in ALLOWED_AUDIO) return checkAudioMagic(ext, data);
  if (data.byteLength < 12) return false;
  if (ext === ".ogg") return matchesAscii(data, 0, "OggS");
  if (ext === ".webm") {
    return data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3;
  }
  return false;
}

export function checkImageMagic(ext: string, data: Uint8Array): boolean {
  if (data.byteLength < 12) return false;
  if (ext === ".jpg" || ext === ".jpeg") {
    return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (ext === ".png") {
    return (
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47 &&
      data[4] === 0x0d &&
      data[5] === 0x0a &&
      data[6] === 0x1a &&
      data[7] === 0x0a
    );
  }
  if (ext === ".webp") {
    return matchesAscii(data, 0, "RIFF") && matchesAscii(data, 8, "WEBP");
  }
  return false;
}

export function validateAudioMetadata(
  filename: string,
  contentType: string | null,
  expectedSize: number,
  maxBytes: number,
): { ext: string; mime: string } {
  if (expectedSize <= 0) {
    throw new HttpError(400, "File nhac rong");
  }
  if (expectedSize > maxBytes) {
    const maxMb = Math.floor(maxBytes / (1024 * 1024));
    throw new HttpError(413, `File nhac vuot qua gioi han ${maxMb}MB`);
  }
  const ext = getFileExtension(filename);
  const spec = ALLOWED_AUDIO[ext];
  if (!spec) {
    throw new HttpError(400, "Chi ho tro dinh dang nhac: MP3, WAV, FLAC, M4A");
  }
  const mime = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (!spec.mimes.has(mime)) {
    throw new HttpError(400, `MIME type khong hop le cho file ${ext}`);
  }
  return { ext, mime: spec.canonical };
}

export function validateAudioUpload(
  filename: string,
  contentType: string | null,
  data: Uint8Array,
  maxBytes: number,
): { ext: string; mime: string } {
  const { ext, mime } = validateAudioMetadata(filename, contentType, data.byteLength, maxBytes);
  if (!checkAudioMagic(ext, data)) {
    throw new HttpError(400, "Noi dung file nhac khong khop voi dinh dang khai bao");
  }
  return { ext, mime };
}

export function validateVoiceUpload(
  filename: string,
  contentType: string | null,
  data: Uint8Array,
): { ext: string; mime: string } {
  if (data.byteLength === 0) {
    throw new HttpError(400, "File giọng nói rỗng");
  }
  if (data.byteLength > MAX_VOICE_SIZE_BYTES) {
    throw new HttpError(413, "File giọng nói vượt quá giới hạn 20MB");
  }
  const ext = getFileExtension(filename);
  const spec = ALLOWED_VOICE[ext];
  if (!spec) {
    throw new HttpError(400, "Chỉ hỗ trợ file giọng nói: MP3, WAV, FLAC, M4A, OGG, WEBM");
  }
  const mime = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (!spec.mimes.has(mime)) {
    throw new HttpError(400, `MIME type không hợp lệ cho file giọng nói ${ext}`);
  }
  if (!checkVoiceMagic(ext, data)) {
    throw new HttpError(400, "Nội dung file giọng nói không khớp với định dạng khai báo");
  }
  return { ext, mime: spec.canonical };
}

export function validateImageUpload(
  filename: string,
  contentType: string | null,
  data: Uint8Array,
  maxBytes: number,
): { ext: string; mime: string } {
  if (data.byteLength === 0) {
    throw new HttpError(400, "File anh rong");
  }
  if (data.byteLength > maxBytes) {
    const maxMb = Math.floor(maxBytes / (1024 * 1024));
    throw new HttpError(413, `Anh bia vuot qua gioi han ${maxMb}MB`);
  }
  const ext = getFileExtension(filename);
  const spec = ALLOWED_IMAGE[ext];
  if (!spec) {
    throw new HttpError(400, "Chi ho tro anh bia: JPG, PNG, WEBP");
  }
  const mime = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (!spec.mimes.has(mime)) {
    throw new HttpError(400, `MIME type khong hop le cho anh ${ext}`);
  }
  if (!checkImageMagic(ext, data)) {
    throw new HttpError(400, "Noi dung anh bia khong hop le");
  }
  return { ext, mime: spec.canonical };
}

export function validatePngUpload(
  filename: string,
  contentType: string | null,
  data: Uint8Array,
  maxBytes: number,
): { ext: string; mime: string } {
  if (data.byteLength === 0) {
    throw new HttpError(400, "File anh PNG rong");
  }
  if (data.byteLength > maxBytes) {
    const maxMb = Math.floor(maxBytes / (1024 * 1024));
    throw new HttpError(413, `Anh PNG vuot qua gioi han ${maxMb}MB`);
  }
  const ext = getFileExtension(filename);
  if (ext !== ".png") {
    throw new HttpError(400, "Chi ho tro anh dinh dang PNG (.png) cho bai hat");
  }
  const mime = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (!ALLOWED_IMAGE[".png"].mimes.has(mime)) {
    throw new HttpError(400, "MIME type khong hop le cho anh PNG");
  }
  if (!checkImageMagic(".png", data)) {
    throw new HttpError(400, "Noi dung anh PNG khong hop le");
  }
  return { ext: ".png", mime: "image/png" };
}

export function generateStorageKey(folder: string, ext: string): string {
  const cleanExt = ext.replace(/^\./, "").toLowerCase();
  const id = crypto.randomUUID().replace(/-/g, "");
  return `${folder}/${id}.${cleanExt}`;
}

/**
 * Pure-TS audio duration estimation for WAV, FLAC, MP3, and M4A headers.
 */
export function extractAudioDuration(data: Uint8Array, ext: string): number {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  try {
    if (ext === ".wav" && data.byteLength >= 44) {
      let offset = 12;
      let byteRate = 0;
      let dataSize = 0;
      while (offset + 8 <= data.byteLength) {
        const chunkId = String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
        const chunkSize = view.getUint32(offset + 4, true);
        if (chunkId === "fmt " && offset + 20 <= data.byteLength) {
          byteRate = view.getUint32(offset + 16, true);
        } else if (chunkId === "data") {
          dataSize = chunkSize;
          break;
        }
        offset += 8 + chunkSize + (chunkSize % 2);
      }
      if (byteRate > 0 && dataSize > 0) {
        return Math.max(0, Math.round(dataSize / byteRate));
      }
    }

    if (ext === ".flac" && data.byteLength >= 42 && matchesAscii(data, 0, "fLaC")) {
      const blockType = data[4] & 0x7f;
      if (blockType === 0) {
        const srHigh = view.getUint16(18, false);
        const srMid = data[20];
        const sampleRate = (srHigh << 4) | (srMid >> 4);
        const totalSamplesHi = data[21] & 0x0f;
        const totalSamplesLo = view.getUint32(22, false);
        const totalSamples = totalSamplesHi * 0x100000000 + totalSamplesLo;
        if (sampleRate > 0 && totalSamples > 0) {
          return Math.max(0, Math.round(totalSamples / sampleRate));
        }
      }
    }

    if (ext === ".m4a" && data.byteLength >= 32) {
      for (let i = 0; i + 28 < Math.min(data.byteLength, 256 * 1024); i++) {
        if (matchesAscii(data, i, "mvhd")) {
          const version = data[i + 4];
          if (version === 0 && i + 24 <= data.byteLength) {
            const timescale = view.getUint32(i + 16, false);
            const duration = view.getUint32(i + 20, false);
            if (timescale > 0) return Math.max(0, Math.round(duration / timescale));
          } else if (version === 1 && i + 36 <= data.byteLength) {
            const timescale = view.getUint32(i + 24, false);
            const durHi = view.getUint32(i + 28, false);
            const durLo = view.getUint32(i + 32, false);
            const duration = durHi * 0x100000000 + durLo;
            if (timescale > 0) return Math.max(0, Math.round(duration / timescale));
          }
        }
      }
    }

    if (ext === ".mp3" && data.byteLength >= 16) {
      let offset = 0;
      if (matchesAscii(data, 0, "ID3") && data.byteLength >= 10) {
        const tagSize =
          ((data[6] & 0x7f) << 21) |
          ((data[7] & 0x7f) << 14) |
          ((data[8] & 0x7f) << 7) |
          (data[9] & 0x7f);
        offset = 10 + tagSize;
      }
      const limit = Math.min(data.byteLength - 4, offset + 16_384);
      const bitratesV1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
      const bitratesV2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
      for (let i = offset; i < limit; i++) {
        if (data[i] === 0xff && (data[i + 1] & 0xe0) === 0xe0) {
          const versionBits = (data[i + 1] >> 3) & 0x03;
          const layerBits = (data[i + 1] >> 1) & 0x03;
          const bitrateIdx = (data[i + 2] >> 4) & 0x0f;
          if (layerBits === 1 && bitrateIdx > 0 && bitrateIdx < 15) {
            const kbps = versionBits === 3 ? bitratesV1L3[bitrateIdx] : bitratesV2L3[bitrateIdx];
            if (kbps > 0) {
              const audioBytes = Math.max(0, data.byteLength - i);
              return Math.max(0, Math.round((audioBytes * 8) / (kbps * 1000)));
            }
          }
        }
      }
    }
  } catch {
    return 0;
  }
  return 0;
}
