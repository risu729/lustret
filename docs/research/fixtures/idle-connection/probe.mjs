import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const packages = process.argv[2];
assert(packages, "Usage: probe.mjs NODE_MODULES");
const local = createRequire(join(packages, "probe.cjs"));
const { Miniflare, Log, LogLevel } = await import(pathToFileURL(local.resolve("miniflare")));
const root = new URL("../../../../", import.meta.url);
// workerd takes JavaScript only.
const plain = (path, text) => (path.endsWith(".ts") ? stripTypeScriptTypes(text) : text);
const read = (base, path) => ({
  type: "esm",
  contents: plain(path, readFileSync(new URL(path, base), "utf8")),
});
// Cloudflare documents eviction after 70 to 140 idle seconds. Send
// no request until later than that. Alarms still run every minute.
const requestAfter = 205_000;

// Behave like the supervisor: announce, wait for one named request, repeat
// its ID and exit. Count connections that vanish without a request.
const counts = { runs: 0, requests: 0, lost: 0 };
const server = createServer((request, response) => {
  counts.runs++;
  let input = "";
  response.write("started\n");
  request.on("data", (bytes) => {
    input += bytes;
    const id = /^close ([0-9a-f-]{36})\n$/u.exec(input)?.[1];
    if (!id) return;
    counts.requests++;
    response.end(`closed ${id}\n`);
  });
  response.on("close", () => {
    if (!response.writableEnded) counts.lost++;
  });
});
await new Promise((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});
const url = `http://127.0.0.1:${server.address().port}/`;

const mf = new Miniflare({
  host: "127.0.0.1",
  port: 0,
  cf: false,
  log: new Log(LogLevel.ERROR),
  telemetry: { enabled: false },
  workers: [
    {
      config: {
        name: "trial",
        compatibilityDate: "2026-12-15",
        manifest: {
          mainModule: "worker.mjs",
          modules: {
            "worker.mjs": read(import.meta.url, "worker.mjs"),
            "runtime/browser-run.ts": read(root, "runtime/browser-run.ts"),
            "runtime/guest.ts": read(root, "runtime/guest.ts"),
          },
        },
        env: { RUN: { type: "durable-object", worker: "trial", exportName: "Run" } },
        exports: { Run: { type: "durable-object", storage: "sqlite" } },
      },
    },
  ],
});

async function call(name, method, ...args) {
  const response = await mf.dispatchFetch("http://trial/", {
    method: "POST",
    body: JSON.stringify({ name, call: method, args }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

try {
  await mf.ready;
  const kinds = ["none", "pending", "alarm", "memory", "loopback"];
  await Promise.all(kinds.map((kind) => call(kind, "start", kind, url)));
  await sleep(requestAfter);
  const results = await Promise.all(kinds.map((kind) => call(kind, "stop")));
  for (const [index, kind] of kinds.entries()) {
    const result = results[index];
    console.log(kind, JSON.stringify(result));
    // The controls only show what this workerd does. Do not require it.
    if (kind === "memory" || kind === "loopback")
      assert(result.row && result.sameInstance && result.confirmed);
  }
  const versions = Object.fromEntries(
    ["miniflare", "workerd"].map((name) => [name, local(`${name}/package.json`).version]),
  );
  console.log(JSON.stringify({ node: process.version, ...versions, ...counts }));
} finally {
  await mf.dispose();
  server.closeAllConnections();
  server.close();
}
