import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "pixiv-embed",
    compatibilityDate: "2026-12-01",
    entrypoint: "src/index.ts",
    workersDev: true,
    previewUrls: false,
    observability: {
      enabled: true,
    },
  },
});
