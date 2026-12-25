import { setTimeout as sleep } from "node:timers/promises";
import { openScreen } from "./guest.mjs";

const port = 8082;
const startLimit = 15_000;
const endLimit = 5000;
const poll = 200;
const ignore = () => {};
// The page then sends no compressed messages, which inputOf could not read.
const compression = "_gz,1";

// What of Selkies' messages from the page is input of its owner. The others are
// receipts, settings and the clipboard, which the page sends by itself. A move
// without a pressed button changes no page.
// https://docs.linuxserver.io/selkies/developer-guide/protocol/
export const passes = (message) => message !== compression;
export function inputOf(message) {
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

// Start Selkies in the container of a browser. Resolves to null if it does not
// start, and fails if it might still run. ask passes on one request with
// the password that only this side knows. closing aborts once the screen has to
// end, and ended resolves if Selkies ends by itself.
export async function openDesk({ container, signal, limit = startLimit }) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const password = Buffer.from(bytes).toString("hex");
  const authorization = `Basic ${btoa(`lustret:${password}`)}`;
  const stopping = new AbortController();
  const closing = AbortSignal.any([signal, stopping.signal]);
  // A lost exec says nothing about the process.
  const exited = openScreen(container, password, closing)
    .then(({ exitCode }) => exitCode)
    .then(
      () => true,
      () => false,
    );
  const guest = container.getTcpPort(port);
  const request = (path, headers, until) =>
    guest.fetch(`http://desk.internal${path}`, {
      headers: { ...headers, Authorization: authorization },
      redirect: "manual",
      signal: until,
    });
  const ask = (path, headers) => request(path, headers, closing);
  // Selkies answers this path without the password too.
  async function silent() {
    const patience = AbortSignal.timeout(1000);
    try {
      const { body } = await request("/api/status", {}, patience);
      await body?.cancel();
      return false;
    } catch {
      return !patience.aborted;
    }
  }
  // Resolves only if nothing can pass on input to the browser any more.
  async function end() {
    stopping.abort();
    if (await Promise.race([exited, sleep(endLimit, false, { ref: false })])) return;
    if (!(await silent())) throw new Error("Unconfirmed end of the desk");
  }
  async function listening() {
    const answer = await ask("/").catch(ignore);
    await answer?.body?.cancel();
    if (answer?.ok) return true;
    closing.throwIfAborted();
    await sleep(poll);
    return listening();
  }
  const late = sleep(limit, false, { ref: false });
  const ready = await Promise.race([listening(), exited.then(() => false), late]).catch(ignore);
  const ended = exited.then((known) => known || new Promise(ignore));
  if (ready) return { ask, end, closing, ended };
  await end();
  return null;
}

// Join the owner's page and Selkies until the login or the screen ends. heard
// gets every message of the page and tells whether it may pass.
export function joinDesk(upstream, { heard, until, closing }) {
  const { 0: client, 1: server } = new WebSocketPair();
  const sides = [server, upstream];
  let expiry;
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
  for (const [from, to] of [sides, sides.toReversed()]) {
    from.binaryType = "arraybuffer";
    from.accept();
    from.addEventListener("message", ({ data }) => {
      if (from === server && !heard(data)) return;
      try {
        to.send(data);
      } catch {
        close();
      }
    });
    from.addEventListener("close", close);
    from.addEventListener("error", close);
  }
  closing.addEventListener("abort", close, { once: true });
  if (closing.aborted) close();
  expiry = setTimeout(close, Math.min(until - Date.now(), 2 ** 31 - 1));
  return new Response(null, { status: 101, webSocket: client });
}
