import ipaddr from "ipaddr.js";
import { parse } from "tldts";

// Site connections of a guest. Its proxy opens a WebSocket for each and names
// the host. TLS stays between Chrome and the site.
// The proxy is guest/supervisor/src/tunnel.rs. It uses the same window.
const window = 256 << 10;
const patience = 15_000;
// A name's owner chooses how many addresses it has.
const attempts = 3;
// Everything in a guest can open connections and ignore the window. Together
// with it these limits keep the memory of one isolate below its 128 MB.
const connections = 200;
const messages = 1024;
let current = 0;
const ignore = () => {};

const name = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

// The route may also reach private networks, where names with other endings
// resolve. The list of public endings contains .arpa and .onion too.
function publicName(host) {
  return (
    host.length <= 253 &&
    name.test(host) &&
    !/\.(?:arpa|onion)$/u.test(host) &&
    parse(host).isIcann === true
  );
}

// The address to connect to, or null for a refusal. blocked lists the owner's
// own hosts. A name there also covers every name below it.
export function destination(to, blocked) {
  const own = blocked.split(/\s+/u).filter(Boolean);
  if (!own.length || !own.every((entry) => name.test(entry)))
    throw new Error("BLOCKED_HOSTS must list lowercase host names separated by spaces");
  const [, host, port] = /^([^:]{1,254}):(80|443)$/u.exec(to ?? "") ?? [];
  const plain = host?.toLowerCase().replace(/\.$/u, "") ?? "";
  if (!publicName(plain)) return null;
  if (own.some((entry) => plain === entry || plain.endsWith(`.${entry}`))) return null;
  return `${plain}:${port}`;
}

const internet = ipaddr.parseCIDR("2000::/3");
// Cloudflare gives these to devices and to names with a route into a tunnel.
const reserved = ["172.64.128.0/20", "2606:4700:cf1::/48"].map((range) => ipaddr.parseCIDR(range));

// The address in the form to connect to, or null if it is not on the Internet.
export function publicAddress(text) {
  if (!ipaddr.isValid(text)) return null;
  const address = ipaddr.process(text);
  const six = address.kind() === "ipv6";
  if (address.range() !== "unicast" || (six && !address.match(internet))) return null;
  if (reserved.some(([base, bits]) => base.kind() === address.kind() && address.match(base, bits)))
    return null;
  return six ? `[${address}]` : String(address);
}

async function records(host, kind, type, signal) {
  const url = `https://cloudflare-dns.com/dns-query?name=${host}&type=${kind}`;
  const headers = { accept: "application/dns-json" };
  const reply = await fetch(url, { headers, redirect: "manual", signal });
  if (!reply.ok) throw new Error(`The DNS service answered ${reply.status}`);
  const { Answer: answers = [] } = await reply.json();
  // The list also holds the aliases on the way.
  return answers.filter((answer) => answer.type === type).map(({ data }) => data);
}

// The addresses of a name. IPv6 is only for a name without IPv4.
export async function lookup(host, signal) {
  const found = await records(host, "A", 1, signal);
  return found.length ? found : records(host, "AAAA", 28, signal);
}

// Copy bytes both ways until either side ends. A binary message holds data. A
// text message holds the number of bytes that its sender has passed on.
export async function carry(socket, connection, limit = patience) {
  const writer = connection.writable.getWriter();
  const ended = new AbortController();
  let waiting = 0;
  let queued = 0;
  let sent = 0;
  let blocked = null;
  let closing = false;
  let code = 1000;
  // The guest's last bytes may still be on their way to the site. Do not wait
  // forever for a site that stopped reading.
  const finish = async () => {
    if (closing) return;
    closing = true;
    const late = Promise.withResolvers();
    const timer = setTimeout(late.resolve, limit);
    await Promise.race([writer.close().catch(ignore), late.promise]);
    clearTimeout(timer);
    ended.abort();
    blocked?.resolve();
    // Neither call returns while such a site holds an earlier write.
    writer.abort().catch(ignore);
    connection.close().catch(ignore);
  };
  socket.addEventListener("message", async ({ data }) => {
    try {
      if (typeof data === "string") {
        const count = /^[1-9]\d{0,6}$/u.test(data) ? Number(data) : Infinity;
        if (count > sent) throw new Error("Wrong count");
        sent -= count;
        if (sent + blocked?.size <= window) blocked.resolve();
        return;
      }
      const { byteLength } = data;
      waiting += byteLength;
      queued++;
      if (!byteLength || waiting > window || queued > messages) throw new Error("Window exceeded");
      await writer.write(new Uint8Array(data));
      waiting -= byteLength;
      queued--;
      socket.send(String(byteLength));
    } catch {
      code = 1011;
      await finish();
    }
  });
  socket.addEventListener("close", finish);
  socket.addEventListener("error", finish);
  const guest = new WritableStream({
    async write(chunk) {
      const size = chunk.byteLength;
      if (sent + size > window) {
        blocked = { ...Promise.withResolvers(), size };
        await blocked.promise;
        blocked = null;
        ended.signal.throwIfAborted();
      }
      sent += size;
      socket.send(chunk);
    },
  });
  await connection.readable.pipeTo(guest, { signal: ended.signal }).catch(() => {
    code = 1011;
  });
  socket.close(code);
  await finish();
}

async function opened(connection, signal) {
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers();
  const expire = () => reject(signal.reason);
  signal.addEventListener("abort", expire, { once: true });
  try {
    await Promise.race([connection.opened, promise]);
  } finally {
    signal.removeEventListener("abort", expire);
  }
}

// Connect to the first address that accepts, or return null. They share the time,
// so a silent one does not use up the turn of the next.
async function reach(route, addresses, signal) {
  for (const address of addresses) {
    if (signal.aborted) break;
    const turn = AbortSignal.any([signal, AbortSignal.timeout(patience / addresses.length)]);
    let connection;
    try {
      connection = route.connect(address);
      // oxlint-disable-next-line no-await-in-loop -- The next one is only a fallback.
      await opened(connection, turn);
      return connection;
    } catch {
      connection?.close().catch(ignore);
    }
  }
  return null;
}

// Answer one request of the guest's proxy. Only a connected site gets a
// WebSocket, so Chrome can tell an unreachable site from a connected one.
//
// A public name can point into the owner's private networks, which the route also
// reaches. So connect to the checked address and not to the name, whose answer can
// change in between.
//
// log notes why a site was not reached, but never which one.
export async function connectSite(
  request,
  { route, blocked, waitUntil, find = lookup, log = ignore },
) {
  if (request.headers.get("upgrade") !== "websocket") return new Response(null, { status: 426 });
  const site = destination(new URL(request.url).searchParams.get("to"), blocked);
  if (!site) {
    log("site not reached", { reason: "refused name" });
    return new Response(null, { status: 403 });
  }
  // Without a route not even the name leaves the Worker.
  if (!route) {
    log("site not reached", { reason: "no route", error: true });
    return new Response(null, { status: 502 });
  }
  if (current >= connections) {
    log("site not reached", { reason: "too many connections" });
    return new Response(null, { status: 503 });
  }
  current++;
  const leave = () => {
    current--;
  };
  let connection = null;
  let refused = false;
  let reason = "name lookup";
  try {
    const signal = AbortSignal.timeout(patience);
    const [host, port] = site.split(":");
    const found = await find(host, signal);
    const addresses = found.map(publicAddress).filter(Boolean).slice(0, attempts);
    refused = found.length > 0 && addresses.length === 0;
    if (refused) reason = "private address";
    else reason = addresses.length ? "connection" : "no address";
    connection = await reach(
      route,
      addresses.map((address) => `${address}:${port}`),
      signal,
    );
  } catch {}
  if (!connection) {
    leave();
    log("site not reached", { reason });
    return new Response(null, { status: refused ? 403 : 502 });
  }
  const [client, server] = Object.values(new WebSocketPair());
  server.binaryType = "arraybuffer";
  server.accept();
  waitUntil(carry(server, connection).finally(leave));
  return new Response(null, { status: 101, webSocket: client });
}
