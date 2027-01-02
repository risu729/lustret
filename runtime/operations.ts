import { admitIf, Refusal } from "./refusal.ts";

/** Who may use a task, as the trusted runtime knows it. */
export interface Scope {
  owner: string;
  task: string;
  authorization: string;
}
type Phase = "accepted" | "dispatched" | "completed" | "cancelled" | "unknown" | "reconciled";
type Row = {
  id: string;
  digest: string;
  repeats: string | null;
  phase: Phase;
  failed: number | null;
  person_needed: number | null;
};
/** How a completed operation has ended. */
export interface Outcome {
  failed: boolean;
  personNeeded: boolean;
}
export interface Receipt {
  /** How a completed operation ended is null in every other phase. */
  operation:
    | ({ id: string; phase: Phase } & { [name in keyof Outcome]: Outcome[name] | null })
    | null;
  next: string | null;
  firstUnknown: string | null;
}

// Private, one SQLite store per authenticated task. The coordinator checks the
// live owner, task, authorization, lease and guest isolation before each call.
// Only the coordinator reports dispatch, completion, recovery or reconciliation.
// A digest binds the normalized operation, including its targets and inputs.
// A JSON-RPC request ID never identifies an operation.
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable operation");
}

function scopeValues({ owner, task, authorization }: Scope) {
  const values = [owner, task, authorization];
  check(values.every((v) => typeof v === "string" && v.length > 0 && v.length <= 256));
  return values;
}

type Ended = Pick<Row, "id" | "phase"> & Partial<Row>;
function outcome({ id, phase, failed = null, person_needed: person = null }: Ended) {
  return {
    id,
    phase,
    failed: failed === null ? null : failed === 1,
    personNeeded: person === null ? null : person === 1,
  };
}

/** One store, or the part of it that joins the transaction of a caller. */
export type Store = Pick<DurableObjectStorage, "sql" | "transactionSync">;

export function operations(storage: Store) {
  const { sql } = storage;
  sql.exec(`CREATE TABLE IF NOT EXISTS operation_task (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner TEXT NOT NULL, task TEXT NOT NULL, authorization TEXT NOT NULL,
    next_id TEXT
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS operations (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
    repeats TEXT, phase TEXT NOT NULL CHECK (phase IN
      ('accepted','dispatched','completed','cancelled','unknown','reconciled')),
    failed INTEGER, person_needed INTEGER,
    CHECK ((phase = 'completed') = (failed IS NOT NULL)),
    CHECK ((phase = 'completed') = (person_needed IS NOT NULL))
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS by_phase ON operations (phase, seq)");

  function first<Found extends Record<string, SqlStorageValue>>(
    query: string,
    ...values: SqlStorageValue[]
  ): Found | undefined {
    return sql.exec<Found>(query, ...values).toArray()[0];
  }
  function task(scope: Scope) {
    const row = first<{ next_id: string | null }>(
      "SELECT next_id FROM operation_task WHERE owner = ? AND task = ? AND authorization = ?",
      ...scopeValues(scope),
    );
    admitIf(row, "no_task");
    return row;
  }
  function current<Result>(scope: Scope, action: (next: string) => Result) {
    return storage.transactionSync(() => {
      const row = task(scope);
      admitIf(row.next_id !== null, "no_task");
      return action(row.next_id);
    });
  }
  function find(id: string) {
    check(typeof id === "string" && id.length === 36);
    return first<Row>("SELECT * FROM operations WHERE id = ?", id);
  }
  function busy() {
    return first("SELECT 1 FROM operations WHERE phase IN ('accepted','dispatched') LIMIT 1");
  }
  function view(next: string, row?: Ended): Receipt {
    const unresolved = first<{ id: string }>(
      "SELECT id FROM operations WHERE phase = 'unknown' ORDER BY seq LIMIT 1",
    );
    return {
      operation: row ? outcome(row) : null,
      next: busy() ? null : next,
      firstUnknown: unresolved?.id ?? null,
    };
  }
  function change(
    scope: Scope,
    id: string,
    transitions: { [from in Phase]?: Phase },
    { failed = null, personNeeded = null }: { [name in keyof Outcome]?: Outcome[name] | null } = {},
  ) {
    return current(scope, (next) => {
      const row = find(id);
      admitIf(row, "no_operation");
      const phase = transitions[row.phase];
      admitIf(phase, "not_running");
      const ended = [failed, personNeeded].map((flag) => (flag === null ? null : Number(flag)));
      sql.exec(
        "UPDATE operations SET phase = ?, failed = ?, person_needed = ? WHERE id = ?",
        phase,
        ...ended,
        id,
      );
      return view(next, find(id));
    });
  }
  // Never infer that a dispatched action did nothing. Even killing Chrome
  // cannot roll back an accepted site request or its background effects.
  function interrupt() {
    sql.exec("UPDATE operations SET phase = 'cancelled' WHERE phase = 'accepted'");
    sql.exec("UPDATE operations SET phase = 'unknown' WHERE phase = 'dispatched'");
  }
  return {
    open(scope: Scope) {
      return storage.transactionSync(() => {
        check(!first("SELECT 1 FROM operation_task"));
        const next = crypto.randomUUID();
        sql.exec("INSERT INTO operation_task VALUES (1, ?, ?, ?, ?)", ...scopeValues(scope), next);
        return view(next);
      });
    },
    status(scope: Scope, id?: string) {
      return current(scope, (next) => {
        const row =
          id === undefined
            ? first<Row>("SELECT * FROM operations ORDER BY seq DESC LIMIT 1")
            : find(id);
        admitIf(id === undefined || row, "no_operation");
        return view(next, row);
      });
    },
    // Never repeat an unknown outcome by accident. A caller that has checked
    // the page can name the latest matching operation in repeats. That one
    // stays unknown. Naming it is a statement of intent, not evidence.
    accept(scope: Scope, id: string, digest: string, repeats: string | null = null) {
      check(typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest));
      return current(scope, (next) => {
        const prior = find(id);
        if (prior) {
          admitIf(prior.digest === digest && prior.repeats === repeats, "stale_operation");
          return { accepted: false, ...view(next, prior) };
        }
        admitIf(!busy(), "busy");
        admitIf(id === next, "stale_operation");
        const unresolved = first<{ id: string }>(
          "SELECT id FROM operations WHERE phase = 'unknown' AND digest = ? ORDER BY seq DESC LIMIT 1",
          digest,
        );
        // Tell the agent which operation to name. Status shows only the oldest.
        if (unresolved && repeats !== unresolved.id)
          throw new Refusal("unknown_outcome", { operation: unresolved.id });
        admitIf(unresolved || repeats === null, "nothing_to_repeat");
        sql.exec(
          "INSERT INTO operations (id, digest, repeats, phase) VALUES (?, ?, ?, 'accepted')",
          id,
          digest,
          repeats,
        );
        const following = crypto.randomUUID();
        sql.exec("UPDATE operation_task SET next_id = ?", following);
        return { accepted: true, ...view(following, { id, phase: "accepted" }) };
      });
    },
    // Commit this transition before sending the operation to the guest. Only
    // the successful caller may send it once. Disable transport retries.
    dispatch: (scope: Scope, id: string) => change(scope, id, { accepted: "dispatched" }),
    // Store how it ended with it. The reply that says so can get lost.
    complete(scope: Scope, id: string, { failed, personNeeded }: Outcome) {
      check(typeof failed === "boolean" && typeof personNeeded === "boolean");
      return change(scope, id, { dispatched: "completed" }, { failed, personNeeded });
    },
    // Nothing was sent, and the same ID can be used again.
    withdraw(scope: Scope, id: string) {
      return current(scope, () => {
        admitIf(find(id)?.phase === "accepted", "not_running");
        sql.exec("DELETE FROM operations WHERE id = ?", id);
        sql.exec("UPDATE operation_task SET next_id = ?", id);
      });
    },
    cancel: (scope: Scope, id: string) =>
      change(scope, id, { accepted: "cancelled", dispatched: "unknown" }),
    // Require independent evidence from the destination, never a client flag.
    reconcile: (scope: Scope, id: string) => change(scope, id, { unknown: "reconciled" }),
    // Only after retiring the previous controller and fencing its guest.
    recover(scope: Scope) {
      return current(scope, interrupt);
    },
    end(scope: Scope) {
      return storage.transactionSync(() => {
        sql.exec(
          "INSERT INTO operation_task VALUES (1, ?, ?, ?, NULL) ON CONFLICT(singleton) DO NOTHING",
          ...scopeValues(scope),
        );
        task(scope);
        interrupt();
        sql.exec("UPDATE operation_task SET next_id = NULL");
      });
    },
  };
}
