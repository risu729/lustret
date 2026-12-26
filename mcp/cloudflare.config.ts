import { readFileSync } from "node:fs";
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./index.mjs" with { type: "cf-worker" };

// Written by desk-files.mjs, together with the files of Selkies' page.
const desk = JSON.parse(readFileSync(new URL("release/desk.json", import.meta.url), "utf8"));

export default defineConfig({
  worker: {
    name: "lustret-mcp",
    entrypoint,
    compatibilityDate: "2026-12-17",
    // The owner's infrastructure repository attaches both hosts. A release
    // leaves them alone, but would open workers.dev without this line.
    workersDev: false,
    previewUrls: false,
    // See docs/logs.md. The query of the owner's page can name a file.
    observability: { enabled: true, redactQueryString: true },
    // Every request goes through the check of the login first.
    assets: { htmlHandling: "none", notFoundHandling: "none", runWorkerFirst: true },
    env: {
      MCP_HOST: bindings.secret(),
      // A host of its own for file links, without an Access application.
      FILES_HOST: bindings.secret(),
      // Requests to that host from one address in one Cloudflare location.
      FILES_LIMIT: bindings.rateLimit({
        namespace: "729001",
        simple: { limit: 60, period: 60 },
      }),
      ASSETS: bindings.assets(),
      DESK: bindings.json(desk),
      ACCESS_ISSUER: bindings.secret(),
      ACCESS_AUDIENCE: bindings.secret(),
      OWNER_SUBJECT: bindings.secret(),
      RUNTIME: bindings.worker({
        worker: "lustret-runtime",
        exportName: "Runtime",
        props: { consumer: "lustret-mcp", scope: "owner-v1" },
      }),
      // Tells the private Worker who calls.
      RUNTIME_TOKEN: bindings.oidcToken({ audience: "lustret-runtime/owner-v1" }),
    },
  },
});
