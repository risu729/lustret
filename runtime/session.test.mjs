import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import * as v from "valibot";
import { outputs, parseReply } from "../mcp/tools.mjs";
import { ownerBrowsers } from "./browsers.mjs";
import { session } from "./session.mjs";
import { sqlite } from "./test-storage.mjs";

const minute = 60_000;
const day = 86_400_000;
const scope = {
  owner: "synthetic",
  task: crypto.randomUUID(),
  authorization: "current",
  profile: null,
};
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

const linked = crypto.randomUUID();
const link = { url: "https://files.example.test/a", expires: "2026-12-23T10:00:00.000Z" };

// Only the guest is synthetic. run answers each script. It can wait.
function setup(t, { run = () => outcome(), profile = null, pool, ...faults } = {}) {
  const db = sqlite(t);
  const shared = pool ?? ownerBrowsers(sqlite(t).open(), () => state.at);
  shared.tasks ??= new Map();
  const id = crypto.randomUUID();
  const log = [];
  const pending = [];
  const state = { at: 100, alarm: null, files: [], log, pending, pool: shared, faults, db };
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
      report: async () => faults.report?.(),
      run(input, signal) {
        log.push(["run", input]);
        return Promise.race([lost.promise, Promise.try(() => run(input, signal))]);
      },
      clear(domain) {
        log.push(["clear", domain]);
        return Promise.race([lost.promise, Promise.try(() => faults.clear(domain))]);
      },
      async close() {
        log.push("close");
        exit.resolve();
        await faults.close?.();
      },
    };
  }
  const files = {
    list: () => state.files,
    upload: async ({ name }) =>
      faults.full ? null : { path: `/files/in/${linked}/${name}`, ...link },
    download: async (file) => (file === linked ? { name: "a", bytes: 1, ...link } : null),
    async clear() {
      log.push("clear files");
      return faults.clearFiles?.() ?? true;
    },
  };
  const guest = {
    accepts: (snapshot) => snapshot !== "outdated",
    async start({ launch, lease, begin }) {
      log.push(["start", launch]);
      await faults.prepare?.();
      await begin();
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
  function stored() {
    const opened = db.open();
    return {
      ...opened,
      sync: async () => faults.sync?.(),
      deleteAll: () => (faults.deleteAll ?? opened.deleteAll)(),
    };
  }
  // A new instance over the same storage, as after a deployment.
  state.reopen = () => {
    state.task = session({
      storage: stored(),
      guest,
      files,
      browsers: {
        take: async (...args) => shared.take(...args),
        release: async (...args) => shared.release(...args),
        usage: async (task) => faults.usage?.() ?? shared.tasks.get(task).task.usage(),
      },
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
  shared.tasks.set(id, state);
  const opened = state.task.open({ ...scope, task: id, profile });
  v.parse(outputs.open_session, opened);
  state.first = opened.next;
  return state;
}

const unused = { used: false, snapshot: null };
// Take every browser that is left.
function occupy({ pool }) {
  const runs = [];
  for (;;) {
    const run = crypto.randomUUID();
    if (pool.take(run, null).refused) return runs;
    runs.push(run);
  }
}
const vacate = ({ pool }, runs) => runs.forEach((run) => pool.release(run, unused));
function free(state) {
  const runs = occupy(state);
  vacate(state, runs);
  return runs.length === 5;
}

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
  assert.deepEqual([log.length, state.alarm], [0, 100 + 2 * day]);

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
    browsers: {},
    setAlarm: assert.fail,
    waitUntil: assert.fail,
  });
  const args = { operation: state.first, script: "1" };
  const names = ["execute", "status", "cancel", "clear_site_data", "close_session"];
  const replies = await Promise.all(names.map((name) => empty.call(name, args)));
  assert.deepEqual(
    replies,
    names.map(() => ({ refused: "no_task" })),
  );
  await empty.alarm();
});

test("a script reaches the browser only after its record is safe", async (t) => {
  const held = gate();
  // The first one records that Chrome starts.
  let records = 0;
  const state = setup(t, { sync: () => (records += 1) > 1 && held.promise });
  const running = state.execute(state.first);
  await state.reached("start");
  await turn();
  assert.equal((await state.call("status")).operation.phase, "dispatched");
  assert(!state.names().includes("run"));
  held.resolve();
  assert.equal((await running).operation.phase, "completed");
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

test("tab handles belong to one browser", async (t) => {
  const replies = [
    outcome({ tabs: [page(7), page(8)] }),
    outcome({ tabs: [page(8, "Renamed"), page(9)] }),
    outcome({ tabs: [page(8)] }),
  ];
  const state = setup(t, { run: () => replies.shift() });
  const one = await state.execute(state.first);
  const [seven, eight] = one.tabs;
  const two = await state.execute(one.next);
  assert.deepEqual(two.tabs[0], { tab: eight.tab, title: "Renamed" });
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
  const runs = occupy(state);
  assert.equal(runs.length, 5);

  // Another five browsers run now. A refusal keeps the saved profile.
  assert.deepEqual(await state.execute(next), { refused: "too_many_browsers" });
  vacate(state, runs);
  // A refused operation gives the slot back at once.
  assert.deepEqual(await state.execute(next, { repeats: state.first }), {
    refused: "nothing_to_repeat",
  });
  assert(free(state));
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

test("replies list the files of the task", async (t) => {
  const file = { file: crypto.randomUUID(), name: "receipt.pdf", bytes: 9 };
  const state = setup(t, {
    run: () => {
      state.files = [file];
      return outcome();
    },
    report: () => {
      state.files = [{ ...file, bytes: 10 }];
    },
  });
  assert.deepEqual((await state.call("status")).files, []);
  const ran = await state.execute(state.first);
  assert.deepEqual(ran.files, [file]);
  assert.deepEqual((await state.execute(state.first)).files, [file]);
  // A slow download can end after its script.
  assert.deepEqual((await state.call("status")).files, [{ ...file, bytes: 10 }]);
});

const cleaned = ({ log }) => log.includes("clear files");

test("a link needs a task, and a download also works after its end", async (t) => {
  const state = setup(t);
  const upload = { name: "a.txt", bytes: 1 };
  assert.equal((await state.call("create_upload", upload)).path, `/files/in/${linked}/a.txt`);
  assert.deepEqual(state.names(), []);
  const names = [".", "..", "a\uffff", "a\ud800"];
  const refused = names.map((name) => state.call("create_upload", { ...upload, name }));
  assert.deepEqual(
    await Promise.all(refused),
    names.map(() => ({ refused: "bad_name" })),
  );
  state.faults.full = true;
  assert.deepEqual(await state.call("create_upload", upload), { refused: "no_space" });
  await state.call("close_session");
  assert.deepEqual(await state.call("create_upload", upload), { refused: "no_task" });
  assert.equal((await state.call("create_download", { file: linked })).name, "a");
  const file = crypto.randomUUID();
  assert.deepEqual(await state.call("create_download", { file }), { refused: "no_file" });
  await state.until(100 + day);
  assert.deepEqual(await state.call("create_download", { file: linked }), { refused: "no_task" });
});

test("files and records go a day after the end of the task", async (t) => {
  const idle = setup(t);
  await idle.execute(idle.first);
  // This task could go on for a day after its last script.
  await idle.until(100 + 2 * day);
  assert(!cleaned(idle));
  await idle.until(100 + 2 * day + 3 * minute);
  assert(cleaned(idle));

  let rest = 1;
  const closed = setup(t, { clearFiles: () => (rest -= 1) < 0 });
  await closed.execute(closed.first);
  assert.deepEqual(await closed.call("close_session"), { closed: true });
  await closed.until(99 + day);
  assert(!cleaned(closed));
  // The bucket needs a second round.
  await closed.until(100 + day);
  assert.equal(closed.db.read("SELECT * FROM session").length, 1);
  await closed.until(100 + day + minute);
  assert.deepEqual(closed.db.read("SELECT name FROM sqlite_schema WHERE type = 'table'"), []);
  assert.deepEqual(await closed.call("status"), { refused: "no_task" });
  await closed.task.alarm();
  closed.reopen();
  assert.deepEqual(await closed.call("status"), { refused: "no_task" });

  const opened = setup(t);
  await opened.until(100 + 2 * day);
  assert(cleaned(opened));
});

test("a task about to be cleaned up waits for a new upload", async (t) => {
  const upload = { name: "a.txt", bytes: 1 };
  let during = null;
  const state = setup(t, { clearFiles: () => during?.() ?? true });
  await state.until(99 + 2 * day);
  await state.call("create_upload", upload);
  await state.until(98 + 2 * day + 60 * minute);
  assert(!cleaned(state));
  // The same while the files are being deleted.
  during = async () => {
    during = null;
    await state.call("create_upload", upload);
    return true;
  };
  await state.until(98 + 2 * day + 119 * minute);
  assert.equal(during, null);
  assert.equal((await state.call("status")).browser, "not_started");
  await state.until(100 + 2 * day + 121 * minute);
  assert.deepEqual(await state.call("status"), { refused: "no_task" });
});

test("a failed cleanup is repeated", async (t) => {
  const state = setup(t);
  state.faults.deleteAll = async () => {
    delete state.faults.deleteAll;
    throw new Error("synthetic");
  };
  state.at = 100 + 2 * day;
  await assert.rejects(state.task.alarm(), /synthetic/u);
  await state.task.alarm();
  assert.deepEqual(state.db.read("SELECT name FROM sqlite_schema WHERE type = 'table'"), []);
});

test("a named profile keeps its copy if Chrome never started", async (t) => {
  const pool = ownerBrowsers(sqlite(t).open(), () => 100);
  const first = setup(t, { profile: "shop", pool });
  await first.execute(first.first);
  await first.call("close_session");
  const failing = setup(t, {
    profile: "shop",
    pool,
    prepare: async () => {
      throw new Error("synthetic");
    },
  });
  assert.deepEqual(await failing.execute(failing.first), { refused: "no_task" });
  const next = setup(t, { profile: "shop", pool });
  await next.execute(next.first);
  const { log } = next;
  assert.deepEqual(log[0], ["start", { kind: "restore", snapshot: "private-handle" }]);
});

test("a browser that still runs keeps the files", async (t) => {
  const state = setup(t);
  const { next } = await state.execute(state.first);
  await state.until(100 + 23 * 60 * minute);
  // Restored close to the end of its first day.
  await state.execute(next, { keepOpenMinutes: 30 });
  await state.until(100 + 2 * day + 10 * minute);
  assert(!cleaned(state));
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

test("a site is cleared only after its domain was confirmed", async (t) => {
  const replies = [true, false];
  const state = setup(t, {
    clear: () => ({ cleared: replies.shift(), tabs: [page(2, "Other")] }),
  });
  const clear = (operation, args) => state.call("clear_site_data", { operation, ...args });
  const site = "www.shop.例え.jp";
  const asked = await clear(state.first, { site });
  assert.deepEqual(asked, { confirm: "xn--r8jz45g.jp", unicode: "例え.jp" });
  assert.deepEqual(await clear(state.first, { site: "co.jp" }), { refused: "bad_site" });
  assert.deepEqual(await clear(state.first, { site, confirm: site }), { refused: "not_confirmed" });
  assert.deepEqual([state.log.length, (await state.call("status")).next], [0, state.first]);

  const { confirm } = asked;
  const one = await clear(state.first, { site, confirm });
  assert.deepEqual([one.domain, one.operation.failed], [confirm, false]);
  assert.deepEqual(state.log, [
    ["start", { kind: "fresh" }],
    ["clear", confirm],
  ]);
  assert.deepEqual(
    (await state.call("status")).tabs.map(({ title }) => title),
    ["Other"],
  );
  // The same operation is not repeated, but a new one is.
  assert.deepEqual(await clear(state.first, { site, confirm }), { ...one, next: one.next });
  const two = await clear(one.next, { site: confirm, confirm });
  assert.equal(two.operation.failed, true);
  assert.equal(state.names().filter((name) => name === "clear").length, 2);
  assert.deepEqual(await state.execute(state.first), { refused: "stale_operation" });
});

test("a browser lost during a site reset ends the task", async (t) => {
  const state = setup(t, { clear: never });
  const args = { operation: state.first, site: "example.com", confirm: "example.com" };
  const clearing = state.call("clear_site_data", args);
  await state.reached("clear");
  state.crash();
  assert.deepEqual(await clearing, { refused: "no_task" });
  assert(free(state));
});

test("a slow site reset outlives a cancel and keeps the profile", async (t) => {
  const held = gate();
  const state = setup(t, { profile: "shared", clear: () => held.promise });
  const args = { operation: state.first, site: "example.com", confirm: "example.com" };
  const clearing = state.call("clear_site_data", args);
  await state.reached("clear");
  const cancelling = state.call("cancel", { operation: state.first });
  await turn();
  await state.until(state.at + 1.5 * minute - 1);
  held.resolve({ cleared: true, tabs: [] });
  assert.equal((await cancelling).operation.phase, "completed");
  assert.equal((await clearing).operation.failed, false);
  await state.call("close_session");
  assert.deepEqual(state.pool.take("next", "shared"), { snapshot: "private-handle" });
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
  assert.equal(occupy(state).length, 4);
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

const work = (extra) => ({ profile: "work", ...extra });
const started = ({ log }) => log.filter(([name]) => name === "start").map(([, launch]) => launch);

test("closing saves a named profile for the next task", async (t) => {
  const one = setup(t, work());
  await one.execute(one.first);
  const two = setup(t, work({ pool: one.pool }));
  assert.deepEqual(await two.execute(two.first), {
    refused: "profile_in_use",
    use: "idle",
    freeAt: new Date(100 + 3 * minute).toISOString(),
  });
  assert.deepEqual(await one.call("close_session"), { closed: true });
  assert.deepEqual(await one.call("status"), { refused: "no_task" });
  assert.deepEqual(one.names().slice(-4), ["close", "snapshot", "stop", "stop"]);
  // The refused operation is still unused.
  assert.equal((await two.execute(two.first)).operation.phase, "completed");
  assert.deepEqual(started(two), [{ kind: "restore", snapshot: "private-handle" }]);
});

test("an idle task lends its named profile and gets the newest copy back", async (t) => {
  const one = setup(t, work());
  const { next } = await one.execute(one.first);
  await one.until(100 + 3 * minute);
  const two = setup(t, work({ pool: one.pool, snapshot: () => "newer" }));
  await two.execute(two.first);
  assert.equal((await one.execute(next)).refused, "profile_in_use");
  await two.call("close_session");
  assert.equal((await one.execute(next)).operation.phase, "completed");
  assert.deepEqual(started(one), [{ kind: "fresh" }, { kind: "restore", snapshot: "newer" }]);
});

test("a refused task learns how the profile is used", async (t) => {
  const { promise, resolve } = gate();
  const saving = gate();
  const snapshot = () => saving.promise;
  const one = setup(t, work({ run: () => promise, snapshot }));
  const two = setup(t, work({ pool: one.pool }));
  const refused = async (use, freeAt = null) =>
    assert.deepEqual(await two.execute(two.first), { refused: "profile_in_use", use, freeAt });
  const running = one.execute(one.first, { keepOpenMinutes: 10 });
  await one.reached("run");
  await refused("running");
  resolve(outcome());
  await running;
  await refused("idle", new Date(100 + 10 * minute).toISOString());
  await one.until(100 + 10 * minute);
  await one.reached("snapshot");
  await refused("ending");
  // An instance that lost its browser has not given the profile back yet.
  one.reopen();
  await refused("ending");
  two.faults.usage = failed;
  await refused("unknown");
});

test("a task that closes during its script is returning the profile", async (t) => {
  const { promise, resolve } = gate();
  const one = setup(t, work({ run: () => promise }));
  const two = setup(t, work({ pool: one.pool }));
  const running = one.execute(one.first);
  await one.reached("run");
  const closing = one.call("close_session");
  // Let the close reach the point where it waits for the script.
  await new Promise(setImmediate);
  assert.equal((await two.execute(two.first)).use, "ending");
  resolve(outcome());
  await Promise.allSettled([running, closing]);
});

test("nobody is asked about a run without a recorded task", async (t) => {
  let asked = 0;
  const usage = () => {
    asked += 1;
    return { use: "ending", freeAt: null };
  };
  const state = setup(t, work({ usage }));
  state.pool.take("1", "work");
  assert.deepEqual(await state.execute(state.first), {
    refused: "profile_in_use",
    use: "unknown",
    freeAt: null,
  });
  assert.equal(asked, 0);
});

test("a task that gives no answer delays the refusal by five seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const one = setup(t, work());
  await one.execute(one.first);
  const asked = gate();
  const usage = () => {
    asked.resolve();
    return never();
  };
  const two = setup(t, work({ pool: one.pool, usage }));
  const waiting = two.execute(two.first);
  await asked.promise;
  t.mock.timers.tick(5000);
  assert.deepEqual(await waiting, { refused: "profile_in_use", use: "unknown", freeAt: null });
});

test("a refused operation gives a named copy back unused", async (t) => {
  const state = setup(t, work());
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute);
  assert.deepEqual(await state.execute(next, { repeats: state.first }), {
    refused: "nothing_to_repeat",
  });
  await state.execute(next);
  assert.deepEqual(started(state).at(-1), { kind: "restore", snapshot: "private-handle" });
});

test("a copy from an earlier image starts a fresh named profile", async (t) => {
  const state = setup(t, work({ snapshot: () => "outdated" }));
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute);
  assert.equal((await state.execute(next)).operation.phase, "completed");
  assert.deepEqual(started(state).at(-1), { kind: "fresh" });
});

test("an alarm is set before a browser is taken", async (t) => {
  const state = setup(t);
  const held = gate();
  const taken = gate();
  state.pool.take = () => {
    taken.resolve();
    return held.promise;
  };
  const running = state.execute(state.first);
  await taken.promise;
  assert.equal(state.alarm, state.at + minute);
  held.resolve({ refused: "too_many_browsers" });
  assert.deepEqual(await running, { refused: "too_many_browsers" });
});

test("a closing task has ended before its profile is free", async (t) => {
  const state = setup(t, work());
  const { next } = await state.execute(state.first);
  const { release } = state.pool;
  let status;
  state.pool.release = (...args) => {
    status = state.call("status", { operation: next });
    release(...args);
  };
  await state.call("close_session");
  assert.deepEqual(await status, { refused: "no_task" });
});

test("a lost reply about a named profile keeps its copy", async (t) => {
  const state = setup(t, work());
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute);
  const { take } = state.pool;
  state.pool.take = (...args) => {
    take(...args);
    throw new Error("synthetic");
  };
  await assert.rejects(state.execute(next));
  state.pool.take = take;
  state.reopen();
  await state.until(state.at + minute);
  assert.equal((await state.execute(next)).operation.phase, "completed");
  assert.deepEqual(started(state).at(-1), { kind: "restore", snapshot: "private-handle" });
});

test("a lost reply never brings an earlier copy back", async (t) => {
  const one = setup(t, work());
  const { next } = await one.execute(one.first);
  await one.until(100 + 3 * minute);
  const two = setup(t, work({ pool: one.pool, snapshot: () => "newer" }));
  await two.execute(two.first);
  await two.call("close_session");
  const { take } = one.pool;
  one.pool.take = (...args) => {
    take(...args);
    throw new Error("synthetic");
  };
  await assert.rejects(one.execute(next));
  one.pool.take = take;
  await one.execute(next);
  assert.deepEqual(started(one).at(-1), { kind: "restore", snapshot: "newer" });
});

test("a task that is closing admits nothing", async (t) => {
  const held = gate();
  const state = setup(t, work({ run: () => held.promise }));
  const running = state.execute(state.first);
  await state.reached("run");
  const closing = state.call("close_session");
  assert.deepEqual(await state.execute(crypto.randomUUID()), { refused: "no_task" });
  held.resolve(outcome());
  const { next } = await running;
  assert.deepEqual(await state.execute(next), { refused: "no_task" });
  await closing;
  assert.equal(started(state).length, 1);
});

test("closing during a script stops it and still saves a named profile", async (t) => {
  const state = setup(
    t,
    work({ run: (_input, signal) => aborted(signal, { stopped: true, tabs: [] }) }),
  );
  const running = state.execute(state.first);
  await state.reached("run");
  const closing = state.call("close_session");
  const again = state.call("close_session");
  assert.equal((await running).operation.phase, "unknown");
  assert.deepEqual([await closing, await again], [{ closed: true }, { closed: true }]);
  assert.equal(state.names().filter((name) => name === "snapshot").length, 1);
  assert.deepEqual(state.pool.take("1", "work"), { snapshot: "private-handle" });
});

test("closing during the start waits and saves a named profile", async (t) => {
  const held = gate();
  const state = setup(t, work({ start: () => held.promise }));
  const running = state.execute(state.first);
  await state.reached("start");
  const closing = state.call("close_session");
  held.resolve();
  assert.deepEqual(await closing, { closed: true });
  assert.equal((await running).operation.phase, "cancelled");
  assert.deepEqual(state.pool.take("1", "work"), { snapshot: "private-handle" });
});

test("closing gives up on a script that does not stop", async (t) => {
  const state = setup(t, work({ run: never }));
  const running = state.execute(state.first);
  await state.reached("run");
  const closing = state.call("close_session");
  await turn();
  await state.until(100 + 0.5 * minute);
  assert.deepEqual(await closing, { closed: true });
  assert.deepEqual(await running, { refused: "no_task" });
  assert(!state.names().includes("snapshot"));
  assert.deepEqual(state.pool.take("1", "work"), { snapshot: null });
});

test("a copy reaches the named profile even if the first try fails", async (t) => {
  const state = setup(t, work());
  await state.execute(state.first);
  const { release } = state.pool;
  state.pool.release = failed;
  await state.until(100 + 3 * minute);
  assert.equal(state.pool.take("1", "work").refused, "profile_in_use");
  state.pool.release = release;
  state.reopen();
  await state.until(state.at + minute);
  assert.deepEqual(state.pool.take("1", "work"), { snapshot: "private-handle" });
});

test("a crash keeps no copy of a named profile", async (t) => {
  const state = setup(t, work());
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute);
  await state.execute(next);
  state.crash();
  await turn();
  await turn();
  assert.deepEqual(state.pool.take("1", "work"), { snapshot: null });
});
