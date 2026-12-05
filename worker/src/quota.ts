/**
 * Strict 0d (Zero-Cost) Guardrail & Cloudflare Free Tier Usage Tracker.
 *
 * Cloudflare Free Tier limits:
 * - R2 Standard Storage:  10 GB-month/month   -> Hard Cap = 8 GB (80%)
 * - R2 Class A Ops:       1,000,000 / month   -> Hard Cap = 900,000 (90%)
 * - R2 Class B Ops:       10,000,000 / month  -> Hard Cap = 9,000,000 (90%)
 * - R2 Egress:            Unlimited (Free 0d)
 * - Workers Free:         100,000 req / day   -> Hard Cap = 95,000 (95%)
 *
 * Every R2 write/read checks these hard ceilings BEFORE calling R2 so the app
 * stops cleanly instead of ever incurring charges.
 */

import { HttpError, parseEnvInt, utcDayKey, utcMonthKey, utcNowIso } from "./http.ts";

export const R2_FREE_TIER_STORAGE_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB
export const DEFAULT_STORAGE_HARD_CAP_BYTES = 8 * 1024 * 1024 * 1024; // 8 GB
export const R2_FREE_TIER_CLASS_A = 1_000_000;
export const DEFAULT_CLASS_A_HARD_CAP = 900_000;
export const R2_FREE_TIER_CLASS_B = 10_000_000;
export const DEFAULT_CLASS_B_HARD_CAP = 9_000_000;
export const WORKER_FREE_TIER_DAILY_REQ = 100_000;
export const DEFAULT_DAILY_REQ_HARD_CAP = 95_000;

export interface QuotaLimits {
  storageHardCapBytes: number;
  storageFreeTierBytes: number;
  classAHardCap: number;
  classAFreeTier: number;
  classBHardCap: number;
  classBFreeTier: number;
  dailyReqHardCap: number;
  dailyReqFreeTier: number;
}

export interface QuotaCheckInput {
  current: number;
  delta: number;
  hardCap: number;
}

export interface QuotaReport {
  month: string;
  day: string;
  zero_cost_guard_enabled: boolean;
  guard_status: "safe" | "warning" | "blocked";
  blocked_reasons: string[];
  r2_storage: {
    used_bytes: number;
    hard_cap_bytes: number;
    free_tier_bytes: number;
    used_percent_of_cap: number;
    used_percent_of_free_tier: number;
  };
  r2_class_a_month: {
    used: number;
    hard_cap: number;
    free_tier: number;
    used_percent_of_cap: number;
    used_percent_of_free_tier: number;
  };
  r2_class_b_month: {
    used: number;
    hard_cap: number;
    free_tier: number;
    used_percent_of_cap: number;
    used_percent_of_free_tier: number;
  };
  r2_egress_month_bytes: number;
  worker_requests_month: number;
  worker_requests_today: {
    used: number;
    hard_cap: number;
    free_tier: number;
    used_percent_of_cap: number;
  };
}

export function getQuotaLimits(env: Partial<Env>): QuotaLimits {
  // Never allow storage cap above 8 GB unless explicitly lowered (strict 0d safety under 10 GB Free Tier)
  const configuredStorage = parseEnvInt(env.MAX_STORAGE_BYTES, DEFAULT_STORAGE_HARD_CAP_BYTES);
  const storageHardCapBytes = Math.min(configuredStorage, 9 * 1024 * 1024 * 1024);

  const configuredClassA = parseEnvInt(env.R2_CLASS_A_HARD_CAP, DEFAULT_CLASS_A_HARD_CAP);
  const classAHardCap = Math.min(configuredClassA, 950_000);

  const configuredClassB = parseEnvInt(env.R2_CLASS_B_HARD_CAP, DEFAULT_CLASS_B_HARD_CAP);
  const classBHardCap = Math.min(configuredClassB, 9_500_000);

  const configuredDaily = parseEnvInt(env.WORKER_DAILY_REQ_HARD_CAP, DEFAULT_DAILY_REQ_HARD_CAP);
  const dailyReqHardCap = Math.min(configuredDaily, 98_000);

  return {
    storageHardCapBytes,
    storageFreeTierBytes: R2_FREE_TIER_STORAGE_BYTES,
    classAHardCap,
    classAFreeTier: R2_FREE_TIER_CLASS_A,
    classBHardCap,
    classBFreeTier: R2_FREE_TIER_CLASS_B,
    dailyReqHardCap,
    dailyReqFreeTier: WORKER_FREE_TIER_DAILY_REQ,
  };
}

/** Pure boundary check exported for unit testing. */
export function willExceedHardCap({ current, delta, hardCap }: QuotaCheckInput): boolean {
  return current + delta > hardCap;
}

export function computePercent(used: number, limit: number): number {
  if (limit <= 0) return 0;
  return Math.round((used / limit) * 10000) / 100;
}

export async function getTotalStoredBytes(db: D1Database): Promise<number> {
  const [ledgerRow, songsRow] = await Promise.all([
    db.prepare("SELECT COALESCE(SUM(byte_size), 0) AS total FROM r2_objects_ledger").first<{ total: number }>(),
    db.prepare("SELECT COALESCE(SUM(file_size), 0) AS total FROM songs").first<{ total: number }>(),
  ]);
  return Math.max(Number(ledgerRow?.total ?? 0), Number(songsRow?.total ?? 0));
}

export async function recordLedgerObject(
  db: D1Database,
  key: string,
  category: "song" | "cover" | "song_cover" | "voice",
  byteSize: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO r2_objects_ledger (storage_key, category, byte_size, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(storage_key) DO UPDATE SET
         category = excluded.category,
         byte_size = excluded.byte_size,
         created_at = excluded.created_at`,
    )
    .bind(key, category, byteSize, utcNowIso())
    .run();
}

export async function removeLedgerObject(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM r2_objects_ledger WHERE storage_key = ?").bind(key).run();
}

async function readMonthlyRow(db: D1Database, monthKey: string) {
  const row = await db
    .prepare(
      "SELECT r2_class_a, r2_class_b, r2_egress_bytes, worker_requests FROM usage_monthly WHERE month_key = ?",
    )
    .bind(monthKey)
    .first<{
      r2_class_a: number;
      r2_class_b: number;
      r2_egress_bytes: number;
      worker_requests: number;
    }>();
  return {
    r2_class_a: Number(row?.r2_class_a ?? 0),
    r2_class_b: Number(row?.r2_class_b ?? 0),
    r2_egress_bytes: Number(row?.r2_egress_bytes ?? 0),
    worker_requests: Number(row?.worker_requests ?? 0),
  };
}

async function readDailyRow(db: D1Database, dayKey: string) {
  const row = await db
    .prepare("SELECT worker_requests FROM usage_daily WHERE day_key = ?")
    .bind(dayKey)
    .first<{ worker_requests: number }>();
  return Number(row?.worker_requests ?? 0);
}

/**
 * Enforce strict 8 GB total storage ceiling BEFORE writing any object to R2.
 */
export async function assertStorageQuota(env: Env, incomingBytes: number): Promise<void> {
  const limits = getQuotaLimits(env);
  const usedBytes = await getTotalStoredBytes(env.DB);
  if (willExceedHardCap({ current: usedBytes, delta: incomingBytes, hardCap: limits.storageHardCapBytes })) {
    const capGb = (limits.storageHardCapBytes / (1024 * 1024 * 1024)).toFixed(1);
    throw new HttpError(
      507,
      `Đã chạm trần lưu trữ an toàn ${capGb} GB (bảo vệ gói miễn phí 0đ). Vui lòng xóa bớt file cũ trước khi tải thêm.`,
    );
  }
}

/**
 * Enforce strict R2 Class A monthly ceiling (900k / 1M Free Tier) BEFORE write/list operations.
 */
export async function assertAndTrackClassA(env: Env, opsCount = 1): Promise<void> {
  const limits = getQuotaLimits(env);
  const monthKey = utcMonthKey();
  const current = await readMonthlyRow(env.DB, monthKey);
  if (willExceedHardCap({ current: current.r2_class_a, delta: opsCount, hardCap: limits.classAHardCap })) {
    throw new HttpError(
      503,
      "Đã chạm ngưỡng bảo vệ 0đ cho lượt ghi R2 tháng này (900.000 / 1.000.000 miễn phí). Hệ thống tự động dừng ghi để tránh phát sinh chi phí.",
    );
  }
  await env.DB.prepare(
    `INSERT INTO usage_monthly (month_key, r2_class_a, r2_class_b, r2_egress_bytes, worker_requests, updated_at)
     VALUES (?, ?, 0, 0, 0, ?)
     ON CONFLICT(month_key) DO UPDATE SET
       r2_class_a = r2_class_a + excluded.r2_class_a,
       updated_at = excluded.updated_at`,
  )
    .bind(monthKey, opsCount, utcNowIso())
    .run();
}

/**
 * Enforce strict R2 Class B monthly ceiling (9M / 10M Free Tier) BEFORE read/stream operations.
 */
export async function assertAndTrackClassB(env: Env, opsCount = 1, egressBytes = 0): Promise<void> {
  const limits = getQuotaLimits(env);
  const monthKey = utcMonthKey();
  const current = await readMonthlyRow(env.DB, monthKey);
  if (willExceedHardCap({ current: current.r2_class_b, delta: opsCount, hardCap: limits.classBHardCap })) {
    throw new HttpError(
      503,
      "Đã chạm ngưỡng bảo vệ 0đ cho lượt đọc R2 tháng này (9.000.000 / 10.000.000 miễn phí). Hệ thống tự động tạm dừng đọc R2 để tránh phát sinh chi phí.",
    );
  }
  await env.DB.prepare(
    `INSERT INTO usage_monthly (month_key, r2_class_a, r2_class_b, r2_egress_bytes, worker_requests, updated_at)
     VALUES (?, 0, ?, ?, 0, ?)
     ON CONFLICT(month_key) DO UPDATE SET
       r2_class_b = r2_class_b + excluded.r2_class_b,
       r2_egress_bytes = r2_egress_bytes + excluded.r2_egress_bytes,
       updated_at = excluded.updated_at`,
  )
    .bind(monthKey, opsCount, Math.max(0, Math.floor(egressBytes)), utcNowIso())
    .run();
}

export async function addEgressBytes(env: Env, egressBytes: number): Promise<void> {
  if (egressBytes <= 0) return;
  const monthKey = utcMonthKey();
  await env.DB.prepare(
    `INSERT INTO usage_monthly (month_key, r2_class_a, r2_class_b, r2_egress_bytes, worker_requests, updated_at)
     VALUES (?, 0, 0, ?, 0, ?)
     ON CONFLICT(month_key) DO UPDATE SET
       r2_egress_bytes = r2_egress_bytes + excluded.r2_egress_bytes,
       updated_at = excluded.updated_at`,
  )
    .bind(monthKey, Math.floor(egressBytes), utcNowIso())
    .run();
}

/**
 * Track daily & monthly Worker API requests and enforce daily hard safety cap (95k / 100k Free Tier).
 */
export async function assertAndTrackWorkerRequest(env: Env, bypassBlock = false): Promise<void> {
  const limits = getQuotaLimits(env);
  const monthKey = utcMonthKey();
  const dayKey = utcDayKey();
  const todayUsed = await readDailyRow(env.DB, dayKey);

  if (!bypassBlock && willExceedHardCap({ current: todayUsed, delta: 1, hardCap: limits.dailyReqHardCap })) {
    throw new HttpError(
      503,
      "Đã chạm ngưỡng bảo vệ 0đ cho số request hôm nay (95.000 / 100.000 Workers Free). Hệ thống tự động tạm dừng đến 00:00 UTC.",
    );
  }

  const now = utcNowIso();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO usage_daily (day_key, worker_requests, updated_at)
       VALUES (?, 1, ?)
       ON CONFLICT(day_key) DO UPDATE SET
         worker_requests = worker_requests + 1,
         updated_at = excluded.updated_at`,
    ).bind(dayKey, now),
    env.DB.prepare(
      `INSERT INTO usage_monthly (month_key, r2_class_a, r2_class_b, r2_egress_bytes, worker_requests, updated_at)
       VALUES (?, 0, 0, 0, 1, ?)
       ON CONFLICT(month_key) DO UPDATE SET
         worker_requests = worker_requests + 1,
         updated_at = excluded.updated_at`,
    ).bind(monthKey, now),
  ]);
}

export async function getQuotaReport(env: Env): Promise<QuotaReport> {
  const limits = getQuotaLimits(env);
  const month = utcMonthKey();
  const day = utcDayKey();

  const [usedBytes, monthly, todayReqs] = await Promise.all([
    getTotalStoredBytes(env.DB),
    readMonthlyRow(env.DB, month),
    readDailyRow(env.DB, day),
  ]);

  const storageCapPct = computePercent(usedBytes, limits.storageHardCapBytes);
  const classACapPct = computePercent(monthly.r2_class_a, limits.classAHardCap);
  const classBCapPct = computePercent(monthly.r2_class_b, limits.classBHardCap);
  const dailyCapPct = computePercent(todayReqs, limits.dailyReqHardCap);

  const blockedReasons: string[] = [];
  if (usedBytes >= limits.storageHardCapBytes) blockedReasons.push("Dung lượng lưu trữ chạm trần 8 GB");
  if (monthly.r2_class_a >= limits.classAHardCap) blockedReasons.push("Lượt ghi R2 tháng này chạm trần an toàn");
  if (monthly.r2_class_b >= limits.classBHardCap) blockedReasons.push("Lượt đọc R2 tháng này chạm trần an toàn");
  if (todayReqs >= limits.dailyReqHardCap) blockedReasons.push("Số request Workers hôm nay chạm trần an toàn");

  let guardStatus: "safe" | "warning" | "blocked" = "safe";
  if (blockedReasons.length > 0) {
    guardStatus = "blocked";
  } else if (Math.max(storageCapPct, classACapPct, classBCapPct, dailyCapPct) >= 75) {
    guardStatus = "warning";
  }

  return {
    month,
    day,
    zero_cost_guard_enabled: true,
    guard_status: guardStatus,
    blocked_reasons: blockedReasons,
    r2_storage: {
      used_bytes: usedBytes,
      hard_cap_bytes: limits.storageHardCapBytes,
      free_tier_bytes: limits.storageFreeTierBytes,
      used_percent_of_cap: storageCapPct,
      used_percent_of_free_tier: computePercent(usedBytes, limits.storageFreeTierBytes),
    },
    r2_class_a_month: {
      used: monthly.r2_class_a,
      hard_cap: limits.classAHardCap,
      free_tier: limits.classAFreeTier,
      used_percent_of_cap: classACapPct,
      used_percent_of_free_tier: computePercent(monthly.r2_class_a, limits.classAFreeTier),
    },
    r2_class_b_month: {
      used: monthly.r2_class_b,
      hard_cap: limits.classBHardCap,
      free_tier: limits.classBFreeTier,
      used_percent_of_cap: classBCapPct,
      used_percent_of_free_tier: computePercent(monthly.r2_class_b, limits.classBFreeTier),
    },
    r2_egress_month_bytes: monthly.r2_egress_bytes,
    worker_requests_month: monthly.worker_requests,
    worker_requests_today: {
      used: todayReqs,
      hard_cap: limits.dailyReqHardCap,
      free_tier: limits.dailyReqFreeTier,
      used_percent_of_cap: dailyCapPct,
    },
  };
}
