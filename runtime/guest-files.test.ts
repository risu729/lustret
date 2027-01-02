import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, test } from "vitest";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

let server: Miniflare;
beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: [new URL("guest-files.fixture.ts", import.meta.url).pathname],
    bundle: true,
    write: false,
    format: "esm",
  });
  const contents = outputFiles[0].text;
  const manifest = {
    mainModule: "index.mjs",
    modules: { "index.mjs": { type: "esm" as const, contents } },
  };
  const env = { BUCKET: { type: "r2" as const, name: "files" } };
  const config = { name: "files", compatibilityDate: "2026-12-17", manifest, env };
  server = new Miniflare({ cf: false, workers: [{ config }] });
  await server.ready;
});
afterAll(() => server.dispose());

async function send(method: string, path: string, body?: unknown, headers: HeadersInit = {}) {
  const init = { method, headers, body } as Parameters<Miniflare["dispatchFetch"]>[1];
  const answer = await server.dispatchFetch(`http://files.test${path}`, init);
  const data = Buffer.from(await answer.arrayBuffer());
  return { status: answer.status, headers: answer.headers, data };
}
async function changed(method: string, path: string, body?: unknown) {
  const { status, data } = await send(method, path, body);
  assert.equal(status, 200, `${method} ${path}`);
  return JSON.parse(data.toString());
}
const sum = (bytes) => createHash("sha256").update(bytes).digest("hex");
const raw = (key) => `/raw/${encodeURIComponent(key)}`;
const folder = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("a task reads its uploads and cannot change them", async () => {
  await send("PUT", raw(`tasks/one/in/${folder}/a & 1.txt`), "synthetic");
  await send("PUT", raw(`tasks/two/in/${folder}/a`), "other");
  const path = `/in/${folder}/a%20%26%201.txt`;
  const read = await send("GET", path);
  assert.deepEqual([read.status, read.data.toString()], [200, "synthetic"]);
  assert.equal(read.headers.get("content-length"), "9");
  assert.match(read.headers.get("etag"), /^"[0-9a-f]{32}"$/u);
  assert.equal((await send("GET", `/in/${folder}/missing`)).status, 404);
  for (const method of ["PUT", "POST", "DELETE"])
    // oxlint-disable-next-line no-await-in-loop -- One change at a time.
    assert.equal((await send(method, `${path}?upload=a&part=1`, "changed")).status, 403);
  assert.equal((await send("GET", path)).data.toString(), "synthetic");
});

test("a task reaches nothing outside its two folders", async () => {
  const paths = [
    "/",
    "/in",
    "/out",
    "/out/",
    "/in/a",
    `/in/${folder}`,
    "/in/other/a",
    "/out/a/b",
    "/out/a%2Fb",
    "/out/%2E%2E",
    "/out/..%2F..%2Ftwo%2Fout%2Fa",
    `/../two/in/${folder}/a`,
    `/in/${folder}/..%2F..%2F..%2Ftwo%2Fin%2F${folder}%2Fa`,
    "/out/a%01b",
    "/out/%ff",
    `/out/${"a".repeat(256)}`,
    `/out/${"%E7%B5%90".repeat(86)}`,
  ];
  for (const path of paths)
    for (const method of ["GET", "PUT"]) {
      // oxlint-disable-next-line no-await-in-loop -- One at a time names the failure.
      const { status } = await send(method, path, method === "PUT" ? "x" : undefined);
      assert([400, 404].includes(status), `${method} ${path}: ${status}`);
    }
});

test("a file comes back as it was sent", async () => {
  const name = "/out/%E7%B5%90%E6%9E%9C.pdf";
  const first = await changed("PUT", name, "synthetic");
  assert.match(first.etag, /^[0-9a-f]{32}$/u);
  assert.equal((await send("GET", raw("tasks/one/out/結果.pdf"))).data.toString(), "synthetic");
  assert.equal((await send("GET", name)).headers.get("etag"), `"${first.etag}"`);
  assert.notEqual((await changed("PUT", name, "other")).etag, first.etag);
  await changed("PUT", "/out/empty", "");
  assert.equal((await send("GET", "/out/empty")).headers.get("content-length"), "0");
});

test("parts that arrive in any order become one file", async () => {
  const data = Buffer.alloc(12 * 1024 * 1024, "synthetic parts ");
  data[0] = 1;
  const size = 5 * 1024 * 1024;
  const pieces = [0, 1, 2].map((index) => data.subarray(index * size, (index + 1) * size));
  const { upload } = await changed("POST", "/out/large?uploads=12582912");
  const at = `/out/large?upload=${encodeURIComponent(upload)}`;
  const parts = [];
  for (const partNumber of [3, 1, 2]) {
    // oxlint-disable-next-line no-await-in-loop -- The order is the point.
    const { etag } = await changed("PUT", `${at}&part=${partNumber}`, pieces[partNumber - 1]);
    parts[partNumber - 1] = { partNumber, etag };
  }
  assert.equal((await send("GET", "/out/large")).status, 404);
  const { etag } = await changed("POST", at, JSON.stringify(parts));
  const whole = await send("GET", "/out/large");
  assert.equal(sum(whole.data), sum(data));
  assert.equal(whole.headers.get("etag"), `"${etag}"`);
  // The guest has not got that answer.
  assert.deepEqual(await changed("POST", at, JSON.stringify(parts)), { etag });
  await changed("PUT", "/out/large", "other");
  assert.equal((await send("POST", at, JSON.stringify(parts))).status, 500);

  const { upload: other } = await changed("POST", "/out/given-up?uploads=12582912");
  const path = `/out/given-up?upload=${encodeURIComponent(other)}`;
  await changed("DELETE", path);
  assert.equal((await send("PUT", `${path}&part=1`, "x")).status, 500);
});

test("what the guest may not send is refused", async () => {
  const limited = { "x-budget": "8" };
  assert.equal((await send("PUT", "/out/a", "synthetic", limited)).status, 403);
  assert.equal((await send("PUT", "/out/a?upload=x&part=1", "synthetic", limited)).status, 403);
  assert.equal((await send("PUT", "/out/a", "8 bytes.", limited)).status, 200);
  assert.equal((await send("POST", "/out/a?uploads=9", undefined, limited)).status, 403);
  const { upload } = await changed("POST", "/out/b?uploads=12582912");
  const at = `/out/b?upload=${encodeURIComponent(upload)}`;
  const wrong = [
    ["PUT", `${at}&part=0`, "x", 400],
    ["PUT", `${at}&part=10001`, "x", 400],
    ["PUT", at, "x", 400],
    ["POST", "/out/b?uploads", undefined, 400],
    ["POST", at, "{}", 400],
    ["POST", at, "[null]", 400],
    ["POST", at, "[", 400],
    ["POST", at, '[{"partNumber":"1","etag":"a"}]', 400],
    ["POST", at, " ".repeat(2 ** 20 + 1), 413],
    ["POST", "/out/b", "[]", 400],
    ["DELETE", "/out/b", undefined, 400],
    ["PATCH", at, "x", 405],
  ] as [string, string, string, number][];
  for (const [method, path, body, want] of wrong)
    // oxlint-disable-next-line no-await-in-loop -- One at a time names the failure.
    assert.equal((await send(method, path, body)).status, want, `${method} ${path}`);
});
