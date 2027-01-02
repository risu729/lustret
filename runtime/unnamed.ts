import type { Store } from "./operations.ts";
import { admitIf } from "./refusal.ts";

// The browser of a task without a named profile, in the task's own object.
// Never accept the clock, snapshot ID or lifecycle events from a tool.
const lifetime = 24 * 60 * 60 * 1000;

function valid(value: unknown) {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function requireState(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable temporary profile");
}

type Phase = "active" | "saving" | "idle" | "restoring" | "closed";
type Row = {
  phase: Phase;
  revision: number;
  last_used: number;
  snapshot: string | null;
};
export interface Summary {
  phase: Phase;
  revision: number;
  expiresAt: number;
}

/** Before the first browser and after the end there is no more than the phase. */
export type State = Summary | { phase: "new" | "closed"; revision?: never; expiresAt?: never };

function summary(row: Row): Summary {
  return { phase: row.phase, revision: row.revision, expiresAt: row.last_used + lifetime };
}

// Use one SQLite-backed storage instance per task. This table has a single
// row for an unnamed profile and never stores Chrome data or credentials.
export function unnamedProfile(storage: Store, clock: () => number = Date.now) {
  const { sql } = storage;
  function now() {
    const at = clock();
    requireState(Number.isSafeInteger(at) && at >= 0 && Number.isSafeInteger(at + lifetime));
    return at;
  }

  function read() {
    const [row] = sql.exec<Row>("SELECT * FROM unnamed_profile").toArray();
    admitIf(row, "no_task");
    return row;
  }

  // The revision changes even for two actions in the same millisecond. Only
  // the task coordinator holds it. Delayed callbacks cannot save a later run.
  function next(row: Row, phase: Phase, used: number, snapshot: string | null = null) {
    const revision = row.revision + 1;
    requireState(Number.isSafeInteger(revision));
    sql.exec(
      "UPDATE unnamed_profile SET revision = ?, phase = ?, last_used = ?, snapshot = ? WHERE singleton = 1",
      revision,
      phase,
      used,
      snapshot,
    );
    return revision;
  }

  function checked<Result>(apply: (row: Row, at: number) => Result) {
    const row = read();
    if (row.phase === "closed") return null;
    const at = now();
    if (at >= row.last_used + lifetime) {
      // Keep the expiry decision even if the wall clock later moves back.
      next(row, "closed", row.last_used);
      return null;
    }
    requireState(at >= row.last_used);
    return apply(row, at);
  }

  function current<Result>(apply: (row: Row, at: number) => Result) {
    const result = storage.transactionSync(() => checked(apply));
    // Throwing inside transactionSync would roll back the expiry.
    requireState(result !== null);
    return result;
  }

  function transition<Result>(
    revision: number,
    phase: Phase,
    apply: (row: Row, at: number) => Result,
  ) {
    return current((row, at) => {
      requireState(row.revision === revision && row.phase === phase);
      return apply(row, at);
    });
  }

  return {
    // Call only on a newly admitted browser operation. Task status, polling
    // and container background work never count as use.
    start() {
      return storage.transactionSync(() => {
        requireState(!sql.exec("SELECT 1 FROM unnamed_profile").toArray().length);
        sql.exec("INSERT INTO unnamed_profile VALUES (1, 'active', 1, ?, NULL)", now());
        return 1;
      });
    },
    // Private reconciliation after a restart needs the revision, never a
    // snapshot handle. A read must not renew a task or mark a guest ready.
    status() {
      return current(summary);
    },
    // The task coordinator must tell a never-started browser from a terminal
    // one and commit expiry across both tables before it rejects a command.
    inspect(): State {
      return storage.transactionSync(() => {
        if (!sql.exec("SELECT 1 FROM unnamed_profile").toArray().length) return { phase: "new" };
        return checked(summary) ?? { phase: "closed" };
      });
    },
    use(revision: number) {
      return transition(revision, "active", (row, at) => next(row, "active", at));
    },
    // Only a quiescent idle stop may enter the snapshot path. Close and
    // revocation must use end(), including during a save.
    beginIdleStop(revision: number) {
      return transition(revision, "active", (row) => next(row, "saving", row.last_used));
    },
    // Report only a verified snapshot after clean Chrome shutdown and
    // confirmed guest stop. A delayed save cannot extend the deadline.
    saved(revision: number, snapshot: string) {
      requireState(valid(snapshot));
      return transition(revision, "saving", (row) => next(row, "idle", row.last_used, snapshot));
    },
    // Consume the pointer before restoring. A crash cannot make this copy
    // available for another attempt. The next run needs a fresh idle save.
    resume(revision: number) {
      return transition(revision, "idle", (row, at) => {
        const { snapshot } = row;
        requireState(snapshot !== null);
        return { snapshot, revision: next(row, "restoring", at) };
      });
    },
    // A fresh, admitted browser command starts the restore. Its completion
    // alone never extends the deadline. Recheck before enabling traffic.
    restored(revision: number) {
      return transition(revision, "restoring", (row) => next(row, "active", row.last_used));
    },
    // The restore has failed before anything ran, so its copy waits again, until
    // the same time as before.
    postponed(revision: number, { snapshot, expiresAt }: { snapshot: string; expiresAt: number }) {
      requireState(valid(snapshot));
      return transition(revision, "restoring", (row) =>
        next(row, "idle", expiresAt - lifetime, snapshot),
      );
    },
    // The same for the first start of a browser.
    forget(revision: number) {
      return transition(revision, "active", () => {
        requireState(revision === 1);
        sql.exec("DELETE FROM unnamed_profile");
      });
    },
    // An authoritative task end always wins over a stale timer or save.
    // Keep the tombstone so an old task cannot call start() a second time.
    end() {
      return storage.transactionSync(() => {
        // A close can arrive before the first admitted command reaches us.
        sql.exec("INSERT OR IGNORE INTO unnamed_profile VALUES (1, 'closed', 1, 0, NULL)");
        const row = read();
        if (row.phase !== "closed") next(row, "closed", row.last_used);
      });
    },
  };
}
