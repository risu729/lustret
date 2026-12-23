import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { carry, connectSite, destination } from "./network.mjs";

const window = 256 << 10;
const blocked = "own.example.com other.example.org";

test("only public names on the web ports are destinations", () => {
  for (const [to, address] of [
    ["shop.example.com:443", "shop.example.com:443"],
    ["Shop.Example.com.:80", "shop.example.com:80"],
    ["xn--r8jz45g.xn--q9jyb4c:443", "xn--r8jz45g.xn--q9jyb4c:443"],
    ["notown.example.com:443", "notown.example.com:443"],
    ["example.com:443", "example.com:443"],
    ["user.github.io:443", "user.github.io:443"],
  ])
    assert.equal(destination(to, blocked), address);
  for (const to of [
    null,
    "",
    "shop.example.com",
    "shop.example.com:22",
    "shop.example.com:443:443",
    "shop.example.com:443@own.example.com:443",
    "own.example.com:443",
    "OWN.example.com.:443",
    "a.b.own.example.com:443",
    "other.example.org:80",
    "localhost:80",
    "router:80",
    "printer.local:80",
    "db.internal:443",
    "nas.homelab:80",
    "localhost.localdomain:80",
    "db.prod.vpc:443",
    "co.uk.intra:443",
    "1.0.0.10.in-addr.arpa:443",
    "10.0.0.1:443",
    "192.0.2.1:80",
    "0x7f.1:80",
    "2130706433:80",
    "[::1]:443",
    "::1:443",
    "shop..example.com:443",
    "shop.example.com..:443",
    "shop.example.com/x:443",
    `${"a".repeat(64)}.example.com:443`,
    `${"a.".repeat(127)}com:443`,
  ])
    assert.equal(destination(to, blocked), null, to);
  // Without a list that can be understood nothing opens.
  for (const list of [
    "",
    " \n",
    "own.example.com,b.example.com",
    "https://own.example.com",
    "*.own.example.com",
    "own.example.com.",
    "own.example.com:443",
    "own.example.com Other.example.org",
  ])
    assert.throws(() => destination("shop.example.com:443", list), /BLOCKED_HOSTS/u, list);
});

function fail() {
  throw new Error("synthetic");
}
function ask(to, connect, headers = { upgrade: "websocket" }) {
  const url = new URL("http://network.lustret.internal/");
  url.searchParams.set("to", to);
  const route = { connect };
  return connectSite(new Request(url, { headers }), { route, blocked, waitUntil: assert.fail });
}

test("a refusal and an unreachable site differ", async () => {
  assert.equal((await ask("own.example.com:443", assert.fail)).status, 403);
  assert.equal((await ask("shop.example.com:443", assert.fail, {})).status, 426);
  let closed = 0;
  const asked = [];
  const { status } = await ask("shop.example.com:443", (address) => {
    asked.push(address);
    return { opened: Promise.reject(new Error("synthetic")), close: async () => closed++ };
  });
  assert.deepEqual([status, asked, closed], [502, ["shop.example.com:443"], 1]);
  const thrown = await ask("shop.example.com:443", fail);
  assert.equal(thrown.status, 502);
});

// Both ends in memory. The site takes a write only when a test lets it.
function setup({ take = async () => {}, limit } = {}) {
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
  const done = carry(socket, connection, limit);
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
  const stuck = Promise.withResolvers();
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
  const slow = Promise.withResolvers();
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
  const stuck = Promise.withResolvers();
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
  const link = setup({ take: () => new Promise(() => {}), limit: 30 });
  link.message(data(3));
  link.socket.dispatchEvent(new Event("close"));
  await settle();
  assert.equal(link.closed(), false);
  await delay(50);
  assert.equal(link.closed(), true);
});

test("one isolate holds a limited number of connections", async () => {
  const opening = Promise.withResolvers();
  const connect = () => ({ opened: opening.promise, close: async () => {} });
  const held = Array.from({ length: 200 }, () => ask("shop.example.com:443", connect));
  assert.equal((await ask("shop.example.com:443", assert.fail)).status, 503);
  opening.reject(new Error("synthetic"));
  assert.deepEqual(new Set((await Promise.all(held)).map(({ status }) => status)), new Set([502]));
  assert.equal((await ask("shop.example.com:443", fail)).status, 502);
});
