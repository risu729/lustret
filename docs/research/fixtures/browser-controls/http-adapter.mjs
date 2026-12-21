// Loopback-only research probe. The driver must run in isolated.sh.
import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { buffer } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";

export const version = "2026-07-28";
const description = {
  navigate: "Open the one fixed local synthetic page once.",
  snapshot: "Report the page's synthetic verification marker.",
  fill: "Enter a fixed sample project once.",
  click: "Click Check project once. Never replay after an unknown result.",
  screenshot: "Capture the test page as a PNG.",
};
export const names = Object.keys(description);
const text = (value, isError = false) => ({ content: [{ type: "text", text: value }], isError });

// Check the same mounts and network as the guest, without invoking Chrome.
assert.equal(import.meta.dirname, "/controls");
assert.equal(process.cwd(), "/work");
execFileSync(
  "/usr/bin/python3",
  ["-BEs", "-c", "from trial import require_isolated; require_isolated(controls=True)"],
  { cwd: "/trial" },
);

class Guest {
  constructor(metrics) {
    this.metrics = metrics;
    this.child = spawn("/usr/bin/python3", ["-BEs", "/trial/trial.py", "http-guest"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.exited = once(this.child, "exit");
    this.lines = createInterface({ input: this.child.stdout })[Symbol.asyncIterator]();
  }
  async send(name) {
    assert(names.includes(name));
    this.child.stdin.write(name + "\n");
    const { value, done } = await this.lines.next();
    assert(!done && value.length <= 2 * 1024 * 1024);
    const reply = JSON.parse(value);
    this.metrics.pages = reply.pages;
    this.metrics.receipts = reply.receipts;
    return reply.value;
  }
  async close() {
    this.child.stdin.end();
    const [code] = await this.exited;
    assert.equal(code, 0, "Synthetic guest did not close normally");
  }
}

export async function experiment(mode) {
  assert(["normal", "timeout", "disconnect", "restart"].includes(mode));
  const metrics = {
    controllers: 0,
    launches: 0,
    dispatched: {},
    pages: 0,
    receipts: 0,
    held: 0,
    incomingClicks: 0,
    lostResponses: 0,
  };
  const responseReady = Promise.withResolvers();
  let guest,
    busy = false,
    stopped = false;
  const onceOnly = new Set(["navigate", "fill", "click"]);
  let operation = null;
  if (mode === "restart") onceOnly.delete("click");
  async function apply(name) {
    if (stopped) return text("Guest stopped", true);
    if (onceOnly.has(name) && metrics.dispatched[name]) return text("Already dispatched", true);
    if (busy) return text("Busy", true);
    if (name !== "navigate" && !guest) return text("Open the fixture first", true);
    if (name === "click" && !metrics.dispatched.fill) return text("Fill the fixture first", true);
    busy = true;
    let controller, exited;
    try {
      if (mode === "restart" && name === "click") {
        // The adapter retains the operation ID across HTTP requests. Only the
        // child process can authorize a dispatch, using the on-disk record.
        controller = fork("/controls/http-controller.mjs");
        metrics.controllers++;
        exited = once(controller, "exit");
        const ready = once(controller, "message");
        controller.send(operation);
        const [reply] = await Promise.race([ready, exited]);
        assert.equal(typeof reply.id, "string");
        if (operation !== null) assert.equal(reply.id, operation);
        operation = reply.id;
        if (reply.dispatch === false) {
          assert.deepEqual(await exited, [0, null]);
          return text("Already dispatched", true);
        }
        assert.equal(reply.dispatch, true);
      }
      // Count actual guest requests independently of the controller.
      metrics.dispatched[name] = (metrics.dispatched[name] ?? 0) + 1;
      if (!guest) {
        metrics.launches++;
        guest = new Guest(metrics);
      }
      const result = await guest.send(name);
      if (name === "screenshot")
        return { content: [{ type: "image", data: result, mimeType: "image/png" }] };
      if (controller) {
        assert.equal(metrics.receipts, 1);
        assert(controller.kill("SIGKILL"));
        assert.deepEqual(await exited, [null, "SIGKILL"]);
        return text("Outcome unknown. Check the marker. Do not resend.", true);
      }
      if (mode === "timeout" && name === "click") {
        // Fault injection: the page saw the click, then its reply missed our deadline.
        assert.equal(metrics.receipts, 1);
        metrics.held++;
        const loss = await Promise.race([sleep(200, result), sleep(30, null)]);
        if (loss === null) return text("Outcome unknown. Check the marker. Do not resend.", true);
      }
      return text(result);
    } catch {
      stopped = true;
      return text("Guest operation failed. Do not resend.", true);
    } finally {
      if (controller && controller.exitCode === null && controller.signalCode === null)
        controller.kill("SIGKILL");
      busy = false;
    }
  }
  function factory() {
    const server = new McpServer({ name: "synthetic-browser-research", version: "0.0.1" });
    for (const name of names) {
      server.registerTool(
        name,
        {
          description: description[name],
          annotations: {
            readOnlyHint: ["snapshot", "screenshot"].includes(name),
            openWorldHint: false,
          },
        },
        async () => apply(name),
      );
    }
    return server;
  }
  const handler = createMcpHandler(factory, {
    legacy: "reject",
    responseMode: "json",
    logger: {},
    maxRequestBodySize: 8192,
  });
  const http = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    let id = null;
    function reject(status, code = -32600) {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(
        JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: "Rejected by fixture" } }),
      );
    }
    try {
      if (req.url !== "/mcp") return reject(404);
      if (req.method !== "POST") return reject(405);
      if (
        "http://" + req.headers.host !== origin ||
        (req.headers.origin !== undefined && req.headers.origin !== origin)
      )
        return reject(403);
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") return reject(415);
      // This fixed client sends one length-delimited JSON document per call.
      if (!req.headers["content-length"]) return reject(411);
      if (Number(req.headers["content-length"]) > 8192) return reject(413);
      const body = await buffer(req);
      let data;
      try {
        data = JSON.parse(body.toString("utf8"));
      } catch {
        return reject(400, -32700);
      }
      if (data?.jsonrpc !== "2.0" || !["string", "number"].includes(typeof data.id))
        return reject(400);
      id = data.id;
      const { method, params } = data;
      if (!["server/discover", "tools/list", "tools/call"].includes(method))
        return reject(400, -32601);
      // The SDK checks the standard headers against the request envelope.
      const { _meta: meta } = params ?? {};
      if (meta?.["io.modelcontextprotocol/protocolVersion"] !== version) return reject(400, -32020);
      if (method === "tools/call") {
        if (!names.includes(params.name)) return reject(400, -32601);
        if (
          Object.keys(params).some((key) => !["_meta", "name", "arguments"].includes(key)) ||
          !isDeepStrictEqual(params.arguments, {})
        )
          return reject(400, -32602);
      }
      const click = method === "tools/call" && params.name === "click";
      if (click) metrics.incomingClicks++;
      const request = new Request(origin + "/mcp", {
        method: "POST",
        headers: req.headers,
        body,
      });
      const response = await handler.fetch(request);
      const answer = await response.text();
      if (mode === "disconnect" && click && !metrics.held) {
        // Release the client timer only when a successful reply has been built.
        assert.equal(response.status, 200);
        assert.equal(JSON.parse(answer).result.content[0].text, "clicked");
        assert.equal(metrics.receipts, 1);
        metrics.held++;
        responseReady.resolve();
        const lost = await Promise.race([once(res, "close"), sleep(750)]);
        if (lost && !res.writableEnded) {
          metrics.lostResponses++;
          return;
        }
      }
      res.writeHead(response.status, {
        "content-type": response.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
      });
      res.end(answer);
    } catch {
      reject(500, -32603);
    }
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const origin = "http://127.0.0.1:" + http.address().port;
  return {
    endpoint: new URL(origin + "/mcp"),
    metrics,
    responseReady: responseReady.promise,
    async close() {
      await new Promise((resolve) => http.close(resolve));
      await handler.close();
      if (guest) await guest.close();
    },
  };
}
