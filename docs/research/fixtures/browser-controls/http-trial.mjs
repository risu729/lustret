// Local synthetic test only. No server is left running after assertions.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { experiment, names, version } from "./http-adapter.mjs";
const mode = process.argv[2];
assert.equal(process.version, "v26.15.1");
const sdk = (kind) =>
  JSON.parse(readFileSync("/node_modules/@modelcontextprotocol/" + kind + "/package.json", "utf8"))
    .version;
assert.equal(sdk("core"), "2.6.0");
assert.equal(sdk("server"), "2.6.0");
assert.equal(sdk("client"), "2.6.0");

function noBrowser() {
  // Only our PID namespace, with its own /proc. Read names, never command lines.
  const processes = readdirSync("/proc")
    .filter((n) => /^\d+$/.test(n))
    .map((pid) => {
      try {
        return readFileSync("/proc/" + pid + "/comm", "utf8").trim();
      } catch {
        return "";
      }
    });
  assert(!processes.some((name) => ["browse", "chrome", "chromium"].includes(name)));
}
const probe = await experiment(mode);
const { endpoint, metrics } = probe;
const client = new Client(
  { name: "local-fixture", version: "1.0.0" },
  {
    supportedProtocolVersions: [version],
    versionNegotiation: { mode: "auto" },
    logger: {},
  },
);
const requests = [];
let clientTimeouts = 0;
const transport = new StreamableHTTPClientTransport(endpoint, {
  fetch: async (url, init) => {
    const req = new Request(url, init);
    assert.equal(req.url, endpoint.href);
    const body = await req.clone().json();
    requests.push(body);
    assert.equal(req.headers.get("mcp-protocol-version"), version);
    assert.equal(req.headers.get("mcp-method"), body.method);
    if (body.method === "tools/call") assert.equal(req.headers.get("mcp-name"), body.params.name);
    let response;
    if (mode === "disconnect" && body.params.name === "click" && clientTimeouts === 0) {
      const deadline = new AbortController();
      probe.responseReady.then(() =>
        setTimeout(() => deadline.abort(new DOMException("Read deadline", "TimeoutError")), 30),
      );
      try {
        response = await fetch(req, { signal: AbortSignal.any([req.signal, deadline.signal]) });
      } catch (error) {
        if (error.name === "TimeoutError" && deadline.signal.aborted) clientTimeouts++;
        throw error;
      }
    } else response = await fetch(req);
    if (response.status !== 200)
      throw new Error("Unexpected HTTP status " + response.status + " on " + body.method);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const wire = await response.clone().json();
    assert(wire.id === body.id && wire.result?.resultType === "complete");
    const { _meta: meta } = wire.result;
    assert.equal(meta?.["io.modelcontextprotocol/serverInfo"]?.name, "synthetic-browser-research");
    if (body.method !== "tools/call") {
      assert.equal(wire.result.ttlMs, 0);
      assert.equal(wire.result.cacheScope, "private");
    }
    if (body.method === "server/discover")
      assert.deepEqual(wire.result.supportedVersions, [version]);
    return response;
  },
});
async function denied(sample) {
  // Vary a real SDK request so an unrelated envelope error cannot mask a failure.
  const base = { ...sample, params: { ...sample.params, name: "navigate" } };
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": version,
    "mcp-method": "tools/call",
    "mcp-name": "navigate",
  };
  const cases = [
    [{ origin: "https://untrusted.invalid" }, base, 403],
    [{ "mcp-method": "tools/list" }, base, 400],
    [{ "mcp-name": "click" }, base, 400],
    [{ "mcp-protocol-version": "2025-11-25" }, base, 400],
    [{}, { ...base, params: { ...base.params, _meta: {} } }, 400],
    [{ "mcp-method": "initialize" }, { ...base, method: "initialize" }, 400],
    [{ "mcp-name": "execute" }, { ...base, params: { ...base.params, name: "execute" } }, 400],
    [{}, { ...base, params: { ...base.params, arguments: { url: "about:blank" } } }, 400],
    [
      { "mcp-name": "fill" },
      { ...base, params: { ...base.params, name: "fill", arguments: { selector: "other" } } },
      400,
    ],
    [{}, { ...base, params: { ...base.params, url: "about:blank" } }, 400],
    [{}, { ...base, padding: "x".repeat(8200) }, 413],
  ];
  await Promise.all(
    cases.map(async ([extra, data, expected], id) => {
      const reply = await fetch(endpoint, {
        method: "POST",
        headers: { ...headers, ...extra },
        body: JSON.stringify({ ...data, id: id + 100 }),
      });
      assert.equal(reply.status, expected);
      assert((await reply.json()).error);
    }),
  );
  await Promise.all(
    ["GET", "DELETE"].map(async (method) => {
      const reply = await fetch(endpoint, { method });
      assert.equal(reply.status, 405);
      await reply.body.cancel();
    }),
  );
  assert.equal(metrics.launches, 0);
  return cases.length + 2;
}

const call = async (name, expectedError = false) => {
  const result = await client.callTool({ name, arguments: {} });
  assert.equal(
    Boolean(result.isError),
    expectedError,
    name + " returned an unexpected tool status",
  );
  return result.content[0];
};
const report = (event, data) => console.log(JSON.stringify({ event, mode, ...data }));
try {
  noBrowser();
  await client.connect(transport);
  const list = await client.listTools();
  assert.deepEqual(list.tools.map((t) => t.name).toSorted(), names.toSorted());
  assert.deepEqual(
    requests.map((body) => body.method),
    ["server/discover", "tools/list"],
  );
  assert.equal((await call("snapshot", true)).text, "Open the fixture first");
  const rejected = await denied(requests.at(-1));
  assert.equal(metrics.launches, 0);
  assert.equal(metrics.pages, 0);
  noBrowser();
  report("cold", {
    protocol: version,
    sdk: sdk("server"),
    node: process.version,
    tools: names,
    browserStarted: false,
    pages: metrics.pages,
    rejected,
  });
  assert.equal((await call("navigate")).text, "opened");
  assert.equal(metrics.pages, 1);
  assert.equal((await call("navigate", true)).text, "Already dispatched");
  assert.equal((await call("snapshot")).text, "pending");
  assert.equal((await call("fill")).text, "filled");
  if (mode === "disconnect") {
    await assert.rejects(() => call("click"));
    assert.equal(clientTimeouts, 1);
  } else {
    const lost = mode === "timeout" || mode === "restart";
    const clicked = await call("click", lost);
    assert.equal(
      clicked.text,
      lost ? "Outcome unknown. Check the marker. Do not resend." : "clicked",
    );
  }
  assert.equal(metrics.receipts, 1);
  await sleep(250);
  assert.equal(metrics.dispatched.click, 1);
  assert.equal(metrics.incomingClicks, 1, "Automatic retry was not expected");
  assert.equal(metrics.lostResponses, mode === "disconnect" ? 1 : 0);
  // Independently submit a duplicate under a fresh ID and require refusal.
  assert.equal((await call("click", true)).text, "Already dispatched");
  assert.equal((await call("snapshot")).text, "verified");
  const shot = await call("screenshot");
  assert.equal(shot.type, "image");
  assert.equal(shot.mimeType, "image/png");
  const bytes = Buffer.from(shot.data, "base64");
  assert(
    bytes.length > 1000 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
  );
  assert(bytes.subarray(-8).equals(Buffer.from("49454e44ae426082", "hex")));
  const clicks = requests.filter((body) => body.params.name === "click");
  assert.equal(clicks.length, 2);
  assert.notEqual(clicks[0].id, clicks[1].id);
  assert.equal(metrics.incomingClicks, 2);
  assert.equal(metrics.held, ["timeout", "disconnect"].includes(mode) ? 1 : 0);
  assert.equal(metrics.controllers, mode === "restart" ? 2 : 0);
  assert.deepEqual(metrics.dispatched, {
    navigate: 1,
    snapshot: 2,
    fill: 1,
    click: 1,
    screenshot: 1,
  });
  assert.equal(metrics.launches, 1);
  assert.equal(metrics.pages, 1);
  assert.equal(metrics.receipts, 1);
  report("observed", {
    controllers: metrics.controllers,
    launches: metrics.launches,
    pages: metrics.pages,
    guest: metrics.dispatched,
    receiptCount: metrics.receipts,
    unknownResult: mode !== "normal",
    duplicateBlocked: true,
    automaticRetries: 0,
    clientTimeouts,
    lostResponses: metrics.lostResponses,
    imageBytes: bytes.length,
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
} finally {
  await client.close();
  await probe.close();
}
noBrowser();
report("closed", { browserRunning: false });
