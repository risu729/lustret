import assert from "node:assert/strict";
import { test, type TestContext } from "vitest";
import { ownerBrowsers } from "./browsers.ts";
import { sqlite } from "./test-storage.ts";

type Told = Parameters<ReturnType<typeof ownerBrowsers>["tell"]>[1];
const day = 86_400_000;
const scripts = { number: 0, time: 0 };
const saved = (snapshot) => ({ used: true, snapshot, scripts });
const used = (at) => ({ network: "default", lastUsed: new Date(at).toISOString() });
const unused = { used: false, snapshot: null, scripts };

// The tests use short IDs instead of the random ones of the runtime.
function setup(t: TestContext, ...profiles: string[]) {
  const db = sqlite(t);
  const open = () => ownerBrowsers(db.open(), () => state.at);
  const state = {
    at: 100,
    db,
    browsers: undefined as ReturnType<typeof open>,
    reopen: () => (state.browsers = open()),
  };
  state.reopen();
  for (const profile of profiles) state.browsers.create(profile, `For ${profile}`);
  return state;
}

test("five browsers run at once and each ID counts once", (t) => {
  const { browsers, reopen } = setup(t);
  for (const run of ["1", "2", "3", "4", "5"])
    assert.deepEqual(browsers.take(run, null), { snapshot: null });
  const fresh = reopen();
  assert.deepEqual(fresh.take("6", null), { refused: "too_many_browsers" });
  assert.throws(() => fresh.take("5", null));
  fresh.release("5", saved(null));
  // A repeated or unknown release frees nothing else.
  fresh.release("5", saved(null));
  fresh.release("7", saved(null));
  assert.deepEqual(fresh.take("6", null), { snapshot: null });
  assert.deepEqual(fresh.take("8", null), { refused: "too_many_browsers" });
  assert.deepEqual(fresh.list(), { profiles: [] });
});

test("one run holds a kept profile and gets its last copy once", (t) => {
  const state = setup(t, "work", "other");
  const { browsers } = state;
  assert.deepEqual(browsers.take("1", "work", "one"), { snapshot: null });
  assert.deepEqual(browsers.take("2", "work", "two"), { refused: "profile_in_use", holder: "one" });
  assert.deepEqual(browsers.take("2", "other"), { snapshot: null });
  state.at = 200;
  browsers.release("1", saved("copy"));
  assert.deepEqual(browsers.list(), {
    profiles: [
      { profile: "work", name: "For work", ...used(200), busy: false },
      { profile: "other", name: "For other", ...used(100), busy: true },
    ],
  });
  const fresh = state.reopen();
  assert.deepEqual(fresh.take("3", "work"), { snapshot: "copy" });
  // A late release of the earlier run neither frees nor restores it.
  fresh.release("1", saved("copy"));
  assert.deepEqual(fresh.take("4", "work"), { refused: "profile_in_use", holder: null });
  // Without a clean save the earlier copy stays unused.
  fresh.release("3", saved(null));
  assert.deepEqual(fresh.take("4", "work"), { snapshot: null, lost: true });
  // The next one hears of it too, until there is a copy again.
  fresh.release("4", unused);
  assert.deepEqual(fresh.take("5", "work"), { snapshot: null, lost: true });
  fresh.release("5", saved("newer"));
  assert.deepEqual(fresh.take("6", "work"), { snapshot: "newer" });
});

test("a run from before tasks were recorded keeps its profile", (t) => {
  const db = sqlite(t);
  const { sql } = db.open();
  sql.exec("CREATE TABLE runs (run TEXT PRIMARY KEY, profile TEXT UNIQUE)");
  sql.exec("INSERT INTO runs VALUES ('1', 'work')");
  ownerBrowsers(db.open());
  const browsers = ownerBrowsers(db.open());
  browsers.create("work", "For work");
  assert.deepEqual(browsers.take("2", "work", "two"), { refused: "profile_in_use", holder: null });
  browsers.release("1", unused);
  assert.deepEqual(browsers.take("2", "work", "two"), { snapshot: null });
});

test("profiles are told apart by their IDs only", (t) => {
  const state = setup(t);
  const { browsers } = state;
  assert.deepEqual(browsers.take("1", "work"), { refused: "unknown_profile" });
  browsers.create("a", "Shop");
  state.at = 200;
  browsers.create("b", "Shop");
  assert.throws(() => browsers.create("b", "Another"));
  const never = { name: "Shop", network: "default", lastUsed: null, busy: false };
  assert.deepEqual(browsers.list().profiles, [
    { profile: "b", ...never },
    { profile: "a", ...never },
  ]);
  state.at = 300;
  assert.deepEqual([browsers.open("a"), browsers.open("Shop")], ["default", null]);
  assert.equal(browsers.list().profiles[0].profile, "a");
  browsers.take("1", "a");
  browsers.release("1", saved("copy"));
  assert.deepEqual(browsers.take("2", "b"), { snapshot: null });
  assert.deepEqual(browsers.take("3", "a"), { snapshot: "copy" });
});

test("a profile keeps the network that was last chosen for it", (t) => {
  const state = setup(t, "old");
  const { browsers } = state;
  browsers.create("work", "Work", "one");
  assert.equal(browsers.open("work"), "one");
  assert.equal(browsers.open("work", "two"), "two");
  const later = state.reopen();
  assert.equal(later.open("work"), "two");
  assert.equal(later.open("work", "default"), "default");
  assert.equal(later.open("work"), "default");
  // A choice for an unknown profile leaves nothing behind.
  assert.equal(later.open("other", "one"), null);
  assert.equal(state.db.read("SELECT * FROM profile_networks").length, 2);
  // An earlier version kept no network.
  state.db.open().sql.exec("DELETE FROM profile_networks");
  const migrated = state.reopen();
  assert.equal(migrated.open("old"), "default");
  assert.deepEqual(
    migrated.list().profiles.map(({ network }) => network),
    ["default", "default"],
  );
});

test("a profile that no task ever used goes after three days", (t) => {
  const state = setup(t);
  const { browsers } = state;
  state.at = 50 * day;
  for (const profile of ["used", "never", "waits"]) browsers.create(profile, "Shop");
  const listed = () =>
    browsers
      .list()
      .profiles.map(({ profile }) => profile)
      .toSorted();
  browsers.take("1", "used");
  browsers.release("1", unused);
  state.at += 3 * day;
  browsers.create("next", "Next");
  assert.deepEqual(listed(), ["never", "next", "used", "waits"]);
  // A task has opened with it and can still use it.
  assert.equal(browsers.open("waits"), "default");
  state.at += 1;
  browsers.create("last", "Last");
  assert.deepEqual(listed(), ["last", "next", "used", "waits"]);
});

test("a profile goes once its copy is too old", (t) => {
  const state = setup(t, "saved", "crashed", "holds", "asked", "opened");
  const { browsers, db } = state;
  const listed = () =>
    browsers
      .list()
      .profiles.map(({ profile }) => profile)
      .toSorted();
  for (const profile of ["saved", "crashed", "holds", "asked", "opened"]) {
    browsers.take(profile, profile);
    browsers.release(profile, saved(profile === "crashed" ? null : "copy"));
  }
  browsers.take("missed", "saved");
  browsers.release("missed", { ...unused, missed: true });
  browsers.take("long", "holds");
  state.at += 29 * day - 1;
  assert.deepEqual(listed(), ["asked", "crashed", "holds", "opened", "saved"]);
  assert.equal(browsers.open("asked"), "default");
  state.at += 1;
  // Each call deletes first, not only the lists.
  assert.equal(browsers.open("opened"), null);
  // One browser still runs, and a task has just asked for another profile.
  assert.deepEqual(
    browsers.overview().profiles.map(({ id }) => id),
    ["asked", "holds"],
  );
  assert.equal(browsers.open("saved"), null);
  assert.deepEqual(browsers.take("late", "saved"), { refused: "unknown_profile" });
  const left = ["missed_copies", "lost_profiles"].map((table) => db.read(`SELECT * FROM ${table}`));
  assert.deepEqual(left, [[], []]);
  const chosen = db.read("SELECT profile FROM profile_networks ORDER BY profile");
  assert.deepEqual(
    chosen.map(({ profile }) => profile),
    ["asked", "holds"],
  );
  // The asking task finds the profile, but not its logins.
  assert.deepEqual(browsers.take("next", "asked"), { snapshot: null, lost: true });
  browsers.release("next", saved("newer"));
  browsers.release("long", saved("newer"));
  state.at += 28 * day;
  assert.deepEqual(listed(), ["asked", "holds"]);
  // The age of the copy counts, not a browser that started later and did nothing.
  browsers.take("idle", "holds");
  browsers.release("idle", unused);
  state.at += day;
  assert.deepEqual(listed(), ["holds"]);
  // That task can still come back, although it has opened long ago.
  state.at += 2 * day;
  assert.deepEqual(browsers.take("again", "holds"), { snapshot: null, lost: true });
  browsers.release("again", unused);
  state.at += 3 * day + 1;
  assert.deepEqual(listed(), []);
});

test("a copy that Cloudflare may have deleted is not used", (t) => {
  const state = setup(t, "work");
  state.browsers.take("1", "work");
  state.browsers.release("1", saved("copy"));
  state.at += 29 * day;
  assert.deepEqual(state.browsers.take("2", "work"), { snapshot: null, lost: true });
});

test("an unused copy goes back with its age", (t) => {
  const state = setup(t, "work");
  state.browsers.take("1", "work");
  state.browsers.release("1", saved("copy"));
  state.at += 28 * day;
  assert.deepEqual(state.browsers.take("2", "work"), { snapshot: "copy" });
  state.browsers.release("2", unused);
  assert.deepEqual(state.browsers.take("3", "work"), { snapshot: "copy" });
  state.browsers.release("3", unused);
  state.at += day;
  assert.deepEqual(state.browsers.take("4", "work"), { snapshot: null, lost: true });
});

test("a copy that never works is given up after some tries and an hour", (t) => {
  const state = setup(t, "work");
  const { browsers } = state;
  const copy = { snapshot: "copy" };
  browsers.take("0", "work");
  browsers.release("0", saved("copy"));
  let run = 0;
  const failing = () => {
    run += 1;
    const taken = browsers.take(String(run), "work");
    browsers.release(String(run), { ...unused, missed: true });
    return taken;
  };
  for (const _ of [1, 2, 3, 4, 5]) assert.deepEqual(failing(), copy);
  state.at += day / 24;
  assert.deepEqual(failing(), { ...copy, optional: true });
  browsers.take("used", "work");
  browsers.release("used", saved("copy"));
  // Neither is a single failure after a long time, nor any other one.
  assert.deepEqual(failing(), copy);
  state.at += day;
  for (const again of ["a", "b", "c", "d"]) {
    assert.deepEqual(browsers.take(again, "work"), copy);
    browsers.release(again, unused);
  }
  // Another copy starts from the beginning.
  failing();
  failing();
  browsers.take("new", "work");
  browsers.release("new", saved("next"));
  assert.deepEqual(failing(), { snapshot: "next" });
});

test("a run that was released before it was taken holds nothing", (t) => {
  const state = setup(t, "work");
  state.browsers.release("1", unused);
  state.at += day;
  assert.throws(() => state.reopen().take("1", "work"));
  assert.deepEqual(state.browsers.take("2", "work"), { snapshot: null });
});

test("the overview has every task that the owner can see something of", (t) => {
  const state = setup(t, "work");
  let { browsers } = state;
  const times = { since: 90, until: null };
  const working = { version: 1, profile: "work", state: "working", running: true, ...times };
  browsers.take("1", "work", "one");
  browsers.tell("one", working);
  state.at = 200;
  browsers.tell("two", { version: 5, profile: null, state: "asking", running: false, ...times });
  const two = { task: "two", profile: null, state: "asking", running: false, ...times };
  browsers = state.reopen();
  assert.deepEqual(browsers.overview(), {
    browsers: 5,
    profiles: [{ id: "work", name: "For work", lastUsed: 100, keptUntil: null }],
    tasks: [two, { task: "one", profile: "work", state: "working", running: true, ...times }],
  });
  browsers.release("1", saved("copy"));
  assert.equal(browsers.overview().profiles[0].keptUntil, 200 + 29 * day);
  // What was sent first can arrive last.
  browsers.tell("one", { ...working, version: 3, state: null });
  browsers.tell("one", { ...working, version: 2 });
  assert.deepEqual(browsers.overview().tasks, [two]);
  // A task that could not tell its end does not stay for ever.
  state.at = 200 + 3 * day + 1;
  assert.deepEqual(browsers.overview().tasks, []);
  browsers.tell("one", { ...working, version: 4 });
  assert.deepEqual(
    browsers.overview().tasks.map(({ task }) => task),
    ["one"],
  );
});

test("the use of each browser and of the owner's time is kept for 30 days", (t) => {
  const db = sqlite(t);
  let at = 0;
  let browsers = ownerBrowsers(db.open(), () => at);
  browsers.create("work", "For work");
  let version = 0;
  const minute = 60_000;
  const tell = (minutes, state) => {
    at += minutes * minute;
    version += 1;
    // The only request came after one minute.
    const times = { since: state === "asking" ? minute : at, until: null };
    browsers.tell("one", { version, profile: "work", state, running: true, ...times });
  };
  const spans = () =>
    db
      .read("SELECT kind, task, profile, began, ended FROM spans ORDER BY id")
      .map(({ kind, task, profile, began, ended }) => {
        assert.deepEqual([task, profile], ["one", "work"]);
        return [kind, began / minute, ended === null ? null : ended / minute];
      });
  browsers.take("1", "work", "one");
  tell(0, "working");
  tell(1, "asking");
  tell(1, "owner");
  tell(1, "away");
  browsers = ownerBrowsers(db.open(), () => at);
  tell(1, "owner");
  assert.deepEqual(spans(), [
    ["browser", 0, null],
    ["asked", 1, 1],
    ["owner", 2, null],
  ]);
  // The owner did nothing, so the same request is there again once Selkies ended.
  tell(1, "idle");
  tell(0, "asking");
  tell(1, "owner");
  tell(2, "idle");
  // The owner's own start.
  tell(1, "owner");
  tell(1, null);
  at += minute;
  browsers.release("1", saved("copy"));
  browsers.release("1", saved("copy"));
  const all = [
    ["browser", 0, 11],
    ["asked", 1, 1],
    ["owner", 2, 5],
    ["owner", 6, 8],
    ["owner", 9, 10],
  ];
  assert.deepEqual(spans(), all);
  // What arrives late changes nothing.
  const late = { version: 1, profile: "work", state: "owner", running: true } as const;
  browsers.tell("one", late as Told);
  assert.deepEqual(spans(), all);
  at = 31 * day + 1;
  browsers.take("2", null, "two");
  const left = db.read("SELECT kind, began FROM spans WHERE task = 'one' ORDER BY id");
  assert.deepEqual(
    left.map(({ kind, began }) => [kind, began / minute]),
    [["asked", 1], ...[2, 6, 9].map((began) => ["owner", began])],
  );
});

test("the overview has the tasks whose browser can start again, until they end", (t) => {
  const state = setup(t, "work");
  const { browsers } = state;
  const stopped = { version: 1, profile: "work", state: null, running: false, since: null };
  browsers.tell("one", { ...stopped, until: 1000 });
  state.at += 1;
  browsers.tell("two", { ...stopped, profile: null, until: 2000 });
  // Nothing goes on in this one, and nothing can.
  browsers.tell("three", { ...stopped, until: null });
  const shown = { state: "stopped", running: false, since: null };
  const one = { task: "one", profile: "work", until: 1000, ...shown };
  const two = { task: "two", profile: null, until: 2000, ...shown };
  const list = () => browsers.overview().tasks;
  assert.deepEqual(list(), [two, one]);
  state.at = 1000;
  assert.deepEqual(list(), [two]);
  browsers.tell("two", { ...stopped, version: 2, until: null });
  assert.deepEqual(list(), []);
});

test("an earlier version can run in between", (t) => {
  const db = sqlite(t);
  let at = 100;
  const reopen = () => ownerBrowsers(db.open(), () => at);
  let browsers = reopen();
  browsers.create("work", "For work");
  const owner = { version: 1, profile: "work", state: "owner", running: true } as const;
  browsers.take("1", "work", "one");
  browsers.tell("one", { ...owner, since: 100, until: null });
  // What it writes: it knows neither the times nor the statistics.
  const { sql } = db.open();
  sql.exec("INSERT OR REPLACE INTO shown_tasks VALUES ('one', 2, 200, 'work', 'idle', 0)");
  sql.exec("DELETE FROM runs");
  at = 5 * day;
  browsers = reopen();
  const [seen] = browsers.overview().tasks;
  assert.equal(seen, undefined);
  at = 300;
  assert.deepEqual(browsers.overview().tasks, [
    { task: "one", profile: "work", state: "idle", running: false, since: null, until: null },
  ]);
  at = 5 * day;
  // Nobody knows for how long the browser ran and the owner acted.
  const { uses, taken } = browsers.statistics(0);
  assert.deepEqual([uses, taken], [[], 0]);
});

const minutes = (time) => time / 60_000;
test("the statistics split the time at midnight of the owner", (t) => {
  const state = setup(t, "work");
  const { browsers } = state;
  const hour = day / 24;
  // Nine hours before UTC, so its midnight is at 15:00 UTC.
  const offset = -540;
  const use = (run, profile, task, began, ended, counts) => {
    state.at = began;
    browsers.take(run, profile, task);
    state.at = ended;
    if (counts) browsers.release(run, { ...unused, scripts: counts });
  };
  const midnight = 40 * day + 15 * hour;
  // Its first half was before the 30 days.
  const first = midnight - 29 * day;
  use("0", "work", "zero", first - hour, first + hour, { number: 1, time: 1000 });
  use("1", "work", "one", midnight - hour, midnight + 2 * hour, { number: 3, time: 5000 });
  use("2", null, "two", midnight + 2 * hour, midnight + 3 * hour, null);
  const { start, days, uses, ...all } = browsers.statistics(offset);
  assert.equal(start, first);
  assert.deepEqual([days.length, minutes(days[0]), minutes(days[28])], [30, 60, 60]);
  assert.equal(minutes(days[29]), 180);
  assert.deepEqual(
    uses.map(([name, time]) => [name, minutes(time)]),
    [
      ["work", 240],
      ["two", 60],
    ],
  );
  assert.deepEqual(all, {
    tasks: 3,
    asked: 0,
    taken: 0,
    owner: 0,
    scripts: 4,
    scriptTime: 6000,
  });
});

test("a refusal names the tasks whose browser nobody uses yet", (t) => {
  const state = setup(t, "work");
  const { browsers } = state;
  const profile = () => state.browsers.list().profiles[0];
  state.at = 200;
  assert.deepEqual(browsers.take("1", "work", "one", true), { snapshot: null });
  assert.deepEqual([profile().lastUsed, profile().busy], [null, false]);
  const refused = { refused: "profile_in_use", holder: "one" };
  assert.deepEqual(browsers.take("2", "work", "two"), { ...refused, unused: ["one"] });
  browsers.take("2", null, "two");
  browsers.take("3", null, "three", true);
  for (const run of ["4", "5"]) browsers.take(run, null);
  const full = { refused: "too_many_browsers" };
  assert.deepEqual(state.reopen().take("6", null), { ...full, unused: ["one", "three"] });
  state.browsers.use("1");
  assert.deepEqual([profile().lastUsed, profile().busy], [new Date(200).toISOString(), true]);
  assert.deepEqual(state.browsers.take("6", "work"), refused);
  assert.deepEqual(state.browsers.take("6", null), { ...full, unused: ["three"] });
  state.browsers.use("3");
  assert.deepEqual(state.browsers.take("6", null), full);
  // One that comes late changes nothing.
  state.browsers.release("1", unused);
  state.at = 300;
  state.browsers.use("1");
  assert.equal(profile().lastUsed, new Date(200).toISOString());
});
