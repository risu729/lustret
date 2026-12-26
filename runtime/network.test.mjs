import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn, setTimeout as delay } from "node:timers/promises";
import { carry, connectSite, destination, lookup, publicAddress } from "./network.mjs";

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
const one = async () => ["1.2.3.4"];
function ask(to, connect, { headers = { upgrade: "websocket" }, find = one, log } = {}) {
  const url = new URL("http://network.lustret.internal/");
  url.searchParams.set("to", to);
  const route = { connect };
  const request = new Request(url, { headers });
  return connectSite(request, { route, blocked, find, log, waitUntil: assert.fail });
}

test("the log has the reason why a site was not reached, but not the site", async () => {
  const lines = [];
  const log = (...line) => lines.push(line);
  const shop = "shop.example.com:443";
  await ask("own.example.com:443", assert.fail, { log });
  await ask(shop, assert.fail, { log, find: fail });
  await ask(shop, assert.fail, { log, find: async () => [] });
  await ask(shop, assert.fail, { log, find: async () => ["10.0.0.1"] });
  await ask(shop, fail, { log });
  const reasons = ["refused name", "name lookup", "no address", "private address", "connection"];
  assert.deepEqual(
    lines,
    reasons.map((reason) => ["site not reached", { reason }]),
  );
});

test("a refusal and an unreachable site differ", async () => {
  const unasked = { find: assert.fail };
  assert.equal((await ask("own.example.com:443", assert.fail, unasked)).status, 403);
  assert.equal((await ask("shop.example.com:443", assert.fail, { headers: {} })).status, 426);
  let closed = 0;
  const asked = [];
  const { status } = await ask("shop.example.com:443", (address) => {
    asked.push(address);
    return { opened: Promise.reject(new Error("synthetic")), close: async () => closed++ };
  });
  assert.deepEqual([status, asked, closed], [502, ["1.2.3.4:443"], 1]);
  const thrown = await ask("shop.example.com:443", fail);
  assert.equal(thrown.status, 502);
});

test("only addresses on the Internet count as public", () => {
  for (const [text, address] of [
    ["1.2.3.4", "1.2.3.4"],
    ["104.16.124.96", "104.16.124.96"],
    ["::ffff:1.2.3.4", "1.2.3.4"],
    ["2606:4700:0:0::6810:7c60", "[2606:4700::6810:7c60]"],
  ])
    assert.equal(publicAddress(text), address);
  for (const text of [
    "0.0.0.0",
    "10.1.0.10",
    "100.64.0.1",
    "100.96.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "224.0.0.1",
    "255.255.255.255",
    "172.64.128.1",
    "172.64.143.255",
    "::",
    "::1",
    "::ffff:10.1.0.10",
    "::ffff:a01:a",
    "::10.1.0.10",
    "64:ff9b::a01:a",
    "2002:a01:a::1",
    "2001:0:a01:a::1",
    "fe80::1",
    "fe80::1%eth0",
    "fec0::1",
    "fd00::1",
    "ff02::1",
    "2606:4700:cf1:1000::1",
    "2606:4700:cf1:4000::1",
    "",
    "shop.example.com",
    "1.2.3.4:22",
    "1.2.3.4 10.1.0.10",
    undefined,
  ])
    assert.equal(publicAddress(text), null, text);
});

test("a connection goes to a checked address, never to the name", async () => {
  const asked = [];
  const refuse = (address) => {
    asked.push(address);
    return { opened: Promise.reject(new Error("synthetic")), close: async () => {} };
  };
  const reach = async (found) => {
    asked.length = 0;
    const find = async (host) => {
      assert.equal(host, "shop.example.com");
      return found;
    };
    return [(await ask("shop.example.com:443", refuse, { find })).status, ...asked];
  };
  // A private address gets no attempt, also beside a public one.
  assert.deepEqual(await reach(["10.1.0.10"]), [403]);
  assert.deepEqual(await reach(["10.1.0.10", "1.2.3.4"]), [502, "1.2.3.4:443"]);
  // The next address gets its turn.
  assert.deepEqual(await reach(["1.2.3.4", "2606:4700::1"]), [
    502,
    "1.2.3.4:443",
    "[2606:4700::1]:443",
  ]);
  assert.deepEqual(await reach([]), [502]);
  // A name with many addresses gets only a few attempts.
  assert.equal((await reach(Array.from({ length: 50 }, () => "1.2.3.4"))).length, 4);
  assert.equal((await ask("shop.example.com:443", assert.fail, { find: fail })).status, 502);
});

const late = () => delay(200, ["1.2.3.4"]);
const two = async () => ["1.2.3.4", "1.2.3.5"];
test("a silent address leaves time for the next one", async (t) => {
  // Every limit runs a hundred times faster.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => timeout(ms / 100));
  const asked = [];
  let closed = 0;
  const connect = (address) => {
    asked.push(address);
    return { opened: new Promise(() => {}), close: async () => closed++ };
  };
  assert.equal((await ask("shop.example.com:443", connect, { find: two })).status, 502);
  assert.deepEqual([asked, closed], [["1.2.3.4:443", "1.2.3.5:443"], 2]);
  // Here the lookup takes all the time.
  assert.equal((await ask("shop.example.com:443", assert.fail, { find: late })).status, 502);
});

test("without a route not even the name leaves the Worker", async () => {
  const request = new Request("http://network.lustret.internal/?to=shop.example.com:443", {
    headers: { upgrade: "websocket" },
  });
  const { status } = await connectSite(request, { blocked, find: assert.fail });
  assert.equal(status, 502);
});

test("a lookup reads the addresses behind aliases", async (t) => {
  const asked = [];
  let answers = {};
  t.mock.method(globalThis, "fetch", async (url, init) => {
    asked.push(url);
    assert.equal(init.headers.accept, "application/dns-json");
    const answer = answers[new URL(url).searchParams.get("type")];
    return answer ? Response.json(answer) : new Response(null, { status: 500 });
  });
  const { signal } = new AbortController();
  const alias = { type: 5, data: "cdn.example.net." };
  answers = { A: { Answer: [alias, { type: 1, data: "1.2.3.4" }] } };
  assert.deepEqual(await lookup("shop.example.com", signal), ["1.2.3.4"]);
  assert.deepEqual(asked, ["https://cloudflare-dns.com/dns-query?name=shop.example.com&type=A"]);
  answers = { A: { Answer: [alias] }, AAAA: { Answer: [{ type: 28, data: "2606:4700::1" }] } };
  assert.deepEqual(await lookup("shop.example.com", signal), ["2606:4700::1"]);
  answers = { A: { Status: 3 }, AAAA: { Status: 3 } };
  assert.deepEqual(await lookup("shop.example.com", signal), []);
  answers = {};
  await assert.rejects(lookup("shop.example.com", signal), /answered 500/u);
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

test("a site that stops reading is dropped after the guest has left", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const link = setup({ take: () => new Promise(() => {}), limit: 30 });
  link.message(data(3));
  link.socket.dispatchEvent(new Event("close"));
  t.mock.timers.tick(29);
  await turn();
  assert.equal(link.closed(), false);
  t.mock.timers.tick(1);
  await turn();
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
