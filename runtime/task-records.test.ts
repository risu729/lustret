import assert from "node:assert/strict";
import { test } from "vitest";
import { Refusal } from "./refusal.ts";
import { taskRecords } from "./task-records.ts";
import { taskTables } from "./task-tables.ts";
import { sqlite } from "./test-storage.ts";

const minute = 60_000;
const day = 86_400_000;
const gone = (error) => error instanceof Refusal && error.reason === "no_task";

function fixture(t, profile: string | null = null) {
  const db = sqlite(t, taskTables);
  const now = { at: 0 };
  const open = () => taskRecords(db.open(), () => now.at);
  const records = open();
  records.create(profile);
  return { records, open, now };
}

test("a task is created once and keeps its profile", (t) => {
  const { records, open } = fixture(t, "shop");
  assert.throws(() => records.create("other"));
  assert.equal(open().profile(), "shop");
});

test("without a task there is nothing to read, and nothing is written", (t) => {
  const storage = sqlite(t).open();
  const records = taskRecords(storage, () => 0);
  assert.equal(records.exists(), false);
  assert.throws(() => records.profile(), gone);
  assert.deepEqual([records.slot(), records.due()], [undefined, false]);
  assert.deepEqual(storage.sql.exec("SELECT name FROM sqlite_master").toArray(), []);
  records.create(null);
  assert.equal(records.profile(), null);
});

test("the files go after their time, but never while a browser may run", (t) => {
  const { records, now } = fixture(t);
  // So a task that was closed goes at once.
  assert.equal(records.due(), true);
  records.keepFor(2 * day);
  records.keepAtLeast(minute);
  assert.equal(records.scheduleClean(), 2 * day);
  records.keepAtLeast(3 * day);
  now.at = 3 * day - 1;
  assert.equal(records.due(), false);
  now.at += 1;
  assert.equal(records.due(), true);
  records.hold("run");
  assert.equal(records.due(), false);
  records.released();
  records.keepFor(null);
  // An upload gives no time of its own while a browser may run.
  records.keepAtLeast(minute);
  assert.equal(records.scheduleClean(), 4 * day);
});

test("the end of a browser forgets its slot, its copy and its scripts", (t) => {
  const { records } = fixture(t, "shop");
  records.hold("run");
  records.use();
  records.saved("copy");
  records.countScript(5);
  records.countScript(7);
  assert.deepEqual({ ...records.slot() }, { held: "run", used: 1, copy: "copy" });
  assert.deepEqual({ ...records.scripts() }, { number: 2, time: 12 });
  records.released();
  assert.deepEqual({ ...records.slot() }, { held: null, used: 0, copy: null });
  assert.deepEqual(records.scripts(), { number: 0, time: 0 });
});

test("only the last request and the last page are kept", (t) => {
  const { records, now } = fixture(t);
  assert.deepEqual(records.asked(), { message: "", address: null, at: null });
  records.ask("first", "https://a.example.test/");
  now.at = 5;
  records.ask("second", null);
  assert.deepEqual({ ...records.asked() }, { message: "second", address: null, at: 5 });
  records.losePage("https://a.example.test/");
  records.losePage("https://b.example.test/");
  assert.equal(records.lostPage(), "https://b.example.test/");
  records.forgetPage();
  assert.equal(records.lostPage(), null);
});

test("nothing is read after the records are gone", async (t) => {
  const { records } = fixture(t);
  await records.clear();
  assert.deepEqual([records.gone(), records.exists()], [true, false]);
  assert.throws(() => records.profile(), gone);
});
