import { dropColumns, type Step } from "./migrations.ts";

// The tables of one task. Each of them but files, uploads and operations has one row.
export const taskTables: Step[] = [
  (sql) => {
    // A task from before schema_migration repeated its owner, name and authorization
    // in three tables. Remove this together with dropColumns once no such task is left,
    // which is three days after the release.
    for (const table of ["session", "operation_task", "unnamed_profile"])
      dropColumns(sql, table, ["owner", "task", "authorization"]);
    // held names the run that the browsers object may count, from before its start
    // until its guest is confirmed stopped. used is 1 once a browser may have
    // changed the named profile. copy is its new saved copy. clean is when to
    // delete the files and every record. It is empty while a browser may run.
    sql.exec(`CREATE TABLE IF NOT EXISTS session (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      profile TEXT, held TEXT, used INTEGER NOT NULL, copy TEXT, clean INTEGER
    )`);
    // What the last script that asked for a person said, on which page and when.
    sql.exec(`CREATE TABLE IF NOT EXISTS request (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), message TEXT, address TEXT,
      at INTEGER NOT NULL
    )`);
    // The page that was open when the browser stopped, until the agent acts again.
    sql.exec(`CREATE TABLE IF NOT EXISTS last_page (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), address TEXT NOT NULL
    )`);
    // The scripts that the browsers object has not counted yet, and how long they ran.
    sql.exec(`CREATE TABLE IF NOT EXISTS scripts (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), number INTEGER NOT NULL,
      time INTEGER NOT NULL
    )`);
    // The vault items that the agent named, as one JSON list. It outlives the browser,
    // as the task does.
    sql.exec(`CREATE TABLE IF NOT EXISTS accounts (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), named TEXT NOT NULL
    )`);
    // next_id is the ID of the operation that may come next, and empty after the end.
    sql.exec(`CREATE TABLE IF NOT EXISTS operation_task (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), next_id TEXT
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS operations (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
      repeats TEXT, phase TEXT NOT NULL CHECK (phase IN
        ('accepted','dispatched','completed','cancelled','unknown')),
      failed INTEGER, person_needed INTEGER,
      CHECK ((phase = 'completed') = (failed IS NOT NULL)),
      CHECK ((phase = 'completed') = (person_needed IS NOT NULL))
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS by_phase ON operations (phase, seq)");
    // The browser of a task without a named profile. It never has Chrome's data.
    sql.exec(`CREATE TABLE IF NOT EXISTS unnamed_profile (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      phase TEXT NOT NULL CHECK (phase IN ('active','saving','idle','restoring','closed')),
      revision INTEGER NOT NULL, last_used INTEGER NOT NULL,
      snapshot TEXT,
      CHECK ((phase = 'idle') = (snapshot IS NOT NULL))
    )`);
    // The complete files in out/, how much the guest has written in total, and every
    // link for an upload that was given out. The upload may not have come.
    sql.exec(`CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL, etag TEXT NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS files_written (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), bytes INTEGER NOT NULL
    )`);
    sql.exec("CREATE TABLE IF NOT EXISTS uploads (path TEXT PRIMARY KEY)");
  },
];
