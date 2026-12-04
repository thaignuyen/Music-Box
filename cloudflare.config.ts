import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./worker/src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "mob",
    entrypoint,
    compatibilityDate: "2026-12-04",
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
      ASSETS: bindings.assets(),
      JWT_SECRET_KEY: bindings.secret(),
      APP_ENV: bindings.text("production"),
      JWT_ACCESS_EXPIRE_MINUTES: bindings.text("30"),
      JWT_REFRESH_EXPIRE_DAYS: bindings.text("7"),
      MAX_STORAGE_BYTES: bindings.text("471859200"),
      MAX_AUDIO_SIZE_BYTES: bindings.text("26214400"),
      MAX_IMAGE_SIZE_BYTES: bindings.text("5242880"),
    },
  },
});
