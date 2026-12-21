import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { direct, forward, fingerprint as withFeatures } from "./probes.mjs";
import origin from "./origin.mjs";
import { fingerprint } from "./features.mjs";

const exec = promisify(execFile);
const key = "synthetic-only";
const features = fingerprint();
assert.equal(Object.keys(features).length, 12);
const invalid = await origin.fetch(new Request("https://upload.test/upload", { method: "PUT" }), {
  PROBE: key,
});
assert.equal(invalid.status, 404);
async function receive(req, res) {
  const pieces = [];
  for await (const c of req) pieces.push(c);
  const bytes = Buffer.concat(pieces);
  if (req.url === "/upload") {
    const answer = await origin.fetch(
      new Request("http://upload.test/upload", {
        method: "PUT",
        headers: req.headers,
        body: bytes,
      }),
      { PROBE: key },
    );
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    return res.end(await answer.text());
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  res.end(digest + "|" + JSON.stringify(features) + "|");
}
async function test(probe, kind, interim) {
  const server = createServer(receive);
  server.on("checkContinue", (req, res) => {
    if (req.url === "/reject") return res.writeHead(403).end();
    if (interim) res.writeContinue();
    receive(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { stdout } = await exec(process.execPath, ["-e", probe, "http", kind], {
      timeout: 25000,
      env: { PATH: process.env.PATH, LOOPBACK_PORT: String(server.address().port) },
    });
    const { tests } = JSON.parse(stdout);
    assert.ok(tests.length);
    for (const r of tests) {
      if (r.mode === "reject") {
        assert.equal(r.heads.at(-1)[0], 403);
        assert.equal(r.send, undefined);
        continue;
      }
      assert.equal(r.hashOK, true);
      if (kind !== "curl") {
        assert.equal(r.send, r.mode === "plain" ? "immediate" : interim ? "continue" : "timeout");
        if (probe === withFeatures) assert.deepEqual(r.receiver, features);
      }
    }
    console.log(
      kind,
      interim ? "100 Continue" : "no interim status",
      tests.length,
      "checks passed",
    );
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
await test(direct, "normal", true);
await test(withFeatures, "normal", true);
await test(forward, "big", true);
await test(forward, "big", false);
await test(forward, "run", true);
await test(forward, "curl", true);
