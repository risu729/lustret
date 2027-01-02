import assert from "node:assert/strict";
import { setImmediate as turn, setTimeout as delay } from "node:timers/promises";
import { test, vi } from "vitest";
import { carry, connectSite } from "./network.ts";

const window = 256 << 10;

type Link = Parameters<typeof carry>[1];
function fail() {
  throw new Error("synthetic");
}
const shop = "shop.example.com:443";
interface Ask {
  headers?: HeadersInit;
  log?: (...line: unknown[]) => void;
  route?: undefined;
}
function ask(to, connect, { headers = { upgrade: "websocket" }, ...more }: Ask = {}) {
  const url = new URL("http://network.lustret.internal/");
  if (to !== null) url.searchParams.set("to", to);
  const request = new Request(url, { headers });
  return connectSite(request, { route: { connect }, waitUntil: () => assert.fail(), ...more });
}
const refused = () => ({ opened: Promise.reject(new Error("synthetic")), close: async () => {} });

test("the route gets each destination once and as Chrome named it", async () => {
  for (const to of [shop, "Shop.Example.com.:8443", "192.168.0.10:80", "[2606:4700::1]:443"]) {
    const asked = [];
    const connect = (address) => {
      asked.push(address);
      return refused();
    };
    // oxlint-disable-next-line no-await-in-loop -- One connection after another.
    assert.deepEqual([(await ask(to, connect)).status, asked], [502, [to]]);
  }
});

test("a site that is not reached is closed and logged without its name", async () => {
  const lines = [];
  const log = (...line) => lines.push(line);
  let closed = 0;
  const connect = () => ({ ...refused(), close: async () => closed++ });
  assert.equal((await ask(shop, connect, { log })).status, 502);
  assert.equal(closed, 1);
  // The binding refuses some destinations at once.
  assert.equal((await ask(null, fail, { log })).status, 502);
  assert.equal((await ask(shop, assert.fail, { log, route: undefined })).status, 502);
  assert.equal((await ask(shop, assert.fail, { log, headers: {} })).status, 426);
  assert.deepEqual(lines, [
    ["site not reached", { reason: "connection" }],
    ["site not reached", { reason: "connection" }],
    ["site not reached", { reason: "no route", error: true }],
  ]);
});

test("a silent site is given up", async () => {
  // The limit runs a hundred times faster.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms / 100));
  let closed = 0;
  const connect = () => ({ opened: new Promise(() => {}), close: async () => closed++ });
  // The timer of the limit alone does not keep the test running.
  const [{ status }] = await Promise.all([ask(shop, connect), delay(300)]);
  assert.deepEqual([status, closed], [502, 1]);
});

// Both ends in memory. The site takes a write only when a test lets it.
interface Setup {
  take?: () => Promise<unknown>;
  limit?: number;
}
function setup({ take = async () => {}, limit }: Setup = {}) {
  const sent = [];
  const written = [];
  const codes = [];
  let site;
  let closed = false;
  const socket = Object.assign(new EventTarget(), {
    send: (data) => sent.push(data),
    close: (code) => codes.push(code),
  });
  const connection = {
    readable: new ReadableStream({
      start(controller) {
        site = controller;
      },
    }),
    writable: new WritableStream({
      async write(chunk) {
        await take();
        written.push(chunk.byteLength);
      },
    }),
    async close() {
      closed = true;
      // A closed connection also ends what a reader waits for.
      try {
        site.close();
      } catch {}
    },
  };
  const message = (data) => socket.dispatchEvent(Object.assign(new Event("message"), { data }));
  const done = carry(socket as unknown as WebSocket, connection as unknown as Link, limit);
  return { sent, written, codes, site, socket, message, done, closed: () => closed };
}
const settle = () => delay(20);
const data = (length) => new Uint8Array(length).buffer;

test("bytes pass both ways and a site's end closes the socket", async () => {
  const link = setup();
  link.message(data(10));
  link.site.enqueue(new Uint8Array(20));
  await settle();
  assert.deepEqual(link.written, [10]);
  assert.deepEqual(
    link.sent.map((item) => item.byteLength ?? item).toSorted(),
    ["10", 20].toSorted(),
  );
  link.site.close();
  await link.done;
  assert.deepEqual(link.codes, [1000]);
  assert.equal(link.closed(), true);
});

test("a slow guest stops the site at the window", async () => {
  const link = setup();
  for (let i = 0; i < 5; i++) link.site.enqueue(new Uint8Array(window / 4));
  await settle();
  assert.equal(link.sent.length, 4);
  link.message(String(window / 4));
  await settle();
  assert.equal(link.sent.length, 5);
  link.socket.dispatchEvent(new Event("close"));
  await link.done;
});

test("a guest that ignores the window loses the connection", async () => {
  const stuck = Promise.withResolvers<void>();
  const link = setup({ take: () => stuck.promise });
  link.message(data(window));
  await settle();
  assert.deepEqual(link.sent, []);
  link.message(data(1));
  stuck.resolve();
  await link.done;
  assert.deepEqual(link.codes, [1011]);
  assert.deepEqual(link.written, [window]);
});

test("the guest's last bytes reach the site before the end", async () => {
  const slow = Promise.withResolvers<void>();
  const link = setup({ take: () => slow.promise });
  link.message(data(3));
  link.message(data(4));
  link.socket.dispatchEvent(new Event("close"));
  await settle();
  assert.equal(link.closed(), false);
  slow.resolve();
  await link.done;
  assert.deepEqual(link.written, [3, 4]);
  assert.equal(link.closed(), true);
});

test("a failed site connection reports an error", async () => {
  const link = setup();
  link.site.error(new Error("synthetic"));
  await link.done;
  assert.deepEqual(link.codes, [1011]);
});

async function widen(text) {
  const link = setup();
  link.site.enqueue(new Uint8Array(100));
  await settle();
  link.message(text);
  await link.done;
  assert.deepEqual(link.codes, [1011], text);
}

test("a guest cannot widen the window", async () => {
  await Promise.all(["101", "1e2", "-1", "0", "", " 5", "9".repeat(400)].map(widen));
});

test("many small messages do not pile up", async () => {
  const stuck = Promise.withResolvers<void>();
  const link = setup({ take: () => stuck.promise });
  for (let i = 0; i < 1024; i++) link.message(data(1));
  await settle();
  assert.deepEqual(link.codes, []);
  link.message(data(1));
  stuck.resolve();
  await link.done;
  assert.deepEqual(link.codes, [1011]);
  const empty = setup();
  empty.message(data(0));
  await empty.done;
  assert.deepEqual(empty.codes, [1011]);
});

test("a site that stops reading is dropped after the guest has left", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const link = setup({ take: () => new Promise(() => {}), limit: 30 });
  link.message(data(3));
  link.socket.dispatchEvent(new Event("close"));
  vi.advanceTimersByTime(29);
  await turn();
  assert.equal(link.closed(), false);
  vi.advanceTimersByTime(1);
  await turn();
  assert.equal(link.closed(), true);
});

test("one isolate holds a limited number of connections", async () => {
  const opening = Promise.withResolvers<void>();
  const connect = () => ({ opened: opening.promise, close: async () => {} });
  const held = Array.from({ length: 200 }, () => ask(shop, connect));
  assert.equal((await ask(shop, assert.fail)).status, 503);
  opening.reject(new Error("synthetic"));
  assert.deepEqual(new Set((await Promise.all(held)).map(({ status }) => status)), new Set([502]));
  assert.equal((await ask(shop, fail)).status, 502);
});
