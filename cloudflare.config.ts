import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./worker/src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "mob",
    entrypoint,
    compatibilityDate: "2026-12-05",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: true,
    previewUrls: true,
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
        invocationLogs: true,
      },
      traces: {
        enabled: true,
        headSamplingRate: 0.1,
      },
    },
    env: {
      DB: bindings.d1({
        name: "local-playlist-db",
        id: "887e32d0-65d2-454d-856c-7e14545e264c",
      }),
      MEDIA_BUCKET: bindings.r2({
        name: "local-playlist-media",
      }),
      ASSETS: bindings.assets(),
      JWT_SECRET_KEY: bindings.secret(),
      APP_ENV: bindings.text("production"),
      JWT_ACCESS_EXPIRE_MINUTES: bindings.text("30"),
      JWT_REFRESH_EXPIRE_DAYS: bindings.text("90"),
      // Strict 0d guardrails (Cloudflare Free Tier: R2 10GB / 1M Class A / 10M Class B; Workers 100k/day)
      MAX_STORAGE_BYTES: bindings.text("8589934592"), // 8 GB hard cap
      MAX_AUDIO_SIZE_BYTES: bindings.text("157286400"), // 150 MB per audio file (multipart for >80MB)
      MAX_IMAGE_SIZE_BYTES: bindings.text("5242880"), // 5 MB per cover image
      R2_CLASS_A_HARD_CAP: bindings.text("900000"), // 90% of 1,000,000/month
      R2_CLASS_B_HARD_CAP: bindings.text("9000000"), // 90% of 10,000,000/month
      WORKER_DAILY_REQ_HARD_CAP: bindings.text("95000"), // 95% of 100,000/day
    },
  },
});
