// One private instance per owner. It decides which tasks may run a browser and
// which one of them uses a named profile. A task keeps both until its guest is
// confirmed stopped, so a lost controller cannot free a browser or a profile
// that may still change.
const browsers = 5;
// Cloudflare deletes a copy 30 days after it was made or last restored.
const kept = 29 * 24 * 60 * 60 * 1000;
const listed = 100;

function requireRun(ok) {
  if (!ok) throw new Error("Unavailable browser run");
}

export function ownerBrowsers(storage, clock = Date.now) {
  const { sql } = storage;
  sql.exec("CREATE TABLE IF NOT EXISTS runs (run TEXT PRIMARY KEY, profile TEXT UNIQUE)");
  sql.exec(`CREATE TABLE IF NOT EXISTS profiles (
    name TEXT PRIMARY KEY, last_used INTEGER NOT NULL, snapshot TEXT
  )`);

  return {
    // run is a new random ID for each start. profile is null for an unnamed
    // one. The saved copy is gone from here before the browser starts, so that a
    // crash after a logout can never bring the earlier login back. An exception
    // loses its properties between Workers, so return the refusal.
    take(run, profile) {
      return storage.transactionSync(() => {
        const held = sql.exec("SELECT run, profile FROM runs").toArray();
        requireRun(typeof run === "string" && held.every((row) => row.run !== run));
        if (profile !== null && held.some((row) => row.profile === profile))
          return { refused: "profile_in_use" };
        if (held.length >= browsers) return { refused: "too_many_browsers" };
        sql.exec("INSERT INTO runs VALUES (?, ?)", run, profile);
        if (profile === null) return { snapshot: null };
        const [saved] = sql.exec("SELECT * FROM profiles WHERE name = ?", profile).toArray();
        const now = clock();
        sql.exec("INSERT OR REPLACE INTO profiles VALUES (?, ?, NULL)", profile, now);
        return { snapshot: saved && now - saved.last_used < kept ? saved.snapshot : null };
      });
    },
    // Only after the guest of this run has stopped. snapshot is null without a
    // clean save. Repeating it is safe and cannot free a later run.
    release(run, snapshot) {
      storage.transactionSync(() => {
        const [held] = sql.exec("DELETE FROM runs WHERE run = ? RETURNING profile", run).toArray();
        if (!held?.profile) return;
        sql.exec(
          "UPDATE profiles SET last_used = ?, snapshot = ? WHERE name = ?",
          clock(),
          snapshot,
          held.profile,
        );
      });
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
