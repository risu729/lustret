import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./index.mjs" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "lustret-mcp",
    entrypoint,
    compatibilityDate: "2026-12-17",
    workersDev: false,
    previewUrls: false,
    env: {
      MCP_HOST: bindings.secret(),
      ACCESS_ISSUER: bindings.secret(),
      ACCESS_AUDIENCE: bindings.secret(),
      OWNER_SUBJECT: bindings.secret(),
      RUNTIME: bindings.worker({
        worker: "lustret-runtime",
        exportName: "Runtime",
        props: { consumer: "lustret-mcp", scope: "owner-v1" },
      }),
    },
  },
});
