import { hasTable, type Step } from "./migrations.ts";

// The tables of the object that lends the browsers and the named profiles.
export const browsersTables: Step[] = [
  (sql) => {
    // Before schema_migration the times of a task had a table of their own. Remove this
    // once the object has started with it.
    if (hasTable(sql, "shown_times")) {
      for (const name of ["since", "until"])
        sql.exec(`ALTER TABLE shown_tasks ADD COLUMN ${name} INTEGER`);
      sql.exec(`UPDATE shown_tasks SET since = told.since, until = told.until
        FROM shown_times AS told
        WHERE told.task = shown_tasks.task AND told.version = shown_tasks.version`);
      sql.exec("DROP TABLE shown_times");
    }
    // task has the run. early is 1 while nothing has used its browser yet. The task
    // then gives it to another one that needs it, so nobody waits for a browser that
    // only might be used.
    sql.exec(`CREATE TABLE IF NOT EXISTS runs (
      run TEXT PRIMARY KEY, profile TEXT UNIQUE, task TEXT, early INTEGER NOT NULL DEFAULT 0
    )`);
    sql.exec("CREATE TABLE IF NOT EXISTS ended_runs (run TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    // name is what an agent has called the profile, and several can have the same.
    // Everywhere else profile is the ID. opened is when a task last asked for it, and
    // last_used is empty before its first browser.
    sql.exec(`CREATE TABLE IF NOT EXISTS kept_profiles (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, opened INTEGER NOT NULL, last_used INTEGER,
      snapshot TEXT, saved_at INTEGER, CHECK ((snapshot IS NULL) = (saved_at IS NULL))
    )`);
    // How often this saved copy could not be used, and when for the first time.
    sql.exec(`CREATE TABLE IF NOT EXISTS missed_copies (
      profile TEXT PRIMARY KEY, snapshot TEXT NOT NULL, number INTEGER NOT NULL,
      first INTEGER NOT NULL
    )`);
    // The network that a task last chose for the profile. Without one it is the default.
    sql.exec(`CREATE TABLE IF NOT EXISTS profile_networks (
      profile TEXT PRIMARY KEY, network TEXT NOT NULL
    )`);
    // The profiles that have lost logins, until an agent has been told. name is the ID.
    sql.exec("CREATE TABLE IF NOT EXISTS lost_profiles (name TEXT PRIMARY KEY)");
    // What the owner can see of each task. state is empty once nothing goes on. since is
    // when it began, and until when it ends if nothing happens. Without a state the owner
    // can start the browser again until then.
    sql.exec(`CREATE TABLE IF NOT EXISTS shown_tasks (
      task TEXT PRIMARY KEY, version INTEGER NOT NULL, at INTEGER NOT NULL,
      profile TEXT, state TEXT, running INTEGER NOT NULL, since INTEGER, until INTEGER
    )`);
    // How long a browser ran and the owner acted, and when an agent asked for a
    // person. kind is browser, owner or asked. An open one has no end yet. A
    // browser that has stopped has the number of its scripts and their time.
    sql.exec(`CREATE TABLE IF NOT EXISTS spans (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, run TEXT, task TEXT, profile TEXT,
      began INTEGER NOT NULL, ended INTEGER, scripts INTEGER, script_time INTEGER
    )`);
  },
];
