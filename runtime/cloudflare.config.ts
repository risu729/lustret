import { bindings, defineConfig, defineContainer, exports } from "cf/config";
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
    // Logs would record the links to files, which need no login.
    observability: { enabled: false },
    env: {
      // The way to the sites, and also to the owner's private hosts. The relay
      // refuses those.
      NETWORK: bindings.vpcNetwork({ networkId: "cf1:network" }),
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
