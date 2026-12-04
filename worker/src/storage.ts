/**
 * Unified Media Storage layer for Cloudflare Workers:
 * - Uses Cloudflare R2 (`env.MEDIA_BUCKET`) natively when bound.
 * - Seamlessly falls back to chunked Cloudflare D1 BLOB storage (`media_objects` + `media_chunks`)
 *   when R2 is not yet enabled on the account, with full RFC 9110 HTTP Range (206) streaming.
 */

import { HttpError, utcNowIso } from "./http.ts";

const D1_CHUNK_SIZE = 512 * 1024; // 512 KiB per chunk (safely below D1 1 MB row/statement limit)

interface EnvWithOptionalR2 extends Env {
  MEDIA_BUCKET?: R2Bucket;
}

export interface StoredObjectMeta {
  size: number;
  contentType: string;
  source: "r2" | "d1";
}

function getOptionalR2(env: Env): R2Bucket | null {
  const bucket = (env as EnvWithOptionalR2).MEDIA_BUCKET;
  return bucket ?? null;
}

export function getActiveStorageBackendName(env: Env): "r2" | "d1-blob" {
  return getOptionalR2(env) ? "r2" : "d1-blob";
}

function toUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return new Uint8Array(raw as number[]);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  throw new HttpError(500, "Định dạng dữ liệu nhị phân lưu trữ không hợp lệ");
}

export async function putMediaObject(
  env: Env,
  key: string,
  data: Uint8Array,
  contentType: string,
): Promise<void> {
  const bucket = getOptionalR2(env);
  if (bucket) {
    await bucket.put(key, data, {
      httpMetadata: { contentType },
    });
    return;
  }

  const now = utcNowIso();
  const totalBytes = data.byteLength;
  await env.DB.prepare(
    `INSERT INTO media_objects (storage_key, content_type, byte_size, chunk_size, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(storage_key) DO UPDATE SET
       content_type = excluded.content_type,
       byte_size = excluded.byte_size,
       chunk_size = excluded.chunk_size,
       created_at = excluded.created_at`,
  )
    .bind(key, contentType, totalBytes, D1_CHUNK_SIZE, now)
    .run();

  await env.DB.prepare("DELETE FROM media_chunks WHERE storage_key = ?").bind(key).run();

  const totalChunks = Math.max(1, Math.ceil(totalBytes / D1_CHUNK_SIZE));
  for (let i = 0; i < totalChunks; i++) {
    const start = i * D1_CHUNK_SIZE;
    const end = Math.min(totalBytes, start + D1_CHUNK_SIZE);
    const slice = data.subarray(start, end);
    await env.DB.prepare(
      "INSERT INTO media_chunks (storage_key, chunk_index, data) VALUES (?, ?, ?)",
    )
      .bind(key, i, slice)
      .run();
  }
}

export async function deleteMediaObject(env: Env, key: string): Promise<void> {
  const bucket = getOptionalR2(env);
  if (bucket) {
    try {
      await bucket.delete(key);
    } catch {
      // Ignore missing R2 objects
    }
  }
  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM media_chunks WHERE storage_key = ?").bind(key),
      env.DB.prepare("DELETE FROM media_objects WHERE storage_key = ?").bind(key),
    ]);
  } catch {
    // Ignore cleanup errors
  }
}

export async function headMediaObject(env: Env, key: string): Promise<StoredObjectMeta | null> {
  const bucket = getOptionalR2(env);
  if (bucket) {
    const head = await bucket.head(key);
    if (head) {
      return {
        size: head.size,
        contentType: head.httpMetadata?.contentType ?? "application/octet-stream",
        source: "r2",
      };
    }
  }

  const row = await env.DB.prepare(
    "SELECT byte_size, content_type FROM media_objects WHERE storage_key = ?",
  )
    .bind(key)
    .first<{ byte_size: number; content_type: string }>();

  if (!row) return null;
  return {
    size: Number(row.byte_size),
    contentType: row.content_type || "application/octet-stream",
    source: "d1",
  };
}

export async function readMediaBytes(env: Env, key: string): Promise<Uint8Array | null> {
  const bucket = getOptionalR2(env);
  if (bucket) {
    const obj = await bucket.get(key);
    if (obj) {
      return new Uint8Array(await obj.arrayBuffer());
    }
  }

  const meta = await env.DB.prepare(
    "SELECT byte_size FROM media_objects WHERE storage_key = ?",
  )
    .bind(key)
    .first<{ byte_size: number }>();
  if (!meta) return null;

  const { results } = await env.DB.prepare(
    "SELECT chunk_index, data FROM media_chunks WHERE storage_key = ? ORDER BY chunk_index ASC",
  )
    .bind(key)
    .all<{ chunk_index: number; data: unknown }>();

  const out = new Uint8Array(Number(meta.byte_size));
  let offset = 0;
  for (const row of results) {
    const chunk = toUint8Array(row.data);
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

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

function createD1RangeStream(
  db: D1Database,
  key: string,
  chunkSize: number,
  start: number,
  end: number,
): ReadableStream<Uint8Array> {
  const firstChunk = Math.floor(start / chunkSize);
  const lastChunk = Math.floor(end / chunkSize);
  let currentChunk = firstChunk;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (currentChunk > lastChunk) {
        controller.close();
        return;
      }

      const row = await db
        .prepare("SELECT data FROM media_chunks WHERE storage_key = ? AND chunk_index = ?")
        .bind(key, currentChunk)
        .first<{ data: unknown }>();

      if (!row) {
        controller.close();
        return;
      }

      const bytes = toUint8Array(row.data);
      const chunkByteStart = currentChunk * chunkSize;
      const sliceStart = Math.max(0, start - chunkByteStart);
      const sliceEnd = Math.min(bytes.byteLength, end - chunkByteStart + 1);

      if (sliceEnd > sliceStart) {
        controller.enqueue(bytes.subarray(sliceStart, sliceEnd));
      }
      currentChunk += 1;
    },
  });
}

export async function buildMediaStreamResponse(
  env: Env,
  key: string,
  request: Request,
  fallbackMime: string,
  cacheControl: string,
): Promise<Response> {
  const meta = await headMediaObject(env, key);
  if (!meta || meta.size <= 0) {
    throw new HttpError(404, "File nhac khong ton tai tren kho luu tru");
  }

  const contentType = fallbackMime || meta.contentType;
  const rangeHeader = request.headers.get("Range");

  if (meta.source === "r2") {
    const bucket = getOptionalR2(env)!;
    if (rangeHeader) {
      const { start, end } = parseRangeHeader(rangeHeader, meta.size);
      const length = end - start + 1;
      const obj = await bucket.get(key, { range: { offset: start, length } });
      if (!obj) {
        throw new HttpError(404, "File nhac khong ton tai tren kho luu tru");
      }
      return new Response(obj.body, {
        status: 206,
        headers: {
          "Content-Type": contentType,
          "Content-Range": `bytes ${start}-${end}/${meta.size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(length),
          "Cache-Control": cacheControl,
        },
      });
    }

    const obj = await bucket.get(key);
    if (!obj) {
      throw new HttpError(404, "File nhac khong ton tai tren kho luu tru");
    }
    return new Response(obj.body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Content-Length": String(meta.size),
        "Cache-Control": cacheControl,
      },
    });
  }

  // D1 chunked streaming
  const objInfo = await env.DB.prepare(
    "SELECT chunk_size FROM media_objects WHERE storage_key = ?",
  )
    .bind(key)
    .first<{ chunk_size: number }>();
  const chunkSize = Number(objInfo?.chunk_size) || D1_CHUNK_SIZE;

  if (rangeHeader) {
    const { start, end } = parseRangeHeader(rangeHeader, meta.size);
    const length = end - start + 1;
    const stream = createD1RangeStream(env.DB, key, chunkSize, start, end);
    return new Response(stream, {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Range": `bytes ${start}-${end}/${meta.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": String(length),
        "Cache-Control": cacheControl,
      },
    });
  }

  const stream = createD1RangeStream(env.DB, key, chunkSize, 0, meta.size - 1);
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": String(meta.size),
      "Cache-Control": cacheControl,
    },
  });
}
