import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

let server;
before(async () => {
  const { outputFiles } = await build({
    entryPoints: [new URL("storage.fixture.mjs", import.meta.url).pathname],
    bundle: true,
    write: false,
    format: "esm",
  });
  const contents = outputFiles[0].text;
  const manifest = { mainModule: "index.mjs", modules: { "index.mjs": { type: "esm", contents } } };
  const env = { BUCKET: { type: "r2", name: "files" } };
  const config = { name: "files", compatibilityDate: "2026-12-17", manifest, env };
  server = new Miniflare({ cf: false, workers: [{ config }] });
  await server.ready;
});
after(() => server.dispose());

// The Worker refuses a large body without reading it, and the runtime then closes
// the connection. A later request must not meet that one while it closes.
async function send(method, path, { body, ...headers } = {}) {
  const response = await server.dispatchFetch(`http://files.test${path}`, {
    method,
    headers: { ...headers, connection: "close" },
    body,
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
}
const raw = (key) => `/raw/${encodeURIComponent(key)}`;
const values = (xml, name) =>
  Array.from(xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, "gu")), ([, found]) => found);

test("a task reads its uploads and cannot change them", async () => {
  const headers = { "x-task": "tasks/uploads/" };
  await send("PUT", raw("tasks/uploads/in/a & 1.txt"), { body: "synthetic" });
  await send("PUT", raw("tasks/uploads2/in/other.txt"), { body: "other" });
  const all = await send("GET", "/files?list-type=2&prefix=", headers);
  assert.deepEqual(values(all.text, "Key"), ["in/a &amp; 1.txt"]);
  const top = await send("GET", "/files?list-type=2&delimiter=%2F&prefix=", headers);
  assert.deepEqual(values(top.text, "Prefix"), ["in/"]);

  const path = "/files/in/a%20%26%201.txt";
  const head = await send("HEAD", path, headers);
  assert.deepEqual([head.status, head.headers.get("content-length")], [200, "9"]);
  const part = await send("GET", path, { ...headers, range: "bytes=2-100" });
  assert.deepEqual([part.status, part.text], [206, "nthetic"]);
  assert.equal(part.headers.get("content-range"), "bytes 2-8/9");
  assert.equal((await send("GET", path, { ...headers, range: "bytes=9-" })).status, 416);
  assert.equal((await send("GET", "/files/in/missing", headers)).status, 404);
  assert.equal((await send("GET", "/files/../uploads2/in/other.txt", headers)).status, 404);
  assert.equal((await send("GET", "/files/..%2Fuploads2%2Fin%2Fother.txt", headers)).status, 404);
  assert.equal((await send("GET", "/other/in/a", headers)).status, 404);

  const copy = { ...headers, "x-amz-copy-source": "files/out/x" };
  const changes = [
    ["PUT", path, { ...headers, body: "changed" }],
    ["PUT", path, copy],
    ["DELETE", path, headers],
    ["POST", `${path}?uploads`, headers],
    ["POST", "/files?delete", { ...headers, body: "<Key>in/a &amp; 1.txt</Key>" }],
  ];
  for (const [method, target, options] of changes) {
    // oxlint-disable-next-line no-await-in-loop -- One change at a time.
    assert.equal((await send(method, target, options)).status, 403, `${method} ${target}`);
  }
  assert.equal((await send("GET", path, headers)).text, "synthetic");
});

test("a task writes, copies and deletes its own files", async () => {
  const headers = { "x-task": "tasks/output/" };
  const stored = await send("PUT", "/files/out/a", { ...headers, body: "synthetic" });
  assert.match(stored.headers.get("etag"), /^"[0-9a-f]{32}"$/u);
  const copied = await send("PUT", "/files/out/%E7%B5%90%E6%9E%9C", {
    ...headers,
    "x-amz-copy-source": "files/out/a",
  });
  assert.equal(values(copied.text, "ETag").length, 1);
  assert.equal((await send("GET", raw("tasks/output/out/結果"))).text, "synthetic");
  const outdated = await send("PUT", "/files/out/b", {
    ...headers,
    "x-amz-copy-source": "/files/out/a",
    "x-amz-copy-source-if-match": '"0123"',
  });
  assert.equal(outdated.status, 412);
  // A copy cannot name the files of another task.
  await send("PUT", raw("tasks/output2/out/a"), { body: "other" });
  const foreign = { ...headers, "x-amz-copy-source": "files/../output2/out/a" };
  assert.equal((await send("PUT", "/files/out/b", foreign)).status, 404);
  const deletion = { ...headers, body: "<Delete><Object><Key>out/a</Key></Object></Delete>" };
  assert.equal((await send("POST", "/files?delete", deletion)).status, 200);
  assert.equal((await send("DELETE", "/files/out/%E7%B5%90%E6%9E%9C", headers)).status, 204);
  const { text } = await send("GET", "/files?list-type=2", headers);
  assert.deepEqual(values(text, "Key"), []);
});

test("parts become one file, also from a copied range", async () => {
  const headers = { "x-task": "tasks/parts/" };
  const size = 5 * 1024 * 1024;
  const large = "synthetic!".repeat(size / 10);
  const begun = await send("POST", "/files/out/large?uploads", headers);
  const [upload] = values(begun.text, "UploadId");
  const path = (number) => `/files/out/large?partNumber=${number}&uploadId=${upload}`;
  const first = await send("PUT", path(1), { ...headers, body: large });
  await send("PUT", "/files/out/end", { ...headers, body: "the synthetic end" });
  const second = await send("PUT", path(2), {
    ...headers,
    "x-amz-copy-source": "files/out/end",
    "x-amz-copy-source-range": "bytes=4-16",
  });
  const tags = [first.headers.get("etag"), values(second.text, "ETag")[0]];
  const parts = tags.map(
    (tag, index) =>
      `<Part><ETag>${tag.replaceAll('"', "&#34;")}</ETag><PartNumber>${index + 1}</PartNumber></Part>`,
  );
  const completed = await send("POST", `/files/out/large?uploadId=${upload}`, {
    ...headers,
    body: `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`,
  });
  assert.equal(completed.status, 200);
  // The mount asks again if it did not get that reply.
  const again = await send("POST", `/files/out/large?uploadId=${upload}`, {
    ...headers,
    body: `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`,
  });
  assert.deepEqual([again.status, again.text], [200, completed.text]);
  const other = await send("POST", `/files/out/large?uploadId=${upload}0`, {
    ...headers,
    body: `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`,
  });
  assert.equal(other.status, 500);
  const { text } = await send("GET", "/files/out/large", headers);
  assert(text === `${large}synthetic end`);
});

test("the guest cannot break its folder or keep the Worker busy", async () => {
  const headers = { "x-task": "tasks/hostile/" };
  const bad = await send("PUT", "/files/out/a%01b", { ...headers, body: "synthetic" });
  assert.equal(bad.status, 403);
  const long = { ...headers, body: "<Key>".repeat(410_000) };
  const began = performance.now();
  assert.equal((await send("POST", "/files?delete", long)).status, 400);
  assert(performance.now() - began < 5000);
  const larger = { ...headers, body: "x".repeat(2 ** 21 + 1) };
  assert.equal((await send("POST", "/files?delete", larger)).status, 400);
});

test("a write over the budget gets an error that the mount does not repeat", async () => {
  const headers = { "x-task": "tasks/budget/", "x-budget": "8" };
  const refused = await send("PUT", "/files/out/a", { ...headers, body: "synthetic" });
  assert.deepEqual([refused.status, values(refused.text, "Code")], [403, ["QuotaExceeded"]]);
  assert.equal((await send("PUT", "/files/out/a", { ...headers, body: "8 bytes." })).status, 200);
});
