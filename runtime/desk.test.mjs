import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import pinned from "../mcp/desk.json" with { type: "json" };
import { inputOf, openDesk } from "./desk.mjs";

test("the recorded page belongs to the pinned Selkies", () => {
  const lock = readFileSync(new URL("../guest/selkies.lock", import.meta.url), "utf8");
  assert.equal(lock.split(" ")[1], pinned.version);
});

test("only what the owner does counts as input", () => {
  for (const [message, expected] of [
    ["m,1,2,0,0", { acted: false, typed: false }],
    ["m,1,2,1,0", { acted: true, typed: false }],
    ["m2,1,2,0,0", { acted: false, typed: false }],
    ["kd,97", { acted: true, typed: true }],
    // Enter, and a letter outside Latin-1.
    ["kd,65293", { acted: true, typed: false }],
    ["kd,16819825", { acted: true, typed: true }],
    ["co,end,山", { acted: true, typed: true }],
    ["ku,97", null],
    ["CLIENT_FRAME_ACK 5", null],
    ["SETTINGS,{}", null],
    ["", null],
    [new ArrayBuffer(8), null],
  ])
    assert.deepEqual(inputOf(message), expected, String(message));
});

// Selkies in a synthetic container. answers has the status of each request.
function guest(answers) {
  const exit = Promise.withResolvers();
  const asked = [];
  let password;
  const container = {
    async exec(argv, { user, signal }) {
      assert.deepEqual([argv.at(-2), user], ["desk", "0:0"]);
      password = argv.at(-1);
      signal.addEventListener("abort", () => exit.resolve(143), { once: true });
      return { exitCode: exit.promise };
    },
    getTcpPort(port) {
      assert.equal(port, 8082);
      return {
        async fetch(url, { headers, signal }) {
          signal.throwIfAborted();
          assert.equal(headers.Authorization, `Basic ${btoa(`lustret:${password}`)}`);
          asked.push(new URL(url).pathname);
          const status = answers.shift() ?? 200;
          if (status === 0) throw new Error("Refused");
          return new Response("{}", { status });
        },
      };
    },
  };
  return { asked, container, exit, password: () => password };
}

test("the screen is ready once Selkies answers, and ends for good", async () => {
  const state = guest([0, 503]);
  const { signal } = new AbortController();
  const desk = await openDesk({ container: state.container, signal });
  assert.match(state.password(), /^[0-9a-f]{64}$/u);
  assert.deepEqual(state.asked, ["/api/status", "/api/status", "/api/status"]);
  assert.equal((await desk.ask("/", { Accept: "text/html" })).status, 200);
  await desk.end();
  await assert.rejects(desk.ask("/"));
  const other = guest([]);
  await openDesk({ container: other.container, signal });
  assert.notEqual(other.password(), state.password());
});

test("a Selkies that ends or a task that stops leaves no screen", async () => {
  const died = guest(Array.from({ length: 100 }, () => 0));
  died.exit.resolve(1);
  const { signal } = new AbortController();
  await assert.rejects(openDesk({ container: died.container, signal }), /Unavailable desk/u);
  const lease = new AbortController();
  const stopped = guest([0]);
  setTimeout(() => lease.abort(), 20);
  await assert.rejects(openDesk({ container: stopped.container, signal: lease.signal }));
});
