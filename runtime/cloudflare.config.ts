import { defineConfig, defineContainer, exports } from "cf/config";
import * as entrypoint from "./worker.mjs" with { type: "cf-worker" };

const guest = defineContainer({
  name: "lustret-guest",
  schedulingPolicy: "durable-object",
  images: { browser: { dockerfile: "../guest/Dockerfile" } },
  // Nobody opens a shell beside the owner's logins.
  ssh: { enabled: false },
});

export default defineConfig({
  worker: {
    name: "lustret-runtime",
    entrypoint,
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    exports: {
      Runtime: exports.worker(),
      Browsers: exports.durableObject({ storage: "sqlite" }),
      Task: exports.durableObject({ storage: "sqlite", container: guest }),
    },
  },
  containers: [guest],
});
