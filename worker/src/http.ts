/**
 * HTTP response helpers, error class, and JSON body parsing matching FastAPI's { detail } contract.
 */

export class HttpError extends Error {
  readonly status: number;
  readonly headers?: Record<string, string>;

  constructor(status: number, detail: string, headers?: Record<string, string>) {
    super(detail);
    this.name = "HttpError";
    this.status = status;
    this.headers = headers;
  }
}

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  return new Response(JSON.stringify(body), { status, headers });
}

export function jsonResponseWithCookies(
  body: unknown,
  status = 200,
  cookies: string[] = [],
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  for (const cookie of cookies) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export async function readOptionalJsonBody<T extends Record<string, unknown>>(
  request: Request,
): Promise<Partial<T>> {
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return {};
  }
  const rawText = await request.text();
  if (!rawText.trim()) return {};
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Partial<T>;
  } catch {
    return {};
  }
}

export function utcNowIso(): string {
  return new Date().toISOString();
}

export function utcMonthKey(date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function utcDayKey(date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export async function readJsonBody<T extends Record<string, unknown>>(request: Request): Promise<T> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new HttpError(400, "Dữ liệu JSON không hợp lệ");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Dữ liệu JSON phải là đối tượng");
  }
  return parsed as T;
}

export function parsePositiveInt(raw: string, label = "ID"): number {
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(400, `${label} không hợp lệ`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new HttpError(400, `${label} không hợp lệ`);
  }
  return value;
}

export function asTrimmedString(value: unknown, fieldName: string, minLen: number, maxLen: number): string {
  if (typeof value !== "string") {
    throw new HttpError(422, `${fieldName} phải là chuỗi ký tự`);
  }
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    throw new HttpError(422, `${fieldName} phải có độ dài từ ${minLen} đến ${maxLen} ký tự`);
  }
  return trimmed;
}

export function asOptionalString(value: unknown, fieldName: string, minLen: number, maxLen: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  return asTrimmedString(value, fieldName, minLen, maxLen);
}

export function parseEnvInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
