// A temporary measurement: does a Gateway network policy that names one virtual
// network apply to a Worker's connections through it? Remove this file, its binding
// and TRIAL_NETWORK once docs/research/network.md has the answer.
//
// A task starts one round when its Chrome opens http://gateway-trial.example.com/.
// http://shop.example.net.gateway-trial.example.com/ tries that one name instead,
// for example one with a hostname route. The page fails. The results are lines in
// Workers Logs.
import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import { destination, lookup, publicAddress } from "./network.mjs";

const trigger = /^(?:(.+)\.)?gateway-trial\.example\.com:80$/u;

// The policy blocks every address of dns.google on the trial network only. Quad9
// stays open there. The addresses go to the binding as they are: the checks for a
// usual connection would refuse them.
const services = {
  blocked: ["dns.google", "8.8.8.8", "8.8.4.4", "[2001:4860:4860::8888]", "[2001:4860:4860::8844]"],
  open: ["dns.quad9.net", "9.9.9.9", "149.112.112.112", "[2620:fe::fe]", "[2620:fe::9]"],
};
const kinds = ["name", "ipv4 1", "ipv4 2", "ipv6 1", "ipv6 2"];
const targets = kinds.flatMap((by, index) =>
  Object.entries(services).map(([policy, hosts]) => [policy, by, `${hosts[index]}:443`]),
);

// A TLS 1.2 ClientHello without a server name, made once with OpenSSL. Any server
// answers it with its part of the handshake. Gateway opens the connection to a site before
// it applies a policy, so an open connection alone proves nothing.
const hello = Buffer.from(
  "FgMBAIwBAACIAwNIQqolqWkJiO0X7RAqQi7F1ta5hc8Yt3d5gcJwuSgB+wAACMAswDDAK8AvAQAAV/8BAAEAAAsABAMAAQIACgAMAAoAHQAXAB4AGAAZACMAAAAWAAAAFwAAAA0AKgAoBAMFAwYDCAcICAgJCAoICwgECAUIBgQBBQEGAQMDAwEDAgQCBQIGAg==",
  "base64",
);

// How far one new connection gets. Only "handshake", the start of a TLS handshake
// from the site, is a success. Its close() stays in held until it ends.
export async function probe(route, address, { limit = 4000, held = new Set() } = {}) {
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
      if (!value?.length) return "closed";
      return value[0] === 22 ? "handshake" : "other bytes";
    } catch {
      return "failed";
    }
  };
  const end = await Promise.race([talk(), late.promise]);
  clearTimeout(timer);
  if (connection) {
    const closing = connection
      .close()
      .catch(() => {})
      .then(() => held.delete(closing));
    held.add(closing);
  }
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
  const attempts = chosen.flatMap((target) =>
    Object.entries(routes).map(([network, route]) => ({ target, network, route })),
  );
  // A Worker may open six connections at once and has 30 seconds after its answer. One
  // that never opened can keep its place after close(), and another would then wait and
  // look silent.
  const held = new Set();
  while (attempts.length) {
    // oxlint-disable-next-line no-await-in-loop -- See above.
    await Promise.race([Promise.all(held), delay(500)]);
    const places = Math.min(4, 6 - held.size);
    const next = attempts.splice(0, places || attempts.length);
    // oxlint-disable-next-line no-await-in-loop -- See above.
    await Promise.all(
      next.map(async ({ target: [policy, by, address], network, route }) => {
        const result = places ? await probe(route, address, { limit, held }) : { end: "not tried" };
        log("gateway trial", { round: id, network, policy, by, ...result });
      }),
    );
  }
}
