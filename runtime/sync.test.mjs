import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { syncFiles } from "./sync.mjs";

// The program in the guest. Each order waits for an answer of the test.
function setup({ wanted = [], record = async () => {} } = {}) {
  const orders = [];
  const lines = [];
  const recorded = [];
  const lease = new AbortController();
  const container = {
    async exec(argv) {
      assert.equal(argv.at(-1), "files");
      const given = Promise.withResolvers();
      const answer = Promise.withResolvers();
      const exit = Promise.withResolvers();
      exit.promise.catch(() => {});
      const order = {
        ended: false,
        answer(value, code = 0) {
          answer.resolve(JSON.stringify(value));
          exit.resolve(code);
        },
        lose: () => exit.reject(new Error("Lost exec")),
      };
      given.promise.then((value) => orders.push(Object.assign(order, value)));
      const stdin = new WritableStream({
        write: (chunk) => given.resolve(JSON.parse(new TextDecoder().decode(chunk))),
        // The program ends with its input.
        close() {
          order.ended = true;
          exit.resolve(1);
        },
      });
      const stdout = new ReadableStream({
        async start(output) {
          const text = await Promise.race([answer.promise, exit.promise.then(() => "")]);
          output.enqueue(new TextEncoder().encode(text));
          output.close();
        },
      });
      return { exitCode: exit.promise, stdin, stdout };
    },
  };
  const files = syncFiles({
    container,
    signal: lease.signal,
    wanted: () => wanted,
    async record(...args) {
      recorded.push(args);
      await record(...args);
    },
    log: (message, { error, ...more }) => lines.push([message, error?.message ?? error, more]),
  });
  return { files, lease, lines, orders, recorded, wanted };
}
async function settle() {
  // oxlint-disable-next-line no-await-in-loop -- Streams need several turns.
  for (let turns = 5; turns > 0; turns -= 1) await turn();
}
async function settled(promise) {
  let done = false;
  promise.then(() => (done = true));
  await settle();
  return done;
}
const never = new AbortController().signal;
const file = (name) => ({ name, bytes: 1, etag: name });

test("a script waits for what it should find, and each file comes once", async () => {
  const { files, orders, wanted } = setup({ wanted: ["in/1/a", "out/b"] });
  const ready = files.ready(never);
  assert.equal(await settled(ready), false);
  assert.deepEqual(orders[0].fetch, ["in/1/a", "out/b"]);
  // The client has not sent the first one yet.
  orders[0].answer({ files: ["out/b"], failed: 0 });
  await ready;
  wanted.push("in/2/c");
  const next = files.ready(never);
  await settle();
  assert.deepEqual(orders[1].fetch, ["in/1/a", "in/2/c"]);
  orders[1].answer({ files: ["in/1/a", "in/2/c"], failed: 0 });
  await next;
  await files.ready(never);
  assert.equal(orders.length, 2);
});

test("a task without files needs no program in the guest", async () => {
  const { files, orders } = setup();
  await files.ready(never);
  assert.deepEqual(orders, []);
});

test("a slow file holds up one script only, and not the one that has to stop", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { files, lines, orders, wanted } = setup({ wanted: ["out/large"] });
  const stop = new AbortController();
  const stopped = files.ready(stop.signal);
  assert.equal(await settled(stopped), false);
  stop.abort();
  await stopped;
  assert.deepEqual(lines, []);
  await files.ready(never);

  wanted.push("in/1/a");
  const late = files.ready(never);
  await settle();
  assert.deepEqual(orders[1].fetch, ["in/1/a"]);
  t.mock.timers.tick(60_000);
  await late;
  assert.deepEqual(lines, [["files not fetched", "Late files", {}]]);
  assert.equal(await settled(files.ready(never)), true);
  assert.equal(orders.length, 2);
});

test("a fetch that failed is tried again before the next script", async () => {
  const { files, lines, orders } = setup({ wanted: ["in/1/a"] });
  await settle();
  orders[0].lose();
  await settle();
  const first = files.ready(never);
  await settle();
  orders[1].answer({ files: [], failed: 1 });
  await first;
  const second = files.ready(never);
  await settle();
  orders[2].answer({ files: ["in/1/a"], failed: 0 });
  await second;
  assert.deepEqual(lines, [
    ["files not fetched", "Lost exec", {}],
    ["files not fetched", true, { files: 1 }],
  ]);
});

test("only files that were here can be gone", async () => {
  const { files, orders, recorded } = setup({ wanted: ["out/earlier", "out/late", "in/1/a"] });
  await settle();
  const [fetching] = orders;
  const store = async (...names) => {
    const storing = files.store();
    await settle();
    orders.at(-1).answer({ files: names.map(file), failed: 0 });
    await storing;
    return recorded.at(-1)[1];
  };
  // It has not arrived, so its absence means nothing.
  assert.deepEqual(await store("new"), []);
  // It arrives while the guest already looks.
  const storing = files.store();
  await settle();
  fetching.answer({ files: ["out/earlier", "in/1/a"], failed: 1 });
  await settle();
  orders.at(-1).answer({ files: [file("new")], failed: 0 });
  await storing;
  assert.deepEqual(recorded.at(-1)[1], []);
  assert.deepEqual(await store("earlier"), ["new"]);
  assert.deepEqual(await store(), ["earlier"]);
  assert.deepEqual(await store(), []);
});

test("a large download holds up one reply, and the end waits longer for it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { files, lines, orders, recorded } = setup();
  const first = files.store();
  assert.equal(await settled(first), false);
  t.mock.timers.tick(20_000);
  await first;
  // The next one does not wait again, and does not start another program.
  await files.store();
  assert.equal(orders.length, 1);
  const closing = files.close();
  t.mock.timers.tick(60_000);
  assert.equal(await settled(closing), false);
  orders[0].answer({ files: [file("large")], failed: 0 });
  await settle();
  // Something can have been completed since then.
  assert.equal(orders.length, 2);
  orders[1].answer({ files: [file("large"), file("last")], failed: 2 });
  await closing;
  assert.deepEqual(recorded, [
    [[file("large")], []],
    [[file("large"), file("last")], []],
  ]);
  assert.deepEqual(lines, [["files not stored", true, { files: 2 }]]);
});

test("after a late end nothing runs in the guest", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { files, lines, orders } = setup({ wanted: ["out/large"] });
  const closing = files.close();
  await settle();
  t.mock.timers.tick(2 * 60_000);
  await closing;
  assert.deepEqual(
    orders.map(({ ended }) => ended),
    [true, true],
  );
  assert.deepEqual(lines[0], ["files not stored", "Late files", {}]);
});

test("a folder that is not empty is no success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { files, orders } = setup();
  const good = files.clear();
  await settle();
  orders[0].answer({ files: [], failed: 0 });
  await good;
  const bad = assert.rejects(files.clear(), /Unavailable files/u);
  await settle();
  orders[1].answer("", 1);
  await bad;
  const late = assert.rejects(files.clear(), /Unavailable files/u);
  await settle();
  t.mock.timers.tick(10_000);
  await late;
});

test("the end of the browser is no failure of its files", async () => {
  const { files, lease, lines, orders } = setup({ wanted: ["out/a"] });
  const storing = files.store();
  await settle();
  lease.abort();
  for (const order of orders) order.lose();
  await storing;
  await files.ready(never);
  assert.deepEqual(lines, []);
});
