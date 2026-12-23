import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import * as v from "valibot";
import { outputs, parseReply } from "../mcp/tools.mjs";
import { session } from "./session.mjs";
import { slots } from "./slots.mjs";
import { sqlite } from "./test-storage.mjs";

const minute = 60_000;
const day = 86_400_000;
const scope = { owner: "synthetic", task: crypto.randomUUID(), authorization: "current" };
const page = (id, title = "Synthetic") => ({ id, title });
const outcome = (extra = {}) => ({
  failed: false,
  personNeeded: false,
  text: "done",
  truncated: false,
  screenshots: [],
  tabs: [page(1)],
  ...extra,
});

// Only the guest is synthetic. run answers each script. It can wait.
function setup(t, { run = () => outcome(), ...faults } = {}) {
  const db = sqlite(t);
  const pool = slots(sqlite(t).open());
  const log = [];
  const pending = [];
  const state = { at: 100, alarm: null, log, pending, pool, faults, db };
  function browser(lease) {
    const exit = Promise.withResolvers();
    lease.addEventListener("abort", () => exit.resolve(), { once: true });
    const lost = Promise.withResolvers();
    lost.promise.catch(() => {});
    exit.promise.then(() => lost.reject(new Error("synthetic")));
    state.crash = exit.resolve;
    return {
      ended: exit.promise,
      hold: () => log.push("hold"),
      run(input, signal) {
        log.push(["run", input]);
        return Promise.race([lost.promise, Promise.try(() => run(input, signal))]);
      },
      async close() {
        log.push("close");
        exit.resolve();
        await faults.close?.();
      },
    };
  }
  const guest = {
    async start({ launch, lease }) {
      log.push(["start", launch]);
      await faults.start?.(lease);
      return browser(lease);
    },
    async snapshot() {
      log.push("snapshot");
      return faults.snapshot ? faults.snapshot() : "private-handle";
    },
    async stop() {
      log.push("stop");
      await faults.stop?.();
    },
  };
  // A new instance over the same storage, as after a deployment.
  state.reopen = () => {
    state.task = session({
      storage: db.open(),
      guest,
      slots: { take: async (id) => pool.take(id), release: async (id) => pool.release(id) },
      setAlarm: (at) => {
        state.alarm = at;
      },
      waitUntil: (work) => pending.push(work),
      clock: () => state.at,
    });
  };
  // Every reply must fit the contract with the public Worker.
  state.call = async (name, args = {}) => {
    const { task: _task, ...rest } = { ...args };
    return parseReply(name, await state.task.call(name, rest));
  };
  state.execute = (operation, args = {}) =>
    state.call("execute", { operation, script: "1", ...args });
  // Advance to each alarm in turn, as the platform does.
  state.until = async (end) => {
    const due = state.alarm !== null && state.alarm <= end;
    state.at = Math.max(state.at, due ? state.alarm : end);
    if (!due) return;
    state.alarm = null;
    await state.task.alarm();
    // A save runs on after its alarm.
    await turn();
    await state.until(end);
  };
  state.names = () => log.map((entry) => (Array.isArray(entry) ? entry[0] : entry));
  state.reached = async (name) => {
    if (state.names().includes(name)) return;
    await turn();
    await state.reached(name);
  };
  state.reopen();
  const opened = state.task.open(scope);
  v.parse(outputs.open_session, opened);
  state.first = opened.next;
  return state;
}

const others = ["1", "2", "3", "4", "5"];
// Whether every slot is free. It takes them all.
const free = ({ pool }) => others.every((other) => pool.take(other));

// Resolve to the value once the signal is aborted.
const aborted = (signal, value) =>
  new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(value), { once: true });
  });
const never = () => new Promise(() => {});
const failed = () => Promise.reject(new Error("synthetic"));

function gate() {
  const { promise, resolve } = Promise.withResolvers();
  return { promise, resolve };
}

test("opening starts nothing and the first script starts one browser", async (t) => {
  const state = setup(t);
  const { task, call, first, log } = state;
  assert.throws(() => task.open(scope));
  const before = await call("status");
  assert.equal(before.browser, "not_started");
  assert.equal(before.next, first);
  assert.deepEqual([log.length, state.alarm], [0, null]);

  const reply = await state.execute(first, { script: "one" });
  assert.deepEqual(reply.operation, {
    id: first,
    phase: "completed",
    failed: false,
    personNeeded: false,
  });
  assert.equal(reply.result.text, "done");
  const second = await state.execute(reply.next, { script: "two", tab: reply.tabs[0].tab });
  assert.equal(second.tabs[0].tab, reply.tabs[0].tab);
  assert.deepEqual(log, [
    ["start", { kind: "fresh" }],
    ["run", { script: "one", tab: null }],
    ["run", { script: "two", tab: 1 }],
  ]);
  assert.equal((await call("status")).browser, "running");

  // A lost reply is read again without running anything.
  const replay = await state.execute(first, { script: "one" });
  assert.deepEqual([replay.operation.phase, replay.result], ["completed", null]);
  assert.deepEqual(await state.execute(first, { script: "other" }), { refused: "stale_operation" });
  assert.equal(log.length, 3);
});

test("a task that was never opened refuses every call", async (t) => {
  const state = setup(t);
  const empty = session({
    storage: sqlite(t).open(),
    guest: {},
    slots: {},
    setAlarm: assert.fail,
    waitUntil: assert.fail,
  });
  const args = { operation: state.first, script: "1" };
  const names = ["execute", "status", "cancel", "close_session"];
  const replies = await Promise.all(names.map((name) => empty.call(name, args)));
  assert.deepEqual(
    replies,
    names.map(() => ({ refused: "no_task" })),
  );
  await empty.alarm();
});

test("an operation outlives its call and blocks another one", async (t) => {
  const held = gate();
  const state = setup(t, { run: () => held.promise });
  const running = state.execute(state.first);
  await state.reached("run");
  // The same call twice, for example after a lost connection.
  const twice = await state.execute(state.first);
  assert.deepEqual([twice.operation.id, twice.result], [state.first, null]);
  const status = await state.call("status");
  assert.deepEqual([status.operation.phase, status.next], ["dispatched", null]);
  assert.deepEqual(await state.execute(crypto.randomUUID()), { refused: "busy" });
  assert(state.pending.length > 0);
  held.resolve(outcome({ failed: true, personNeeded: true }));
  const { operation } = await running;
  assert.deepEqual([operation.failed, operation.personNeeded], [true, true]);
  assert.deepEqual((await state.call("status")).operation, operation);
  assert.deepEqual(state.names(), ["start", "run"]);
});

test("tab handles belong to one browser and screenshots name them", async (t) => {
  const shot = { width: 1, height: 1, scale: 1, mimeType: "image/png", data: "AAAA" };
  const replies = [
    outcome({ tabs: [page(7), page(8)] }),
    outcome({
      tabs: [page(8, "Renamed"), page(9)],
      screenshots: [
        { tab: 8, ...shot },
        { tab: 7, ...shot },
      ],
    }),
    outcome({ tabs: [page(8)] }),
  ];
  const state = setup(t, { run: () => replies.shift() });
  const one = await state.execute(state.first);
  const [seven, eight] = one.tabs;
  const two = await state.execute(one.next);
  assert.deepEqual(two.tabs[0], { tab: eight.tab, title: "Renamed" });
  assert.deepEqual(
    two.result.screenshots.map(({ tab }) => tab),
    [eight.tab],
  );
  assert.deepEqual(await state.execute(two.next, { tab: seven.tab }), { refused: "no_tab" });
  await state.until(state.at + 4 * minute);
  // The restored browser uses number 8 again.
  assert.deepEqual(await state.execute(two.next, { tab: eight.tab }), { refused: "no_tab" });
  const three = await state.execute(two.next);
  assert.notEqual(three.tabs[0].tab, eight.tab);
});

test("three minutes without use save the profile for the same task", async (t) => {
  const state = setup(t);
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute - 1);
  assert.equal((await state.call("status")).browser, "running");
  assert.equal(state.names().filter((name) => name === "hold").length, 2);
  await state.until(100 + 3 * minute);
  const idle = await state.call("status");
  assert.deepEqual([idle.browser, idle.next, idle.tabs], ["stopped", next, []]);
  assert.deepEqual(state.names().slice(-4), ["close", "snapshot", "stop", "stop"]);
  assert(free(state));

  // Another five browsers run now. A refusal keeps the saved profile.
  assert.deepEqual(await state.execute(next), { refused: "too_many_browsers" });
  others.forEach((other) => state.pool.release(other));
  // A refused operation gives the slot back at once.
  assert.deepEqual(await state.execute(next, { repeats: state.first }), {
    refused: "nothing_to_repeat",
  });
  assert(free(state));
  state.pool.release("1");
  state.reopen();
  const resumed = await state.execute(next);
  assert.equal(resumed.operation.phase, "completed");
  assert.deepEqual(state.log.at(-2), ["start", { kind: "restore", snapshot: "private-handle" }]);
});

test("a call can keep the browser open for longer", async (t) => {
  const state = setup(t);
  const { next } = await state.execute(state.first, { keepOpenMinutes: 30 });
  await state.until(100 + 30 * minute - 1);
  assert(!state.names().includes("close"));
  await state.execute(next);
  // The next call without it returns to three minutes.
  await state.until(state.at + 3 * minute);
  assert(state.names().includes("close"));
});

test("a saved profile ends 24 hours after the last script", async (t) => {
  const state = setup(t);
  const { next } = await state.execute(state.first);
  await state.until(100 + day);
  assert.deepEqual(await state.execute(next), { refused: "no_task" });
  assert.equal(state.names().filter((name) => name === "start").length, 1);
});

test("a call during the save does not reach the browser", async (t) => {
  const held = gate();
  const state = setup(t, { snapshot: () => held.promise });
  const { next } = await state.execute(state.first);
  const saving = state.until(100 + 3 * minute);
  await state.reached("snapshot");
  assert.deepEqual(await state.execute(next), { refused: "saving" });
  assert.equal((await state.call("status")).browser, "stopped");
  held.resolve("private-handle");
  await saving;
  assert.equal((await state.execute(next)).operation.phase, "completed");
});

test("cancel tells a confirmed stop from an uncertain one", async (t) => {
  const state = setup(t, {
    run: (_input, signal) => aborted(signal, { stopped: true, tabs: [page(3)] }),
  });
  const running = state.execute(state.first, { script: "buy" });
  await state.reached("run");
  assert.deepEqual(await state.call("cancel", { operation: crypto.randomUUID() }), {
    refused: "no_operation",
  });
  const cancelled = await state.call("cancel", { operation: state.first });
  assert.equal(cancelled.operation.phase, "unknown");
  assert.equal(cancelled.firstUnknown, state.first);
  const { operation, result, tabs } = await running;
  assert.deepEqual([operation.phase, result], ["unknown", null]);
  // The agent has to look at this tab before it repeats the script.
  assert.deepEqual((await state.call("status")).tabs, tabs);
  assert.equal(tabs.length, 1);
  assert.deepEqual(await state.call("cancel", { operation: state.first }), {
    refused: "not_running",
  });
  assert.deepEqual(await state.execute(cancelled.next, { script: "buy" }), {
    refused: "unknown_outcome",
    operation: state.first,
  });
  assert.equal((await state.call("status")).browser, "running");
});

test("a cancel before the browser is ready sends nothing", async (t) => {
  const held = gate();
  const state = setup(t, { start: () => held.promise });
  const running = state.execute(state.first);
  await state.reached("start");
  const cancelling = state.call("cancel", { operation: state.first });
  held.resolve();
  assert.equal((await cancelling).operation.phase, "cancelled");
  assert.equal((await running).operation.phase, "cancelled");
  assert(!state.names().includes("run"));
  assert.equal((await state.call("status")).browser, "running");
});

for (const [what, faults] of [
  ["a browser that does not start", { start: failed }],
  ["a script with an uncertain end", { run: failed }],
])
  test(`${what} ends the task and gives its slot back`, async (t) => {
    const state = setup(t, faults);
    assert.deepEqual(await state.execute(state.first), { refused: "no_task" });
    assert.deepEqual(await state.call("status"), { refused: "no_task" });
    assert(state.names().includes("stop"));
    assert(free(state));
  });

test("a crash while idle ends the task", async (t) => {
  const state = setup(t);
  await state.execute(state.first);
  state.crash();
  await turn();
  assert.deepEqual(await state.call("status"), { refused: "no_task" });
  assert(state.names().includes("stop"));
});

test("a failed save ends the task", async (t) => {
  const state = setup(t, { close: failed });
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute);
  assert(!state.names().includes("snapshot"));
  assert.deepEqual(await state.execute(next), { refused: "no_task" });
});

test("close ends the task during a script and can be repeated", async (t) => {
  const state = setup(t, { run: never });
  const running = state.execute(state.first);
  await state.reached("run");
  assert.deepEqual(await state.call("close_session"), { closed: true });
  assert.deepEqual(await running, { refused: "no_task" });
  assert.deepEqual(await state.call("close_session"), { closed: true });
  assert.deepEqual(await state.execute(state.first), { refused: "no_task" });
});

test("close during the wait for a slot starts nothing", async (t) => {
  const state = setup(t);
  const running = state.execute(state.first);
  assert.deepEqual(await state.call("close_session"), { closed: true });
  assert.deepEqual(await running, { refused: "no_task" });
  assert(!state.names().includes("start"));
  assert(free(state));
});

test("a new instance stops the guest of the old one before anything else", async (t) => {
  const state = setup(t, { run: never });
  void state.execute(state.first);
  await state.reached("run");
  state.reopen();
  assert.deepEqual(await state.call("status"), { refused: "no_task" });
  assert(!state.names().includes("stop"));
  await state.until(state.at + minute);
  assert(state.names().includes("stop"));
  assert(free(state));
});

test("an unconfirmed stop keeps the slot and the saved profile", async (t) => {
  let works = true;
  const stop = () => (works ? undefined : failed());
  const state = setup(t, { stop });
  const { next } = await state.execute(state.first);
  // The save succeeds. The slot cannot be given back.
  const { release } = state.pool;
  state.pool.release = () => {
    throw new Error("synthetic");
  };
  await state.until(100 + 3 * minute);
  works = false;
  assert.deepEqual(await state.execute(next), { refused: "profile_unavailable" });
  assert(!free(state));
  works = true;
  state.pool.release = release;
  await state.until(state.at + minute);
  assert.equal((await state.execute(next)).operation.phase, "completed");
});

test("a late start is stopped again before its slot is free", async (t) => {
  const held = gate();
  const state = setup(t, { start: () => held.promise });
  const running = state.execute(state.first);
  await state.reached("start");
  assert.deepEqual(await state.call("close_session"), { closed: true });
  assert(!free(state));
  held.resolve();
  assert.deepEqual(await running, { refused: "no_task" });
  assert.deepEqual(state.names(), ["start", "stop", "stop"]);
  others.forEach((other) => state.pool.release(other));
  assert(free(state));
});

test("a start that never ends loses its browser after two minutes", async (t) => {
  const state = setup(t, { start: (lease) => aborted(lease).then(failed) });
  const running = state.execute(state.first);
  await state.reached("start");
  await state.until(state.at + 2 * minute - 1);
  assert.equal((await state.call("status")).operation.phase, "accepted");
  await state.until(state.at + 1);
  assert.deepEqual(await running, { refused: "no_task" });
});

test("a script that does not stop loses its browser after 30 seconds", async (t) => {
  const limited = setup(t, { run: never });
  const lost = limited.execute(limited.first);
  await limited.reached("run");
  await limited.until(100 + 10 * minute);
  assert.equal((await limited.call("status")).operation.phase, "dispatched");
  await limited.until(100 + 10.5 * minute);
  assert.deepEqual(await lost, { refused: "no_task" });

  const cancelled = setup(t, { run: never });
  void cancelled.execute(cancelled.first);
  await cancelled.reached("run");
  const cancelling = cancelled.call("cancel", { operation: cancelled.first });
  await turn();
  await cancelled.until(100 + 0.5 * minute);
  assert.deepEqual(await cancelling, { refused: "no_task" });
  assert(cancelled.names().includes("stop"));
});

test("a save that never ends loses the profile after five minutes", async (t) => {
  const state = setup(t, { snapshot: never });
  const { next } = await state.execute(state.first);
  await state.until(100 + 8 * minute - 1);
  assert.deepEqual(await state.execute(next), { refused: "saving" });
  await state.until(100 + 8 * minute);
  assert.deepEqual(await state.execute(next), { refused: "no_task" });
  assert(free(state));
});

test("a shutdown that never answers does not block later calls", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const state = setup(t, { stop: never });
  await state.execute(state.first);
  const closing = assert.rejects(state.call("close_session"), /Late reply/u);
  await state.reached("stop");
  t.mock.timers.tick(minute / 2);
  await closing;
  assert.deepEqual(await state.call("status"), { refused: "no_task" });
  assert(!free(state));
  assert.equal(state.alarm, state.at + minute);
});
