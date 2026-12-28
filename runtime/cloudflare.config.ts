import { readFileSync } from "node:fs";
import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import { networkBindings } from "./networks.mjs";
import * as entrypoint from "./worker.mjs" with { type: "cf-worker" };

// A release names the image of the last one here if that is still good. Another
// image would have to reach each location first, and every saved profile would
// have to move into it. See .github/scripts/kept-image.sh.
const { BROWSER_IMAGE: kept, NETWORKS: networks } = process.env;

const guest = defineContainer({
  name: "lustret-guest",
  schedulingPolicy: "durable-object",
  images: { browser: kept ? { reference: kept } : { dockerfile: "../guest/Dockerfile" } },
  // Nobody opens a shell beside the owner's logins.
  ssh: { enabled: false },
});

// Written by managed/fetch.mjs after it has verified the pinned release.
const receipt = JSON.parse(readFileSync(new URL("release/receipt.json", import.meta.url), "utf8"));

export default defineConfig({
  worker: {
    name: "lustret-runtime",
    entrypoint,
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    // See docs/logs.md. The query of a connection names the site.
    observability: { enabled: true, redactQueryString: true },
    // Nothing here is for the public: the Worker has no address of its own.
    assets: { htmlHandling: "none", notFoundHandling: "none", runWorkerFirst: true },
    env: {
      // The way to the sites, and also to the owner's private hosts. The relay
      // refuses those.
      NETWORK: bindings.vpcNetwork({ networkId: "cf1:network" }),
      // Only the temporary gateway-probe.mjs uses these and its targets.
      ...networkBindings(networks, (id: string) =>
        bindings.vpcNetwork({ networkId: `cf1:vnet:${id}` }),
      ),
      PROBE_TARGETS: bindings.secret(),
      // The code uses ctx.exports. With this binding the deployment reads the ID
      // of the class from the new version, which its token may read. Otherwise
      // it asks for the list of all classes in the account.
      TASK: bindings.durableObject({ worker: "lustret-runtime", exportName: "Task" }),
      // The files of tasks, each below its own prefix.
      FILES: bindings.r2({ name: "lustret-files" }),
      // The public host of the links to files, as in the public Worker.
      FILES_HOST: bindings.secret(),
      // The owner's own hosts, separated by spaces. The relay refuses them.
      BLOCKED_HOSTS: bindings.secret(),
      // The Workers that may call this one and its objects, and the account that
      // their tokens name. A release reads the IDs from Cloudflare.
      CLOUDFLARE_ACCOUNT_ID: bindings.secret(),
      MCP_WORKER_ID: bindings.secret(),
      RUNTIME_WORKER_ID: bindings.secret(),
      OBJECTS_TOKEN: bindings.oidcToken({ audience: "lustret-runtime/objects-v1" }),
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
