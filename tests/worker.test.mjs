/**
 * Unit tests for Cloudflare Worker security, Range parsing, PNG song covers,
 * and strict 0d (Zero-Cost) R2/Workers circuit-breaker guardrails.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  BILLING_WARNING_THRESHOLD_PERCENT,
  DEFAULT_CLASS_A_HARD_CAP,
  DEFAULT_CLASS_B_HARD_CAP,
  DEFAULT_DAILY_REQ_HARD_CAP,
  DEFAULT_STORAGE_HARD_CAP_BYTES,
  MIN_STORAGE_HARD_CAP_BYTES,
  computePercent,
  evaluateMonthlyBillingAlerts,
  getQuotaLimits,
  willExceedHardCap,
} from "../worker/src/quota.ts";
import {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  buildAuthCookies,
  buildClearAuthCookies,
  checkAudioMagic,
  checkImageMagic,
  checkVoiceMagic,
  createAccessToken,
  createRefreshToken,
  decodeJwt,
  extractAudioDuration,
  hashPassword,
  parseCookies,
  validatePngUpload,
  verifyPassword,
} from "../worker/src/security.ts";
import { parseRangeHeader, resolveR2ContentRange } from "../worker/src/storage.ts";

const TEST_ENV = {
  JWT_SECRET_KEY: "test-secret-key-at-least-32-characters-long-1234",
  JWT_ACCESS_EXPIRE_MINUTES: "30",
  JWT_REFRESH_EXPIRE_DAYS: "7",
};

test("Zero-cost 0d guardrails enforce 8 GB storage, 900k Class A, 9M Class B, and 95k daily cap", () => {
  const limits = getQuotaLimits({
    MAX_STORAGE_BYTES: "8589934592",
    R2_CLASS_A_HARD_CAP: "900000",
    R2_CLASS_B_HARD_CAP: "9000000",
    WORKER_DAILY_REQ_HARD_CAP: "95000",
  });

  assert.equal(limits.storageHardCapBytes, DEFAULT_STORAGE_HARD_CAP_BYTES);
  assert.equal(limits.storageHardCapBytes, 8 * 1024 * 1024 * 1024);
  assert.equal(limits.classAHardCap, DEFAULT_CLASS_A_HARD_CAP);
  assert.equal(limits.classBHardCap, DEFAULT_CLASS_B_HARD_CAP);
  assert.equal(limits.dailyReqHardCap, DEFAULT_DAILY_REQ_HARD_CAP);

  // Even if misconfigured above Free Tier, hard safety ceiling clamps below 10 GB / 1M / 10M
  const clamped = getQuotaLimits({
    MAX_STORAGE_BYTES: String(20 * 1024 * 1024 * 1024),
    R2_CLASS_A_HARD_CAP: "5000000",
    R2_CLASS_B_HARD_CAP: "50000000",
    WORKER_DAILY_REQ_HARD_CAP: "500000",
  });
  assert.ok(clamped.storageHardCapBytes < clamped.storageFreeTierBytes);
  assert.ok(clamped.classAHardCap < clamped.classAFreeTier);
  assert.ok(clamped.classBHardCap < clamped.classBFreeTier);
  assert.ok(clamped.dailyReqHardCap < clamped.dailyReqFreeTier);

  // Boundary enforcement
  assert.equal(willExceedHardCap({ current: 8 * 1024 ** 3 - 10, delta: 10, hardCap: 8 * 1024 ** 3 }), false);
  assert.equal(willExceedHardCap({ current: 8 * 1024 ** 3 - 10, delta: 11, hardCap: 8 * 1024 ** 3 }), true);
  assert.equal(willExceedHardCap({ current: 900_000, delta: 1, hardCap: 900_000 }), true);
  assert.equal(willExceedHardCap({ current: 9_000_000, delta: 1, hardCap: 9_000_000 }), true);
  assert.equal(computePercent(247 * 1024 * 1024, 8 * 1024 * 1024 * 1024), 3.02);
});

test("PBKDF2-SHA256 password hash and verify", async () => {
  const hash = await hashPassword("SuperSecret123!");
  assert.ok(hash.startsWith("$pbkdf2-sha256$100000$"));
  assert.equal(await verifyPassword("SuperSecret123!", hash), true);
  assert.equal(await verifyPassword("WrongPassword", hash), false);
});

test("JWT access and refresh token sign/verify", async () => {
  const access = await createAccessToken(7, "admin", "admin", TEST_ENV);
  const decoded = await decodeJwt(access, TEST_ENV, "access");
  assert.equal(decoded.sub, "7");
  assert.equal(decoded.username, "admin");
  assert.equal(decoded.role, "admin");
  assert.equal(decoded.type, "access");

  await assert.rejects(() => decodeJwt(access, TEST_ENV, "refresh"));

  const { rawToken, tokenHash, expiresAtIso } = await createRefreshToken(7, TEST_ENV);
  assert.equal(tokenHash.length, 64);
  assert.ok(Date.parse(expiresAtIso) > Date.now());
  const decodedRef = await decodeJwt(rawToken, TEST_ENV, "refresh");
  assert.equal(decodedRef.sub, "7");
  assert.equal(decodedRef.type, "refresh");
});

test("Magic byte validation for M4A/MP3/WAV, voice, album covers, and strict PNG song covers", () => {
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(checkAudioMagic(".mp3", mp3), true);
  assert.equal(checkAudioMagic(".wav", mp3), false);

  const m4a = new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
  assert.equal(checkAudioMagic(".m4a", m4a), true);

  const wav = new TextEncoder().encode("RIFF\x24\x00\x00\x00WAVEfmt ");
  assert.equal(checkAudioMagic(".wav", wav), true);

  const ogg = new TextEncoder().encode("OggS\x00\x02\x00\x00\x00\x00\x00\x00");
  assert.equal(checkVoiceMagic(".ogg", ogg), true);

  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  assert.equal(checkImageMagic(".png", png), true);
  assert.deepEqual(validatePngUpload("cover.png", "image/png", png, 5 * 1024 * 1024), {
    ext: ".png",
    mime: "image/png",
  });
  assert.throws(() => validatePngUpload("cover.jpg", "image/jpeg", png, 5 * 1024 * 1024));
});

test("WAV audio duration extraction", () => {
  const buf = new ArrayBuffer(44);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, 36 + 32000, true);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(new TextEncoder().encode("data"), 36);
  view.setUint32(40, 32000, true);

  assert.equal(extractAudioDuration(bytes, ".wav"), 2);
});

test("HTTP Range header RFC 9110 parsing", () => {
  assert.deepEqual(parseRangeHeader("bytes=0-99", 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRangeHeader("bytes=500-", 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRangeHeader("bytes=-200", 1000), { start: 800, end: 999 });
  assert.deepEqual(parseRangeHeader("bytes=900-5000", 1000), { start: 900, end: 999 });
  assert.throws(() => parseRangeHeader("bytes=1000-1200", 1000));
  assert.throws(() => parseRangeHeader("items=0-10", 1000));
});

test("resolveR2ContentRange handles Cloudflare runtime obj.range with undefined suffix", () => {
  // Cloudflare Workers R2 runtime returns { offset, length, suffix: undefined }
  const runtimeRange = { offset: 0, length: 65536, suffix: undefined };
  assert.deepEqual(resolveR2ContentRange(3509678, runtimeRange, { offset: 0, length: 65536 }), {
    start: 0,
    end: 65535,
    length: 65536,
  });
  assert.deepEqual(
    resolveR2ContentRange(109302018, { offset: 1000000, length: 65536, suffix: undefined }, { offset: 1000000, length: 65536 }),
    { start: 1000000, end: 1065535, length: 65536 },
  );
  assert.deepEqual(resolveR2ContentRange(1000, { suffix: 200 }, { suffix: 200 }), {
    start: 800,
    end: 999,
    length: 200,
  });
  assert.deepEqual(resolveR2ContentRange(1000, { offset: 900, length: 500, suffix: undefined }, { offset: 900, length: 500 }), {
    start: 900,
    end: 999,
    length: 100,
  });
  assert.throws(() => resolveR2ContentRange(1000, { offset: 1000, length: 10, suffix: undefined }, { offset: 1000, length: 10 }));
});

test("Storage allows at least 8 GB minimum and 90% monthly billing warning triggers for any billing condition", () => {
  // Even if configured lower (e.g. 4 GB), minimum 8 GB upload allowance is guaranteed
  const enforcedMin = getQuotaLimits({ MAX_STORAGE_BYTES: String(4 * 1024 * 1024 * 1024) });
  assert.equal(enforcedMin.storageHardCapBytes, MIN_STORAGE_HARD_CAP_BYTES);
  assert.equal(BILLING_WARNING_THRESHOLD_PERCENT, 90);

  const limits = getQuotaLimits({});
  // Below 90% across all conditions -> 0 alerts
  const safe = evaluateMonthlyBillingAlerts(
    {
      storageBytes: Math.floor(limits.storageHardCapBytes * 0.89),
      classAMonth: 899_999,
      classBMonth: 8_999_999,
      workerDaily: 89_999,
    },
    limits,
    "2026-12",
  );
  assert.equal(safe.length, 0);

  // Storage reaches >= 90% of 8 GB cap (7.2 GB) -> latches monthly alert for 2026-12
  const storageAlert = evaluateMonthlyBillingAlerts(
    {
      storageBytes: Math.ceil(limits.storageHardCapBytes * 0.9),
      classAMonth: 0,
      classBMonth: 0,
      workerDaily: 0,
    },
    limits,
    "2026-12",
  );
  assert.equal(storageAlert.length, 1);
  assert.equal(storageAlert[0].metric_key, "r2_storage");
  assert.ok(storageAlert[0].message.includes("2026-12"));

  // Any R2 Class A / Class B / Workers daily hitting 90% of Free Tier -> latches alert for that month
  const allBilling = evaluateMonthlyBillingAlerts(
    {
      storageBytes: Math.ceil(limits.storageFreeTierBytes * 0.9),
      classAMonth: 900_000,
      classBMonth: 9_000_000,
      workerDaily: 90_000,
    },
    limits,
    "2026-12",
  );
  assert.deepEqual(
    allBilling.map((a) => a.metric_key),
    ["r2_storage", "r2_class_a", "r2_class_b", "worker_daily_req"],
  );
});

test("HttpOnly Remember-Device cookies set 90-day Max-Age, Secure on HTTPS, and clear cleanly on logout", () => {
  const httpsReq = new Request("https://mob.thainguyen2006-06.workers.dev/api/auth/login");
  const rememberCookies = buildAuthCookies(httpsReq, "acc.tok.val", "ref.tok.val", TEST_ENV, true);
  assert.equal(rememberCookies.length, 2);
  assert.ok(rememberCookies[0].startsWith(`${ACCESS_COOKIE_NAME}=acc.tok.val;`));
  assert.ok(rememberCookies[0].includes("HttpOnly"));
  assert.ok(rememberCookies[0].includes("SameSite=Lax"));
  assert.ok(rememberCookies[0].includes("Secure"));
  assert.ok(rememberCookies[0].includes("Max-Age=1800"));

  assert.ok(rememberCookies[1].startsWith(`${REFRESH_COOKIE_NAME}=ref.tok.val;`));
  assert.ok(rememberCookies[1].includes("Path=/api/auth"));
  assert.ok(rememberCookies[1].includes("HttpOnly"));
  assert.ok(rememberCookies[1].includes("Max-Age=7776000")); // 90 days

  // Session-only (rememberDevice = false) omits Max-Age
  const sessionCookies = buildAuthCookies(httpsReq, "acc", "ref", TEST_ENV, false);
  assert.ok(!sessionCookies[1].includes("Max-Age="));

  // Clear cookies set Max-Age=0
  const cleared = buildClearAuthCookies(httpsReq);
  assert.ok(cleared.every((c) => c.includes("Max-Age=0")));

  // Cookie parser roundtrip
  const parsed = parseCookies(`${ACCESS_COOKIE_NAME}=abc%2E123; ${REFRESH_COOKIE_NAME}=xyz`);
  assert.equal(parsed[ACCESS_COOKIE_NAME], "abc.123");
  assert.equal(parsed[REFRESH_COOKIE_NAME], "xyz");
});
