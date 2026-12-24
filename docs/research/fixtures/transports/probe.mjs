// Which connections of one Chrome leave without its HTTP proxy? Only runs inside
// the throwaway sandbox of run.sh.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { launch } from "./chrome.mjs";

assert(process.getuid() !== 0 && process.cwd() === "/work");
const shell = (command) => execFileSync("/bin/bash", ["-c", command], { encoding: "utf8" }).trim();
shell(`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 10 \
  -subj /CN=site.test -addext subjectAltName=DNS:*.test -keyout key.pem -out cert.pem 2>&1`);
const key = shell(`openssl x509 -in cert.pem -pubkey -noout |
  openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64`);
const hash = shell(`openssl x509 -in cert.pem -outform der | sha256sum | cut -d" " -f1`);

const viaProxy = "--proxy-server=http://127.0.0.1:3128";
// The site then uses HTTP/3 from the first request on, if QUIC is allowed.
const http3 = "--origin-to-force-quic-on=site.test:443,other.test:443";
const restricted = "disable_non_proxied_udp";
const proxied = {
  page: "http/1.1",
  websocket: "proxy",
  webTransport: "failed",
  stun: true,
  peers: "connected",
  turn: 2,
  names: ["turn.test"],
  stopped: "net::ERR_PROXY_CONNECTION_FAILED",
};
const noUdp = { ...proxied, stun: false, peers: "not connected" };
const direct = {
  page: "h3",
  websocket: "direct",
  webTransport: "ready",
  stun: true,
  peers: "connected",
  turn: 0,
  names: ["other.test", "site.test", "turn.test"],
  stopped: "h3",
};
const arms = [
  ["No proxy", { flags: [] }, direct],
  [
    "No proxy, policy QuicAllowed",
    { flags: [], policy: { QuicAllowed: false } },
    { ...direct, page: "http/1.1", stopped: "http/1.1" },
  ],
  ["Proxy, as in Lustret", {}, proxied],
  ["Proxy, --disable-quic", { flags: [viaProxy, "--disable-quic"] }, proxied],
  [
    "Proxy, --force-webrtc-ip-handling-policy",
    { flags: [viaProxy, `--force-webrtc-ip-handling-policy=${restricted}`] },
    proxied,
  ],
  [
    "Proxy, --webrtc-ip-handling-policy",
    { flags: [viaProxy, `--webrtc-ip-handling-policy=${restricted}`] },
    noUdp,
  ],
  [
    "Proxy, preference webrtc.ip_handling_policy",
    { preferences: { webrtc: { ip_handling_policy: restricted } } },
    noUdp,
  ],
  ["Proxy, policy WebRtcIPHandling", { policy: { WebRtcIPHandling: restricted } }, noUdp],
  [
    "Proxy except other.test, both policies",
    {
      flags: [viaProxy, "--proxy-bypass-list=other.test"],
      policy: { QuicAllowed: false, WebRtcIPHandling: restricted },
    },
    {
      ...noUdp,
      websocket: "direct",
      webTransport: "ready",
      names: ["other.test", "turn.test"],
    },
  ],
];

// These run in the page.
const protocol = () => performance.getEntriesByType("navigation")[0].nextHopProtocol;
const webTransport = `async () => {
  const value = Uint8Array.fromHex("${hash}");
  const transport = new WebTransport("https://other.test/", {
    serverCertificateHashes: [{ algorithm: "sha-256", value }],
  });
  transport.closed.catch(() => {});
  return transport.ready.then(() => "ready", () => "failed");
}`;
const webSocket = () =>
  new Promise((resolve) => {
    const socket = new WebSocket("wss://other.test/");
    socket.addEventListener("open", resolve);
    socket.addEventListener("error", resolve);
  });
// A silent STUN server and a TURN server over TCP and TLS that nobody runs.
const gather = async () => {
  const turn = ["turn:turn.test:3479?transport=tcp", "turns:turn.test:5349?transport=tcp"];
  const peer = new RTCPeerConnection({
    iceServers: [
      { urls: "stun:10.77.0.1:3478" },
      { urls: turn, username: "synthetic", credential: "synthetic" },
    ],
  });
  peer.createDataChannel("probe");
  await peer.setLocalDescription();
  await new Promise((resolve) => {
    setTimeout(resolve, 1200);
  });
  peer.close();
};
const peers = async () => {
  const [one, two] = [new RTCPeerConnection(), new RTCPeerConnection()];
  one.addEventListener("icecandidate", ({ candidate }) => two.addIceCandidate(candidate));
  two.addEventListener("icecandidate", ({ candidate }) => one.addIceCandidate(candidate));
  const { promise, resolve } = Promise.withResolvers();
  one.createDataChannel("probe").addEventListener("open", () => resolve("connected"));
  await one.setLocalDescription();
  await two.setRemoteDescription(one.localDescription);
  await two.setLocalDescription();
  await one.setRemoteDescription(two.localDescription);
  setTimeout(() => resolve("not connected"), 2000);
  return promise;
};
async function visit(chrome) {
  try {
    const page = await chrome.open("https://site.test/");
    return { page, used: await page.evaluate(protocol) };
  } catch (error) {
    return { used: error.message };
  }
}

async function serveSites() {
  const events = [];
  const server = spawn("/usr/bin/python3.13", ["-B", "/trial/server.py"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const seen = {};
  const [ready, stopped] = ["ready", "stopped"].map((kind) => {
    seen[kind] = Promise.withResolvers();
    return seen[kind].promise;
  });
  createInterface(server.stdout).on("line", (line) => {
    const event = JSON.parse(line);
    events.push(event);
    seen[event.kind]?.resolve();
  });
  await ready;
  return {
    events,
    async stopProxy() {
      server.stdin.write("stop\n");
      await stopped;
    },
    stop: () => server.kill(),
  };
}

const policies = "/etc/opt/chrome/policies/managed";
async function observe({ flags = [viaProxy], policy, preferences }) {
  rmSync("/work/profile", { recursive: true, force: true });
  rmSync(policies, { recursive: true, force: true });
  mkdirSync("/work/profile/Default", { recursive: true });
  mkdirSync(policies, { recursive: true });
  if (policy) writeFileSync(`${policies}/trial.json`, JSON.stringify(policy));
  if (preferences) writeFileSync("/work/profile/Default/Preferences", JSON.stringify(preferences));
  const sites = await serveSites();
  const chrome = await launch("/opt/google/chrome/chrome", "/work/profile", {
    key,
    flags: [http3, ...flags],
  });
  const { page, used } = await visit(chrome);
  const transport = await page.evaluate(webTransport);
  await page.evaluate(webSocket);
  await page.evaluate(gather);
  const connected = await page.evaluate(peers);
  const events = [...sites.events];
  const of = (kind) => events.filter((event) => event.kind === kind);
  await sites.stopProxy();
  const { used: stopped } = await visit(chrome);
  await chrome.close();
  sites.stop();
  return {
    page: used,
    websocket: of("websocket")[0]?.via,
    webTransport: transport,
    stun: of("stun").length > 0,
    peers: connected,
    turn: new Set(
      of("proxy")
        .map(({ target }) => target)
        .filter((target) => target.startsWith("turn.test:")),
    ).size,
    // Without a proxy Chrome also looks up some names of Google's services.
    names: [...new Set(of("dns").map(({ name }) => name))]
      .filter((name) => flags.includes(viaProxy) || name.endsWith(".test"))
      .toSorted(),
    stopped,
  };
}

async function runAll([arm, ...rest]) {
  if (!arm) return;
  const [name, setup, expected] = arm;
  const observed = await observe(setup);
  console.log(name, JSON.stringify(observed));
  assert.deepEqual(observed, expected, name);
  await runAll(rest);
}
await runAll(arms);
console.log("PASS");
