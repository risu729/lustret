import assert from "node:assert/strict";
import { test } from "vitest";
import { namedAccounts } from "./accounts.ts";
import { ignore } from "./limits.ts";
import { Refusal } from "./refusal.ts";
import { taskBrowser } from "./task-browser.ts";
import { taskRecords } from "./task-records.ts";
import { taskTables } from "./task-tables.ts";
import { temporaryTask } from "./temporary-task.ts";
import { sqlite } from "./test-storage.ts";

const minute = 60_000;
type Options = Parameters<typeof taskBrowser>[0];

// No operation runs here. See session.test.ts for those.
function setup(t, answers: object[] = [{ snapshot: null }]) {
  const storage = sqlite(t, taskTables).open();
  const now = { at: 0 };
  const calls: unknown[] = [];
  const pending: Promise<unknown>[] = [];
  const clock = () => now.at;
  const records = taskRecords(storage, clock);
  const coordinator = temporaryTask(storage, clock);
  records.create(null);
  coordinator.open();
  const exit = Promise.withResolvers<void>();
  const guest = {
    async start({ begin, launch }) {
      calls.push(["start", launch.kind]);
      await begin();
      return { ended: exit.promise, hold() {}, screen: { failed: () => false } };
    },
    stop: async () => calls.push("stop"),
  };
  const browsers = {
    take: async (_run, _profile, _task, early) => {
      calls.push(["take", early]);
      return answers.shift();
    },
    release: async (_run, { used }) => calls.push(["release", used]),
    giveWay: async (task) => calls.push(["give way", task]),
    use: async () => calls.push("use"),
  };
  const browser = taskBrowser({
    task: "one",
    storage,
    records,
    coordinator,
    named: namedAccounts(storage.sql, clock),
    guest: guest as unknown as Options["guest"],
    browsers: browsers as unknown as Options["browsers"],
    files: { clear: async () => true },
    setAlarm: ignore,
    waitUntil: (work) => pending.push(work),
    log: ignore,
    clock,
    changed: ignore,
    ended: () => calls.push("ended"),
  });
  const settled = async () => {
    const { length } = pending;
    await Promise.all(pending);
    if (pending.length > length) await settled();
  };
  return { browser, records, calls, now, settled, crash: () => exit.resolve() };
}

test("a browser that is lent but not needed goes back unused", async (t) => {
  const { browser, records, calls } = setup(t);
  await browser.exclusive(() => browser.lend(null));
  assert.notEqual(records.slot()?.held, null);
  assert.equal(browser.started(), false);
  await browser.giveBack();
  assert.deepEqual(calls, [["take", false], "stop", ["release", false]]);
  assert.equal(records.slot()?.held, null);
});

test("unused browsers of other tasks give way, and a refusal leaves no slot", async (t) => {
  const refused = { refused: "too_many_browsers", unused: ["two", "three"] };
  const { browser, records, calls } = setup(t, [refused, refused, refused]);
  const lent = browser.exclusive(() => browser.lend(null));
  await assert.rejects(
    lent,
    (error) => error instanceof Refusal && error.reason === "too_many_browsers",
  );
  const taken = ["take", false];
  assert.deepEqual(calls, [taken, ["give way", "two"], taken, ["give way", "three"], taken]);
  assert.equal(records.slot()?.held, null);
});

test("a browser that started early belongs to the first operation", async (t) => {
  const { browser, records, calls } = setup(t);
  records.keepFor(minute);
  browser.startEarly();
  await browser.exclusive(ignore);
  assert.deepEqual([browser.started(), browser.opened()], [true, null]);
  assert.equal(browser.usage().use, "idle");
  browser.begin(null, null, { kind: "fresh" });
  assert.equal(browser.opened()?.early, true);
  await browser.opened()?.start;
  // The time to delete the files counts from the end of the browser.

  records.hold(null);
  assert.equal(records.due(), true);
  assert.deepEqual(calls, [["take", true], ["start", "fresh"], "use"]);
});

test("an early browser that ends by itself leaves the task as it was", async (t) => {
  const { browser, calls, settled, crash } = setup(t);
  browser.startEarly();
  await browser.exclusive(ignore);
  crash();
  await settled();
  assert.equal(browser.started(), false);
  assert.equal(browser.current(), null);
  assert(!calls.includes("ended"));
  assert.deepEqual(calls.at(-1), ["release", false]);
});

test("an early browser stops after three minutes without an operation", async (t) => {
  const { browser, calls, now } = setup(t);
  browser.startEarly();
  await browser.exclusive(ignore);
  now.at = 3 * minute - 1;
  await browser.alarm();
  assert.equal(browser.started(), true);
  now.at += 1;
  await browser.alarm();
  assert.equal(browser.started(), false);
  assert.deepEqual(calls.slice(-2), ["stop", ["release", false]]);
});
