// A temporary measurement: does a Gateway network policy that names one virtual
// network apply to a Worker's connections through it? Remove this file, its binding
// and TRIAL_NETWORK once docs/research/network.md has the answer.
//
// A task starts one round when its Chrome opens http://gateway-trial.example.com/.
// http://shop.example.net.gateway-trial.example.com/ tries that one name instead,
// for example one with a hostname route. The page fails. The results are lines in
// Workers Logs.
import { Buffer } from "node:buffer";
import { destination, lookup, publicAddress } from "./network.mjs";

const trigger = /^(?:(.+)\.)?gateway-trial\.example\.com:80$/u;

// The policy blocks the addresses of dns.google on the trial network only. Quad9
// stays open there.
const targets = [
  ["blocked", "name", "dns.google:443"],
  ["blocked", "ipv4", "8.8.8.8:443"],
  ["blocked", "ipv6", "[2001:4860:4860::8888]:443"],
  ["open", "name", "dns.quad9.net:443"],
  ["open", "ipv4", "9.9.9.9:443"],
  ["open", "ipv6", "[2620:fe::fe]:443"],
];

// A TLS 1.2 ClientHello without a server name, made once with OpenSSL. Any server
// answers it, at least with an alert. Gateway opens the connection to a site before
// it applies a policy, so an open connection alone proves nothing.
const hello = Buffer.from(
  "FgMBAIwBAACIAwNIQqolqWkJiO0X7RAqQi7F1ta5hc8Yt3d5gcJwuSgB+wAACMAswDDAK8AvAQAAV/8BAAEAAAsABAMAAQIACgAMAAoAHQAXAB4AGAAZACMAAAAWAAAAFwAAAA0AKgAoBAMFAwYDCAcICAgJCAoICwgECAUIBgQBBQEGAQMDAwEDAgQCBQIGAg==",
  "base64",
);

// How far one new connection gets: "answered" is the only success.
export async function probe(route, address, limit = 4000) {
  const startedAt = Date.now();
  let opened = false;
  let connection;
  const late = Promise.withResolvers();
  const timer = setTimeout(late.resolve, limit, "silent");
  const talk = async () => {
    try {
      connection = route.connect(address);
      await connection.opened;
      opened = true;
      const writer = connection.writable.getWriter();
      await writer.write(hello);
      const { value } = await connection.readable.getReader().read();
      return value?.length ? "answered" : "closed";
    } catch {
      return "failed";
    }
  };
  const end = await Promise.race([talk(), late.promise]);
  clearTimeout(timer);
  connection?.close().catch(() => {});
  return { opened, end, ms: Date.now() - startedAt };
}

// The connections that a request of the guest asks for, or null for a usual one.
export function requested(to, blocked) {
  const site = destination(to, blocked);
  const [asked, name] = trigger.exec(site ?? "") ?? [];
  if (!asked) return null;
  if (!name) return targets;
  const address = destination(`${name}:443`, blocked);
  return address ? [["asked", "name", address]] : [];
}

let running = false;

// A page knows this public code, so it could ask for rounds without end, or for a
// name that points into a private network.
export async function runTrial(chosen, routes, log, { limit, find = lookup } = {}) {
  if (running) return;
  running = true;
  try {
    for (const [policy, , address] of chosen)
      if (policy === "asked") {
        // oxlint-disable-next-line no-await-in-loop -- There is only one.
        const found = await find(address.replace(/:443$/u, ""), AbortSignal.timeout(4000));
        if (!found.length || !found.every(publicAddress)) return;
      }
    await round(chosen, routes, log, limit);
  } finally {
    running = false;
  }
}

async function round(chosen, routes, log, limit) {
  const id = crypto.randomUUID();
  // A Worker has few connections at once and 30 seconds after its answer.
  for (const [policy, by, address] of chosen)
    // oxlint-disable-next-line no-await-in-loop -- See above.
    await Promise.all(
      Object.entries(routes).map(async ([network, route]) => {
        const result = await probe(route, address, limit);
        log("gateway trial", { round: id, network, policy, by, ...result });
      }),
    );
}
