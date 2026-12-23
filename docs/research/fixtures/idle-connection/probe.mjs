import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const packages = process.argv[2];
assert(packages, "Usage: probe.mjs NODE_MODULES");
const local = createRequire(join(packages, "probe.cjs"));
const { Miniflare, Log, LogLevel } = await import(pathToFileURL(local.resolve("miniflare")));
const root = new URL("../../../../", import.meta.url);
const read = (base, path) => ({ type: "esm", contents: readFileSync(new URL(path, base), "utf8") });
const alarmAfter = 35_000;
const requestAfter = 60_000;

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
            "runtime/browser-run.mjs": read(root, "runtime/browser-run.mjs"),
            "runtime/guest.mjs": read(root, "runtime/guest.mjs"),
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
  const cases = ["loopback", "memory"].flatMap((guest) =>
    ["waitUntil", "none"].map((mode) => ({ guest, mode, name: `${guest}-${mode}` })),
  );
  await Promise.all(
    cases.flatMap(({ guest, mode, name }) => [
      call(`${name}-alarm`, "start", url, guest, mode).then(() =>
        call(`${name}-alarm`, "alarmIn", alarmAfter),
      ),
      call(`${name}-request`, "start", url, guest, mode),
    ]),
  );
  await sleep(requestAfter);
  const results = await Promise.all(
    cases.map(async ({ guest, mode, name }) => {
      const [alarm, request] = await Promise.all([
        call(`${name}-alarm`, "result"),
        call(`${name}-request`, "stop"),
      ]);
      return { guest, mode, rows: { alarm, request } };
    }),
  );
  for (const { guest, mode, rows } of results) {
    console.log(JSON.stringify({ guest, mode, ...rows }));
    // Print a different outcome too. Only waitUntil is a requirement.
    for (const row of Object.values(rows)) {
      assert.equal(row.confirmed, row.connected);
      if (mode === "waitUntil") assert(row.sameInstance && row.confirmed);
    }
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
