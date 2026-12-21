/** Local, non-forwarding HTTPS, STUN and Alt-Svc controls. See isolated.sh. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";
import { setTimeout as pause } from "node:timers/promises";

const [, , suite, batch] = process.argv;
const counts = new Map([
  ["pilot", 1],
  ["proxy", 5],
  ["udp", 3],
  ["isolated-udp", 3],
  ["rtc-guard", 4],
  ["rtc-pref", 4],
  ["alt-svc", 4],
]);
const loopback = "127.0.0.1";
const virtual = !["pilot", "proxy", "udp"].includes(suite);
const target = virtual ? "192.0.2.2" : loopback;
const version = "160.0.8195.19";

function checkIsolation() {
  assert(counts.has(suite) && ["smoke", "all"].includes(batch), "Use isolated.sh");
  assert.equal(import.meta.dirname, "/job/fixtures");
  assert(process.getuid() && process.geteuid() && process.getgid());
  assert.equal(process.cwd(), "/work");
  assert.equal(process.env.HOME, "/work");
  assert(process.env.TRIAL_PARENT_NETWORK);
  assert.notEqual(readlinkSync("/proc/self/ns/net"), process.env.TRIAL_PARENT_NETWORK);
  const status = readFileSync("/proc/self/status", "utf8");
  for (const cap of ["Inh", "Prm", "Eff", "Bnd", "Amb"]) {
    assert.match(status, new RegExp("^Cap" + cap + ":\\s+0+$", "m"));
  }
  const mounts = new Map(
    readFileSync("/proc/self/mounts", "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const [, path, type, mountOptions] = line.split(" ");
        return [path, [type, mountOptions.split(",")]];
      }),
  );
  for (const path of ["/tmp", "/work", "/run", "/dev/shm"])
    assert.equal(mounts.get(path)[0], "tmpfs");
  for (const path of [
    "/job/fixtures",
    "/opt/chrome",
    "/node",
    "/job/node_modules/playwright",
    "/job/node_modules/playwright-core",
  ])
    assert(mounts.get(path)[1].includes("ro"));
  const interfaces = networkInterfaces();
  assert.deepEqual(
    Object.keys(interfaces).toSorted(),
    virtual ? ["fixture0", "fixture1", "lo"] : ["lo"],
  );
  if (virtual) {
    for (const [name, ip] of [
      ["fixture0", "192.0.2.1"],
      ["fixture1", "192.0.2.2"],
    ]) {
      assert(interfaces[name].some((entry) => entry.address === ip && entry.cidr === ip + "/24"));
    }
  }
  for (const family of ["-4", "-6"]) {
    assert.equal(
      execFileSync("ip", [family, "route", "show", "default"], { encoding: "utf8" }),
      "",
    );
  }
}
checkIsolation();
assert.equal(process.versions.node, "26.15.1");
const require = createRequire(import.meta.url);
for (const pkg of ["playwright", "playwright-core"])
  assert.equal(require(pkg + "/package.json").version, "1.66.0");
const executablePath = "/opt/chrome/chrome";
const actual = execFileSync(executablePath, ["--version"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
}).trim();
assert.equal(actual, "Google Chrome for Testing " + version);
const { chromium } = await import("playwright");

const h3 = "h3.example.test";
const domain = suite === "alt-svc" ? h3 : "*.test";
const signer = spawnSync(
  "openssl",
  [
    "req",
    "-x509",
    "-config",
    "/dev/null",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "-",
    "-subj",
    "/CN=" + domain,
    "-addext",
    "subjectAltName=DNS:" + domain,
    "-days",
    "1",
  ],
  { stdio: ["ignore", "pipe", "ignore"] },
);
assert.equal(signer.status, 0, "Local certificate creation failed");
const pem = signer.stdout;
const boundary = pem.indexOf("-----BEGIN CERTIFICATE-----");
assert(boundary > 0);
const tls = { key: pem.subarray(0, boundary), cert: pem.subarray(boundary) };
const spki = createHash("sha256")
  .update(new X509Certificate(tls.cert).publicKey.export({ format: "der", type: "spki" }))
  .digest("base64");
function options(args) {
  return {
    executablePath,
    headless: true,
    chromiumSandbox: true,
    args: [...args, "--ignore-certificate-errors-spki-list=" + spki],
  };
}
function record(browser, observation) {
  assert.equal(browser.version(), version);
  console.log(JSON.stringify({ suite, version, ...observation }));
}

// Hand CONNECT to the in-process TLS server. Never open a socket to a requested destination.
function edge(handler, accept, onConnect) {
  let mode = "ok";
  const origin = https.createServer(tls, handler);
  const proxy = http.createServer((_, res) => {
    res.writeHead(403);
    res.end();
  });
  const sockets = new Set();
  proxy.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });
  proxy.on("connect", (req, socket, head) => {
    if (!accept(req.url)) return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    onConnect(req.url, mode);
    if (mode === "502")
      return socket.end(
        "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      );
    socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    if (head.length) socket.unshift(head);
    origin.emit("connection", socket);
  });
  let port = 0;
  return {
    async up() {
      proxy.listen(port, loopback);
      await once(proxy, "listening");
      port = proxy.address().port;
    },
    async down() {
      if (!proxy.listening) return;
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => proxy.close(resolve));
    },
    get url() {
      return "http://" + loopback + ":" + port;
    },
    set mode(value) {
      mode = value;
    },
  };
}

const headers = { "Content-Type": "text/plain", "Cache-Control": "no-store", Connection: "close" };
const names = ["before.test", "affected.test", "later.test", "check.test"];
function namedProxy(name, events = []) {
  return edge(
    (req, res) => {
      if (!names.includes(req.headers.host)) return res.destroy();
      res.writeHead(200, headers);
      res.end(name);
    },
    (url) => names.some((host) => url === host + ":443"),
    (authority, mode) => events.push([name, authority.split(":")[0], mode]),
  );
}

async function proxyTrial(which) {
  const events = [];
  const a = namedProxy("A", events),
    b = namedProxy("B", events);
  await a.up();
  await b.up();
  try {
    const browser = await chromium.launch(
      options(["--disable-quic", "--proxy-server=" + a.url + "," + b.url]),
    );
    try {
      const ctx = await browser.newContext();
      const pilot = suite === "pilot" ? await ctx.newPage() : null;
      async function read(name) {
        const page = pilot ?? (await ctx.newPage());
        try {
          const response = await page.goto("https://" + name + ".test/", {
            timeout: 4500,
            waitUntil: "domcontentloaded",
          });
          const result = await response.text();
          return result === "A" || result === "B" ? result : "other";
        } catch (error) {
          return (
            error.message.match(/net::[A-Z0-9_]+/)?.[0] ?? (pilot ? "timeout" : "navigation-error")
          );
        } finally {
          if (!pilot) await page.close();
        }
      }
      const first = await read("before");
      if (which === "down") await a.down();
      if (which === "502") a.mode = "502";
      const affected = await read("affected");
      if (which === "down") await a.up();
      a.mode = "ok";
      const later = await read("later");
      const other = await browser.newContext();
      const control = await other.newPage();
      const response = await control.goto("https://check.test/", { timeout: 4500 });
      const fresh = (await response.text()) === "A" ? "A" : "other";
      if (!pilot) await control.close();
      record(browser, { which, first, affected, later, fresh, events });
      if (!pilot) {
        const expected = {
          normal: ["A", "A"],
          down: ["B", "B"],
          502: ["net::ERR_TUNNEL_CONNECTION_FAILED", "A"],
        };
        assert.deepEqual([first, affected, later, fresh], ["A", ...expected[which], "A"]);
        if (which !== "down") assert(events.every(([name]) => name === "A"));
      }
    } finally {
      await browser.close();
    }
  } finally {
    await a.down();
    await b.down();
  }
}

async function stunPage(ctx, sink, guard, quicDisabled) {
  let packets = 0;
  sink.on("message", (bytes, source) => {
    const local = virtual ? source.address.startsWith("192.0.2.") : source.address === loopback;
    if (
      local &&
      bytes.length >= 20 &&
      bytes.readUInt16BE(0) === 1 &&
      bytes.readUInt32BE(4) === 0x2112a442
    )
      packets++;
  });
  const page = await ctx.newPage();
  const response = await page.goto("https://before.test/");
  assert.equal(await response.text(), "A");
  assert.equal(packets, 0);
  const gathering = await page.evaluate(
    async (url) => {
      const peer = new RTCPeerConnection({ iceServers: [{ urls: url }] });
      try {
        peer.createDataChannel("synthetic");
        await peer.setLocalDescription(await peer.createOffer());
        await new Promise((resolve) => setTimeout(resolve, 1300));
        return peer.iceGatheringState;
      } finally {
        peer.close();
      }
    },
    "stun:" + target + ":" + sink.address().port,
  );
  record(ctx.browser(), { guard, quicDisabled, https: "A", gathering, packets });
  assert.equal(packets === 0, !virtual || (suite === "rtc-pref" && guard));
}

async function stunTrial(flag) {
  const guard = suite.startsWith("rtc-") ? flag : undefined;
  const quicDisabled = guard === undefined ? flag : true;
  const restriction = "disable_non_proxied_udp";
  const a = namedProxy("A");
  await a.up();
  const sink = createSocket("udp4");
  try {
    sink.bind(0, target);
    await once(sink, "listening");
    const flags = ["--proxy-server=" + a.url];
    if (quicDisabled) flags.push("--disable-quic");
    if (suite === "rtc-guard" && guard)
      flags.push("--force-webrtc-ip-handling-policy=" + restriction);
    if (suite === "rtc-pref") {
      using directory = mkdtempDisposableSync("/work/profile-");
      mkdirSync(directory.path + "/Default");
      const path = directory.path + "/Default/Preferences";
      writeFileSync(
        path,
        JSON.stringify({ webrtc: { ip_handling_policy: guard ? restriction : "default" } }),
      );
      const ctx = await chromium.launchPersistentContext(directory.path, options(flags));
      try {
        await stunPage(ctx, sink, guard, quicDisabled);
      } finally {
        await ctx.close();
      }
      const value = JSON.parse(readFileSync(path, "utf8")).webrtc?.ip_handling_policy;
      assert(guard ? value === restriction : !value || value === "default");
    } else {
      const browser = await chromium.launch(options(flags));
      try {
        await stunPage(await browser.newContext(), sink, guard, quicDisabled);
      } finally {
        await browser.close();
      }
    }
  } finally {
    sink.close();
    await a.down();
  }
}

async function altSvcTrial(proxied, disableQUIC) {
  let directHTTPS = 0,
    proxyHTTPS = 0,
    connects = 0,
    packets = 0;
  const handler = (via) => (req, res) => {
    if (req.headers.host !== h3 + ":" + port) return res.destroy();
    if (via === "direct") directHTTPS++;
    else proxyHTTPS++;
    res.writeHead(200, { ...headers, "Alt-Svc": 'h3=":' + port + '"; ma=3600' });
    res.end(via);
  };
  const direct = https.createServer(tls, handler("direct"));
  direct.listen(0, target);
  await once(direct, "listening");
  const port = direct.address().port;
  const sink = createSocket("udp4");
  const proxy = edge(
    handler("proxy"),
    (url) => url === h3 + ":" + port,
    () => connects++,
  );
  try {
    sink.on("message", (bytes, source) => {
      if (
        source.address.startsWith("192.0.2.") &&
        bytes.length >= 1200 &&
        (bytes[0] & 0xc0) === 0xc0 &&
        bytes.readUInt32BE(1) === 1
      )
        packets++;
    });
    sink.bind(port, target);
    await once(sink, "listening");
    await proxy.up();
    const flags = ["--host-resolver-rules=MAP " + h3 + " " + target];
    flags.push(proxied ? "--proxy-server=" + proxy.url : "--no-proxy-server");
    if (disableQUIC) flags.push("--disable-quic");
    const browser = await chromium.launch(options(flags));
    try {
      const page = await browser.newPage();
      const versions = [];
      async function visit(n) {
        const response = await page.goto("https://" + h3 + ":" + port + "/" + n, { timeout: 5000 });
        assert.equal(await response.text(), proxied ? "proxy" : "direct");
        assert.match(response.headers()["alt-svc"], /^h3=/);
        versions.push(
          await page.evaluate(() => performance.getEntriesByType("navigation")[0].nextHopProtocol),
        );
        await pause(200);
      }
      for (let n = 0; n < 3; n++) {
        // oxlint-disable-next-line no-await-in-loop -- Each navigation reuses the preceding Alt-Svc response on the same page.
        await visit(n);
      }
      record(browser, {
        proxied,
        disableQUIC,
        connects,
        directHTTPS,
        proxyHTTPS,
        versions,
        packets,
      });
      assert(versions.every((protocol) => protocol === "http/1.1"));
      assert.equal(packets > 0, !proxied && !disableQUIC);
      if (proxied) assert(connects >= 3 && proxyHTTPS >= 3 && directHTTPS === 0);
      else assert(connects === 0 && proxyHTTPS === 0 && directHTTPS >= 3);
    } finally {
      await browser.close();
    }
  } finally {
    sink.close();
    await proxy.down();
    direct.close();
  }
}

const iterations = batch === "smoke" ? 1 : counts.get(suite);
for (let i = 0; i < iterations; i++) {
  if (suite === "proxy" || suite === "pilot") {
    for (const mode of ["normal", "down", "502"]) {
      // oxlint-disable-next-line no-await-in-loop -- Finish each proxy mode before measuring the next one.
      await proxyTrial(mode);
    }
  } else if (suite === "alt-svc") {
    for (const proxied of [false, true]) {
      for (const disabled of [false, true]) {
        // oxlint-disable-next-line no-await-in-loop -- Isolate each browser's UDP observations from other trials.
        await altSvcTrial(proxied, disabled);
      }
    }
  } else {
    for (const flag of [true, false]) {
      // oxlint-disable-next-line no-await-in-loop -- Complete the paired STUN trials in the recorded flag order.
      await stunTrial(flag);
    }
  }
}
