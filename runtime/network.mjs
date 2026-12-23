import { parse } from "tldts";

// Site connections of a guest. Its proxy opens a WebSocket for each and names
// the host. TLS stays between Chrome and the site.
// The proxy is guest/supervisor/network.go. It uses the same window.
const window = 256 << 10;
const patience = 15_000;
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

async function opened(connection) {
  const late = AbortSignal.timeout(patience);
  const expired = new Promise((_, reject) => {
    late.addEventListener("abort", () => reject(late.reason), { once: true });
  });
  await Promise.race([connection.opened, expired]);
}

// Answer one request of the guest's proxy. Only a connected site gets a
// WebSocket, so Chrome can tell an unreachable site from a connected one.
export async function connectSite(request, { route, blocked, waitUntil }) {
  if (request.headers.get("upgrade") !== "websocket") return new Response(null, { status: 426 });
  const address = destination(new URL(request.url).searchParams.get("to"), blocked);
  if (!address) return new Response(null, { status: 403 });
  if (current >= connections) return new Response(null, { status: 503 });
  current++;
  const leave = () => {
    current--;
  };
  let connection;
  try {
    connection = route.connect(address);
    await opened(connection);
  } catch {
    leave();
    connection?.close().catch(ignore);
    return new Response(null, { status: 502 });
  }
  const [client, server] = Object.values(new WebSocketPair());
  server.binaryType = "arraybuffer";
  server.accept();
  waitUntil(carry(server, connection).finally(leave));
  return new Response(null, { status: 101, webSocket: client });
}
