import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerBrowsers } from "./browsers.mjs";
import { sqlite } from "./test-storage.mjs";

const day = 86_400_000;
const saved = (snapshot) => ({ used: true, snapshot });
const unused = { used: false, snapshot: null };

function setup(t) {
  const db = sqlite(t);
  const state = { at: 100 };
  state.reopen = () => (state.browsers = ownerBrowsers(db.open(), () => state.at));
  state.reopen();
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

test("one run holds a named profile and gets its last copy once", (t) => {
  const state = setup(t);
  const { browsers } = state;
  assert.deepEqual(browsers.take("1", "work", "one"), { snapshot: null });
  assert.deepEqual(browsers.take("2", "work", "two"), { refused: "profile_in_use", holder: "one" });
  assert.deepEqual(browsers.take("2", "other"), { snapshot: null });
  state.at = 200;
  browsers.release("1", saved("copy"));
  assert.deepEqual(browsers.list(), {
    profiles: [
      { name: "work", lastUsed: new Date(200).toISOString(), busy: false },
      { name: "other", lastUsed: new Date(100).toISOString(), busy: true },
    ],
  });
  const fresh = state.reopen();
  assert.deepEqual(fresh.take("3", "work"), { snapshot: "copy" });
  // A late release of the earlier run neither frees nor restores it.
  fresh.release("1", saved("copy"));
  assert.deepEqual(fresh.take("4", "work"), { refused: "profile_in_use", holder: null });
  // Without a clean save the earlier copy stays unused.
  fresh.release("3", saved(null));
  assert.deepEqual(fresh.take("4", "work"), { snapshot: null });
});

test("a run from before tasks were recorded keeps its profile", (t) => {
  const db = sqlite(t);
  const { sql } = db.open();
  sql.exec("CREATE TABLE runs (run TEXT PRIMARY KEY, profile TEXT UNIQUE)");
  sql.exec("INSERT INTO runs VALUES ('1', 'work')");
  ownerBrowsers(db.open());
  const browsers = ownerBrowsers(db.open());
  assert.deepEqual(browsers.take("2", "work", "two"), { refused: "profile_in_use", holder: null });
  browsers.release("1", unused);
  assert.deepEqual(browsers.take("2", "work", "two"), { snapshot: null });
});

test("a copy that Cloudflare may have deleted is not used", (t) => {
  const state = setup(t);
  state.browsers.take("1", "work");
  state.browsers.release("1", saved("copy"));
  state.at += 29 * day;
  assert.deepEqual(state.browsers.take("2", "work"), { snapshot: null });
});

test("an unused copy goes back with its age", (t) => {
  const state = setup(t);
  state.browsers.take("1", "work");
  state.browsers.release("1", saved("copy"));
  state.at += 28 * day;
  assert.deepEqual(state.browsers.take("2", "work"), { snapshot: "copy" });
  state.browsers.release("2", unused);
  assert.deepEqual(state.browsers.take("3", "work"), { snapshot: "copy" });
  state.browsers.release("3", unused);
  state.at += day;
  assert.deepEqual(state.browsers.take("4", "work"), { snapshot: null });
});

test("a copy that never works is given up after some tries and an hour", (t) => {
  const state = setup(t);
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
  const state = setup(t);
  state.browsers.release("1", unused);
  state.at += day;
  assert.throws(() => state.reopen().take("1", "work"));
  assert.deepEqual(state.browsers.take("2", "work"), { snapshot: null });
});

test("the overview has every task that the owner can see something of", (t) => {
  const state = setup(t);
  let { browsers } = state;
  const working = { version: 1, profile: "work", state: "working", running: true };
  browsers.take("1", "work", "one");
  browsers.tell("one", working);
  state.at = 200;
  browsers.tell("two", { version: 5, profile: null, state: "asking", running: false });
  const two = { task: "two", profile: null, state: "asking", running: false };
  browsers = state.reopen();
  assert.deepEqual(browsers.overview(), {
    profiles: ["work"],
    tasks: [two, { task: "one", profile: "work", state: "working", running: true }],
  });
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
