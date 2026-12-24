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
// or undefined for no answer. raw replaces the encoding of the replies.
function setup(answer, { raw = (line) => [line] } = {}) {
  const calls = [];
  const exit = Promise.withResolvers();
  let output;
  const print = (message) => {
    for (const part of raw(JSON.stringify(message) + "\n"))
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
              print({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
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
    ["execute", "tabs", "closed"],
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
    return { content: [], structuredContent: { tabs: [tab(7, polls < 2), tab(8, polls < 3)] } };
  });
  const ended = fixture.run({ script: "1", tab: 7 });
  setTimeout(() => fixture.stop.abort(), 10);
  const { stopped, tabs } = await ended;
  assert.deepEqual([stopped, tabs[0].busy, polls], [true, false, 3]);
  assert.deepEqual(fixture.calls[1], [
    "notifications/cancelled",
    { ...fixture.calls[1][1], requestId: 1 },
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

test("a script that asks for a person ends there", async () => {
  const waiting = { message: "Solve the CAPTCHA", startedAt: "2026-12-24T00:00:00.000Z" };
  let polls = 0;
  let cancelled = false;
  const fixture = setup((name, args) => {
    if (name === "notifications/cancelled") cancelled = args.requestId === 1;
    if (name !== "tabs") return undefined;
    polls += 1;
    // A failed list says nothing about the script.
    if (polls === 1) return { content: [], isError: true };
    const asking = cancelled ? {} : { busy: true, handoff: waiting };
    return { content: [], structuredContent: { tabs: [{ ...tab(7), ...asking }] } };
  });
  assert.deepEqual(await fixture.run({ script: "1", tab: 7 }), {
    failed: false,
    personNeeded: true,
    text: "The script asked for a person and was stopped there: Solve the CAPTCHA",
    truncated: false,
    screenshots: [],
    tabs: [{ id: 7, title: "Synthetic", busy: false }],
  });
  assert.equal(polls, 3);
});

test("a stop before the script sends nothing", async () => {
  const fixture = setup(browse(assert.fail));
  fixture.stop.abort();
  assert.equal((await fixture.run({ script: "1", tab: null })).stopped, true);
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
