import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { test, vi } from "vitest";
import { inputOf, openDesk, unhurried, watches } from "./desk.ts";

vi.mock("node:timers/promises", async (original) => {
  const all = await original<typeof import("node:timers/promises")>();
  return { ...all, setTimeout: vi.fn(all.setTimeout) };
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
  ] as [string | ArrayBuffer, object][])
    assert.deepEqual(inputOf(message), expected, String(message));
});

test("an upload goes on as through a proxy and without a length", async () => {
  const headers = { "x-upload-path": "a.bin", "x-upload-total": "9" };
  const sent = { method: "POST", headers, body: new Blob(["synthetic"]).stream() };
  const { method, body, ...rest } = unhurried(sent);
  assert.deepEqual([method, rest.headers], ["POST", { ...headers, via: "1.1 lustret" }]);
  // Nobody knows the length of what comes out of a transform.
  assert.notEqual(body, sent.body);
  assert.equal(await new Response(body).text(), "synthetic");
  assert.equal(unhurried({ method: "POST", headers, body: null }).body, null);
  // Without the size nobody would notice a broken one.
  const unknown = { ...sent, headers: { "x-upload-path": "a.bin" } };
  assert.deepEqual(unhurried(unknown), unknown);
});

test("a page that only looks sends nothing but what the picture needs", () => {
  for (const message of ["SETTINGS,{}", "START_VIDEO", "REQUEST_KEYFRAME", "_still"])
    assert.equal(watches(message), true, message);
  for (const message of ["kd,97", "m,1,2,1,0", "co,end,a", "cw,aGk=", "", new ArrayBuffer(8)])
    assert.equal(watches(message), false, String(message));
});

// Selkies in a synthetic container. answers has the status of each request, null
// for none. exec and exit say how its process starts and ends.
function guest(answers, { exec = async () => {}, exit = () => Promise.resolve(137) } = {}) {
  const ended = Promise.withResolvers<number>();
  const asked = [];
  const container = {
    async exec(argv, { user, signal }) {
      assert.deepEqual([argv.at(-1), user], ["desk", "0:0"]);
      signal.addEventListener("abort", () => ended.resolve(exit()), { once: true });
      await exec();
      let text = "";
      const stdin = new WritableStream({
        write(chunk) {
          text += new TextDecoder().decode(chunk);
        },
        close() {
          state.passwords = text.trimEnd().split("\n");
        },
      });
      return { exitCode: ended.promise, stdin };
    },
    getTcpPort(port) {
      assert.equal(port, 8082);
      return {
        async fetch(url, { headers, signal }) {
          signal.throwIfAborted();
          const [, password] = atob(headers.get("authorization").slice("Basic ".length)).split(":");
          state.acts = [true, false][state.passwords.indexOf(password)];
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
  const state = {
    asked,
    ended,
    lease: new AbortController(),
    passwords: [] as string[],
    acts: undefined as boolean,
    container: container as unknown as Parameters<typeof openDesk>[0]["container"],
    open: (limit?: number) =>
      openDesk({ container: state.container, signal: state.lease.signal, limit }),
  };
  return state;
}
const failed = async () => {
  throw new Error("Lost exec");
};

test("the screen is ready once Selkies takes the password, and ends for good", async () => {
  const state = guest([0, 401, 200]);
  const desk = await state.open();
  for (const password of state.passwords) assert.match(password, /^[0-9a-f]{64}$/u);
  assert.deepEqual(state.asked, ["/", "/", "/"]);
  assert.equal((await desk.ask("/a.js", { headers: { Accept: "text/html" } })).status, 200);
  // Only a page that acts gets the password for that.
  assert.equal(state.acts, false);
  // The password of this side counts, whatever a page sends.
  await desk.ask("/a.js", { headers: { authorization: "Basic eDp5" } });
  assert.equal(state.acts, false);
  await desk.ask("/a.js", { act: true });
  assert.equal(state.acts, true);
  await assert.rejects(desk.ask("/a.js", { signal: AbortSignal.abort() }));
  assert.equal(desk.closing.aborted, false);
  await desk.end();
  assert.equal(desk.closing.aborted, true);
  await assert.rejects(desk.ask("/"));
  const other = guest([200]);
  await other.open();
  assert.equal(new Set([...other.passwords, ...state.passwords]).size, 4);
});

test("Selkies never gets two connections at once, but every request for a file", async () => {
  const state = guest([200]);
  const { ask } = await state.open();
  const at = [];
  const start = performance.now();
  const connect = async (path) => {
    await ask(path, { headers: { Upgrade: "websocket" } });
    at.push([path, performance.now() - start]);
  };
  await Promise.all([connect("/a"), connect("/b"), ask("/c")]);
  assert.deepEqual(state.asked.slice(1), ["/c", "/a", "/b"]);
  assert(at[0][1] < 300 && at[1][1] > 700, String(at));
  state.lease.abort();
});

test("a file dialog that nobody answered is cancelled before the end", async () => {
  const state = guest([200]);
  const desk = await state.open();
  const [open, closed] = ["a", "b"].map((letter) => letter.repeat(32));
  const say = (event, id, type = "file_dialog") => desk.tell(JSON.stringify({ event, id, type }));
  for (const id of [open, closed, "../../api"]) say("ask", id);
  say("closed", closed);
  say("ask", "c".repeat(32), "other");
  desk.tell(new ArrayBuffer(8));
  for (const text of ['ask "file_dialog"', '["file_dialog"]', '{"id":1,"type":"file_dialog"}'])
    desk.tell(text);
  await desk.end();
  assert.deepEqual(state.asked.slice(1), [`/api/file-dialog/${open}/answer`]);
  assert.equal(state.acts, true);
});

test("no more file dialogs are cancelled than a page can show", async () => {
  const state = guest([200]);
  const desk = await state.open();
  for (let number = 0; number < 500; number += 1) {
    const id = number.toString(16).padStart(32, "0");
    desk.tell(JSON.stringify({ event: "ask", id, type: "file_dialog" }));
  }
  await desk.end();
  assert.equal(state.asked.slice(1).length, 100);
});

test("no timer is left once the screen is ready or has ended", async () => {
  const waits = vi.mocked(pause);
  waits.mockClear();
  const state = guest([200]);
  const desk = await state.open(4321);
  await desk.end();
  // The short pauses between two questions end by themselves.
  const long = waits.mock.calls.filter(([time]) => Number(time) > 1000);
  assert.deepEqual(
    long.map(([time, , options]) => [time, options?.signal?.aborted]),
    [
      [4321, true],
      [5000, true],
    ],
  );
});

test("a Selkies that does not start leaves no screen", async () => {
  const died = guest([0]);
  died.ended.resolve(1);
  assert.equal(await died.open(), null);
  // It takes the connection but never answers.
  const stuck = guest([null]);
  assert.equal(await stuck.open(50), null);
  const stopped = guest([0]);
  setTimeout(() => stopped.lease.abort(), 20);
  assert.equal(await stopped.open(), null);
});

test("a lost exec counts as an end only if nothing answers any more", async () => {
  assert.equal(await guest([0], { exec: failed }).open(), null);
  await assert.rejects(guest([401], { exec: failed }).open(), /Unconfirmed end/u);
  const quiet = guest([200, 0], { exit: failed });
  await (await quiet.open()).end();
  const alive = await guest([200], { exit: failed }).open();
  await assert.rejects(alive.end(), /Unconfirmed end/u);
});
