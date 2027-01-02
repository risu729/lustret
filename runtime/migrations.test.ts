import assert from "node:assert/strict";
import { test } from "vitest";
import { ownerBrowsers } from "./browsers.ts";
import { browsersTables } from "./browsers-tables.ts";
import { migrate, type Step } from "./migrations.ts";
import { temporaryTask } from "./temporary-task.ts";
import { taskTables } from "./task-tables.ts";
import { sqlite } from "./test-storage.ts";

// The tables as the last release without schema_migration made them.
const earlierTask = `
  CREATE TABLE files (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL, etag TEXT NOT NULL
  );
  CREATE TABLE files_written (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), bytes INTEGER NOT NULL
  );
  CREATE TABLE uploads (path TEXT PRIMARY KEY);
  CREATE TABLE session (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner TEXT NOT NULL, task TEXT NOT NULL, authorization TEXT NOT NULL,
    profile TEXT, held TEXT, used INTEGER NOT NULL, copy TEXT, clean INTEGER
  );
  CREATE TABLE request (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), message TEXT, address TEXT,
    at INTEGER NOT NULL
  );
  CREATE TABLE last_page (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), address TEXT NOT NULL
  );
  CREATE TABLE scripts (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), number INTEGER NOT NULL,
    time INTEGER NOT NULL
  );
  CREATE TABLE accounts (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), named TEXT NOT NULL
  );
  CREATE TABLE operation_task (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner TEXT NOT NULL, task TEXT NOT NULL, authorization TEXT NOT NULL,
    next_id TEXT
  );
  CREATE TABLE operations (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
    repeats TEXT, phase TEXT NOT NULL CHECK (phase IN
      ('accepted','dispatched','completed','cancelled','unknown','reconciled')),
    failed INTEGER, person_needed INTEGER,
    CHECK ((phase = 'completed') = (failed IS NOT NULL)),
    CHECK ((phase = 'completed') = (person_needed IS NOT NULL))
  );
  CREATE INDEX by_phase ON operations (phase, seq);
  CREATE TABLE unnamed_profile (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner TEXT NOT NULL, task TEXT NOT NULL, authorization TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('active','saving','idle','restoring','closed')),
    revision INTEGER NOT NULL, last_used INTEGER NOT NULL,
    snapshot TEXT,
    CHECK ((phase = 'idle') = (snapshot IS NOT NULL))
  );`;
const earlierBrowsers = `
  CREATE TABLE runs (run TEXT PRIMARY KEY, profile TEXT UNIQUE);
  ALTER TABLE runs ADD COLUMN task TEXT;
  ALTER TABLE runs ADD COLUMN early INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE ended_runs (run TEXT PRIMARY KEY, at INTEGER NOT NULL);
  CREATE TABLE kept_profiles (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, opened INTEGER NOT NULL, last_used INTEGER,
    snapshot TEXT, saved_at INTEGER, CHECK ((snapshot IS NULL) = (saved_at IS NULL))
  );
  CREATE TABLE missed_copies (
    profile TEXT PRIMARY KEY, snapshot TEXT NOT NULL, number INTEGER NOT NULL,
    first INTEGER NOT NULL
  );
  CREATE TABLE profile_networks (profile TEXT PRIMARY KEY, network TEXT NOT NULL);
  CREATE TABLE lost_profiles (name TEXT PRIMARY KEY);
  CREATE TABLE shown_tasks (
    task TEXT PRIMARY KEY, version INTEGER NOT NULL, at INTEGER NOT NULL,
    profile TEXT, state TEXT, running INTEGER NOT NULL
  );
  CREATE TABLE shown_times (
    task TEXT PRIMARY KEY, version INTEGER NOT NULL, since INTEGER, until INTEGER
  );
  CREATE TABLE spans (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, run TEXT, task TEXT, profile TEXT,
    began INTEGER NOT NULL, ended INTEGER, scripts INTEGER, script_time INTEGER
  );`;

function store(t, earlier = "") {
  const db = sqlite(t);
  const { sql } = db.open();
  for (const statement of earlier.split(";").filter((text) => text.trim())) sql.exec(statement);
  const columns = () =>
    db.read(`SELECT m.name AS "table", c.name, c.type, c."notnull", c.dflt_value, c.pk
      FROM sqlite_schema AS m, pragma_table_info(m.name) AS c
      WHERE m.type = 'table' ORDER BY m.name, c.cid`);
  return { ...db, sql, columns };
}
const versions = (db) =>
  db.read("SELECT version FROM schema_migration").map(({ version }) => version);

for (const [name, tables, earlier] of [
  ["a task", taskTables, earlierTask],
  ["the browsers", browsersTables, earlierBrowsers],
] as [string, Step[], string][])
  test(`the earlier tables of ${name} become the ones of a new object`, (t) => {
    const fresh = store(t);
    migrate(fresh.open(), tables);
    const old = store(t, earlier);
    assert.notDeepEqual(old.columns(), fresh.columns());
    migrate(old.open(), tables);
    assert.deepEqual(old.columns(), fresh.columns());
    assert.deepEqual([versions(old), versions(fresh)], [[1], [1]]);
  });

test("a task that waited during the release goes on with its saved copy", (t) => {
  const db = store(t, earlierTask);
  const [id, next] = [crypto.randomUUID(), crypto.randomUUID()];
  const digest = "a".repeat(64);
  const scope = "'owner', 'synthetic', 'owner-v1'";
  db.sql.exec(`INSERT INTO session VALUES (1, ${scope}, 'work', NULL, 0, NULL, 500)`);
  db.sql.exec(`INSERT INTO operation_task VALUES (1, ${scope}, ?)`, next);
  db.sql.exec("INSERT INTO operations VALUES (1, ?, ?, NULL, 'completed', 0, 1)", id, digest);
  db.sql.exec(`INSERT INTO unnamed_profile VALUES (1, ${scope}, 'idle', 3, 100, 'copy')`);
  const task = temporaryTask(migrate(db.open(), taskTables), () => 200);
  const { operation, next: now } = task.status();
  assert.deepEqual(operation, { id, phase: "completed", failed: false, personNeeded: true });
  assert.equal(now, next);
  assert.deepEqual(task.admit(next, digest).launch, { kind: "restore", snapshot: "copy" });
  const [{ profile, clean }] = db.read("SELECT * FROM session");
  assert.deepEqual([profile, clean], ["work", 500]);
});

test("the list keeps its tasks with their times", (t) => {
  const db = store(t, earlierBrowsers);
  db.sql.exec("INSERT INTO kept_profiles VALUES ('work', 'For work', 1, 2, 'copy', 3)");
  db.sql.exec("INSERT INTO shown_tasks VALUES ('one', 4, 100, 'work', 'asking', 0)");
  db.sql.exec("INSERT INTO shown_times VALUES ('one', 4, 90, 300)");
  // Its times are from before its state.
  db.sql.exec("INSERT INTO shown_tasks VALUES ('two', 5, 99, NULL, 'idle', 1)");
  db.sql.exec("INSERT INTO shown_times VALUES ('two', 4, 80, 300)");
  const browsers = ownerBrowsers(db.open(), () => 200);
  assert.deepEqual(browsers.overview().tasks, [
    { task: "one", profile: "work", state: "asking", running: false, since: 90, until: 300 },
    { task: "two", profile: null, state: "idle", running: true, since: null, until: null },
  ]);
  assert.deepEqual(browsers.take("1", "work"), { snapshot: "copy" });
});

const broken: Step = (sql) => {
  sql.exec("CREATE TABLE two (at INTEGER)");
  throw new Error("synthetic");
};
test("each step runs once, and a failed one leaves everything as it was", (t) => {
  const db = sqlite(t);
  const ran = [];
  const one: Step = (sql) => {
    ran.push("one");
    sql.exec("CREATE TABLE one (at INTEGER)");
  };
  const two: Step = (sql) => {
    ran.push("two");
    sql.exec("ALTER TABLE one ADD COLUMN until INTEGER");
  };
  assert.throws(() => migrate(db.open(), [one, broken]), /synthetic/u);
  assert.deepEqual(db.read("SELECT name FROM sqlite_schema"), []);
  migrate(db.open(), [one]);
  migrate(db.open(), [one]);
  migrate(db.open(), [one, two]);
  migrate(db.open(), [one, two]);
  assert.deepEqual(ran, ["one", "one", "two"]);
  assert.deepEqual(versions(db), [1, 2]);
});
