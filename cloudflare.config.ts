import { readFileSync } from "node:fs";
import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import { networkBindings } from "./runtime/networks.mjs";
import * as entrypoint from "./runtime/worker.mjs" with { type: "cf-worker" };

// A release names the image of the last one here if that is still good. Another
// image would have to reach each location first, and every saved profile would
// have to move into it. See .github/scripts/kept-image.sh.
const { BROWSER_IMAGE: kept, NETWORKS: networks } = process.env;

const guest = defineContainer({
  name: "lustret-guest",
  schedulingPolicy: "durable-object",
  images: { browser: kept ? { reference: kept } : { dockerfile: "./guest/Dockerfile" } },
  // Nobody opens a shell beside the owner's logins.
  ssh: { enabled: false },
});

const written = (name: string) =>
  JSON.parse(readFileSync(new URL(`release/${name}`, import.meta.url), "utf8"));
// Written by managed/fetch.mjs after it has verified the pinned release, and by
// mcp/desk-files.mjs together with the files of Selkies' page.
const receipt = written("receipt.json");
const desk = written("desk.json");

export default defineConfig({
  worker: {
    name: "lustret-runtime",
    entrypoint,
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["nodejs_compat"],
    // The owner's infrastructure repository attaches both hosts. A release leaves them
    // alone, but would open workers.dev without this line.
    workersDev: false,
    previewUrls: false,
    // See docs/logs.md. The query of a connection names the site, and that of the
    // owner's page can name a file.
    observability: { enabled: true, redactQueryString: true },
    // Every request goes through the check of the login first. The package of managed
    // Pateat is among the assets too, and no request gets it.
    assets: { htmlHandling: "none", notFoundHandling: "none", runWorkerFirst: true },
    env: {
      // The ways to the sites, and also to the owner's private hosts. A policy in
      // Gateway refuses those. See docs/deployment.md.
      NETWORK: bindings.vpcNetwork({ networkId: "cf1:network" }),
      ...networkBindings(networks, (id: string) =>
        bindings.vpcNetwork({ networkId: `cf1:vnet:${id}` }),
      ),
      // The code uses ctx.exports. With this binding the deployment reads the ID
      // of the class from the new version, which its token may read. Otherwise
      // it asks for the list of all classes in the account.
      TASK: bindings.durableObject({ worker: "lustret-runtime", exportName: "Task" }),
      // The files of tasks, each below its own prefix.
      FILES: bindings.r2({ name: "lustret-files" }),
      // The owner's login, and the host of the tools and the owner's pages behind it.
      MCP_HOST: bindings.secret(),
      ACCESS_ISSUER: bindings.secret(),
      ACCESS_AUDIENCE: bindings.secret(),
      OWNER_SUBJECT: bindings.secret(),
      DESK: bindings.json(desk),
      // A host of its own for file links, without an Access application.
      FILES_HOST: bindings.secret(),
      // Requests to that host from one address in one Cloudflare location.
      FILES_LIMIT: bindings.rateLimit({
        namespace: "729001",
        simple: { limit: 60, period: 60 },
      }),
      // The earlier public Worker may call this one until both hosts have moved here.
      // Its token names the account and its ID, which a release reads from Cloudflare.
      CLOUDFLARE_ACCOUNT_ID: bindings.secret(),
      MCP_WORKER_ID: bindings.secret(),
      // Only this Worker may call its objects. Each release makes a new key.
      OBJECTS_KEY: bindings.secret(),
      // Managed Pateat: the release that each Container gets, the owner's vault in
      // Recludat, and Pateat's service for settings, recipes and codes. Both check
      // that the token names this Worker.
      PATEAT: bindings.json(receipt),
      ASSETS: bindings.assets(),
      VAULT: bindings.worker({
        worker: "recludat-vault",
        exportName: "Browser",
        props: { consumer: "lustret-runtime", scope: "browser-v1" },
      }),
      VAULT_TOKEN: bindings.oidcToken({ audience: "recludat-vault/browser-v1" }),
      SERVICE: bindings.worker({
        worker: "pateat-api",
        exportName: "ManagedBrowser",
        props: { consumer: "lustret-runtime", scope: "device-v1" },
      }),
      SERVICE_TOKEN: bindings.oidcToken({ audience: "pateat-api/device-v1" }),
    },
    exports: {
      Files: exports.worker(),
      Network: exports.worker(),
      Pateat: exports.worker(),
      Runtime: exports.worker(),
      Browsers: exports.durableObject({ storage: "sqlite" }),
      Transfers: exports.durableObject({ storage: "sqlite" }),
      Task: exports.durableObject({ storage: "sqlite", container: guest }),
    },
  },
  containers: [guest],
});
