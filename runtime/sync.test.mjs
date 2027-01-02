import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { syncFiles } from "./sync.mjs";

const textOf = (lines) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");

// The program in the guest. Each order waits for an answer of the test.
function setup({ wanted = [], record = async () => {}, starting = null } = {}) {
  const orders = [];
  const lines = [];
  const recorded = [];
  const lease = new AbortController();
  const container = {
    async exec(argv) {
      assert.equal(argv.at(-1), "files");
      await starting;
      const given = Promise.withResolvers();
      const answer = Promise.withResolvers();
      const exit = Promise.withResolvers();
      exit.promise.catch(() => {});
      const line = Promise.withResolvers();
      const order = {
        ended: false,
        // What the program tells while it still works on something else.
        tell: (...said) => line.resolve(textOf(said)),
        answer(said, code = 0) {
          line.resolve("");
          answer.resolve(textOf(said));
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
          const end = exit.promise.then(() => "");
          for (const part of [line.promise, answer.promise]) {
            // oxlint-disable-next-line no-await-in-loop -- One comes after the other.
            const text = await Promise.race([part, end]);
            // A line can come in two pieces.
            const bytes = new TextEncoder().encode(text);
            output.enqueue(bytes.slice(0, 5));
            output.enqueue(bytes.slice(5));
          }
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
const is = (state, ...paths) => paths.map((path) => ({ path, state }));
const stored = (...names) =>
  names.map((name) => ({ path: `out/${name}`, state: "stored", bytes: 1, etag: name }));

test("a script waits for what it should find, and each file comes once", async () => {
  const { files, orders, wanted } = setup({ wanted: ["in/1/a", "out/b"] });
  const ready = files.ready(never);
  assert.equal(await settled(ready), false);
  assert.deepEqual(orders[0].fetch, ["in/1/a", "out/b"]);
  // The client has not sent the first one yet.
  orders[0].answer([...is("here", "out/b"), ...is("missing", "in/1/a")]);
  await ready;
  wanted.push("in/2/c");
  const next = files.ready(never);
  await settle();
  assert.deepEqual(orders[1].fetch, ["in/1/a", "in/2/c"]);
  orders[1].answer(is("here", "in/1/a", "in/2/c"));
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
  orders[1].answer(is("failed", "in/1/a"));
  await first;
  const second = files.ready(never);
  await settle();
  orders[2].answer(is("here", "in/1/a"));
  await second;
  assert.deepEqual(lines, [
    ["files not fetched", "Lost exec", {}],
    ["files not fetched", true, { files: 1 }],
  ]);
});

test("an upload can come while another file is still on its way", async () => {
  const { files, orders } = setup({ wanted: ["out/large", "in/1/a"] });
  await settle();
  orders[0].tell(...is("missing", "in/1/a"));
  await settle();
  const ready = files.ready(never);
  await settle();
  assert.deepEqual(orders[1].fetch, ["in/1/a"]);
  orders[1].answer(is("here", "in/1/a"));
  assert.equal(await settled(ready), false);
  orders[0].answer(is("here", "out/large"));
  await ready;
});

test("only files that were here can be gone", async () => {
  const wanted = ["out/earlier", "out/late", "out/lost", "in/1/a"];
  const { files, orders, recorded } = setup({ wanted });
  await settle();
  const [fetching] = orders;
  async function store(...lines) {
    const storing = files.store();
    await settle();
    orders.at(-1).answer(lines);
    await storing;
    return recorded.at(-1)[1];
  }
  // They have not arrived, so their absence means nothing.
  assert.deepEqual(await store(...stored("new"), ...is("waiting", "out/late")), []);
  // They arrive while the guest already looks.
  const storing = files.store();
  await settle();
  const states = [is("here", "out/earlier", "in/1/a"), is("failed", "out/late")];
  fetching.answer([...states.flat(), ...is("missing", "out/lost")]);
  await settle();
  orders.at(-1).answer(stored("new"));
  await storing;
  assert.deepEqual(recorded.at(-1)[1], []);
  // The bucket still has the last version of a file that failed.
  assert.deepEqual(await store(...stored("earlier"), ...is("failed", "out/new")), ["lost"]);
  assert.deepEqual(await store(...stored("earlier")), ["new"]);
  assert.deepEqual(await store(...is("missing", "out/earlier")), ["earlier"]);
  const { length } = recorded;
  await store();
  assert.equal(recorded.length, length);
});

test("a large download holds up one reply, and the end waits longer for it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { files, lines, orders, recorded } = setup();
  const first = files.store();
  assert.equal(await settled(first), false);
  orders[0].tell(...stored("small 2", "small 1"));
  await settle();
  t.mock.timers.tick(20_000);
  await first;
  assert.deepEqual(recorded, [[[file("small 1"), file("small 2")], []]]);
  // The next one does not wait again, and does not start another program.
  await files.store();
  assert.equal(orders.length, 1);
  const closing = files.close();
  t.mock.timers.tick(60_000);
  assert.equal(await settled(closing), false);
  orders[0].answer(stored("large"));
  await settle();
  // Something can have been completed since then.
  assert.equal(orders.length, 2);
  orders[1].answer([...stored("large", "last"), ...is("failed", "out/a", "out/b")]);
  await closing;
  assert.deepEqual(recorded.slice(1), [
    [[file("large")], []],
    [
      [file("large"), file("last")],
      ["small 2", "small 1"],
    ],
  ]);
  assert.deepEqual(lines, [["files not stored", true, { files: 2 }]]);
});

test("after a late end nothing runs in the guest", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { files, lines, orders, recorded, wanted } = setup({ wanted: ["out/large"] });
  files.store();
  await settle();
  const closing = files.close();
  await settle();
  orders[1].tell(...stored("small"));
  await settle();
  t.mock.timers.tick(2 * 60_000);
  await closing;
  assert.deepEqual(
    orders.map(({ ended }) => ended),
    [true, true],
  );
  assert.deepEqual(lines[0], ["files not stored", "Late files", {}]);
  assert.deepEqual(recorded, [[[file("small")], []]]);
  wanted.push("in/1/a");
  await Promise.all([files.store(), files.ready(never)]);
  assert.equal(orders.length, 2);
});

test("Chrome waits until the names of earlier files are taken", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await setup({ wanted: ["in/1/a"] }).files.named();
  const { files, lines, orders } = setup({ wanted: ["in/1/a", "out/b", "out/c"] });
  const named = files.named();
  assert.equal(await settled(named), false);
  orders[0].tell(...is("waiting", "out/b", "out/c"));
  await named;
  assert.equal(await settled(files.ready(never)), false);
  assert.deepEqual(lines, []);
  const other = setup({ wanted: ["out/b"] });
  const late = other.files.named();
  await settle();
  t.mock.timers.tick(10_000);
  await late;
  assert.deepEqual(other.lines, [["files not fetched", "Late names", {}]]);
});

test("a record that fails or hangs costs no file and holds nothing up", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answers = [
    () => Promise.reject(new Error("synthetic")),
    async () => {},
    () => new Promise(() => {}),
  ];
  const { files, lines, orders, recorded, wanted } = setup({
    wanted: ["out/a"],
    record: () => answers.shift()(),
  });
  await settle();
  orders[0].answer(is("here", "out/a"));
  await settle();
  for (let times = 0; times < 2; times += 1) {
    const storing = files.store();
    // oxlint-disable-next-line no-await-in-loop -- One after the other.
    await settle();
    orders.at(-1).answer([]);
    // oxlint-disable-next-line no-await-in-loop -- One after the other.
    await storing;
  }
  assert.deepEqual(recorded, [
    [[], ["a"]],
    [[], ["a"]],
  ]);
  assert.deepEqual(lines, [["files not stored", "synthetic", {}]]);
  wanted.pop();
  const storing = files.store();
  await settle();
  orders.at(-1).answer(stored("b"));
  await settle();
  t.mock.timers.tick(20_000);
  await settle();
  t.mock.timers.tick(10_000);
  await storing;
  const closing = files.close();
  for (const time of [2 * 60_000, 10_000, 10_000]) {
    // oxlint-disable-next-line no-await-in-loop -- One limit after the other.
    await settle();
    t.mock.timers.tick(time);
  }
  await closing;
});

test("a program that starts too late ends at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const starting = Promise.withResolvers();
  const { files, orders } = setup({ starting: starting.promise });
  const closing = files.close();
  await settle();
  t.mock.timers.tick(2 * 60_000);
  await settle();
  starting.resolve();
  await closing;
  await settle();
  assert(orders.every(({ ended }) => ended));
});

test("a folder that is not empty is no success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { files, orders } = setup();
  const good = files.clear();
  await settle();
  orders[0].answer([]);
  await good;
  // Another try can still save the logins.
  const second = files.clear();
  await settle();
  orders[1].answer([], 1);
  await settle();
  orders[2].answer([]);
  await second;
  const late = assert.rejects(files.clear(), /Unavailable files/u);
  await settle();
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(orders[3].ended, true);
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
