// One private instance per owner. It decides which tasks may run a browser and
// which one of them uses a named profile. A task keeps both until its guest is
// confirmed stopped, so a lost controller cannot free a browser or a profile
// that may still change.
const browsers = 5;
// Cloudflare deletes a copy 30 days after it was made or last restored.
const kept = 29 * 24 * 60 * 60 * 1000;
const listed = 100;

// When a browser may start without the saved copy of its profile.
const triesLimit = 3;
const triesTime = 60 * 60 * 1000;

// A task has ended two days after its last use, and told so if it could.
const told = 3 * 24 * 60 * 60 * 1000;

// How long a late call can still arrive.
const remembered = 24 * 60 * 60 * 1000;

function requireRun(ok) {
  if (!ok) throw new Error("Unavailable browser run");
}

export function ownerBrowsers(storage, clock = Date.now) {
  const { sql } = storage;
  sql.exec("CREATE TABLE IF NOT EXISTS runs (run TEXT PRIMARY KEY, profile TEXT UNIQUE)");
  // Objects from before this column keep their rows.
  if (!sql.exec("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'task'").toArray().length)
    sql.exec("ALTER TABLE runs ADD COLUMN task TEXT");
  sql.exec("CREATE TABLE IF NOT EXISTS ended_runs (run TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  sql.exec(`CREATE TABLE IF NOT EXISTS profiles (
    name TEXT PRIMARY KEY, last_used INTEGER NOT NULL, snapshot TEXT, saved_at INTEGER,
    CHECK ((snapshot IS NULL) = (saved_at IS NULL))
  )`);
  // How often this saved copy could not be used, and when for the first time.
  sql.exec(`CREATE TABLE IF NOT EXISTS missed_copies (
    profile TEXT PRIMARY KEY, snapshot TEXT NOT NULL, number INTEGER NOT NULL,
    first INTEGER NOT NULL
  )`);
  // What the owner can see of each task. state is empty once that is nothing.
  sql.exec(`CREATE TABLE IF NOT EXISTS shown_tasks (
    task TEXT PRIMARY KEY, version INTEGER NOT NULL, at INTEGER NOT NULL,
    profile TEXT, state TEXT, running INTEGER NOT NULL
  )`);

  return {
    // run is a new random ID for each start. profile is null for an unnamed
    // one. task is told to a later task that wants the same profile. An
    // exception loses its properties between Workers, so return the refusal.
    take(run, profile, task = null) {
      return storage.transactionSync(() => {
        const held = sql.exec("SELECT run, profile, task FROM runs").toArray();
        const ended = sql.exec("SELECT run FROM ended_runs WHERE run = ?", run).toArray();
        // A call that arrives after the release of its run must hold nothing.
        requireRun(!ended.length && held.every((row) => row.run !== run));
        const other = profile !== null && held.find((row) => row.profile === profile);
        if (other) return { refused: "profile_in_use", holder: other.task };
        if (held.length >= browsers) return { refused: "too_many_browsers" };
        sql.exec("INSERT INTO runs (run, profile, task) VALUES (?, ?, ?)", run, profile, task);
        if (profile === null) return { snapshot: null };
        const now = clock();
        sql.exec(
          `INSERT INTO profiles VALUES (?, ?, NULL, NULL)
           ON CONFLICT (name) DO UPDATE SET last_used = excluded.last_used`,
          profile,
          now,
        );
        const [saved] = sql.exec("SELECT * FROM profiles WHERE name = ?", profile).toArray();
        if (!(now - saved.saved_at < kept)) return { snapshot: null };
        const { snapshot } = saved;
        const [missed] = sql
          .exec("SELECT * FROM missed_copies WHERE profile = ? AND snapshot = ?", profile, snapshot)
          .toArray();
        const optional = missed?.number >= triesLimit && now - missed.first >= triesTime;
        return { snapshot, ...(optional && { optional }) };
      });
    },
    // Only after the guest of this run has stopped. A run that was used replaces
    // the saved copy, also with null if there was no clean save. A crash after a
    // logout can therefore never bring the earlier login back. Repeating this is
    // safe and cannot affect a later run.
    // missed is whether the browser could not start with the saved copy.
    release(run, { used, snapshot, missed = false }) {
      storage.transactionSync(() => {
        const now = clock();
        sql.exec("DELETE FROM ended_runs WHERE at < ?", now - remembered);
        sql.exec("INSERT OR IGNORE INTO ended_runs VALUES (?, ?)", run, now);
        const [held] = sql.exec("DELETE FROM runs WHERE run = ? RETURNING profile", run).toArray();
        if (missed && held?.profile)
          sql.exec(
            `INSERT INTO missed_copies
             SELECT name, snapshot, 1, ? FROM profiles WHERE name = ? AND snapshot IS NOT NULL
             ON CONFLICT (profile) DO UPDATE SET
               number = CASE WHEN snapshot = excluded.snapshot THEN number + 1 ELSE 1 END,
               first = CASE WHEN snapshot = excluded.snapshot THEN first ELSE excluded.first END,
               snapshot = excluded.snapshot`,
            now,
            held.profile,
          );
        if (!used || !held?.profile) return;
        sql.exec("DELETE FROM missed_copies WHERE profile = ?", held.profile);
        sql.exec(
          "UPDATE profiles SET last_used = ?, snapshot = ?, saved_at = ? WHERE name = ?",
          now,
          snapshot,
          snapshot === null ? null : now,
          held.profile,
        );
      });
    },
    // A task tells this after each change. An older version can arrive later.
    tell(task, { version, profile, state, running }) {
      const now = clock();
      sql.exec("DELETE FROM shown_tasks WHERE at < ?", now - told);
      sql.exec(
        `INSERT INTO shown_tasks VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (task) DO UPDATE
         SET version = excluded.version, at = excluded.at, state = excluded.state,
         running = excluded.running WHERE version < excluded.version`,
        task,
        version,
        now,
        profile,
        state,
        running ? 1 : 0,
      );
    },
    // For the owner's page, the last changed task first. It has nothing of what
    // a site or a script has written.
    overview() {
      const tasks = sql
        .exec(
          `SELECT task, profile, state, running FROM shown_tasks
           WHERE state IS NOT NULL AND at >= ? ORDER BY at DESC, task LIMIT ?`,
          clock() - told,
          listed,
        )
        .toArray();
      return {
        profiles: this.list().profiles.map(({ name }) => name),
        tasks: tasks.map(({ task, profile, state, running }) => ({
          task,
          profile,
          state,
          running: running === 1,
        })),
      };
    },
    // The most recently used ones, for list_profiles.
    list() {
      return {
        profiles: sql
          .exec(
            `SELECT name, last_used, name IN (SELECT profile FROM runs) AS busy
             FROM profiles ORDER BY last_used DESC, name LIMIT ?`,
            listed,
          )
          .toArray()
          .map(({ name, last_used: at, busy }) => ({
            name,
            lastUsed: new Date(at).toISOString(),
            busy: busy === 1,
          })),
      };
    },
  };
}
