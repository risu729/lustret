import assert from "node:assert/strict";
import { test } from "vitest";
import { answerService } from "./service.ts";

const extension = "abcdefghijklmnop".repeat(2);
const url = "http://pateat.invalid/v1/settings";
const request = (address, { method = "POST", body, ...headers }: Record<string, string> = {}) =>
  new Request(address, {
    method,
    headers: { origin: `chrome-extension://${extension}`, "pateat-method": "GET", ...headers },
    ...(body === undefined ? {} : { body }),
  });

function service(reply = () => Response.json({ synthetic: true })) {
  const calls = [];
  return {
    calls,
    async fetch(address, init) {
      const { headers, method, url: asked } = new Request(address, { ...init, duplex: "half" });
      const body = init.body && (await new Response(init.body).text());
      calls.push([method, asked, Object.fromEntries(headers), body]);
      return reply();
    },
  };
}
const revoked = () => Response.json({ error: "device_revoked" }, { status: 401 });
const failing = () => Promise.reject(new Error("synthetic secret"));
const answer = (given, options) =>
  answerService(given, { extension, current: async () => true, ...options });

test("a request of the extension reaches the service with its real method", async () => {
  const owner = service();
  const read = await answer(request(`${url}?after=1`, { authorization: "Bearer x", cookie: "a" }), {
    service: owner,
  });
  assert.deepEqual([read.status, await read.json()], [200, { synthetic: true }]);
  const json = { "content-type": "application/json" };
  await answer(request(url, { "pateat-method": "PUT", body: '{"a":1}', ...json }), {
    service: owner,
  });
  await answer(request(url, { "pateat-method": "DELETE" }), { service: owner });
  // Nothing else of the guest's words is passed on.
  assert.deepEqual(owner.calls, [
    ["GET", `${url}?after=1`, {}, null],
    ["PUT", url, json, '{"a":1}'],
    ["DELETE", url, {}, null],
  ]);
});

test("the service's refusals reach the extension", async () => {
  const reply = await answer(request(url), { service: service(revoked) });
  assert.deepEqual([reply.status, await reply.json()], [401, { error: "device_revoked" }]);
});

test("nothing else reaches the service", async () => {
  const owner = service();
  const refused = await Promise.all([
    // Chrome sends these without an origin.
    answer(request(url, { method: "GET", origin: "" }), { service: owner }),
    answer(request(url, { method: "GET" }), { service: owner }),
    answer(request(url, { origin: "" }), { service: owner }),
    answer(request(url, { origin: "null" }), { service: owner }),
    answer(request(url, { origin: "http://pateat.invalid" }), { service: owner }),
    answer(request(url, { origin: `chrome-extension://${"b".repeat(32)}` }), { service: owner }),
    answer(request(url, { "pateat-method": "" }), { service: owner }),
    answer(request(url, { "pateat-method": "PATCH" }), { service: owner }),
    answer(request("http://pateat.invalid/manage/api/devices"), { service: owner }),
    answer(request("http://pateat.invalid/v1/%2e%2e/manage"), { service: owner }),
    answer(request("https://pateat.invalid/v1/settings"), { service: owner }),
    answer(request("http://other.invalid/v1/settings"), { service: owner }),
    answer(request(url), { service: owner, current: async () => false }),
  ]);
  assert.deepEqual(
    refused.map(({ status }) => status),
    refused.map(() => 403),
  );
  assert(refused.every(({ headers }) => headers.get("cache-control") === "no-store"));
  assert.deepEqual(owner.calls, []);
});

test("a failure says nothing about its cause", async () => {
  const lines = [];
  const log = (...line) => lines.push(line);
  const replies = await Promise.all([
    answer(request(url), { service: { fetch: failing }, log }),
    answer(request(url), { service: undefined, log }),
    answer(request(url), { service: service(), current: failing, log }),
  ]);
  // Not even the log has the message.
  assert.equal(lines.length, 3);
  assert(lines.every(([, { reason }]) => ["Error", "TypeError"].includes(reason)));
  assert.deepEqual(
    await Promise.all(replies.map(async (reply) => [reply.status, await reply.text()])),
    replies.map(() => [503, ""]),
  );
});
