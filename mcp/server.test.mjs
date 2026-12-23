import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { generateKeyPair, SignJWT } from "jose";
import { serve } from "./server.mjs";
import { inputs, refusals } from "./tools.mjs";

const conf = {
  ACCESS_ISSUER: "https://owner-test.cloudflareaccess.com",
  ACCESS_AUDIENCE: "test-app",
  OWNER_SUBJECT: "test-user",
  MCP_HOST: "mcp.example.test",
};
const endpoint = new URL(`https://${conf.MCP_HOST}/mcp`);
const { privateKey, publicKey } = await generateKeyPair("RS256");
const keys = () => async () => publicKey;
const now = Math.floor(Date.now() / 1000);

function token(extra = {}, key = privateKey) {
  return new SignJWT({
    type: "app",
    exp: now + 600,
    iat: now,
    iss: conf.ACCESS_ISSUER,
    aud: [conf.ACCESS_AUDIENCE],
    sub: conf.OWNER_SUBJECT,
    ...extra,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .sign(key);
}

function request(assertion, url = endpoint, options = {}) {
  return new Request(url, {
    method: "POST",
    ...options,
    headers: {
      ...(assertion ? { "cf-access-jwt-assertion": assertion } : {}),
      ...options.headers,
    },
  });
}

const byName = ([a], [b]) => a.localeCompare(b);
const lost = () => Promise.reject(new Error("sentinel"));
const task = "10000000-0000-4000-8000-000000000001";
const operation = "20000000-0000-4000-8000-000000000002";
const next = "30000000-0000-4000-8000-000000000003";
const file = "40000000-0000-4000-8000-000000000004";
const receipt = { operation: { id: operation, phase: "completed" }, next, firstUnknown: null };
const at = "2026-12-23T10:00:00.000Z";
const png = "iVBORw0KGgo=";
const ran = {
  ...receipt,
  failed: false,
  text: "Order 42",
  truncated: false,
  tabs: [{ tab: "t1", title: "Orders" }],
  files: [{ file, name: "請求書.pdf", bytes: 3 }],
  screenshots: [
    { tab: "t1", width: 1280, height: 720, scale: 1, mimeType: "image/png", data: png },
  ],
};
const examples = {
  open_session: [{ profile: "shopping" }, { task, next }],
  list_profiles: [{}, { profiles: [{ name: "shopping", lastUsed: at, busy: false }] }],
  execute: [{ task, operation, script: "return await snapshot()" }, ran],
  status: [{ task }, { ...receipt, browser: "running", tabs: [], files: [] }],
  cancel: [{ task, operation }, receipt],
  close_session: [{ task }, { closed: true }],
  create_upload: [
    { task, name: "photo.jpg", bytes: 10 },
    { file, path: "/files/photo.jpg", url: "https://files.example.test/a", expires: at },
  ],
  create_download: [
    { task, file },
    { name: "請求書.pdf", bytes: 3, url: "https://files.example.test/b", expires: at },
  ],
  clear_site_data: [
    { task, operation, site: "www.例え.test" },
    { cleared: false, domain: "xn--r8jz45g.test", unicode: "例え.test" },
  ],
};

// The official client over the Worker's own fetch handler.
async function connected(t, call) {
  const calls = [];
  const env = {
    ...conf,
    RUNTIME: {
      call(name, args) {
        calls.push([name, args]);
        return call(name, args);
      },
    },
  };
  const jwt = await token();
  const client = new Client(
    { name: "test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { "cf-access-jwt-assertion": jwt } },
      fetch: (url, init) => serve(new Request(url, init), env, keys),
    }),
  );
  t.after(() => client.close());
  return { calls, client, use: (name, args) => client.callTool({ name, arguments: args }) };
}

test("Only the owner's Access assertion reaches the transport", async () => {
  const jwt = await token();
  const foreign = await generateKeyPair("RS256");
  const rejected = [
    [request(jwt, new URL("/other", endpoint)), 404],
    [request(jwt, new URL("/mcp?source=other", endpoint)), 404],
    [request(jwt, "https://different.example.test/mcp"), 404],
    [request(jwt, "http://mcp.example.test/mcp"), 404],
    [request(jwt, endpoint, { headers: { origin: "null" } }), 403],
    [request(jwt, endpoint, { headers: { origin: "https://other.example.test" } }), 403],
    [request(jwt, endpoint, { method: "GET" }), 405],
    [request(null), 401],
    [request("broken"), 401],
    [request(await token({ aud: ["other"] })), 401],
    [request(await token({ aud: [conf.ACCESS_AUDIENCE, "other"] })), 401],
    [request(await token({ iss: "https://other.cloudflareaccess.com" })), 401],
    [request(await token({ iat: undefined })), 401],
    [request(await token({ iat: now + 120 })), 401],
    [request(await token({ exp: now - 60 })), 401],
    [request(await token({ type: "org" })), 401],
    [request(await token({}, foreign.privateKey)), 401],
    [request(await token({ sub: "other" })), 403],
    [request(await token({ common_name: "service" })), 403],
  ];
  await Promise.all(
    rejected.map(async ([sent, status]) => {
      const response = await serve(sent, conf, keys);
      assert.equal(response.status, status);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(await response.text(), "");
    }),
  );
  await Promise.all(
    ["OWNER_SUBJECT", "ACCESS_ISSUER", "ACCESS_AUDIENCE"].map(async (name) => {
      const response = await serve(request(jwt), { ...conf, [name]: "" }, keys);
      assert.equal(response.status, 503);
    }),
  );
});

test("An older protocol version cannot start or call anything", async () => {
  const env = { ...conf, RUNTIME: { call: () => assert.fail("The runtime was called") } };
  const headers = {
    "cf-access-jwt-assertion": await token(),
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const list = { name: "list_profiles", arguments: {} };
  const initialize = {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "old", version: "1" },
  };
  await Promise.all(
    [
      [undefined, "initialize", initialize],
      ["2025-11-25", "tools/call", list],
      [undefined, "tools/call", list],
      // The new version also needs its method and tool headers and metadata.
      ["2026-07-28", "tools/call", list],
    ].map(async ([version, method, params]) => {
      const sent = new Request(endpoint, {
        method: "POST",
        headers: { ...headers, ...(version ? { "mcp-protocol-version": version } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const response = await serve(sent, env, keys);
      assert.equal(response.status, 400);
      assert.ok((await response.json()).error);
    }),
  );
});

test("Listing tools needs no runtime and names exactly the nine agreed ones", async (t) => {
  const { client, calls } = await connected(t, () => assert.fail("The runtime was called"));
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map(({ name }) => name),
    Object.keys(examples),
  );
  assert.deepEqual(Object.keys(inputs), Object.keys(examples));
  for (const { description, annotations, inputSchema } of tools) {
    assert.ok(description);
    assert.equal(typeof annotations.readOnlyHint, "boolean");
    assert.equal(inputSchema.additionalProperties, false);
  }
  assert.equal(calls.length, 0);
});

test("Every tool passes its arguments on once and returns the checked reply", async (t) => {
  const { use, calls } = await connected(t, async (name) => examples[name][1]);
  await Promise.all(
    Object.entries(examples).map(async ([name, [args, reply]]) => {
      const { content, isError } = await use(name, args);
      assert.ok(!isError, name);
      const value = JSON.parse(content[0].text);
      if (name === "execute") {
        const [{ data, mimeType, ...frame }] = ran.screenshots;
        assert.deepEqual(value, { ...ran, screenshots: [frame] });
        assert.deepEqual(content.slice(1), [{ type: "image", data, mimeType }]);
      } else assert.deepEqual(value, reply);
    }),
  );
  const expected = Object.entries(examples).map(([name, [args]]) => [name, args]);
  assert.deepEqual(calls.toSorted(byName), expected.toSorted(byName));
});

test("Arguments outside the contract never reach the runtime or come back", async (t) => {
  const { use, calls } = await connected(t, () => assert.fail("The runtime was called"));
  const secret = "sentinel";
  const run = examples.execute[0];
  const outside = [
    ["open_session", { profile: "../" + secret }],
    ["open_session", { owner: secret }],
    ["execute", { ...run, script: "" }],
    ["execute", { ...run, script: secret.repeat(10_000) }],
    ["execute", { ...run, operation: secret }],
    ["execute", { ...run, keepOpenMinutes: 31 }],
    ["execute", { ...run, snapshot: secret }],
    ["status", {}],
    ["create_upload", { task, name: "../" + secret, bytes: 1 }],
    ["create_upload", { task, name: secret, bytes: -1 }],
    ["clear_site_data", { task, operation, site: `https://${secret}.test/` }],
    ["clear_site_data", { task, operation, site: `user@${secret}.test` }],
  ];
  await Promise.all(
    outside.map(async ([name, args]) => {
      const result = await use(name, args).catch((error) => ({ isError: true, error: `${error}` }));
      assert.equal(result.isError, true, name);
      assert.ok(!JSON.stringify(result).includes(secret));
    }),
  );
  assert.equal(calls.length, 0);
});

test("A refusal tells the agent what to do, and any other reply is withheld", async (t) => {
  const args = examples.execute[0];
  const answered = async (reply) => {
    const { use } = await connected(t, async () => reply);
    return use("execute", args);
  };
  await Promise.all(
    Object.entries(refusals).map(async ([refused, sentence]) => {
      const { isError, content } = await answered({ refused });
      assert.equal(isError, true);
      assert.deepEqual(content, [{ type: "text", text: sentence }]);
    }),
  );
  const unknown = await answered({ refused: "unknown_outcome", operation });
  assert.ok(unknown.content[0].text.endsWith(`Operation: ${operation}`));
  const withheld = [
    null,
    undefined,
    {},
    { refused: "sentinel" },
    { refused: "busy", detail: "sentinel" },
    { ...ran, cookies: "sentinel" },
    { ...ran, text: 1 },
    { ...ran, files: [{ file, name: "../sentinel", bytes: 1 }] },
    { ...ran, screenshots: Array(5).fill(ran.screenshots[0]) },
  ];
  await Promise.all(
    withheld.map(async (reply) => {
      const { isError, content } = await answered(reply);
      assert.equal(isError, true);
      assert.equal(content.length, 1);
      assert.match(content[0].text, /may have run.*Call status/u);
    }),
  );
  const failed = await answered({ ...ran, failed: true, text: "Error: no such button" });
  assert.equal(failed.isError, true);
  assert.equal(JSON.parse(failed.content[0].text).next, next);
});

test("A failed or slow runtime never looks like an operation that did nothing", async (t) => {
  let call = lost;
  const { use, calls } = await connected(t, () => call());
  const failed = await use("execute", examples.execute[0]);
  assert.match(failed.content[0].text, /may have run.*Call status/u);
  assert.equal((await use("list_profiles", {})).content[0].text, "Unavailable. Try again.");

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reached = Promise.withResolvers();
  const running = Promise.withResolvers();
  call = () => {
    reached.resolve();
    return running.promise;
  };
  const slow = use("execute", examples.execute[0]);
  await reached.promise;
  t.mock.timers.tick(45_000);
  assert.match((await slow).content[0].text, /may still run.*Call status/u);
  // A late failure has no caller left. The Worker sends nothing twice.
  running.reject(new Error("late"));
  assert.equal(calls.length, 3);
});
