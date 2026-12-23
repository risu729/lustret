// Private, one SQLite store per authenticated task. The coordinator checks the
// live owner, task, authorization, lease and guest isolation before each call.
// Only the coordinator reports dispatch, completion, recovery or reconciliation.
// A digest binds the normalized operation, including its targets and inputs.
// A JSON-RPC request ID never identifies an operation.
function check(ok) {
  if (!ok) throw new Error("Unavailable operation");
}

function scopeValues({ owner, task, authorization }) {
  const values = [owner, task, authorization];
  check(values.every((v) => typeof v === "string" && v.length > 0 && v.length <= 256));
  return values;
}

export function operations(storage) {
  const { sql } = storage;
  sql.exec(`CREATE TABLE IF NOT EXISTS operation_task (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner TEXT NOT NULL, task TEXT NOT NULL, authorization TEXT NOT NULL,
    next_id TEXT
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS operations (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
    repeats TEXT, phase TEXT NOT NULL CHECK (phase IN
      ('accepted','dispatched','completed','cancelled','unknown','reconciled'))
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS by_phase ON operations (phase, seq)");

  function first(query, ...values) {
    return sql.exec(query, ...values).toArray()[0];
  }
  function task(scope) {
    const row = first(
      "SELECT next_id FROM operation_task WHERE owner = ? AND task = ? AND authorization = ?",
      ...scopeValues(scope),
    );
    check(row);
    return row;
  }
  function current(scope, action) {
    return storage.transactionSync(() => {
      const row = task(scope);
      check(row.next_id !== null);
      return action(row.next_id);
    });
  }
  function find(id) {
    check(typeof id === "string" && id.length === 36);
    return first("SELECT id, phase, digest, repeats FROM operations WHERE id = ?", id);
  }
  function busy() {
    return first("SELECT 1 FROM operations WHERE phase IN ('accepted','dispatched') LIMIT 1");
  }
  function view(next, row) {
    const unresolved = first(
      "SELECT id FROM operations WHERE phase = 'unknown' ORDER BY seq LIMIT 1",
    );
    return {
      operation: row ? { id: row.id, phase: row.phase } : null,
      next: busy() ? null : next,
      firstUnknown: unresolved?.id ?? null,
    };
  }
  function change(scope, id, transitions) {
    return current(scope, (next) => {
      const row = find(id);
      const phase = row && transitions[row.phase];
      check(phase);
      sql.exec("UPDATE operations SET phase = ? WHERE id = ?", phase, id);
      return view(next, { id, phase });
    });
  }
  // Never infer that a dispatched action did nothing. Even killing Chrome
  // cannot roll back an accepted site request or its background effects.
  function interrupt() {
    sql.exec("UPDATE operations SET phase = 'cancelled' WHERE phase = 'accepted'");
    sql.exec("UPDATE operations SET phase = 'unknown' WHERE phase = 'dispatched'");
  }
  return {
    open(scope) {
      return storage.transactionSync(() => {
        check(!first("SELECT 1 FROM operation_task"));
        const next = crypto.randomUUID();
        sql.exec("INSERT INTO operation_task VALUES (1, ?, ?, ?, ?)", ...scopeValues(scope), next);
        return view(next);
      });
    },
    status(scope, id = undefined) {
      return current(scope, (next) => {
        const row =
          id === undefined
            ? first("SELECT id, phase FROM operations ORDER BY seq DESC LIMIT 1")
            : find(id);
        check(id === undefined || row);
        return view(next, row);
      });
    },
    // Never repeat an unknown outcome by accident. A caller that has checked
    // the page can name the latest matching operation in repeats. That one
    // stays unknown. Naming it is a statement of intent, not evidence.
    accept(scope, id, digest, repeats = null) {
      check(typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest));
      return current(scope, (next) => {
        const prior = find(id);
        if (prior) {
          check(prior.digest === digest && prior.repeats === repeats);
          return { accepted: false, ...view(next, prior) };
        }
        check(id === next && !busy());
        const unresolved = first(
          "SELECT id FROM operations WHERE phase = 'unknown' AND digest = ? ORDER BY seq DESC LIMIT 1",
          digest,
        );
        const unknown = unresolved?.id ?? null;
        // Tell the owner which operation to name. Status shows only the oldest.
        if (repeats !== unknown)
          throw Object.assign(new Error("Unavailable operation"), { unknown });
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
    dispatch: (scope, id) => change(scope, id, { accepted: "dispatched" }),
    complete: (scope, id) => change(scope, id, { dispatched: "completed" }),
    cancel: (scope, id) => change(scope, id, { accepted: "cancelled", dispatched: "unknown" }),
    // Require independent evidence from the destination, never a client flag.
    reconcile: (scope, id) => change(scope, id, { unknown: "reconciled" }),
    // Only after retiring the previous controller and fencing its guest.
    recover(scope) {
      return current(scope, interrupt);
    },
    end(scope) {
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
