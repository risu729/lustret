import { setTimeout as sleep } from "node:timers/promises";
import { type Executor, openScreen } from "./guest.ts";

const port = 8082;
const startLimit = 15_000;
const endLimit = 5000;
const poll = 200;
// Selkies closes a connection that starts less than half a second after the last
// one from the same address, and all of them come from this object.
const spacing = 750;
const dialog = /^[0-9a-f]{32}$/u;
// A page shows one at a time. The guest could send anything.
const dialogLimit = 100;
const ignore = () => {};
const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
// The page then sends no compressed messages, which inputOf could not read.
const compression = "_gz,1";

/** One message between the page and Selkies. */
export type Message = string | ArrayBuffer | Blob;
// What of Selkies' messages from the page is input of its owner. The others are
// receipts, settings and the clipboard, which the page sends by itself. A move
// without a pressed button changes no page.
// https://docs.linuxserver.io/selkies/developer-guide/protocol/
export const passes = (message: Message) => message !== compression;
export function inputOf(message: Message) {
  if (typeof message !== "string") return null;
  const [verb, ...rest] = message.split(",", 5);
  switch (verb) {
    case "m":
    case "m2":
      return { acted: rest[2] !== "0", typed: false };
    case "kd":
      // Keysyms from 0xff00 are keys without a character.
      return { acted: true, typed: Number(rest[0]) < 0xff00 || Number(rest[0]) > 0xffff };
    case "co":
      return { acted: true, typed: true };
    default:
      return null;
  }
}

// All that a page has to send to see the screen. Selkies itself accepts no input
// either from a page that only looks.
const looking = new Set(["SETTINGS", "START_VIDEO", "STOP_VIDEO", "REQUEST_KEYFRAME", "_still"]);
export const watches = (message: Message) =>
  typeof message === "string" && looking.has(/^\w*/u.exec(message)?.[0] ?? "");

// The files that Selkies moves for a page that acts. The public side decides
// which requests it passes on.
export const movesFiles = (path: string) => /^\/api\/(?:files|file-|upload)/u.test(path);

/** What a page sends with a request about files. */
export interface Sent {
  method: string;
  headers: Record<string, string>;
  body: ReadableStream | null;
}
// Selkies slows an upload down when its connection to the page answers late, so
// that the picture keeps moving. Through a Worker those answers always vary, and
// 64 MiB then took over three minutes. It leaves an upload alone that comes
// through a proxy without a length. A broken one then ends like a complete one, so
// this is only for a file whose size Selkies knows from a header.
export function unhurried({ headers, body, ...sent }: Sent): Sent {
  if (!body || !("x-upload-total" in headers)) return { ...sent, headers, body };
  return {
    ...sent,
    headers: { ...headers, via: "1.1 lustret" },
    body: body.pipeThrough(new TransformStream()),
  };
}

// What comes first, or false after this time. No timer is left behind.
async function within(time: number, ...works: Promise<boolean>[]) {
  const over = new AbortController();
  const late = sleep(time, false, { ref: false, signal: over.signal });
  try {
    return await Promise.race([...works, late]);
  } finally {
    over.abort();
  }
}

export type Desk = NonNullable<Awaited<ReturnType<typeof openDesk>>>;
interface Options {
  container: Executor & Pick<Container, "getTcpPort">;
  signal: AbortSignal;
  limit?: number;
}
export interface Asked {
  method?: string;
  headers?: Record<string, string>;
  body?: ReadableStream | string | null;
}
// Start Selkies in the container of a browser. Resolves to null if it does not
// start, and fails if it might still run. ask passes on one request with a
// password that only this side knows, and only with act can that page act.
// closing aborts once the screen has to end, and ended resolves if Selkies ends
// by itself. ask rejects once its own signal aborts, too. tell gets what Selkies
// says to a page that acts.
export async function openDesk({ container, signal, limit = startLimit }: Options) {
  const passwords = { act: secret(), look: secret() };
  const stopping = new AbortController();
  const closing = AbortSignal.any([signal, stopping.signal]);
  // A lost exec says nothing about the process.
  const exited = openScreen(container, passwords, closing)
    .then(({ exitCode }) => exitCode)
    .then(
      () => true,
      () => false,
    );
  const guest = container.getTcpPort(port);
  const request = (
    path: string,
    until: AbortSignal,
    { password = passwords.look, headers, ...init }: Asked & { password?: string } = {},
  ) => {
    const sent = new Headers(headers);
    sent.set("Authorization", `Basic ${btoa(`lustret:${password}`)}`);
    return guest.fetch(`http://desk.internal${path}`, {
      ...init,
      headers: sent,
      redirect: "manual",
      signal: until,
    });
  };
  // The file dialogs of Chrome that wait for an answer of the owner. They would
  // wait for ever without Selkies, and with them every later one of that page.
  const dialogs = new Set<string>();
  function tell(message: Message) {
    if (typeof message !== "string" || !message.includes('"file_dialog"')) return;
    let told: { event?: unknown; id?: unknown };
    try {
      told = Object(JSON.parse(message));
    } catch {
      return;
    }
    const { event, id } = told;
    if (typeof id !== "string" || !dialog.test(id)) return;
    if (event === "ask" && dialogs.size < dialogLimit) dialogs.add(id);
    if (event === "closed") dialogs.delete(id);
  }
  async function cancel() {
    if (!dialogs.size) return;
    const answer = { method: "POST", body: '{"action":"cancel"}', password: passwords.act };
    const headers = { "Content-Type": "application/json" };
    const paths = [...dialogs].map((id) => `/api/file-dialog/${id}/answer`);
    const patience = AbortSignal.timeout(1000);
    const answers = paths.map(async (path) => {
      const { body } = await request(path, patience, { ...answer, headers });
      await body?.cancel();
    });
    await Promise.allSettled(answers);
    // Selkies tells Chrome right after its answer.
    await sleep(poll);
  }
  let next = 0;
  async function ask(
    path: string,
    { act = false, signal: until, ...init }: Asked & { act?: boolean; signal?: AbortSignal } = {},
  ) {
    if (init.headers?.["Upgrade"]) {
      const wait = Math.max(0, next - Date.now());
      next = Date.now() + wait + spacing;
      await sleep(wait);
    }
    const ends = until ? AbortSignal.any([closing, until]) : closing;
    return request(path, ends, { ...init, password: act ? passwords.act : passwords.look });
  }
  // Selkies answers this path without the password too.
  async function silent() {
    const patience = AbortSignal.timeout(1000);
    try {
      const { body } = await request("/api/status", patience);
      await body?.cancel();
      return false;
    } catch {
      return !patience.aborted;
    }
  }
  // Resolves only if nothing can pass on input to the browser any more.
  async function end() {
    await cancel();
    stopping.abort();
    if (await within(endLimit, exited)) return;
    if (!(await silent())) throw new Error("Unconfirmed end of the desk");
  }
  async function listening(): Promise<boolean> {
    const answer = await ask("/").catch(ignore);
    await answer?.body?.cancel();
    if (answer?.ok) return true;
    closing.throwIfAborted();
    await sleep(poll);
    return listening();
  }
  const ready = await within(
    limit,
    listening(),
    exited.then(() => false),
  ).catch(ignore);
  const ended = exited.then((known) => known || new Promise(ignore));
  if (ready) return { ask, tell, end, closing, ended };
  await end();
  return null;
}

interface Joined {
  heard: (message: Message) => boolean;
  told: (message: Message) => void;
  until: number;
  closing: AbortSignal;
}
// Join the owner's page and Selkies until the login or the screen ends. heard
// gets every message of the page and tells whether it may pass. told gets every
// message of Selkies.
export function joinDesk(upstream: WebSocket, { heard, told, until, closing }: Joined) {
  const { 0: client, 1: server } = new WebSocketPair();
  const sides: [WebSocket, WebSocket] = [server, upstream];
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    clearTimeout(expiry);
    closing.removeEventListener("abort", close);
    for (const side of sides) {
      try {
        side.close(1000);
      } catch {
        // It has closed already.
      }
    }
  };
  for (const [from, to] of [sides, [upstream, server]] satisfies [WebSocket, WebSocket][]) {
    from.binaryType = "arraybuffer";
    from.accept();
    from.addEventListener("message", ({ data }) => {
      if (from === upstream) told(data);
      else if (!heard(data)) return;
      try {
        to.send(data);
      } catch {
        close();
      }
    });
    from.addEventListener("close", close);
    from.addEventListener("error", close);
  }
  expiry = setTimeout(close, Math.min(until - Date.now(), 2 ** 31 - 1));
  closing.addEventListener("abort", close, { once: true });
  if (closing.aborted) close();
  return new Response(null, { status: 101, webSocket: client });
}
