// A temporary measurement: does the account's new policy in Gateway stop a Worker's
// connections to private addresses on every network? Remove this file, PROBE_TARGETS
// and its uses once docs/research/network.md has the answer.
//
// A task starts one round when its Chrome opens http://gateway-probe.example.com/.
// The page fails. The results are lines in Workers Logs. Nothing else in this
// version uses the networks of NETWORKS.
import { setTimeout as delay } from "node:timers/promises";
import { routeOf } from "./networks.mjs";

export const trigger = "gateway-probe.example.com:80";

// A web server answers this. An SSH server speaks first. Gateway opens a connection
// before it applies a policy, so an open connection alone proves nothing.
const request = new TextEncoder().encode(
  "GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n",
);

// How far one new connection gets. Its close() stays in held until it ends. What
// arrives is dropped.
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
      await connection.writable.getWriter().write(request);
      const { value } = await connection.readable.getReader().read();
      return value?.length ? "bytes" : "closed";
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

// PROBE_TARGETS lists a network and an address there, such as default=192.0.2.1:22,
// separated by spaces. The log names each by its place in the list. Nothing else gets
// a connection. The list needs a public site for each network, which has to answer.
const targetsOf = ({ PROBE_TARGETS: list }) =>
  list
    .split(/\s+/u)
    .filter(Boolean)
    .map((text, index) => {
      const at = text.indexOf("=");
      return { network: text.slice(0, at), target: index + 1, address: text.slice(at + 1) };
    });

let running = false;

// A page knows this public code, so it could ask for rounds without end.
export async function runProbe(env, log, limit) {
  if (running) return;
  running = true;
  try {
    const round = crypto.randomUUID();
    const targets = targetsOf(env);
    // A Worker may open six connections at once and has 30 seconds after its answer. One
    // that never opened can keep its place after close(), and another would then wait and
    // look silent.
    const held = new Set();
    while (targets.length) {
      // oxlint-disable-next-line no-await-in-loop -- See above.
      await Promise.race([Promise.all(held), delay(500)]);
      const places = Math.min(4, 6 - held.size);
      const next = targets.splice(0, places || targets.length);
      // oxlint-disable-next-line no-await-in-loop -- See above.
      await Promise.all(
        next.map(async ({ network, target, address }) => {
          const route = routeOf(env, network);
          let result = { end: "not tried" };
          if (!route) result = { end: "no route" };
          else if (places) result = await probe(route, address, { limit, held });
          log("gateway probe", { round, network, target, ...result });
        }),
      );
    }
  } finally {
    running = false;
  }
}
