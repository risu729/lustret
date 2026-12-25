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

// Selkies in a synthetic container. answers has the status of each request, null
// for none. exec and exit say how its process starts and ends.
function guest(answers, { exec = async () => {}, exit = () => Promise.resolve(137) } = {}) {
  const ended = Promise.withResolvers();
  const asked = [];
  const state = { asked, ended, lease: new AbortController() };
  state.container = {
    async exec(argv, { user, signal }) {
      assert.deepEqual([argv.at(-2), user], ["desk", "0:0"]);
      state.password = argv.at(-1);
      signal.addEventListener("abort", () => ended.resolve(exit()), { once: true });
      await exec();
      return { exitCode: ended.promise };
    },
    getTcpPort(port) {
      assert.equal(port, 8082);
      return {
        async fetch(url, { headers, signal }) {
          signal.throwIfAborted();
          assert.equal(headers.Authorization, `Basic ${btoa(`lustret:${state.password}`)}`);
          asked.push(new URL(url).pathname);
          const status = answers.length > 1 ? answers.shift() : answers[0];
          if (status === 0) throw new Error("Refused");
          if (status === null)
            await new Promise((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          return new Response("{}", { status });
        },
      };
    },
  };
  state.open = (limit) =>
    openDesk({ container: state.container, signal: state.lease.signal, limit });
  return state;
}
const failed = async () => {
  throw new Error("Lost exec");
};

test("the screen is ready once Selkies takes the password, and ends for good", async () => {
  const state = guest([0, 401, 200]);
  const desk = await state.open();
  assert.match(state.password, /^[0-9a-f]{64}$/u);
  assert.deepEqual(state.asked, ["/", "/", "/"]);
  assert.equal((await desk.ask("/a.js", { Accept: "text/html" })).status, 200);
  assert.equal(desk.closing.aborted, false);
  await desk.end();
  assert.equal(desk.closing.aborted, true);
  await assert.rejects(desk.ask("/"));
  const other = guest([200]);
  await other.open();
  assert.notEqual(other.password, state.password);
});

test("a Selkies that does not start leaves no screen", async () => {
  const died = guest([0]);
  died.ended.resolve(1);
  await assert.rejects(died.open(), /Unavailable desk/u);
  // It takes the connection but never answers.
  const stuck = guest([null]);
  await assert.rejects(stuck.open(50), /Unavailable desk/u);
  const stopped = guest([0]);
  setTimeout(() => stopped.lease.abort(), 20);
  await assert.rejects(stopped.open(), /Unavailable desk/u);
});

test("a lost exec counts as an end only if nothing answers any more", async () => {
  await assert.rejects(guest([0], { exec: failed }).open(), /Unavailable desk/u);
  await assert.rejects(guest([401], { exec: failed }).open(), /Unconfirmed end/u);
  const quiet = guest([200, 0], { exit: failed });
  await (await quiet.open()).end();
  const alive = await guest([200], { exit: failed }).open();
  await assert.rejects(alive.end(), /Unconfirmed end/u);
});
