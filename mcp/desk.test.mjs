import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { deskFile, deskTransfer } from "./desk.mjs";

const host = "mcp.example.test";
const body = "let a = 1;";
const files = { "/a.js": ["text/javascript", createHash("sha256").update(body).digest("hex")] };
const get = (path, answer) => deskFile(path, async () => answer, host, files);

test("a recorded file passes with a policy of its own", async () => {
  const answer = new Response(body, {
    headers: { "Content-Type": "text/html", "Set-Cookie": "a=b" },
  });
  const file = await get("/a.js", answer);
  assert.equal(await file.text(), body);
  assert.equal(file.headers.get("content-type"), "text/javascript");
  assert.equal(file.headers.get("set-cookie"), null);
  const policy = file.headers.get("content-security-policy").split("; ");
  for (const part of ["default-src 'none'", "frame-ancestors 'self'", "form-action 'none'"])
    assert(policy.includes(part));
  assert(policy.includes(`connect-src 'self' blob: wss://${host}`));
});

test("any other content or path is refused", async () => {
  assert.equal((await get("/a.js", new Response(`${body} `))).status, 502);
  assert.equal((await get("/a.js", new Response(null, { status: 404 }))).status, 404);
  assert.equal((await get("/a.js", new Response(body, { status: 206 }))).status, 502);
  assert.equal((await deskFile("/b.js", assert.fail, host, files)).status, 404);
});

test("the state of the screen passes as JSON only", async () => {
  const file = await get("/api/status", Response.json({ clients: 0 }));
  assert.match(file.headers.get("content-type"), /^application\/json/u);
  assert.deepEqual(await file.json(), { clients: 0 });
  await assert.rejects(get("/api/status", new Response("<script>")));
});

const dialog = `/api/file-dialog/${"a".repeat(32)}`;
// The guest answers with what a page of an attacker would like to send.
function transfer(path, { answer, ...init } = {}) {
  const asked = [];
  const request = new Request(`https://${host}/task/x${path}`, { duplex: "half", ...init });
  const ask = async (sent) => {
    asked.push(sent);
    return answer ?? Response.json({ status: "ok" }, { headers: { "Set-Cookie": "a=b" } });
  };
  return deskTransfer(new URL(request.url).pathname.slice("/task/x".length), request, ask).then(
    (response) => ({ response, asked }),
  );
}
const sending = {
  method: "POST",
  body: "x",
  headers: { origin: `https://${host}`, "content-length": "1" },
};

test("only the requests of Selkies' page for files reach the guest", async () => {
  for (const path of ["/", "/api/status", "/api/tokens", "/api/files/", `${dialog}/other`])
    // oxlint-disable-next-line no-await-in-loop -- A few local requests.
    assert.equal((await transfer(path)).response, null, path);
  for (const [path, init, allow] of [
    ["/api/upload", {}, "POST"],
    ["/api/files/a", sending, "GET"],
    [`${dialog}/file`, { method: "DELETE" }, "GET"],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- A few local requests.
    const { response } = await transfer(path, init);
    assert.deepEqual([response.status, response.headers.get("allow")], [405, allow], path);
  }
  for (const [headers, status] of [
    [{ ...sending.headers, origin: "https://other.example.test" }, 403],
    [{ "content-length": "1" }, 403],
    [{ origin: sending.headers.origin }, 411],
    [{ ...sending.headers, "content-length": String(2 ** 26 + 1) }, 413],
    [{ ...sending.headers, "content-length": "x" }, 413],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- A few local requests.
    const { response, asked } = await transfer("/api/upload", { ...sending, headers });
    assert.deepEqual([response.status, asked], [status, []]);
  }
});

test("a file of the owner passes with the headers of its upload alone", async () => {
  const headers = { ...sending.headers, "X-Upload-Path": "a%20b", Cookie: "a=b", "X-Other": "c" };
  const { response, asked } = await transfer("/api/upload", { ...sending, headers });
  const [{ query, init }] = asked;
  assert.equal(query, null);
  const { "content-type": type, "x-upload-id": id, ...others } = init.headers;
  assert.deepEqual([init.method, typeof type, typeof id], ["POST", "string", "string"]);
  // It counts as the only part, so that a broken upload never looks complete.
  assert.deepEqual(others, {
    "x-upload-path": "a%20b",
    "x-upload-offset": "0",
    "x-upload-total": "1",
    "x-upload-final": "1",
  });
  assert.equal(await new Response(init.body).text(), "x");
  assert.deepEqual(await response.json(), { status: "ok" });
  assert.equal(response.headers.get("set-cookie"), null);
});

test("a part of a file and an answer keep their own headers", async () => {
  const part = { "x-upload-id": "a", "x-upload-offset": "5", "x-upload-total": "6" };
  const headers = { ...sending.headers, ...part };
  const { asked } = await transfer("/api/upload", { ...sending, headers });
  const { "content-type": _, ...kept } = asked[0].init.headers;
  assert.deepEqual(kept, part);
  const answer = await transfer(`${dialog}/answer`, sending);
  assert.deepEqual(Object.keys(answer.asked[0].init.headers), ["content-type"]);
});

test("a file from the guest can only be saved", async () => {
  const headers = { "Content-Type": "text/html", "Set-Cookie": "a=b" };
  for (const [path, name] of [
    ["/api/files/in/a%20%27b%27.html", "a%20%27b%27.html"],
    ["/api/file-manager/zip?path=in%2F%E5%B1%B1", "%E5%B1%B1.zip"],
    ["/api/file-manager/zip?path=", "files.zip"],
    [`${dialog}/file`, "file"],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- A few local requests.
    const { response } = await transfer(path, { answer: new Response("<script>", { headers }) });
    const { "content-security-policy": policy, ...others } = Object.fromEntries(response.headers);
    assert.match(policy, /sandbox$/u);
    assert.deepEqual(others, {
      "content-disposition": `attachment; filename*=UTF-8''${name}`,
      "content-type": "application/octet-stream",
      "cross-origin-resource-policy": "same-origin",
    });
  }
});

test("an error or a list of the guest is only ever data", async () => {
  const path = "/api/file-manager/browse?path=a";
  const entries = [{ name: "<b>", path: "a/<b>" }];
  const { response, asked } = await transfer(path, { answer: Response.json({ entries }) });
  assert.deepEqual([asked[0].query, await response.json()], ["a", { entries }]);
  for (const [status, expected] of [
    [404, 404],
    [500, 502],
    [302, 502],
  ]) {
    const answer = new Response("<script>", { status, headers: { Location: "/x" } });
    // oxlint-disable-next-line no-await-in-loop -- A few local requests.
    const { response: refused } = await transfer("/api/files/a", { answer });
    assert.equal(refused.status, expected);
    assert.match(refused.headers.get("content-type"), /^application\/json/u);
    assert.equal(refused.headers.get("location"), null);
  }
});
