import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { test } from "vitest";
import { namedAccounts } from "./accounts.ts";
import { ownerView, type Page } from "./owner-view.ts";
import { taskRecords } from "./task-records.ts";
import { taskTables } from "./task-tables.ts";
import { temporaryTask } from "./temporary-task.ts";
import { sqlite } from "./test-storage.ts";

type Options = Parameters<typeof ownerView>[0];
const clock = () => 100;

// The browser is only what the view reads of it.
function setup(t, tellList: (state: any) => Promise<unknown> = async () => {}) {
  const storage = sqlite(t, taskTables).open();
  const records = taskRecords(storage, clock);
  const coordinator = temporaryTask(storage, clock);
  records.create("shop");
  coordinator.open();
  const state: { run: object | null; starts: boolean; told: any[] } = {
    run: null,
    starts: false,
    told: [],
  };
  const view = ownerView({
    records,
    coordinator,
    named: namedAccounts(storage.sql, clock),
    browser: {
      opened: () => state.run,
      current: () => records.profile(),
    } as unknown as Options["browser"],
    openTabs: () => [],
    control: { now: () => null, starts: () => state.starts },
    tellList: (seen) => {
      state.told.push(seen);
      return tellList(seen);
    },
    waitUntil: () => {},
    clock,
    wait: turn,
  });
  const shown: any[] = [];
  const page: Page = { send: (text) => shown.push(JSON.parse(text)), close() {} };
  return { view, records, coordinator, state, page, shown };
}
const running = {
  closing: null,
  savingAt: null,
  operation: null,
  since: 5,
  idleAt: 9,
  handed: null,
  browser: { screen: { number: () => 1 } },
};

test("a page gets what has changed at the end of a turn", async (t) => {
  const { view, state, page, shown } = setup(t);
  view.join(page);
  view.show(page);
  assert.deepEqual([shown.length, shown[0].browser, shown[0].startable], [1, "stopped", true]);
  state.starts = true;
  view.announce();
  state.run = running;
  view.announce();
  await turn();
  view.announce();
  await turn();
  assert.deepEqual(
    shown.map(({ browser, until }) => [browser, until]),
    [
      ["stopped", null],
      ["running", 9],
    ],
  );
  view.leave(page);
  state.run = null;
  view.announce();
  await turn();
  assert.equal(shown.length, 2);
});

test("a note stays on its page until the next operation", async (t) => {
  const { view, page, shown } = setup(t);
  view.join(page);
  view.note(page, "late");
  await turn();
  assert.equal(shown.at(-1).note, "late");
  view.forgetNotes();
  view.announce();
  await turn();
  assert.equal(shown.at(-1).note, null);
});

test("the list hears of each state with a higher version, and again after a failure", async (t) => {
  let fails = 1;
  const { view, records, state } = setup(t, async () => {
    fails -= 1;
    if (fails >= 0) throw new Error("synthetic");
  });
  view.announce();
  await turn();
  await turn();
  state.run = running;
  view.announce();
  await turn();
  await records.clear();
  state.run = null;
  view.announce();
  await turn();
  const told = state.told.map(({ version, profile, state: stage }) => [version, profile, stage]);
  assert.deepEqual(told, [
    [100, "shop", null],
    [100, "shop", null],
    [101, "shop", "idle"],
    [102, "shop", null],
  ]);
});
