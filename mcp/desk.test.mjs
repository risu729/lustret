import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { deskFile } from "./desk.mjs";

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
