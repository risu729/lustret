import assert from "node:assert/strict";
import { test } from "node:test";
import { runScript } from "./script.mjs";

const unavailable = /Unavailable browser client/u;
const text = (value) => ({ type: "text", text: value });
const tab = (id, busy = false) => ({
  tab: id,
  title: "Synthetic",
  busy,
  url: "https://a.example/",
});

// Only browse is synthetic. answer gets each tool call and returns its result,
// or undefined for no answer. raw replaces the encoding of the script's reply.
function setup(answer, { raw = (line) => [line] } = {}) {
  const calls = [];
  const exit = Promise.withResolvers();
  let output;
  const print = (message, encode) => {
    for (const part of encode(JSON.stringify(message) + "\n"))
      output.enqueue(new TextEncoder().encode(part));
  };
  const container = {
    async exec(argv, options) {
      assert.deepEqual(argv.slice(-2), ["/opt/lustret/role", "browse"]);
      assert.equal(options.user, "0:0");
      return {
        exitCode: exit.promise,
        stdout: new ReadableStream({
          start(controller) {
            output = controller;
          },
        }),
        stdin: new WritableStream({
          async write(chunk) {
            const { id, method, params } = JSON.parse(new TextDecoder().decode(chunk));
            assert.match(JSON.stringify(params), /"_meta":\{[^}]*Version":"2026-07-28"/u);
            const call =
              method === "tools/call" ? [params.name, params.arguments] : [method, params];
            calls.push(call);
            const result = answer(...call);
            if (result)
              print(
                { jsonrpc: "2.0", id, result: { resultType: "complete", ...result } },
                params.name === "execute" ? raw : (line) => [line],
              );
          },
          close() {
            calls.push(["closed"]);
          },
        }),
      };
    },
  };
  const lease = new AbortController();
  const stop = new AbortController();
  return {
    calls,
    stop,
    end: () => output.close(),
    run: (input) => runScript({ container, lease: lease.signal, input, stop: stop.signal }),
  };
}

function browse(execute, tabs = [tab(7)]) {
  return (name, args) => {
    if (name === "execute") return execute(args);
    if (name !== "tabs") return undefined;
    return args.action === "new"
      ? { content: [], structuredContent: { tab: 7 } }
      : { content: [], structuredContent: { tabs } };
  };
}

const pieces = (line) => line.match(/.{1,5}|\n/gsu);
const image = (mimeType, size = 4) => ({ type: "image", mimeType, data: "A".repeat(size) });

test("one client sends one script and lists the tabs", async () => {
  const fixture = setup(browse(() => ({ content: [text("tab: 7\n\ndone"), image("image/png")] })));
  assert.deepEqual(await fixture.run({ script: "return 1", tab: null }), {
    failed: false,
    personNeeded: false,
    text: "done",
    truncated: false,
    screenshots: [{ mimeType: "image/png", data: "AAAA" }],
    tabs: [{ id: 7, title: "Synthetic", busy: false }],
  });
  assert.deepEqual(fixture.calls, [
    ["tabs", { action: "new", keepVisible: true, keepOpen: true }],
    ["tabs", { action: "list" }],
    ["execute", { tab: 7, code: "return 1", timeoutMs: 900_000 }],
    ["tabs", { action: "list" }],
    ["closed"],
  ]);
});

test("an open tab is used again and an error is an ordinary outcome", async () => {
  const fixture = setup(browse(() => ({ content: [text("Tab 9 is gone")], isError: true })));
  const outcome = await fixture.run({ script: "1", tab: 9 });
  assert.deepEqual([outcome.failed, outcome.text], [true, "Tab 9 is gone"]);
  assert.deepEqual(
    fixture.calls.map(([name]) => name),
    ["tabs", "execute", "tabs", "closed"],
  );
});

test("replies can arrive in any pieces", async () => {
  const fixture = setup(
    browse(() => ({ content: [text("tab: 7\n\n請求書")] })),
    { raw: pieces },
  );
  assert.equal((await fixture.run({ script: "1", tab: 7 })).text, "請求書");
});

test("the numbers that browse prints for several tabs are left out", async () => {
  const fixture = setup(
    browse(() => ({ content: [text("tab: 7 (also used: 8, 9)\n\ntab: 7\n\ndone")] })),
  );
  assert.equal((await fixture.run({ script: "1", tab: 7 })).text, "tab: 7\n\ndone");
});

test("long text and extra images are cut and say so", async () => {
  const long = setup(browse(() => ({ content: [text("a".repeat(200_000))] })));
  const cut = await long.run({ script: "1", tab: 7 });
  assert.deepEqual([cut.text.length, cut.truncated], [128 * 1024, true]);
  const many = [image("image/svg+xml"), image("image/png", 5 * 1024 * 1024), image("image/webp")];
  const mixed = setup(browse(() => ({ content: [text("x"), ...many] })));
  const { screenshots, truncated } = await mixed.run({ script: "1", tab: 7 });
  assert.deepEqual([screenshots, truncated], [[{ mimeType: "image/webp", data: "AAAA" }], true]);
});

test("a reply too long to read still ends the operation", async () => {
  const flood = image("image/png", 33 * 1024 * 1024);
  const fixture = setup(browse(() => ({ content: [text("x"), flood] })));
  const outcome = await fixture.run({ script: "1", tab: 7 });
  assert.deepEqual(
    [outcome.failed, outcome.truncated, outcome.text, outcome.screenshots, outcome.tabs.length],
    [false, true, "", [], 1],
  );
});

test("a stop cancels the script and waits until every tab is idle", async () => {
  let polls = 0;
  const running = browse(() => undefined);
  const fixture = setup((name, args) => {
    if (name === "network" || name === "recording") return { content: [], isError: args.tab === 8 };
    if (name !== "tabs") return running(name, args);
    polls += 1;
    return { content: [], structuredContent: { tabs: [tab(7, polls < 3), tab(8, polls < 4)] } };
  });
  const ended = fixture.run({ script: "1", tab: 7 });
  setTimeout(() => fixture.stop.abort(), 10);
  const { stopped, tabs } = await ended;
  assert.deepEqual([stopped, tabs[0].busy, polls], [true, false, 4]);
  assert.deepEqual(fixture.calls[2], [
    "notifications/cancelled",
    { ...fixture.calls[2][1], requestId: 2 },
  ]);
  // A capture would keep its tab busy after the script.
  assert.deepEqual(
    fixture.calls.filter(([name]) => name === "network" || name === "recording"),
    [7, 8, 8].flatMap((id) => [
      ["network", { tab: id, action: "cancel" }],
      ["recording", { tab: id, action: "cancel" }],
    ]),
  );
});

const request = (message, id) => ({
  ...tab(id),
  handoff: { message, startedAt: `2026-12-24T00:0${id}:00.000Z` },
});

test("a script that asks for a person ends there", async () => {
  // An earlier script left this one behind.
  const old = request("Earlier", 1);
  let polls = 0;
  let cancelled = false;
  const shown = [];
  const fixture = setup((name, args) => {
    if (name === "notifications/cancelled") cancelled = args.requestId === 2;
    // The tab that asked comes to the front, for the owner's screen.
    if (name === "execute" && cancelled) {
      shown.push([args.tab, args.code]);
      return { content: [] };
    }
    if (name !== "tabs") return undefined;
    polls += 1;
    // A failed list says nothing about the script.
    if (polls === 2) return { content: [], isError: true };
    const asking = {
      ...request("Solve the CAPTCHA", 7),
      title: "Pay",
      url: "https://user:key@a.example/pay?card=1#x",
      busy: !cancelled,
    };
    return { content: [], structuredContent: { tabs: polls < 4 ? [old] : [old, asking] } };
  });
  assert.deepEqual(await fixture.run({ script: "1", tab: 7 }), {
    failed: false,
    personNeeded: true,
    message: "Solve the CAPTCHA",
    address: "https://a.example/pay",
    title: "Pay",
    text: "The script asked for a person and was stopped there: Solve the CAPTCHA",
    truncated: false,
    screenshots: [],
    tabs: [
      { id: 1, title: "Synthetic", busy: false },
      { id: 7, title: "Pay", busy: false },
    ],
  });
  assert.equal(polls, 5);
  assert.deepEqual(shown, [[7, "await page.bringToFront()"]]);
});

test("a stop before the script sends nothing", async () => {
  const fixture = setup(browse(assert.fail));
  fixture.stop.abort();
  assert.equal((await fixture.run({ script: "1", tab: null })).stopped, true);
});

test("a stop while the tabs are read sends nothing", async () => {
  const list = browse(assert.fail);
  const fixture = setup((...call) => {
    fixture.stop.abort();
    return list(...call);
  });
  assert.equal((await fixture.run({ script: "1", tab: 7 })).stopped, true);
});

for (const [what, answer, options] of [
  ["a malformed reply", () => ({ content: [] }), { raw: () => ["{\n"] }],
  ["a flood", () => ({ content: [] }), { raw: () => ["a".repeat(33 * 1024 * 1024) + "\n"] }],
  [
    "a lost relay",
    () => ({
      content: [text("execute failed: the browse relay at http://127.0.0.1:19988 failed: closed")],
      isError: true,
    }),
  ],
  ["an incomplete reply", () => ({ content: [], resultType: "input_required" })],
])
  test(`${what} leaves the outcome open`, async () => {
    const fixture = setup(browse(answer), options);
    await assert.rejects(fixture.run({ script: "1", tab: 7 }));
    assert.equal(fixture.calls.filter(([name]) => name === "execute").length, 1);
  });

test("a client that ends without a reply leaves the outcome open", async () => {
  const fixture = setup(browse(() => undefined));
  const running = assert.rejects(fixture.run({ script: "1", tab: 7 }), unavailable);
  setTimeout(fixture.end, 10);
  await running;
});
