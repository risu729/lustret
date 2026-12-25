// One private instance per owner. It decides which tasks may run a browser and
// which one of them uses a named profile. A task keeps both until its guest is
// confirmed stopped, so a lost controller cannot free a browser or a profile
// that may still change.
const browsers = 5;
const day = 24 * 60 * 60 * 1000;
// Cloudflare deletes a copy 30 days after it was made or last restored.
const kept = 29 * day;
const listed = 100;

// When a browser may start without the saved copy of its profile.
const triesLimit = 3;
const triesTime = 60 * 60 * 1000;

// A task has ended two days after its last use, and told so if it could.
const told = 3 * day;

// The statistics of the owner cover 30 days, of which today is the last.
const days = 30;
const counted = (days + 1) * day;

// How long a late call can still arrive.
const remembered = day;

function requireRun(ok) {
  if (!ok) throw new Error("Unavailable browser run");
}
// An owner who has lost the connection still has the browser.
const acts = (state) => state === "owner" || state === "away";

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
  // The profiles that have lost logins, until an agent has been told.
  sql.exec("CREATE TABLE IF NOT EXISTS lost_profiles (name TEXT PRIMARY KEY)");
  // What the owner can see of each task. state is empty once that is nothing.
  sql.exec(`CREATE TABLE IF NOT EXISTS shown_tasks (
    task TEXT PRIMARY KEY, version INTEGER NOT NULL, at INTEGER NOT NULL,
    profile TEXT, state TEXT, running INTEGER NOT NULL
  )`);
  // Since when it has this state, and when that ends if nothing happens. An
  // earlier version writes only the first table, so the versions must be equal.
  sql.exec(`CREATE TABLE IF NOT EXISTS shown_times (
    task TEXT PRIMARY KEY, version INTEGER NOT NULL, since INTEGER, until INTEGER
  )`);
  // How long a browser ran and the owner acted, and when an agent asked for a
  // person. kind is browser, owner or asked. An open one has no end yet. A
  // browser that has stopped has the number of its scripts and their time.
  // Nobody knows the end of one that an earlier version has not recorded.
  sql.exec(`CREATE TABLE IF NOT EXISTS spans (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, run TEXT, task TEXT, profile TEXT,
    began INTEGER NOT NULL, ended INTEGER, scripts INTEGER, script_time INTEGER
  )`);
  sql.exec(`DELETE FROM spans WHERE ended IS NULL AND (
    kind = 'browser' AND run NOT IN (SELECT run FROM runs) OR
    kind = 'owner' AND task NOT IN (SELECT task FROM shown_tasks WHERE state IN ('owner', 'away'))
  )`);
  function begin(kind, { run = null, task, profile, began = clock(), ended = null }) {
    sql.exec("DELETE FROM spans WHERE began < ?", clock() - counted);
    sql.exec(
      "INSERT INTO spans (kind, run, task, profile, began, ended) VALUES (?, ?, ?, ?, ?, ?)",
      kind,
      run,
      task,
      profile,
      began,
      ended,
    );
  }
  // Follow what a task tells about itself.
  function count(before, { task, profile, state, since }) {
    if (acts(before) && !acts(state))
      sql.exec(
        "UPDATE spans SET ended = ? WHERE kind = 'owner' AND task = ? AND ended IS NULL",
        clock(),
        task,
      );
    if (!acts(before) && acts(state)) begin("owner", { task, profile });
    if (state !== "asking") return;
    // The same request is there again after an owner who did nothing, and once
    // the browser has stopped.
    const known = "SELECT 1 FROM spans WHERE kind = 'asked' AND task = ? AND began = ?";
    if (sql.exec(known, task, since).toArray().length > 0) return;
    begin("asked", { task, profile, began: since, ended: since });
  }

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
        begin("browser", { run, task, profile });
        if (profile === null) return { snapshot: null };
        const now = clock();
        sql.exec(
          `INSERT INTO profiles VALUES (?, ?, NULL, NULL)
           ON CONFLICT (name) DO UPDATE SET last_used = excluded.last_used`,
          profile,
          now,
        );
        const [saved] = sql.exec("SELECT * FROM profiles WHERE name = ?", profile).toArray();
        const { snapshot } = saved;
        const expired = snapshot !== null && now - saved.saved_at >= kept;
        const untold = sql.exec("SELECT 1 FROM lost_profiles WHERE name = ?", profile).toArray();
        const news = (expired || untold.length > 0) && { lost: true };
        if (snapshot === null || expired) return { snapshot: null, ...news };
        const [missed] = sql
          .exec("SELECT * FROM missed_copies WHERE profile = ? AND snapshot = ?", profile, snapshot)
          .toArray();
        const optional = missed?.number >= triesLimit && now - missed.first >= triesTime;
        return { snapshot, ...(optional && { optional }), ...news };
      });
    },
    // Only after the guest of this run has stopped. A run that was used replaces
    // the saved copy, also with null if there was no clean save. A crash after a
    // logout can therefore never bring the earlier login back. Repeating this is
    // safe and cannot affect a later run.
    // missed is whether the browser could not start with the saved copy. heard is
    // false if the logins were lost and no agent knows, and null if the task does
    // not know that itself.
    release(run, { used, snapshot, scripts, missed = false, heard = true }) {
      storage.transactionSync(() => {
        const now = clock();
        sql.exec("DELETE FROM ended_runs WHERE at < ?", now - remembered);
        sql.exec("INSERT OR IGNORE INTO ended_runs VALUES (?, ?)", run, now);
        sql.exec(
          "UPDATE spans SET ended = ?, scripts = ?, script_time = ? WHERE run = ? AND ended IS NULL",
          now,
          scripts.number,
          scripts.time,
          run,
        );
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
        if (snapshot === null || heard === false)
          sql.exec("INSERT OR IGNORE INTO lost_profiles VALUES (?)", held.profile);
        else if (heard) sql.exec("DELETE FROM lost_profiles WHERE name = ?", held.profile);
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
    tell(task, { version, profile, state, running, since, until }) {
      storage.transactionSync(() => {
        const now = clock();
        const [last] = sql
          .exec("SELECT version, state FROM shown_tasks WHERE task = ?", task)
          .toArray();
        sql.exec("DELETE FROM shown_tasks WHERE at < ?", now - told);
        if (last && last.version >= version) return;
        count(last?.state ?? null, { task, profile, state, since });
        sql.exec(
          "INSERT OR REPLACE INTO shown_tasks VALUES (?, ?, ?, ?, ?, ?)",
          task,
          version,
          now,
          profile,
          state,
          running ? 1 : 0,
        );
        sql.exec("DELETE FROM shown_times WHERE task NOT IN (SELECT task FROM shown_tasks)");
        sql.exec(
          "INSERT OR REPLACE INTO shown_times VALUES (?, ?, ?, ?)",
          task,
          version,
          since,
          until,
        );
      });
    },
    // For the owner's page, the last changed task first. It has nothing of what
    // a site or a script has written.
    overview() {
      const tasks = sql
        .exec(
          `SELECT task, profile, state, running, since, until
           FROM shown_tasks LEFT JOIN shown_times USING (task, version)
           WHERE state IS NOT NULL AND at >= ? ORDER BY at DESC, task LIMIT ?`,
          clock() - told,
          listed,
        )
        .toArray();
      const profiles = sql
        .exec("SELECT * FROM profiles ORDER BY last_used DESC, name LIMIT ?", listed)
        .toArray();
      return {
        browsers,
        // A login can end earlier on its site.
        profiles: profiles.map(({ name, last_used: lastUsed, snapshot, saved_at: at }) => ({
          name,
          lastUsed,
          keptUntil: snapshot === null ? null : at + kept,
        })),
        tasks: tasks.map(({ running, ...task }) => Object.assign(task, { running: running === 1 })),
      };
    },
    // Also for the owner's page, in milliseconds. offset is how many minutes
    // the clock of the page is behind UTC. An unnamed task counts by its ID.
    statistics(offset) {
      const now = clock();
      const shift = offset * 60_000;
      const today = Math.floor((now - shift) / day);
      const start = (today - days + 1) * day + shift;
      const hours = Array(days).fill(0);
      const uses = new Map();
      const tasks = new Set();
      const all = { asked: 0, taken: 0, owner: 0, scripts: 0, scriptTime: 0 };
      const rows = sql
        .exec("SELECT * FROM spans WHERE coalesce(ended, ?) >= ?", now, start)
        .toArray();
      for (const { kind, task, profile, began, ended, ...run } of rows) {
        const from = Math.max(began, start);
        const to = ended ?? now;
        if (kind === "asked") all.asked += 1;
        else if (kind === "owner") {
          all.taken += 1;
          all.owner += to - from;
        } else {
          tasks.add(task);
          all.scripts += run.scripts ?? 0;
          all.scriptTime += run.script_time ?? 0;
          const key = profile ?? task;
          uses.set(key, (uses.get(key) ?? 0) + to - from);
          for (let at = from; at < to;) {
            const index = Math.floor((at - start) / day);
            const next = Math.min(to, start + (index + 1) * day);
            hours[index] += next - at;
            at = next;
          }
        }
      }
      return { start, days: hours, uses: [...uses], tasks: tasks.size, ...all };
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
