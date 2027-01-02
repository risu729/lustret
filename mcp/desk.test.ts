import assert from "node:assert/strict";
import { test } from "vitest";
import { assetFile, deskPage, deskTransfer, type Sent } from "./desk.ts";

const host = "mcp.example.test";
const env = {
  MCP_HOST: host,
  DESK: { version: "1.2.3", inline: ["sha256-synthetic"] },
  ASSETS: {
    async fetch(url: string) {
      if (url !== `https://${host}/desk/1.2.3/index.html`) return new Response("", { status: 404 });
      return new Response("<p>", { headers: { "Content-Type": "text/html", ETag: "a" } });
    },
  },
};

test("the page comes from the assets with a policy of its own", async () => {
  const page = await deskPage("/", assert.fail, env);
  assert.equal(await page.text(), "<p>");
  assert.equal(page.headers.get("content-type"), "text/html");
  const policy = page.headers.get("content-security-policy")?.split("; ") ?? [];
  for (const part of ["default-src 'none'", "frame-ancestors 'self'", "form-action 'none'"])
    assert(policy.includes(part));
  assert(policy.includes(`connect-src 'self' blob: wss://${host}`));
  assert(policy.some((part) => /^script-src .*'sha256-synthetic'/u.test(part)));
  assert.equal((await assetFile("/desk/1.2.2/index.html", env)).status, 404);
  assert.equal((await deskPage("/index.html", assert.fail, env)).status, 404);
});

const get = (answer: Response) => deskPage("/api/status", async () => answer, env);

test("the state of the screen passes as JSON only", async () => {
  const headers = { "Set-Cookie": "a=b" };
  const state = await get(Response.json({ clients: 0 }, { headers }));
  assert.match(state.headers.get("content-type") ?? "", /^application\/json/u);
  assert.equal(state.headers.get("set-cookie"), null);
  assert.deepEqual(await state.json(), { clients: 0 });
  assert.equal((await get(new Response("<script>"))).status, 502);
  assert.equal((await get(new Response(null, { status: 404 }))).status, 404);
  assert.equal((await get(new Response(null, { status: 206 }))).status, 502);
});

const dialog = `/api/file-dialog/${"a".repeat(32)}`;
// The guest answers with what a page of an attacker would like to send.
function transfer(path: string, { answer, ...init }: RequestInit & { answer?: Response } = {}) {
  const asked: Sent[] = [];
  const streamed = { duplex: "half", ...init };
  const request = new Request(`https://${host}/task/x${path}`, streamed);
  const ask = async (sent: Sent) => {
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
  const others: [path: string, init: RequestInit, allow: string][] = [
    ["/api/upload", {}, "POST"],
    ["/api/files/a", sending, "GET"],
    [`${dialog}/file`, { method: "DELETE" }, "GET"],
  ];
  for (const [path, init, allow] of others) {
    // oxlint-disable-next-line no-await-in-loop -- A few local requests.
    const { response } = await transfer(path, init);
    assert.deepEqual([response.status, response.headers.get("allow")], [405, allow], path);
  }
  const refused: [headers: Record<string, string>, status: number][] = [
    [{ ...sending.headers, origin: "https://other.example.test" }, 403],
    [{ "content-length": "1" }, 403],
    [{ origin: sending.headers.origin }, 411],
    [{ ...sending.headers, "content-length": "" }, 400],
    [{ ...sending.headers, "content-length": "-1" }, 400],
    [{ ...sending.headers, "content-length": "1e3" }, 400],
    [{ ...sending.headers, "content-length": String(2 ** 26 + 1) }, 413],
    [{ ...sending.headers, "content-length": "x" }, 400],
  ];
  for (const [headers, status] of refused) {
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
  const {
    "content-type": type,
    "x-upload-id": id,
    ...others
  } = init.headers as Record<string, string>;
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
  const { "content-type": _, ...kept } = asked[0].init.headers as Record<string, string>;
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

test("a path that is no text asks the guest for nothing", async () => {
  const { response, asked } = await transfer("/api/files/a%ZZ");
  assert.deepEqual([response.status, asked], [400, []]);
});

test("an answer without a body passes", async () => {
  const answer = new Response(null, { status: 204 });
  const { response } = await transfer(`${dialog}/answer`, { ...sending, answer });
  assert.deepEqual([response.status, response.body], [204, null]);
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
