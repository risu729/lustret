// Site connections of one guest. Its proxy opens a WebSocket for each and names
// the host. TLS stays between Chrome and the site.
// The proxy is guest/supervisor/network.go. It uses the same window.
const window = 1 << 20;
const patience = 15_000;

// Names that no public site has. The route may reach private networks, where
// some of them resolve.
const reserved = new Set(
  "alt arpa corp example home internal intranet invalid lan local localhost onion private test".split(
    " ",
  ),
);
const name = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/u;

// The address to connect to, or null for a refusal. blocked lists the owner's
// own hosts. A name there also covers every name below it.
export function destination(to, blocked) {
  const [, host, port] = /^([^:]{1,254}):(80|443)$/u.exec(to ?? "") ?? [];
  if (!host) return null;
  const plain = host.toLowerCase().replace(/\.$/u, "");
  const top = name.exec(plain)?.[1];
  if (!top || plain.length > 253 || reserved.has(top)) return null;
  const own = blocked.toLowerCase().split(/\s+/u).filter(Boolean);
  if (!own.length) throw new Error("No blocked hosts are configured");
  if (own.some((entry) => plain === entry || plain.endsWith(`.${entry}`))) return null;
  return `${plain}:${port}`;
}

// Copy bytes both ways until either side ends. A binary message holds data. A
// text message holds the number of bytes that its sender has passed on.
export async function carry(socket, connection) {
  const writer = connection.writable.getWriter();
  const ended = new AbortController();
  let waiting = 0;
  let sent = 0;
  let blocked = null;
  let closing = false;
  let code = 1000;
  // The guest's last bytes may still be on their way to the site.
  const finish = async () => {
    if (closing) return;
    closing = true;
    await writer.close().catch(() => {});
    ended.abort();
    blocked?.resolve();
    await connection.close().catch(() => {});
  };
  socket.addEventListener("message", async ({ data }) => {
    if (typeof data === "string") {
      sent -= Number(data);
      if (sent + blocked?.size <= window) blocked.resolve();
      return;
    }
    const { byteLength } = data;
    waiting += byteLength;
    try {
      if (waiting > window) throw new Error("Window exceeded");
      await writer.write(new Uint8Array(data));
      waiting -= byteLength;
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
  let connection;
  try {
    connection = route.connect(address);
    await opened(connection);
  } catch {
    connection?.close().catch(() => {});
    return new Response(null, { status: 502 });
  }
  const [client, server] = Object.values(new WebSocketPair());
  server.binaryType = "arraybuffer";
  server.accept();
  waitUntil(carry(server, connection));
  return new Response(null, { status: 101, webSocket: client });
}
