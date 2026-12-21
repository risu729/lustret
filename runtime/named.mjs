// Private lease for one logical profile. The coordinator supplies verified
// identities, an exact compatibility key and lifecycle events. No tool can
// report that a snapshot, stopped guest or authorization has been checked.
function requireLease(ok) {
  if (!ok) throw new Error("Unavailable named profile");
}

function valid(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    value.isWellFormed() &&
    !value.includes("\0")
  );
}

// Use this name in a dedicated namespace. The coordinator resolves a
// canonical profile ID before routing, independent of the task and image.
export function profileKey({ owner, profile }) {
  requireLease(valid(owner) && valid(profile));
  return JSON.stringify([owner, profile]);
}

function status(row) {
  return { phase: row.phase, revision: row.revision, run: row.run };
}

export function namedProfile(storage) {
  const { sql } = storage;
  sql.exec(`CREATE TABLE IF NOT EXISTS named_profile (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    identity TEXT NOT NULL, task TEXT, authorization TEXT,
    phase TEXT NOT NULL CHECK (phase IN
      ('idle', 'starting', 'active', 'draining', 'saving', 'stopping', 'quarantined')),
    revision INTEGER NOT NULL, run INTEGER, compatibility TEXT, snapshot TEXT,
    CHECK ((phase = 'idle') = (task IS NULL)),
    CHECK ((phase = 'idle') = (authorization IS NULL)),
    CHECK ((phase = 'idle') = (run IS NULL)),
    CHECK (snapshot IS NULL OR phase IN ('stopping', 'idle')),
    CHECK (compatibility IS NOT NULL OR (snapshot IS NULL AND phase = 'idle'))
  )`);

  function read(scope) {
    const identity = profileKey(scope);
    requireLease(valid(scope.task) && valid(scope.authorization));
    const [row] = sql.exec("SELECT * FROM named_profile").toArray();
    if (!row) return { identity, phase: "idle", revision: 0, run: null };
    requireLease(row.identity === identity);
    if (row.phase !== "idle") {
      requireLease(row.task === scope.task && row.authorization === scope.authorization);
    }
    return row;
  }

  // Every transition consumes a revision, including a failed start or
  // invalidation. Keep the row across releases so old callbacks stay stale.
  function change(scope, revision, phases, update) {
    return storage.transactionSync(() => {
      const row = read(scope);
      requireLease(row.revision === revision && phases.includes(row.phase));
      const next = revision + 1;
      requireLease(Number.isSafeInteger(next));
      const { phase, task, authorization, run, compatibility, snapshot, launch } = update(
        row,
        next,
      );
      const idle = phase === "idle";
      sql.exec(
        "INSERT OR REPLACE INTO named_profile VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
        row.identity,
        idle ? null : task,
        idle ? null : authorization,
        phase,
        next,
        idle ? null : run,
        idle && snapshot === null ? null : compatibility,
        snapshot,
      );
      const state = { phase, revision: next, run: idle ? null : run };
      return launch ? { ...state, launch } : state;
    });
  }

  function advance(from, phase) {
    return (scope, revision) => change(scope, revision, [from], (row) => ({ ...row, phase }));
  }

  return {
    // Never expose the other task, its saved handle or a pending save.
    inspect(scope) {
      return storage.transactionSync(() => status(read(scope)));
    },
    acquire(scope, revision, compatibility) {
      requireLease(valid(compatibility));
      return change(scope, revision, ["idle"], (row, next) => ({
        phase: "starting",
        task: scope.task,
        authorization: scope.authorization,
        run: next,
        compatibility,
        // Consume before any I/O. A lost reply cannot repeat the restore.
        snapshot: null,
        launch:
          row.snapshot && row.compatibility === compatibility
            ? { kind: "restore", snapshot: row.snapshot }
            : { kind: "fresh" },
      }));
    },
    ready: advance("starting", "active"),
    drain: advance("active", "draining"),
    // Require a quiescent task and verified clean Chrome exit before saving.
    beginSave: advance("draining", "saving"),
    saved(scope, revision, snapshot) {
      requireLease(valid(snapshot));
      return change(scope, revision, ["saving"], (row) => ({
        ...row,
        phase: "stopping",
        snapshot,
      }));
    },
    // On revocation or uncertain guest state discard even a pending save.
    // A timeout alone cannot free a lease. Use the original task scope for
    // teardown, even when the task can no longer make browser requests.
    invalidate(scope, revision) {
      return change(
        scope,
        revision,
        ["idle", "starting", "active", "draining", "saving", "stopping"],
        (row) => ({
          ...row,
          phase: row.phase === "idle" ? "idle" : "quarantined",
          snapshot: null,
        }),
      );
    },
    // Only after confirmed shutdown of this exact guest and run.
    stopped(scope, revision) {
      return change(scope, revision, ["stopping", "quarantined"], (row) => ({
        ...row,
        phase: "idle",
      }));
    },
  };
}
