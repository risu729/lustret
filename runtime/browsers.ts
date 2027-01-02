import { standard } from "./networks.ts";

// One private instance per owner. It decides which tasks may run a browser and
// which one of them uses a profile that keeps its logins. A task keeps both until
// its guest is confirmed stopped, so a lost controller cannot free a browser or a
// profile that may still change.
const browsers = 5;
const day = 24 * 60 * 60 * 1000;
// Cloudflare deletes a copy 30 days after it was made or last restored.
const kept = 29 * day;
const listed = 100;
const recent = "ORDER BY coalesce(last_used, opened) DESC, id LIMIT ?";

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

function requireRun(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable browser run");
}
type Held = { run: string; profile: string | null; task: string | null; early: number };
type Kept = {
  id: string;
  name: string;
  opened: number;
  last_used: number | null;
  snapshot: string | null;
  saved_at: number | null;
};
type Span = {
  kind: string;
  task: string;
  profile: string | null;
  began: number;
  ended: number | null;
  scripts: number | null;
  script_time: number | null;
};

/** What goes on in a task, for the list of all tasks. */
export type State = "idle" | "starting" | "saving" | "working" | "asking" | "owner" | "away" | null;
/** What a task tells about itself. */
export interface Seen {
  profile: string | null;
  state: State;
  running: boolean;
  since: number | null;
  until: number | null;
}
/** How a run has ended. */
export interface Released {
  used: boolean;
  snapshot: string | null;
  scripts: { number: number; time: number };
  missed?: boolean;
  heard?: boolean | null;
}
/** The saved copy of a profile for a run, or why there is no run. */
export type Taken =
  | { refused?: never; snapshot: string | null; optional?: boolean; lost?: boolean }
  | {
      refused: "profile_in_use" | "unknown_profile" | "too_many_browsers";
      holder?: string | null;
      unused?: string[];
    };
interface Counted {
  run?: string;
  task: string | null;
  profile: string | null;
  began?: number | null;
  ended?: number | null;
}

// The tasks of these runs whose browser nobody uses yet.
function unused(rows: Held[]) {
  const tasks = rows.flatMap(({ early, task }) => (early === 1 && task !== null ? [task] : []));
  return tasks.length > 0 && { unused: tasks };
}
// An owner who has lost the connection still has the browser.
const acts = (state: State) => state === "owner" || state === "away";

export function ownerBrowsers(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  clock: () => number = Date.now,
) {
  const { sql } = storage;
  sql.exec("CREATE TABLE IF NOT EXISTS runs (run TEXT PRIMARY KEY, profile TEXT UNIQUE)");
  // Objects from before this column keep their rows.
  if (!sql.exec("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'task'").toArray().length)
    sql.exec("ALTER TABLE runs ADD COLUMN task TEXT");
  // Whether nothing has used the browser yet. Its task then gives it to another
  // one that needs it, so nobody waits for a browser that only might be used.
  if (!sql.exec("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'early'").toArray().length)
    sql.exec("ALTER TABLE runs ADD COLUMN early INTEGER NOT NULL DEFAULT 0");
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
  // The profiles that have lost logins, until an agent has been told.
  sql.exec("CREATE TABLE IF NOT EXISTS lost_profiles (name TEXT PRIMARY KEY)");
  // What the owner can see of each task. state is empty once nothing goes on. The
  // owner can still start its browser again if shown_times has an end then.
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
  function begin(
    kind: "browser" | "owner" | "asked",
    { run, task, profile, began = clock(), ended = null }: Counted,
  ) {
    sql.exec("DELETE FROM spans WHERE began < ?", clock() - counted);
    sql.exec(
      "INSERT INTO spans (kind, run, task, profile, began, ended) VALUES (?, ?, ?, ?, ?, ?)",
      kind,
      run ?? null,
      task,
      profile,
      began,
      ended,
    );
  }
  // Follow what a task tells about itself.
  function count(before: State, { task, profile, state, since }: Seen & { task: string }) {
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

  const find = (profile: string) =>
    sql.exec<Kept>("SELECT * FROM kept_profiles WHERE id = ?", profile).toArray()[0] ?? null;
  // Delete the profiles whose copy is too old. One without a copy goes as long after
  // its last use. A task can still come back to a profile that it has asked for, so
  // one that never had a browser stays for that time too.
  function forget() {
    const now = clock();
    sql.exec(
      `DELETE FROM kept_profiles WHERE coalesce(saved_at, last_used, 0) <= ?
       AND max(opened, coalesce(last_used, 0)) < ?
       AND NOT EXISTS (SELECT 1 FROM runs WHERE profile = id)`,
      now - kept,
      now - told,
    );
    const gone = "NOT IN (SELECT id FROM kept_profiles)";
    sql.exec(`DELETE FROM missed_copies WHERE profile ${gone}`);
    sql.exec(`DELETE FROM profile_networks WHERE profile ${gone}`);
    sql.exec(`DELETE FROM lost_profiles WHERE name ${gone}`);
  }

  const keepNetwork = (profile: string, network: string) =>
    sql.exec("INSERT OR REPLACE INTO profile_networks VALUES (?, ?)", profile, network);

  return {
    // Add a profile under a new random ID. A call whose reply was lost leaves one
    // that no task ever uses.
    create(profile: string, name: string, network: string = standard) {
      forget();
      sql.exec(
        "INSERT INTO kept_profiles VALUES (?, ?, ?, NULL, NULL, NULL)",
        profile,
        name,
        clock(),
      );
      keepNetwork(profile, network);
    },
    // The network for a task that opens with this profile, or null if there is no
    // such profile. It then stays for that task. network is a new choice.
    open(profile: string, network: string | null = null) {
      forget();
      sql.exec("UPDATE kept_profiles SET opened = ? WHERE id = ?", clock(), profile);
      if (find(profile) === null) return null;
      if (network !== null) keepNetwork(profile, network);
      const [row] = sql
        .exec<{ network: string }>(
          "SELECT network FROM profile_networks WHERE profile = ?",
          profile,
        )
        .toArray();
      return row?.network ?? standard;
    },
    // run is a new random ID for each start. profile is null for one that ends with
    // its task. task is told to a later task that wants the same profile. early is
    // for a browser that starts before its first use, which use then reports. A
    // refusal names the tasks with such a browser in unused. An exception loses its
    // properties between Workers, so return the refusal.
    take(run: string, profile: string | null, task: string | null = null, early = false): Taken {
      return storage.transactionSync((): Taken => {
        const held = sql
          .exec<Held>("SELECT run, profile, task, early FROM runs ORDER BY rowid")
          .toArray();
        const ended = sql.exec("SELECT run FROM ended_runs WHERE run = ?", run).toArray();
        // A call that arrives after the release of its run must hold nothing.
        requireRun(!ended.length && held.every((row) => row.run !== run));
        const other = profile !== null && held.find((row) => row.profile === profile);
        if (other) return { refused: "profile_in_use", holder: other.task, ...unused([other]) };
        const saved = profile === null ? null : find(profile);
        if (profile !== null && !saved) return { refused: "unknown_profile" };
        if (held.length >= browsers) return { refused: "too_many_browsers", ...unused(held) };
        sql.exec("INSERT INTO runs VALUES (?, ?, ?, ?)", run, profile, task, early ? 1 : 0);
        begin("browser", { run, task, profile });
        if (!saved) return { snapshot: null };
        const now = clock();
        if (!early) sql.exec("UPDATE kept_profiles SET last_used = ? WHERE id = ?", now, profile);
        const { snapshot } = saved;
        const expired = snapshot !== null && now - (saved.saved_at ?? 0) >= kept;
        const untold = sql.exec("SELECT 1 FROM lost_profiles WHERE name = ?", profile).toArray();
        const news = (expired || untold.length > 0) && { lost: true };
        if (snapshot === null || expired) return { snapshot: null, ...news };
        const [missed] = sql
          .exec<{ number: number; first: number }>(
            "SELECT number, first FROM missed_copies WHERE profile = ? AND snapshot = ?",
            profile,
            snapshot,
          )
          .toArray();
        const optional =
          missed !== undefined && missed.number >= triesLimit && now - missed.first >= triesTime;
        return { snapshot, ...(optional && { optional }), ...news };
      });
    },
    // Something uses the early browser of this run now. This changes nothing after
    // its release.
    use(run: string) {
      storage.transactionSync(() => {
        const [row] = sql
          .exec<{ profile: string | null }>(
            "UPDATE runs SET early = 0 WHERE run = ? RETURNING profile",
            run,
          )
          .toArray();
        if (row?.profile)
          sql.exec("UPDATE kept_profiles SET last_used = ? WHERE id = ?", clock(), row.profile);
      });
    },
    // Only after the guest of this run has stopped. A run that was used replaces
    // the saved copy, also with null if there was no clean save. A crash after a
    // logout can therefore never bring the earlier login back. Repeating this is
    // safe and cannot affect a later run.
    // missed is whether the browser could not start with the saved copy. heard is
    // false if the logins were lost and no agent knows, and null if the task does
    // not know that itself.
    release(run: string, { used, snapshot, scripts, missed = false, heard = true }: Released) {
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
        const [held] = sql
          .exec<{ profile: string | null }>("DELETE FROM runs WHERE run = ? RETURNING profile", run)
          .toArray();
        if (missed && held?.profile)
          sql.exec(
            `INSERT INTO missed_copies
             SELECT id, snapshot, 1, ? FROM kept_profiles WHERE id = ? AND snapshot IS NOT NULL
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
          "UPDATE kept_profiles SET last_used = ?, snapshot = ?, saved_at = ? WHERE id = ?",
          now,
          snapshot,
          snapshot === null ? null : now,
          held.profile,
        );
      });
    },
    // A task tells this after each change. An older version can arrive later.
    tell(
      task: string,
      { version, profile, state, running, since, until }: Seen & { version: number },
    ) {
      storage.transactionSync(() => {
        const now = clock();
        const [last] = sql
          .exec<{ version: number; state: State }>(
            "SELECT version, state FROM shown_tasks WHERE task = ?",
            task,
          )
          .toArray();
        sql.exec("DELETE FROM shown_tasks WHERE at < ?", now - told);
        if (last && last.version >= version) return;
        count(last?.state ?? null, { task, profile, state, running, since, until });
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
      forget();
      const tasks = sql
        .exec<Omit<Seen, "running"> & { task: string; running: number }>(
          `SELECT task, profile, state, running, since, until
           FROM shown_tasks LEFT JOIN shown_times USING (task, version)
           WHERE state IS NOT NULL AND at >= ? ORDER BY at DESC, task LIMIT ?`,
          clock() - told,
          listed,
        )
        .toArray();
      const stopped = sql
        .exec<{ task: string; profile: string | null; until: number }>(
          `SELECT task, profile, until FROM shown_tasks JOIN shown_times USING (task, version)
           WHERE state IS NULL AND until > ? ORDER BY at DESC, task LIMIT ?`,
          clock(),
          listed,
        )
        .toArray();
      const profiles = sql.exec<Kept>(`SELECT * FROM kept_profiles ${recent}`, listed).toArray();
      return {
        browsers,
        // A login can end earlier on its site.
        profiles: profiles.map(({ id, name, last_used: lastUsed, snapshot, saved_at: at }) => ({
          id,
          name,
          lastUsed,
          keptUntil: snapshot === null || at === null ? null : at + kept,
        })),
        tasks: tasks.map(({ running, ...task }) => Object.assign(task, { running: running === 1 })),
        // On their own, because a page from before this version stops at a state that
        // it does not know.
        stopped: stopped.map(({ task, profile, until }) => ({ task, profile, until })),
      };
    },
    // Also for the owner's page, in milliseconds. offset is how many minutes
    // the clock of the page is behind UTC. An unnamed task counts by its ID.
    statistics(offset: number) {
      const now = clock();
      const shift = offset * 60_000;
      const today = Math.floor((now - shift) / day);
      const start = (today - days + 1) * day + shift;
      const hours = Array<number>(days).fill(0);
      const uses = new Map<string, number>();
      const tasks = new Set<string>();
      const all = { asked: 0, taken: 0, owner: 0, scripts: 0, scriptTime: 0 };
      const rows = sql
        .exec<Span>("SELECT * FROM spans WHERE coalesce(ended, ?) >= ?", now, start)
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
            hours[index] = (hours[index] ?? 0) + next - at;
            at = next;
          }
        }
      }
      return { start, days: hours, uses: [...uses], tasks: tasks.size, ...all };
    },
    // The most recently used ones, for list_profiles.
    list() {
      forget();
      return {
        profiles: sql
          .exec<Pick<Kept, "id" | "name" | "last_used"> & { network: string | null; busy: number }>(
            `SELECT id, name, last_used, network,
               id IN (SELECT profile FROM runs WHERE early = 0) AS busy
             FROM kept_profiles LEFT JOIN profile_networks ON profile = id ${recent}`,
            listed,
          )
          .toArray()
          .map(({ id, name, last_used: at, network, busy }) => ({
            profile: id,
            name,
            network: network ?? standard,
            lastUsed: at === null ? null : new Date(at).toISOString(),
            busy: busy === 1,
          })),
      };
    },
  };
}
