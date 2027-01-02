import type { Log } from "../mcp/log.ts";

// Site connections of a guest. Its proxy opens a WebSocket for each and names
// the host. TLS stays between Chrome and the site.
// The proxy is guest/supervisor/src/tunnel.rs. It uses the same window.
const window = 256 << 10;
const patience = 15_000;
// Everything in a guest can open connections and ignore the window. Together
// with it these limits keep the memory of one isolate below its 128 MB.
const connections = 200;
const messages = 1024;
let current = 0;
const ignore = () => {};

type Connection = Pick<Socket, "opened" | "readable" | "writable" | "close">;
/** A way to the sites. */
export interface Route {
  connect(address: string): Connection;
}

// Copy bytes both ways until either side ends. A binary message holds data. A
// text message holds the number of bytes that its sender has passed on.
export async function carry(socket: WebSocket, connection: Connection, limit = patience) {
  const writer = connection.writable.getWriter();
  const ended = new AbortController();
  let waiting = 0;
  let queued = 0;
  let sent = 0;
  let blocked: (PromiseWithResolvers<void> & { size: number }) | null = null;
  let closing = false;
  let code = 1000;
  // The guest's last bytes may still be on their way to the site. Do not wait
  // forever for a site that stopped reading.
  const finish = async () => {
    if (closing) return;
    closing = true;
    const late = Promise.withResolvers<void>();
    const timer = setTimeout(() => late.resolve(), limit);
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
        if (blocked && sent + blocked.size <= window) blocked.resolve();
        return;
      }
      const { byteLength } = data as ArrayBuffer;
      waiting += byteLength;
      queued++;
      if (!byteLength || waiting > window || queued > messages) throw new Error("Window exceeded");
      await writer.write(new Uint8Array(data as ArrayBuffer));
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
  const guest = new WritableStream<Uint8Array>({
    async write(chunk) {
      const size = chunk.byteLength;
      if (sent + size > window) {
        blocked = { ...Promise.withResolvers<void>(), size };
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

async function opened(connection: Connection, signal: AbortSignal) {
  const { promise, reject } = Promise.withResolvers<never>();
  const expire = () => reject(signal.reason);
  signal.addEventListener("abort", expire, { once: true });
  try {
    await Promise.race([connection.opened, promise]);
  } finally {
    signal.removeEventListener("abort", expire);
  }
}

interface Options {
  route: Route | undefined;
  waitUntil: (work: Promise<unknown>) => void;
  log?: Log;
}
// Answer one request of the guest's proxy. Only a connected site gets a
// WebSocket, so Chrome can tell an unreachable site from a connected one.
//
// route gets the name as Chrome gave it, so Gateway resolves it, applies the
// account's hostname routes and refuses private addresses. Nothing here does.
//
// log notes why a site was not reached, but never which one.
export async function connectSite(request: Request, { route, waitUntil, log = ignore }: Options) {
  if (request.headers.get("upgrade") !== "websocket") return new Response(null, { status: 426 });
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
  let connection: Connection | undefined;
  try {
    connection = route.connect(new URL(request.url).searchParams.get("to") ?? "");
    await opened(connection, AbortSignal.timeout(patience));
  } catch {
    connection?.close().catch(ignore);
    leave();
    log("site not reached", { reason: "connection" });
    return new Response(null, { status: 502 });
  }
  const { 0: client, 1: server } = new WebSocketPair();
  server.binaryType = "arraybuffer";
  server.accept();
  waitUntil(carry(server, connection).finally(leave));
  return new Response(null, { status: 101, webSocket: client });
}
