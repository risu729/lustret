import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./index.mjs" with { type: "cf-worker" };

// The production release supplies both public hosts. Other builds declare none.
const { MCP_HOST: tools, FILES_HOST: files } = process.env;

export default defineConfig({
  worker: {
    name: "lustret-mcp",
    entrypoint,
    compatibilityDate: "2026-12-17",
    workersDev: false,
    previewUrls: false,
    ...(tools && files ? { domains: [tools, files] } : {}),
    // Logs would record the links to files, which need no login.
    observability: { enabled: false },
    env: {
      MCP_HOST: bindings.secret(),
      // A host of its own for file links, without an Access application.
      FILES_HOST: bindings.secret(),
      // Requests to that host from one address in one Cloudflare location.
      FILES_LIMIT: bindings.rateLimit({
        namespace: "729001",
        simple: { limit: 60, period: 60 },
      }),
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
