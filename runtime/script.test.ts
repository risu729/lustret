import assert from "node:assert/strict";
import { test } from "vitest";
import { lastPage, runScript } from "./script.ts";

const front = "await page.bringToFront()";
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
interface Setup {
  raw?: (line: string) => string[];
}
function setup(answer: (name?: any, args?: any) => object, { raw = (line) => [line] }: Setup = {}) {
  const calls = [];
  const exit = Promise.withResolvers<number>();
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
        kill() {},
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
            // Only the tests of the setting answer it themselves.
            const quiet = params.name === "settings" ? { content: [] } : undefined;
            const result = answer(...call) ?? quiet;
            if (result)
              print(
                { jsonrpc: "2.0", id, result: { resultType: "complete", ...result } },
                params.name === "execute" && params.arguments.code !== front
                  ? raw
                  : (line) => [line],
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
    // Only a few tests get a stopped script.
    run: (input) =>
      runScript({ container, lease: lease.signal, input, stop: stop.signal }) as Promise<any>,
    lastPage: () => lastPage({ container, lease: lease.signal }),
  };
}

function browse(execute, tabs = [tab(7)]) {
  return (name, args) => {
    if (name === "execute") return args.code === front ? { content: [] } : execute(args);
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
    used: [7],
  });
  assert.deepEqual(fixture.calls, [
    ["tabs", { action: "new", keepVisible: true, keepOpen: true }],
    ["tabs", { action: "list" }],
    ["settings", { set: { humanInput: "off" } }],
    ["execute", { tab: 7, code: front, timeoutMs: 5000 }],
    ["execute", { tab: 7, code: "return 1", timeoutMs: 900_000 }],
    ["tabs", { action: "list" }],
    ["closed"],
  ]);
});

test("browse moves and types like a person only in a script that asks for it", async () => {
  for (const humanInput of [true, false]) {
    const fixture = setup(browse(() => ({ content: [text("done")] })));
    // oxlint-disable-next-line no-await-in-loop -- One after the other reads better.
    assert.equal((await fixture.run({ script: "1", tab: 7, humanInput })).text, "done");
    const names = fixture.calls.map(([name, args]) => (args?.code === "1" ? "script" : name));
    assert.ok(names.indexOf("settings") < names.indexOf("script"));
    assert.deepEqual(
      fixture.calls.filter(([name]) => name === "settings"),
      [["settings", { set: { humanInput: humanInput ? "on" : "off" } }]],
    );
  }
});

test("a refused setting is tried once more, and then no script runs", async () => {
  for (const [refusals, ran] of [
    [1, true],
    [2, false],
  ] as const) {
    let asked = 0;
    const answer = browse(() => ({ content: [text("done")] }));
    const fixture = setup((name, args) => {
      if (name !== "settings") return answer(name, args);
      asked += 1;
      return { content: [], isError: asked <= refusals };
    });
    // oxlint-disable-next-line no-await-in-loop -- One after the other reads better.
    const outcome = await fixture.run({ script: "1", tab: 7, humanInput: true });
    assert.deepEqual([asked, outcome.failed, outcome.tabs.length], [2, !ran, 1]);
    assert.equal(outcome.text, ran ? "done" : "The script did not run. Try it again.");
    assert.equal(
      fixture.calls.some(([, args]) => args?.code === "1"),
      ran,
    );
  }
});

test("an open tab is used again and an error is an ordinary outcome", async () => {
  const fixture = setup(browse(() => ({ content: [text("Tab 9 is gone")], isError: true })));
  const outcome = await fixture.run({ script: "1", tab: 9 });
  assert.deepEqual([outcome.failed, outcome.text, outcome.used], [true, "Tab 9 is gone", [9]]);
  assert.deepEqual(
    fixture.calls.map(([name]) => name),
    ["tabs", "settings", "execute", "execute", "tabs", "closed"],
  );
});

// The tab in which a script without a choice runs.
async function ranIn(open, last) {
  const fixture = setup(
    browse(
      () => ({ content: [text("done")] }),
      open.map((id) => tab(id)),
    ),
  );
  const { used } = await fixture.run({ script: "1", tab: null, last });
  const [, { tab: target }] = fixture.calls.find(([, args]) => args.code === "1");
  assert.deepEqual(used, [target]);
  return target;
}

test("without a choice a script goes on in the first tab that is still open", async () => {
  assert.equal(await ranIn([3, 4], [4, 3]), 4);
  assert.equal(await ranIn([3], [4, 3]), 3);
  // browse opens 7.
  assert.equal(await ranIn([3], [4]), 7);
});

test("after a handoff the next script goes on where the script asked", async () => {
  let runs = false;
  let opened = false;
  const running = browse(() => {
    opened = true;
    runs = true;
  });
  const fixture = setup((name, args) => {
    if (name === "notifications/cancelled") runs = false;
    if (name !== "tabs") return running(name, args);
    const asking = { ...request("Solve it", 8), busy: runs };
    const tabs = [tab(7, runs), ...(opened ? [asking] : [])];
    return { content: [], structuredContent: { tabs } };
  });
  const { personNeeded, used } = await fixture.run({ script: "1", tab: 7 });
  assert.deepEqual([personNeeded, used], [true, [8, 7]]);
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

// What the agent reads of a script that ended on another page.
const pageLine = async (moved) => {
  const fixture = setup(browse(() => ({ content: [text(`tab: 7\n\ndone\n\nPage: ${moved}`)] })));
  const reply = await fixture.run({ script: "1", tab: 7 });
  return reply.text.replace("done\n\nPage: ", "");
};

test("the line that says where the page went has no queries", async () => {
  const [shop, more] = ["https://shop.example/a", "\n… [truncated 80 characters]"];
  assert.equal(
    await pageLine(
      `moved from ${shop}?key=1 to ${shop}/b?c=1;d#e; 2 navigations\n\nConsole:\n${shop}?f`,
    ),
    `moved from ${shop} to ${shop}/b; 2 navigations\n\nConsole:\n${shop}?f`,
  );
  assert.equal(
    await pageLine(`moved from ${shop}?k${more} to ${shop}#k${more}`),
    `moved from ${shop} to ${shop}`,
  );
  assert.equal(
    await pageLine(`moved from data:text/html,<p>hello world</p> to ${shop}?key=1; 1 navigation`),
    `moved from data:text/html,<p>hello world</p> to ${shop}; 1 navigation`,
  );
  // A long address without a query stays as it is.
  const long = `moved from nowhere to ${shop}${more}; 1 navigation`;
  assert.equal(await pageLine(long), long);
  assert.equal(await pageLine("1 navigation"), "1 navigation");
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
  const { stopped, tabs, used } = await ended;
  assert.deepEqual([stopped, tabs[0].busy, used, polls], [true, false, [7], 4]);
  assert.deepEqual(fixture.calls[4], [
    "notifications/cancelled",
    { ...fixture.calls[4][1], requestId: 4 },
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
    if (name === "notifications/cancelled") cancelled = args.requestId === 4;
    if (args.code === front) {
      shown.push([args.tab, cancelled]);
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
    text: "The script asked for a person and was stopped there: Solve the CAPTCHA",
    truncated: false,
    screenshots: [],
    tabs: [
      { id: 1, title: "Synthetic", busy: false },
      { id: 7, title: "Pay", busy: false },
    ],
    used: [7],
  });
  assert.equal(polls, 5);
  // The tab that asked comes to the front once more, for the owner's screen.
  assert.deepEqual(shown, [
    [7, false],
    [7, true],
  ]);
});

const at = (id, second, busy = true) => ({
  ...tab(id, busy),
  lastUsed: `2026-12-25T00:00:0${second}.000Z`,
});
test("the owner sees the tab that the script uses", async () => {
  // A script works in 7, opens 8, goes back to 7 and opens 9. The owner's own
  // tab 5 was used later than all, and an earlier script still records tab 6.
  const others = [at(5, 9, false), at(6, 8)];
  const both = [at(7, 4), at(8, 3)];
  const lists = [[], [at(7, 1), at(8, 2)], both, [...both, at(9, 5)]];
  const shown = [];
  let last;
  const fixture = setup((name, args) => {
    if (args.code === front) {
      shown.push(args.tab);
      return { content: [] };
    }
    if (name === "tabs") last = lists.length > 0 ? others.concat(lists.shift()) : last;
    if (name === "tabs" && lists.length === 0) setTimeout(() => fixture.stop.abort(), 20);
    if (fixture.stop.signal.aborted) last = [others[0]];
    return name === "tabs" ? { content: [], structuredContent: { tabs: last } } : undefined;
  });
  assert.equal((await fixture.run({ script: "1", tab: 7 })).stopped, true);
  assert.deepEqual(shown, [7, 8, 9]);
});

const site = (second, url) => ({ ...at(second, second, false), url });
const find = (...list) => setup(browse(assert.fail, list)).lastPage();
test("the last page is the site that was used last, without its query", async () => {
  const tabs = [
    site(1, "https://a.example/"),
    site(3, "https://user:key@b.example/cart?card=1#x"),
    site(2, "https://c.example/"),
    site(4, "chrome://newtab/"),
  ];
  assert.equal(await find(...tabs), "https://b.example/cart");
  assert.equal(await find(tabs[3]), null);
  assert.equal(await find(), null);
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
] as [string, () => object, Setup?][])
  test(`${what} leaves the outcome open`, async () => {
    const fixture = setup(browse(answer), options);
    await assert.rejects(fixture.run({ script: "1", tab: 7 }));
    assert.equal(fixture.calls.filter(([, args]) => args?.code === "1").length, 1);
  });

test("a client that ends without a reply leaves the outcome open", async () => {
  const fixture = setup(browse(() => undefined));
  const running = assert.rejects(fixture.run({ script: "1", tab: 7 }), unavailable);
  setTimeout(fixture.end, 10);
  await running;
});
