import { setTimeout as sleep } from "node:timers/promises";
import { openScreen } from "./guest.mjs";

const port = 8082;
const startLimit = 15_000;
const poll = 200;
const ignore = () => {};

// What of Selkies' messages from the page is input of its owner. The others are
// receipts, settings and the clipboard, which the page sends by itself. A move
// without a pressed button changes no page.
// https://docs.linuxserver.io/selkies/developer-guide/protocol/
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

// Start Selkies in the container of a browser. ask passes on one request with
// the password that only this side knows.
export async function openDesk({ container, signal }) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const password = Buffer.from(bytes).toString("hex");
  const authorization = `Basic ${btoa(`lustret:${password}`)}`;
  const stopping = new AbortController();
  const until = AbortSignal.any([signal, stopping.signal]);
  const running = await openScreen(container, password, until);
  const ended = running.exitCode.then(ignore, ignore);
  const guest = container.getTcpPort(port);
  const ask = (path, headers = {}) =>
    guest.fetch(`http://desk.internal${path}`, {
      headers: { ...headers, Authorization: authorization },
      redirect: "manual",
      signal: until,
    });
  async function end() {
    stopping.abort();
    await ended;
  }
  async function listening(deadline) {
    const answer = await ask("/api/status").catch(ignore);
    await answer?.body?.cancel();
    if (answer?.ok) return;
    until.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("Unavailable desk");
    await sleep(poll);
    await listening(deadline);
  }
  try {
    const died = ended.then(() => {
      throw new Error("Unavailable desk");
    });
    died.catch(ignore);
    await Promise.race([died, listening(Date.now() + startLimit)]);
  } catch (error) {
    await end();
    throw error;
  }
  return { ask, end };
}

// Join the owner's page and Selkies. heard gets every message of the page.
export function joinDesk(upstream, { heard, until }) {
  const { 0: client, 1: server } = new WebSocketPair();
  const sides = [server, upstream];
  let expiry;
  const close = () => {
    clearTimeout(expiry);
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
      if (from === server) heard(data);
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
  return new Response(null, { status: 101, webSocket: client });
}
