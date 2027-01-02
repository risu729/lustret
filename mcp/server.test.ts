import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { generateKeyPair, SignJWT } from "jose";
import type { Env } from "./env.ts";
import { createApp, type Runtime } from "./server.ts";
import { inputs, refusals } from "./tools.ts";

const conf = {
  ACCESS_ISSUER: "https://owner-test.cloudflareaccess.com",
  ACCESS_AUDIENCE: "test-app",
  OWNER_SUBJECT: "test-user",
  MCP_HOST: "mcp.example.test",
};
const endpoint = new URL(`https://${conf.MCP_HOST}/mcp`);
const { privateKey, publicKey } = await generateKeyPair("RS256");
const keys = () => async () => publicKey;
// runtime is what would run the tasks.
const ask = (
  asked: Request,
  { runtime, ...env }: { runtime?: Partial<Runtime> } & Partial<Env>,
): Promise<Response> =>
  Promise.resolve(createApp(() => runtime as Runtime, keys).fetch(asked, env as Env, null));
// A runtime that answers every request the same way.
const answering = (answer: (asked: Request) => Promise<Response>) => ({
  file: answer,
  tasks: answer,
  task: (_, asked) => answer(asked),
});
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

function request(
  assertion: string | null,
  url: URL | string = endpoint,
  options: RequestInit = {},
) {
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
const receipt = {
  operation: { id: operation, phase: "completed", failed: false, personNeeded: false },
  next,
  firstUnknown: null,
};
const at = "2026-12-23T10:00:00.000Z";
const ended = (
  phase: string,
  failed: boolean | null,
  personNeeded: boolean | null = failed && false,
) => ({
  operation: { id: operation, phase, failed, personNeeded },
});
const image = { mimeType: "image/png", data: "iVBORw0KGgo=" };
const signIn = {
  site: "login.example",
  state: "choose_account",
  accounts: [{ id: file, name: "Work", username: null, default: true }],
  more: 1,
};
const failed = { site: "shop.example", state: "failed", reason: "retry-limit" };
const ran = {
  ...receipt,
  tabs: [
    { tab: "t1", title: "Orders" },
    { tab: "t2", title: "Sign in", signIn },
    { tab: "t3", title: "Shop", signIn: failed },
  ],
  files: [{ file, name: "請求書.pdf", bytes: 6 * 1024 ** 3 }],
  result: { text: "Order 42", truncated: false, screenshots: [image] },
};
// The arguments of each tool, and a reply.
const examples: Record<string, [any, any]> = {
  open_session: [
    { newProfile: "買い物 for the family", network: "second" },
    { task, next, network: "second", profile: file },
  ],
  list_profiles: [
    {},
    {
      networks: ["default", "second"],
      profiles: [
        {
          profile: file,
          name: "買い物 for the family",
          network: "second",
          lastUsed: null,
          busy: false,
        },
      ],
    },
  ],
  execute: [{ task, operation, script: "return await snapshot()", accounts: [file] }, ran],
  status: [{ task }, { ...receipt, browser: "running", tabs: [], files: [] }],
  cancel: [{ task, operation }, receipt],
  close_session: [{ task }, { closed: true }],
  create_upload: [
    { task, name: "photo.jpg", bytes: 10 },
    { path: "/files/photo.jpg", url: "https://files.example.test/a", expires: at },
  ],
  create_download: [
    { task, file },
    { name: "請求書.pdf", bytes: 3, url: "https://files.example.test/b", expires: at },
  ],
  clear_site_data: [
    { task, operation, site: "www.例え.test" },
    { confirm: "xn--r8jz45g.test", unicode: "例え.test" },
  ],
};

// The official client over the Worker's own fetch handler.
async function connected(t, call) {
  const calls = [];
  const env = {
    ...conf,
    runtime: {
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
      fetch: (url, init) => ask(new Request(url, init), env),
    }),
  );
  t.onTestFinished(() => client.close());
  // Each test knows which kind of content it gets.
  const use = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }) as Promise<{ isError?: boolean; content: any[] }>;
  return { calls, client, use };
}

test("The host for files only passes on links", async () => {
  const seen = [];
  const counted = [];
  const env = {
    ...conf,
    FILES_HOST: "files.example.test",
    FILES_LIMIT: {
      async limit({ key }) {
        counted.push(key);
        return { success: counted.length < 6 };
      },
    },
    runtime: answering(async (got) => {
      seen.push([got.method, new URL(got.url).pathname]);
      return new Response("synthetic", { headers: { "content-disposition": "attachment" } });
    }),
  };
  const link = `/${"a".repeat(64)}`;
  const get = (
    host: string,
    { path = link, address = "192.0.2.1", ...extra }: Partial<Env> & Record<string, any> = {},
  ) =>
    ask(
      new Request(`https://${host}${path}`, {
        headers: { "cf-connecting-ip": address },
      }),
      {
        ...env,
        ...extra,
      },
    );
  const { headers } = await get(env.FILES_HOST);
  assert.deepEqual(
    ["content-disposition", "cache-control", "x-content-type-options"].map((name) =>
      headers.get(name),
    ),
    ["attachment", "no-store", "nosniff"],
  );
  assert.match(headers.get("content-security-policy"), /sandbox/u);
  // The host of the tools asks for the login first.
  assert.equal((await get(env.MCP_HOST)).status, 401);
  // One shared host would put the links beside the tools.
  assert.equal((await get(env.MCP_HOST, { FILES_HOST: env.MCP_HOST })).status, 401);
  assert.equal((await get("undefined", { FILES_HOST: undefined })).status, 404);
  // Nothing else reaches the runtime, not even to be counted.
  for (const path of ["/", "/mcp", `${link}b`, `${link}/`, link.toUpperCase()])
    // oxlint-disable-next-line no-await-in-loop -- The order of the requests matters.
    assert.equal((await get(env.FILES_HOST, { path })).status, 404, path);
  assert.deepEqual(counted, ["192.0.2.1"]);
  // One client can use every address of an IPv6 /64.
  for (const address of [
    "2001:db8:1:2:3:4:5:6",
    "2001:db8:1:2::7",
    "2001:db8::1",
    "2001:db8::2:3:4:5",
  ])
    // oxlint-disable-next-line no-await-in-loop -- The order of the requests matters.
    assert.equal((await get(env.FILES_HOST, { address })).status, 200);
  assert.deepEqual(counted.slice(1), [
    "2001:db8:1:2",
    "2001:db8:1:2",
    "2001:db8:0:0",
    "2001:db8:0:0",
  ]);
  const passed = ["GET", link];
  assert.deepEqual(seen, [passed, passed, passed, passed, passed]);
  const refused = await get(env.FILES_HOST);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "60");
  // Without the limit the host stays closed.
  assert.equal((await get(env.FILES_HOST, { FILES_LIMIT: undefined })).status, 500);
  assert.equal(seen.length, 5);
});

test("Only the owner's Access assertion reaches the transport", async () => {
  const jwt = await token();
  const foreign = await generateKeyPair("RS256");
  const rejected: [Request, number][] = [
    [request(jwt, new URL("/other", endpoint)), 404],
    [request(jwt, new URL(`/${"a".repeat(64)}`, endpoint), { method: "GET" }), 404],
    [request(null, new URL("/other", endpoint)), 401],
    [request(jwt, new URL("/mcp?source=other", endpoint)), 404],
    [request(jwt, "https://different.example.test/mcp"), 404],
    [request(jwt, "http://mcp.example.test/mcp"), 404],
    [request(jwt, endpoint, { headers: { origin: "null" } }), 403],
    [request(jwt, endpoint, { headers: { origin: "https://other.example.test" } }), 403],
    [request(jwt, endpoint, { headers: { origin: endpoint.origin } }), 403],
    [request(jwt, endpoint, { method: "GET" }), 405],
    [request(jwt, new URL(`/task/${task}`, endpoint)), 405],
    [request(jwt, new URL("/task/other", endpoint), { method: "GET" }), 404],
    [request(jwt, new URL(`/task/${task}/other`, endpoint), { method: "GET" }), 404],
    [request(null, new URL(`/task/${task}`, endpoint), { method: "GET" }), 401],
    [request(null, new URL(`/task/${task}/live`, endpoint), { method: "GET" }), 401],
    [request(null, new URL("/assets/index-a1.js", endpoint), { method: "GET" }), 401],
    [request(null, new URL("/desk/1.2.3/a.js", endpoint), { method: "GET" }), 401],
    [request(null), 401],
    [request("broken"), 401],
    [request(await token({ aud: ["other"] })), 401],
    [request(await token({ aud: [conf.ACCESS_AUDIENCE, "other"] })), 401],
    [request(await token({ iss: "https://other.cloudflareaccess.com" })), 401],
    [request(await token({ iat: undefined })), 401],
    [request(await token({ iat: now + 120 })), 401],
    [request(await token({ exp: now - 60 })), 401],
    [request(await token({ exp: undefined })), 401],
    [request(await token({ sub: undefined })), 401],
    [request(await token({ iat: now + 20, exp: now + 10 })), 401],
    [request(await token({ padding: "a".repeat(16384) })), 401],
    [request(await token({ type: "org" })), 401],
    [request(await token({}, foreign.privateKey)), 401],
    [request(await token({ sub: "other" })), 403],
    [request(await token({ common_name: "service" })), 403],
  ];
  await Promise.all(
    rejected.map(async ([sent, status]) => {
      const response = await ask(sent, conf);
      assert.equal(response.status, status);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(await response.text(), "");
    }),
  );
  await Promise.all(
    [
      ["OWNER_SUBJECT", ""],
      ["ACCESS_ISSUER", ""],
      ["ACCESS_ISSUER", "https://owner-test.cloudflareaccess.com.example.test"],
      ["ACCESS_ISSUER", "http://owner-test.cloudflareaccess.com"],
      ["ACCESS_AUDIENCE", ""],
    ].map(async ([name, value]) => {
      const response = await ask(request(jwt), { ...conf, [name]: value });
      assert.equal(response.status, 503);
    }),
  );
});

test("The owner's page is served without anything about the task", async () => {
  const known = new Set(["/mcp/page/index.html", "/assets/index-a_1.js"]);
  const env = {
    ...conf,
    runtime: answering(() => assert.fail("The runtime was called")),
    ASSETS: {
      async fetch(url) {
        const { pathname } = new URL(url);
        return new Response(pathname, { status: known.has(pathname) ? 200 : 404 });
      },
    },
  };
  const get = async (path) =>
    ask(request(await token(), new URL(path, endpoint), { method: "GET" }), env);
  const served = await get(`/task/${task}`);
  assert.equal(await served.text(), "/mcp/page/index.html");
  const policy = served.headers.get("content-security-policy");
  for (const part of ["default-src 'none'", "frame-ancestors 'none'", "script-src 'self'"])
    assert(policy.split("; ").includes(part));
  assert(policy.includes(`connect-src 'self' wss://${conf.MCP_HOST};`));
  assert.equal(served.headers.get("cache-control"), "no-store");
  for (const path of ["/", `/profile/${file}`])
    // oxlint-disable-next-line no-await-in-loop -- Two local requests.
    assert.equal(await (await get(path)).text(), "/mcp/page/index.html");
  // The name of a built file changes with it, so a browser can keep the file.
  const script = await get("/assets/index-a_1.js");
  assert.equal(await script.text(), "/assets/index-a_1.js");
  assert.match(script.headers.get("cache-control"), /^private, .*immutable$/u);
  const old = await get("/assets/index-b.js");
  assert.deepEqual([old.status, old.headers.get("cache-control")], [404, "no-store"]);
  for (const path of [
    "/profile/",
    `/profile/${file}/b`,
    "/profile/shopping",
    "/profile",
    "/other",
    "/mcp/page/index.html",
    "/task/x",
  ])
    // oxlint-disable-next-line no-await-in-loop -- A few local requests.
    assert.equal((await get(path)).status, 404, path);
});

test("Only the owner's page can open a connection to a task", async () => {
  const seen = [];
  // The class has no status 101 here, so only its identity counts.
  const switched = { status: 101 } as Response;
  const env = {
    ...conf,
    runtime: answering(async ({ url, headers }) => {
      seen.push([url, Object.fromEntries(headers)]);
      return switched;
    }),
  };
  const base = new URL(`/task/${task}/`, endpoint);
  const open = async (headers, path = "live") =>
    ask(
      request(await token(), new URL(path, base), {
        method: "GET",
        headers,
      }),
      env,
    );
  const { origin } = endpoint;
  const upgrade = "websocket";
  assert.equal((await open({ origin })).status, 426);
  assert.equal((await open({ upgrade })).status, 403);
  assert.equal((await open({ upgrade, origin: "https://other.example.test" })).status, 403);
  assert.equal(seen.length, 0);
  assert.equal(await open({ upgrade, origin }), switched);
  const hand = crypto.randomUUID();
  const screen = `act/${hand}/api/websockets`;
  assert.equal((await open({ upgrade }, screen)).status, 403);
  assert.equal(await open({ upgrade, origin }, screen), switched);
  assert.equal(await open({ upgrade, origin }, `live/${hand}`), switched);
  const list = "/live";
  assert.equal((await open({ upgrade }, list)).status, 403);
  assert.equal(await open({ upgrade, origin }, list), switched);
  const until = `?until=${(now + 600) * 1000}`;
  const sent = { upgrade };
  assert.deepEqual(seen, [
    [`https://runtime.internal/task/${task}/live${until}`, sent],
    [`https://runtime.internal/task/${task}/${screen}${until}`, sent],
    [`https://runtime.internal/task/${task}/live/${hand}${until}`, sent],
    [`https://runtime.internal/live${until}`, sent],
  ]);
});

test("The page gets the list once without a WebSocket", async () => {
  const env = {
    ...conf,
    runtime: answering(async ({ url }) => Response.json([new URL(url).pathname])),
  };
  const get = async (jwt) => ask(request(jwt, new URL("/live", endpoint), { method: "GET" }), env);
  const list = await get(await token());
  assert.deepEqual(await list.json(), ["/live"]);
  assert.equal(list.headers.get("cache-control"), "no-store");
  assert.equal((await get(null)).status, 401);
});

test("The screen's files never come from the guest", async () => {
  const env = {
    ...conf,
    runtime: answering(async () => new Response("alert(1)")),
    DESK: { version: "1.2.3", inline: [] },
    ASSETS: {
      async fetch(url) {
        const { pathname } = new URL(url);
        const known = ["/desk/1.2.3/index.html", "/desk/1.2.3/a.js"].includes(pathname);
        return new Response(known ? pathname : "", { status: known ? 200 : 404 });
      },
    },
  };
  const get = async (path, method = "GET") =>
    ask(request(await token(), new URL(path, `${endpoint.origin}/task/${task}/`), { method }), env);
  const hand = crypto.randomUUID();
  for (const path of ["look/", `act/${hand}/`]) {
    // oxlint-disable-next-line no-await-in-loop -- Two local requests.
    const served = await get(path);
    // oxlint-disable-next-line no-await-in-loop -- Two local requests.
    assert.equal(await served.text(), "/desk/1.2.3/index.html");
    assert.equal(served.headers.get("cache-control"), "no-store");
  }
  // These stay in the browser's cache for every task.
  const script = await get("/desk/1.2.3/a.js");
  assert.equal(await script.text(), "/desk/1.2.3/a.js");
  assert.equal(script.headers.get("cache-control"), "private, max-age=31536000, immutable");
  const missing = await get("/desk/1.2.2/a.js");
  assert.deepEqual([missing.status, missing.headers.get("cache-control")], [404, "no-store"]);
  assert.equal((await get("/desk/1.2.3/a.js", "HEAD")).status, 405);
  for (const path of ["/desk/", "/desk/1.2.3/index.html"])
    // oxlint-disable-next-line no-await-in-loop -- Two local requests.
    assert.equal((await get(path)).status, 404);
  assert.equal((await get("look/api/status")).status, 500);
  const files = ["look/other.js", "look/constructor"];
  for (const path of [...files, "look", "live/", "other/", "act/", `act/${hand}`, `look/${hand}/`])
    // oxlint-disable-next-line no-await-in-loop -- A few local requests.
    assert.equal((await get(path)).status, 404, path);
});

test("A page's request reaches the task as it was sent, and nothing else of it", async () => {
  const seen = [];
  const env = {
    ...conf,
    runtime: answering(async ({ url, headers }) => {
      seen.push([url, Object.fromEntries(headers)]);
      return new Response("synthetic");
    }),
  };
  const hand = crypto.randomUUID();
  const get = async (to, method = "GET") =>
    ask(request(await token(), new URL(to, endpoint), { method }), env);
  const path = `/task/${task}/act/${hand}/api/files/a%20b%2Fc%252F.txt`;
  const saved = await get(`${path}?until=1&path=x`);
  assert.equal(await saved.text(), "synthetic");
  assert.match(saved.headers.get("content-security-policy"), /sandbox/u);
  assert.equal(saved.headers.get("referrer-policy"), "no-referrer");
  const until = (now + 600) * 1000;
  assert.deepEqual(seen, [[`https://runtime.internal${path}?until=${until}&path=x`, {}]]);
  // An encoded ID is not the one of a task.
  const encoded = task.replaceAll("1", "%31");
  for (const other of [`/task/${encoded}`, `/task/${encoded}/live`, path.replace(task, encoded)])
    // oxlint-disable-next-line no-await-in-loop -- A few local requests.
    assert.equal((await get(other)).status, 404, other);
  assert.equal((await get(path, "POST")).status, 405);
  assert.equal((await get(`/task/${task}/act/${hand}/`, "POST")).status, 405);
  assert.equal(seen.length, 1);
});

test("A task that needs a person comes with the link to its page", async (t) => {
  const needed = { ...ran, ...ended("completed", false, true) };
  const { use } = await connected(t, async () => needed);
  const { content, isError } = await use("execute", examples.execute[0]);
  assert.equal(isError, true);
  assert.equal(JSON.parse(content[0].text).takeover, `https://${conf.MCP_HOST}/task/${task}`);
});

test("An older protocol version cannot start or call anything", async () => {
  const env = { ...conf, runtime: { call: () => assert.fail("The runtime was called") } };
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
  const old: [string | undefined, string, object][] = [
    [undefined, "initialize", initialize],
    ["2025-11-25", "tools/call", list],
    [undefined, "tools/call", list],
    // The new version also needs its method and tool headers and metadata.
    ["2026-07-28", "tools/call", list],
  ];
  await Promise.all(
    old.map(async ([version, method, params]) => {
      const sent = new Request(endpoint, {
        method: "POST",
        headers: { ...headers, ...(version ? { "mcp-protocol-version": version } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const response = await ask(sent, env);
      assert.equal(response.status, 400);
      assert.ok(((await response.json()) as { error?: unknown }).error);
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
  for (const { name, description, inputSchema } of tools) {
    // Claude Code cuts a longer one.
    assert.ok(description && description.length <= 4096, name);
    assert.equal(inputSchema.additionalProperties, false);
    for (const [key, property] of Object.entries(inputSchema.properties))
      assert.ok((property as { description?: string }).description, `${name}.${key}`);
  }
  const having = (hint) =>
    tools.filter(({ annotations }) => annotations[hint]).map(({ name }) => name);
  assert.deepEqual(having("readOnlyHint"), ["list_profiles", "status", "create_download"]);
  assert.deepEqual(having("destructiveHint"), [
    "execute",
    "cancel",
    "close_session",
    "clear_site_data",
  ]);
  assert.deepEqual(having("idempotentHint"), [
    "list_profiles",
    "status",
    "cancel",
    "close_session",
  ]);
  assert.deepEqual(having("openWorldHint"), ["execute", "cancel"]);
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
        assert.deepEqual(value, { ...ran, result: { text: "Order 42", truncated: false } });
        assert.deepEqual(content.slice(1), [{ type: "image", ...image }]);
      } else assert.deepEqual(value, reply);
    }),
  );
  const expected = Object.entries(examples).map(([name, [args]]) => [name, args]);
  assert.deepEqual(calls.toSorted(byName), expected.toSorted(byName));
});

test("A repeat and a deletion reach the runtime only as the agent named them", async (t) => {
  const run = { ...examples.execute[0], tab: "t1", repeats: next, keepOpenMinutes: 30 };
  const clear = { ...examples.clear_site_data[0], confirm: "xn--r8jz45g.test", repeats: next };
  const cleared = { domain: "xn--r8jz45g.test", ...receipt, firstUnknown: next };
  const { use, calls } = await connected(t, async (name) => (name === "execute" ? ran : cleared));
  await use("execute", run);
  const { isError, content } = await use("clear_site_data", clear);
  assert.equal(isError, false);
  assert.deepEqual(JSON.parse(content[0].text), cleared);
  assert.deepEqual(calls, [
    ["execute", run],
    ["clear_site_data", clear],
  ]);
});

test("Only a completed operation without an error counts as a success", async (t) => {
  const domain = "example.test";
  const unsuccessful: [string, { operation: object; [more: string]: unknown }][] = [
    ["execute", { ...ran, ...ended("completed", true) }],
    ["execute", { ...ran, ...ended("completed", null) }],
    ["execute", { ...ran, ...ended("unknown", null), result: null }],
    ["execute", { ...ran, ...ended("dispatched", null), result: null }],
    ["execute", { ...ran, ...ended("cancelled", null), result: null }],
    ["execute", { ...ran, ...ended("completed", false, true) }],
    ["clear_site_data", { domain, ...receipt, ...ended("unknown", null) }],
    ["clear_site_data", { domain, ...receipt, ...ended("completed", true) }],
  ];
  await Promise.all(
    unsuccessful.map(async ([name, reply]) => {
      const { use } = await connected(t, async () => reply);
      const { isError, content } = await use(name, examples[name][0]);
      assert.equal(isError, true);
      const value = JSON.parse(content[0].text);
      assert.deepEqual(value.operation, reply.operation);
      assert.equal(value.next, next);
    }),
  );
  // Status only reports. An unknown outcome there is an answer.
  const { use } = await connected(t, async () => ({
    ...examples.status[1],
    ...ended("unknown", null),
  }));
  assert.ok(!(await use("status", { task })).isError);
});

test("Status returns the result of a script whose reply came too late", async (t) => {
  const reply = { ...examples.status[1], result: ran.result };
  const { use } = await connected(t, async () => reply);
  const { isError, content } = await use("status", { task, operation });
  assert.ok(!isError);
  assert.equal(JSON.parse(content[0].text).result.text, "Order 42");
  assert.deepEqual(content.slice(1), [{ type: "image", ...image }]);
});

test("A long page title does not hide the reply", async (t) => {
  const { use } = await connected(t, async () => ({
    ...ran,
    tabs: [{ tab: "t1", title: "a".repeat(255) + "😀".repeat(1000) }],
  }));
  const { isError, content } = await use("execute", examples.execute[0]);
  assert.equal(isError, false);
  assert.equal(JSON.parse(content[0].text).tabs[0].title, "a".repeat(255) + "\uFFFD");
});

test("A refused call names the argument and its rule but never a value", async (t) => {
  const notes = vi.spyOn(console, "log").mockImplementation(() => {}).mock;
  const { use, calls } = await connected(t, () => assert.fail("The runtime was called"));
  const secret = "sentinel";
  const run = examples.execute[0];
  const long = { ...run, [secret.repeat(9)]: 1 };
  const many = Array(30).fill(secret);
  const oneLine =
    "must be one line of text without spaces at its ends and without invisible characters";
  const id = "must be a UUID in lowercase";
  const host = "must be a host without a scheme, port or path";
  const outside: [string, Record<string, unknown>, string][] = [
    ["open_session", { profile: secret.repeat(9) }, "profile: must have at most 64 characters"],
    ["open_session", { profile: "" }, "profile: must have at least 1 character"],
    ["open_session", { newProfile: "" }, `newProfile: ${oneLine}`],
    ["open_session", { newProfile: `${secret} ` }, `newProfile: ${oneLine}`],
    ["open_session", { newProfile: `a\n${secret}` }, `newProfile: ${oneLine}`],
    ["open_session", { newProfile: `\u202E${secret}` }, `newProfile: ${oneLine}`],
    ["open_session", { newProfile: `${secret}\u200B` }, `newProfile: ${oneLine}`],
    [
      "open_session",
      { newProfile: secret.repeat(9) },
      "newProfile: must have at most 64 characters",
    ],
    ["open_session", { owner: secret }, "owner: unknown key"],
    [
      "open_session",
      { network: `${secret}=` },
      "network: must be a name from networks in list_profiles",
    ],
    ["execute", { ...run, script: "" }, "script: must have at least 1 character"],
    [
      "execute",
      { ...run, script: secret.repeat(10_000) },
      "script: must have at most 65536 characters",
    ],
    ["execute", { ...run, script: { code: secret } }, "script: must be string"],
    ["execute", { ...run, operation: secret }, `operation: ${id}`],
    ["execute", { ...run, keepOpenMinutes: 1 }, "keepOpenMinutes: must be at least 3"],
    ["execute", { ...run, keepOpenMinutes: 31 }, "keepOpenMinutes: must be at most 30"],
    ["execute", { ...run, keepOpenMinutes: 3.5 }, "keepOpenMinutes: must be a whole number"],
    ["execute", { ...run, accounts: [file, secret] }, `accounts.1: ${id}`],
    [
      "execute",
      { ...run, accounts: Array(21).fill(file) },
      "accounts: must have at most 20 entries",
    ],
    [
      "execute",
      { ...run, accounts: many },
      [...many.slice(0, 10).map((_, index) => `accounts.${index}: ${id}`), "and 21 more"].join(
        "; ",
      ),
    ],
    ["execute", { ...run, snapshot: secret }, "snapshot: unknown key"],
    ["execute", long, "(invalid name): unknown key"],
    ["status", {}, "task: missing"],
    ["status", { task_id: secret }, "task: missing; task_id: unknown key"],
    [
      "create_upload",
      { task, name: "../" + secret, bytes: 1 },
      "name: must be a file name without slashes or control characters",
    ],
    ["create_upload", { task, name: secret, bytes: -1 }, "bytes: must be at least 0"],
    ["clear_site_data", { task, operation, site: `https://${secret}.test/` }, `site: ${host}`],
    ["clear_site_data", { task, operation, site: `user@${secret}.test` }, `site: ${host}`],
  ];
  await Promise.all(
    outside.map(async ([name, args, reason]) => {
      const { isError, content } = await use(name, args);
      assert.equal(isError, true, name);
      assert.equal(content.length, 1);
      assert.equal(
        content[0].text,
        `Input validation error: Invalid arguments for tool ${name}: ${reason}`,
      );
      assert.ok(!JSON.stringify(content).includes(secret));
    }),
  );
  assert.equal(calls.length, 0);
  const lines = notes.calls.map(([line]) => line);
  assert(lines.some(({ message, tool }) => message === "arguments refused" && tool === "execute"));
  assert(!JSON.stringify(lines).includes(secret));
});

test("A refusal tells the agent what to do, and any other reply is withheld", async (t) => {
  const args = examples.execute[0];
  const answered = async (reply) => {
    const { use } = await connected(t, async () => reply);
    return use("execute", args);
  };
  await Promise.all(
    Object.entries(refusals).map(async ([refused, sentence]) => {
      if (refused === "unknown_outcome" || refused === "profile_in_use") return;
      const { isError, content } = await answered({ refused });
      assert.equal(isError, true);
      assert.deepEqual(content, [{ type: "text", text: sentence }]);
    }),
  );
  const unknown = await answered({ refused: "unknown_outcome", operation });
  assert.ok(unknown.content[0].text.endsWith(`Operation: ${operation}`));
  const inUse = { refused: "profile_in_use", use: "running", freeAt: null };
  const said = async (reply) => (await answered({ ...inUse, ...reply })).content[0].text;
  assert.match(await said({}), /same operation ID.+running an operation.+few minutes\.$/u);
  assert.match(await said({ use: "ending" }), /in a minute\. If this repeats, .+\.$/u);
  assert.match(await said({ use: "unknown" }), /few minutes\.$/u);
  const freeAt = new Date(Date.now() + 90_000).toISOString();
  const idle = await said({ use: "idle", freeAt });
  assert.match(idle, /in (?:89|90) seconds, at /u);
  assert(idle.endsWith(`${freeAt}.`));
  // The other task can be about to give the profile back.
  assert.match(await said({ use: "idle", freeAt: "2026-12-23T10:00:00.000Z" }), /in 0 seconds/u);
  const withheld = [
    null,
    undefined,
    {},
    { refused: "profile_in_use" },
    { ...inUse, use: "sentinel" },
    { ...inUse, holder: "sentinel" },
    { refused: "busy", use: "idle", freeAt: null },
    { refused: "sentinel" },
    { refused: "unknown_outcome" },
    { refused: "busy", operation },
    { refused: "busy", detail: "sentinel" },
    { ...ran, cookies: "sentinel" },
    { ...ran, result: { ...ran.result, text: 1 } },
    { ...ran, files: [{ file, name: "../sentinel", bytes: 1 }] },
    {
      ...ran,
      result: { ...ran.result, screenshots: Array(5).fill(ran.result.screenshots[0]) },
    },
  ];
  await Promise.all(
    withheld.map(async (reply) => {
      const { isError, content } = await answered(reply);
      assert.equal(isError, true);
      assert.equal(content.length, 1);
      assert.match(content[0].text, /may have run.*Call status/u);
    }),
  );
});

test("A failed or slow runtime never looks like an operation that did nothing", async (t) => {
  let call: () => Promise<unknown> = lost;
  const { use, calls } = await connected(t, () => call());
  const errors = vi.spyOn(console, "error").mockImplementation(() => {}).mock;
  const notes = vi.spyOn(console, "log").mockImplementation(() => {}).mock;
  const unsure = /may have run or may still run.*Call status/u;
  await Promise.all(
    Object.entries(examples).map(async ([name, [args]]) => {
      const { isError, content } = await use(name, args);
      assert.equal(isError, true);
      if (args.task) assert.match(content[0].text, unsure);
      else assert.equal(content[0].text, "Unavailable. Try again.");
    }),
  );

  // The log names each call that failed.
  const logged = errors.calls.map(([line]) => [line.message, line.tool, line.task]);
  const expected = Object.entries(examples).map(([name, [args]]) => ["no answer", name, args.task]);
  assert.deepEqual(new Set(logged.map(String)), new Set(expected.map(String)));

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const before = calls.length;
  const reached = Promise.withResolvers<void>();
  const running = Promise.withResolvers();
  call = () => {
    reached.resolve();
    return running.promise;
  };
  let answered = false;
  const slow = use("execute", examples.execute[0]).finally(() => {
    answered = true;
  });
  await reached.promise;
  vi.advanceTimersByTime(44_999);
  await setImmediate();
  assert.equal(answered, false);
  vi.advanceTimersByTime(1);
  assert.match((await slow).content[0].text, unsure);
  assert.deepEqual(notes.calls, [
    [{ message: "no answer yet", tool: "execute", task: examples.execute[0].task }],
  ]);
  // A late failure has no caller left. The Worker sends nothing twice.
  running.reject(new Error("late"));
  await setImmediate();
  assert.equal(calls.length, before + 1);
});

test("A request body has a limit that fits the longest script", async (t) => {
  const { use } = await connected(t, async () => ran);
  const run = examples.execute[0];
  // Every character here takes six bytes in JSON.
  assert.equal(
    (await use("execute", { ...run, script: "\u0001".repeat(64 * 1024) })).isError,
    false,
  );
  const env = { ...conf, runtime: { call: () => assert.fail("The runtime was called") } };
  const sent = request(await token(), endpoint, {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ padding: "a".repeat(512 * 1024) }),
  });
  assert.equal((await ask(sent, env)).status, 413);
});
