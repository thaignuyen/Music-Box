/**
 * Cloudflare R2 Media Storage Layer with Strict 0d Circuit Breakers:
 * - Enforces 8 GB storage hard cap + 900k Class A / 9M Class B monthly hard caps BEFORE touching R2.
 * - Uses single R2 get() (avoiding redundant head()+get() double Class B ops!).
 * - Supports R2 Multipart Uploads so files > 80 MB (e.g. 109 MB–150 MB M4A files) upload cleanly.
 * - Uses Cloudflare Edge Cache (caches.default) for public covers so repeat views cost 0 R2 Class B ops.
 */

import { HttpError } from "./http.ts";
import {
  addEgressBytes,
  assertAndTrackClassA,
  assertAndTrackClassB,
  assertStorageQuota,
  recordLedgerObject,
  removeLedgerObject,
} from "./quota.ts";

const RANGE_HEADER_RE = /^bytes=(\d*)-(\d*)$/;

export function parseRangeHeader(rangeHeader: string, fileSize: number): { start: number; end: number } {
  const match = RANGE_HEADER_RE.exec(rangeHeader.trim());
  if (!match) {
    throw new HttpError(416, "Header Range khong hop le", {
      "Content-Range": `bytes */${fileSize}`,
    });
  }

  const [, startStr, endStr] = match;
  if (startStr === "" && endStr === "") {
    throw new HttpError(416, "Range rong", {
      "Content-Range": `bytes */${fileSize}`,
    });
  }

  let start: number;
  let end: number;

  if (startStr === "") {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      throw new HttpError(416, "Range khong hop le", {
        "Content-Range": `bytes */${fileSize}`,
      });
    }
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr !== "" ? Number.parseInt(endStr, 10) : fileSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= fileSize || end < start) {
    throw new HttpError(416, "Khoang byte vuot qua kich thuoc file", {
      "Content-Range": `bytes */${fileSize}`,
    });
  }

  end = Math.min(end, fileSize - 1);
  return { start, end };
}

export async function putMediaObject(
  env: Env,
  key: string,
  data: Uint8Array,
  contentType: string,
  category: "song" | "cover" | "song_cover" | "voice",
): Promise<void> {
  // 1. Check 8 GB hard cap & Class A hard cap BEFORE writing to R2
  await assertStorageQuota(env, data.byteLength);
  await assertAndTrackClassA(env, 1);

  await env.MEDIA_BUCKET.put(key, data, {
    httpMetadata: { contentType },
  });
  await recordLedgerObject(env.DB, key, category, data.byteLength);
}

export async function deleteMediaObject(env: Env, key: string): Promise<void> {
  // R2 DeleteObject is 100% FREE (neither Class A nor Class B!)
  try {
    await env.MEDIA_BUCKET.delete(key);
  } catch {
    // Ignore missing keys
  }
  await removeLedgerObject(env.DB, key);
}

export async function createR2Multipart(
  env: Env,
  key: string,
  contentType: string,
  expectedSize: number,
): Promise<string> {
  await assertStorageQuota(env, expectedSize);
  await assertAndTrackClassA(env, 1);
  const upload = await env.MEDIA_BUCKET.createMultipartUpload(key, {
    httpMetadata: { contentType },
  });
  return upload.uploadId;
}

export async function uploadR2MultipartPart(
  env: Env,
  key: string,
  uploadId: string,
  partNumber: number,
  data: Uint8Array,
): Promise<R2UploadedPart> {
  await assertAndTrackClassA(env, 1);
  const upload = env.MEDIA_BUCKET.resumeMultipartUpload(key, uploadId);
  return upload.uploadPart(partNumber, data);
}

export async function completeR2Multipart(
  env: Env,
  key: string,
  uploadId: string,
  parts: R2UploadedPart[],
  totalSize: number,
): Promise<void> {
  await assertAndTrackClassA(env, 1);
  const upload = env.MEDIA_BUCKET.resumeMultipartUpload(key, uploadId);
  await upload.complete(parts);
  await recordLedgerObject(env.DB, key, "song", totalSize);
}

export async function abortR2Multipart(env: Env, key: string, uploadId: string): Promise<void> {
  try {
    const upload = env.MEDIA_BUCKET.resumeMultipartUpload(key, uploadId);
    await upload.abort();
  } catch {
    // Abort is free; ignore errors
  }
}

/**
 * Serve cover images from R2 with Cloudflare Edge Cache for public covers (0 R2 ops on cache HIT!).
 */
export async function buildCachedImageResponse(
  env: Env,
  key: string,
  request: Request,
  mime: string,
  isPrivate: boolean,
  ctx: ExecutionContext,
): Promise<Response> {
  const cacheControl = isPrivate ? "private, no-store" : "public, max-age=86400";

  // Check Cloudflare Edge Cache first for public covers
  const cacheKey = new Request(new URL(request.url).toString(), { method: "GET" });
  if (!isPrivate) {
    const cached = await caches.default.match(cacheKey);
    if (cached) {
      return cached;
    }
  }

  // Enforce Class B 0d guardrail BEFORE calling R2
  await assertAndTrackClassB(env, 1, 0);
  const obj = await env.MEDIA_BUCKET.get(key);
  if (!obj) {
    throw new HttpError(404, "File anh bia khong ton tai tren kho luu tru");
  }

  // Track egress bytes (informational, always 0d on R2)
  const bytes = await obj.arrayBuffer();
  ctx.waitUntil(addEgressBytes(env, bytes.byteLength));
  const response = new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": mime || obj.httpMetadata?.contentType || "image/jpeg",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": cacheControl,
      ETag: obj.httpEtag,
    },
  });

  if (!isPrivate) {
    ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  }
  return response;
}

/**
 * Resolve exact [start, end, length] for HTTP 206 Content-Range from R2's obj.range.
 * Cloudflare's live R2 runtime exposes `suffix: undefined` on offset/length ranges,
 * so `"suffix" in obj.range` is true even when suffix is undefined — always check typeof === "number".
 */
export function resolveR2ContentRange(
  totalSize: number,
  objRange: R2Range | undefined,
  requestedRange: R2Range,
): { start: number; end: number; length: number } {
  const effective = objRange ?? requestedRange;
  const suffixVal =
    "suffix" in effective && typeof effective.suffix === "number" && Number.isFinite(effective.suffix)
      ? effective.suffix
      : "suffix" in requestedRange &&
          typeof requestedRange.suffix === "number" &&
          Number.isFinite(requestedRange.suffix)
        ? requestedRange.suffix
        : undefined;

  let start = 0;
  let length = totalSize;
  if (suffixVal !== undefined) {
    length = Math.min(suffixVal, totalSize);
    start = Math.max(0, totalSize - length);
  } else {
    const offsetVal =
      "offset" in effective && typeof effective.offset === "number" && Number.isFinite(effective.offset)
        ? effective.offset
        : "offset" in requestedRange &&
            typeof requestedRange.offset === "number" &&
            Number.isFinite(requestedRange.offset)
          ? requestedRange.offset
          : 0;
    start = offsetVal;
    if (start >= totalSize) {
      throw new HttpError(416, "Khoang byte vuot qua kich thuoc file", {
        "Content-Range": `bytes */${totalSize}`,
      });
    }
    const reqLen =
      "length" in effective && typeof effective.length === "number" && Number.isFinite(effective.length)
        ? effective.length
        : "length" in requestedRange &&
            typeof requestedRange.length === "number" &&
            Number.isFinite(requestedRange.length)
          ? requestedRange.length
          : totalSize - start;
    length = Math.min(reqLen, totalSize - start);
  }
  return { start, end: start + length - 1, length };
}

/**
 * Stream audio/voice directly from R2 with full RFC 9110 HTTP Range Requests (206).
 * Uses ONLY 1 R2 Class B operation per request (avoids head() + get() double billing!).
 */
export async function buildMediaStreamResponse(
  env: Env,
  key: string,
  request: Request,
  fallbackMime: string,
  cacheControl: string,
  ctx: ExecutionContext,
): Promise<Response> {
  const rangeHeader = request.headers.get("Range");

  if (request.method === "HEAD") {
    await assertAndTrackClassB(env, 1, 0);
    const head = await env.MEDIA_BUCKET.head(key);
    if (!head || head.size <= 0) {
      throw new HttpError(404, "File nhac khong ton tai tren kho luu tru");
    }
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": fallbackMime || head.httpMetadata?.contentType || "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Content-Length": String(head.size),
        "Cache-Control": cacheControl,
        ETag: head.httpEtag,
      },
    });
  }

  // Fast single-op R2 get() passing native HTTP Range header directly to R2!
  if (rangeHeader) {
    if (!RANGE_HEADER_RE.test(rangeHeader.trim())) {
      throw new HttpError(416, "Header Range khong hop le");
    }

    const match = RANGE_HEADER_RE.exec(rangeHeader.trim())!;
    const [, startStr, endStr] = match;
    if (startStr === "" && endStr === "") {
      throw new HttpError(416, "Range rong");
    }

    let r2Range: R2Range;
    if (startStr === "") {
      const suffix = Number.parseInt(endStr, 10);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        throw new HttpError(416, "Range khong hop le");
      }
      r2Range = { suffix };
    } else {
      const offset = Number.parseInt(startStr, 10);
      if (endStr !== "") {
        const end = Number.parseInt(endStr, 10);
        if (end < offset) {
          throw new HttpError(416, "Khoang byte khong hop le");
        }
        r2Range = { offset, length: end - offset + 1 };
      } else {
        r2Range = { offset, length: 4 * 1024 * 1024 };
      }
    }

    // Check Class B 0d guardrail STRICTLY BEFORE touching R2!
    await assertAndTrackClassB(env, 1, 0);

    const obj = await env.MEDIA_BUCKET.get(key, { range: r2Range });
    if (!obj || obj.size <= 0) {
      throw new HttpError(404, "File nhac khong ton tai tren kho luu tru");
    }

    const totalSize = obj.size;
    const { start, end, length } = resolveR2ContentRange(totalSize, obj.range, r2Range);
    ctx.waitUntil(addEgressBytes(env, length));

    return new Response(obj.body, {
      status: 206,
      headers: {
        "Content-Type": fallbackMime || obj.httpMetadata?.contentType || "application/octet-stream",
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Accept-Ranges": "bytes",
        "Content-Length": String(length),
        "Cache-Control": cacheControl,
        ETag: obj.httpEtag,
      },
    });
  }

  // Full GET (no Range header) — check Class B 0d guardrail STRICTLY BEFORE touching R2!
  await assertAndTrackClassB(env, 1, 0);
  const obj = await env.MEDIA_BUCKET.get(key);
  if (!obj || obj.size <= 0) {
    throw new HttpError(404, "File nhac khong ton tai tren kho luu tru");
  }

  ctx.waitUntil(addEgressBytes(env, obj.size));

  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": fallbackMime || obj.httpMetadata?.contentType || "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Content-Length": String(obj.size),
      "Cache-Control": cacheControl,
      ETag: obj.httpEtag,
    },
  });
}
