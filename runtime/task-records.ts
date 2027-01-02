import { day } from "./limits.ts";
import { hasTable, migrate } from "./migrations.ts";
import { admitIf } from "./refusal.ts";
import { taskTables } from "./task-tables.ts";

interface Slot {
  [column: string]: string | number | null;
  held: string | null;
  used: number;
  copy: string | null;
}
interface Request {
  [column: string]: string | number | null;
  message: string | null;
  address: string | null;
  at: number | null;
}

// What a task keeps about its browser and its owner beyond one instance of its object.
// See task-tables.ts for the meaning of each column. Only create makes the tables: a
// call can name any task, and an object that has written something stays for ever.
export function taskRecords(storage: DurableObjectStorage, clock: () => number) {
  const { sql } = storage;
  // There are no records, and no tables either: before create and after clear.
  let gone = !hasTable(sql, "session");
  if (!gone) migrate(storage, taskTables);
  const exists = () => !gone && sql.exec("SELECT 1 FROM session").toArray().length > 0;
  return {
    gone: () => gone,
    exists,
    create(profile: string | null) {
      if (gone) migrate(storage, taskTables);
      gone = false;
      // A second open fails on the primary key.
      sql.exec("INSERT INTO session VALUES (1, ?, NULL, 0, NULL, NULL)", profile);
    },
    /** The ID of the named profile, or null without one. It throws without a task. */
    profile() {
      admitIf(!gone, "no_task");
      const [row] = sql.exec<{ profile: string | null }>("SELECT profile FROM session").toArray();
      admitIf(row, "no_task");
      return row.profile;
    },

    /** Undefined without a task. */
    slot: (): Slot | undefined =>
      gone ? undefined : sql.exec<Slot>("SELECT held, used, copy FROM session").toArray()[0],
    hold(held: string | null) {
      sql.exec("UPDATE session SET held = ?", held);
    },
    // The named profile keeps its saved copy until something is sent to the browser.
    // It also does until the agent knows that the copy could not be used, or until
    // something else than a script acts in the empty browser.
    use() {
      sql.exec("UPDATE session SET used = 1");
    },
    saved(copy: string) {
      sql.exec("UPDATE session SET copy = ?", copy);
    },
    released() {
      sql.exec("UPDATE session SET held = NULL, used = 0, copy = NULL");
      sql.exec("DELETE FROM scripts");
    },

    /** Delete the files and every record after this time, or null while a browser may run. */
    keepFor(lifetime: number | null) {
      const clean = lifetime === null ? null : clock() + lifetime;
      sql.exec("UPDATE session SET clean = ?", clean);
    },
    /** This changes nothing while a browser may run. */
    keepAtLeast(lifetime: number) {
      sql.exec("UPDATE session SET clean = MAX(clean, ?)", clock() + lifetime);
    },
    /** Without a time so far, delete them in a day. This returns the time. */
    scheduleClean() {
      sql.exec("UPDATE session SET clean = ? WHERE clean IS NULL", clock() + day);
      return sql.exec<{ clean: number }>("SELECT clean FROM session").one().clean;
    },
    /** Whether to delete them now. Without a time nothing waits for the files any more. */
    due() {
      if (gone) return false;
      const [row] = sql
        .exec<{ held: string | null; clean: number | null }>("SELECT held, clean FROM session")
        .toArray();
      return row?.held === null && (row.clean === null || clock() >= row.clean);
    },
    async clear() {
      await storage.deleteAll();
      gone = true;
    },

    countScript(time: number) {
      sql.exec(
        `INSERT INTO scripts VALUES (1, 1, ?)
         ON CONFLICT (singleton) DO UPDATE SET number = number + 1, time = time + excluded.time`,
        time,
      );
    },
    scripts() {
      const [row = { number: 0, time: 0 }] = sql
        .exec<{ number: number; time: number }>("SELECT number, time FROM scripts")
        .toArray();
      return row;
    },

    ask(message: string, address: string | null) {
      sql.exec("INSERT OR REPLACE INTO request VALUES (1, ?, ?, ?)", message, address, clock());
    },
    asked(): Request {
      const [row] = sql.exec<Request>("SELECT message, address, at FROM request").toArray();
      return row ?? { message: "", address: null, at: null };
    },
    losePage(address: string) {
      sql.exec("INSERT OR REPLACE INTO last_page VALUES (1, ?)", address);
    },
    forgetPage() {
      sql.exec("DELETE FROM last_page");
    },
    lostPage() {
      const [row] = sql.exec<{ address: string }>("SELECT address FROM last_page").toArray();
      return row?.address ?? null;
    },
  };
}
export type TaskRecords = ReturnType<typeof taskRecords>;
