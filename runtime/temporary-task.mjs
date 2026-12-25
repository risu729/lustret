import { operations } from "./operations.mjs";
import { admitIf } from "./refusal.mjs";
import { unnamedProfile } from "./unnamed.mjs";

// Private coordinator for a single authenticated task. Only the trusted
// runtime can provide scope, revisions, fingerprints and lifecycle events.
// No browser I/O or await inside a transition.
const ended = Symbol("ended");
function requireTask(valid) {
  if (!valid) throw new Error("Unavailable temporary task");
}

function report(state, receipt) {
  return { ...receipt, next: state.phase === "saving" ? null : receipt.next, profile: state };
}

export function temporaryTask(storage, clock = Date.now) {
  // Join both state machines to the same outer transaction. Never expose
  // these adapters separately or call them outside a transition.
  const joined = { sql: storage.sql, transactionSync: (action) => action() };
  const ledger = operations(joined);
  let at;
  const profile = unnamedProfile(joined, () => at);

  function finish(scope) {
    ledger.end(scope);
    profile.end(scope);
    return ended;
  }

  function run(scope, action) {
    const result = storage.transactionSync(() => {
      at = clock();
      const state = profile.inspect(scope);
      if (state.phase === "closed") return finish(scope);
      return action(state);
    });
    // Neither table may roll back an observed expiry or a failed restore.
    admitIf(result !== ended, "no_task");
    return result;
  }

  return {
    open(scope) {
      return run(scope, (state) => {
        requireTask(state.phase === "new");
        return report(state, ledger.open(scope));
      });
    },
    status(scope, id) {
      return run(scope, (state) => report(state, ledger.status(scope, id)));
    },
    // Only a newly accepted browser command counts as use. Keep the
    // snapshot pointer private. A replay returns a receipt, never a launch.
    // repeats names an unknown operation that the caller repeats on purpose.
    admit(scope, id, digest, repeats) {
      return run(scope, (state) => {
        const receipt = ledger.accept(scope, id, digest, repeats);
        if (!receipt.accepted) return report(state, receipt);
        let launch;
        if (state.phase === "new") {
          profile.start(scope);
          launch = { kind: "fresh" };
        } else if (state.phase === "active") {
          profile.use(scope, state.revision);
        } else {
          admitIf(state.phase !== "saving", "saving");
          requireTask(state.phase === "idle");
          const { snapshot } = profile.resume(scope, state.revision);
          launch = { kind: "restore", snapshot };
        }
        const { expiresAt } = state;
        return { ...report(profile.status(scope), receipt), launch, expiresAt };
      });
    },
    // The caller has verified that the guest is ready for this task.
    // Block site traffic during launch. Only after this commit can the
    // caller authorize traffic and send the operation exactly once.
    dispatch(scope, id, revision) {
      return run(scope, (state) => {
        requireTask(
          state.revision === revision && (state.phase === "restoring" || state.phase === "active"),
        );
        if (state.phase === "restoring") profile.restored(scope, revision);
        return report(profile.status(scope), ledger.dispatch(scope, id));
      });
    },
    complete(scope, id, outcome) {
      return run(scope, (state) => report(state, ledger.complete(scope, id, outcome)));
    },
    // A disconnect alone changes nothing. Keep the outstanding operation
    // until the old controller has been fenced and this guest is confirmed
    // quiescent and reusable. On a lost or unverified guest use end instead.
    interrupted(scope, id, revision) {
      return run(scope, (state) => {
        // Refuses an operation that is not outstanding, so id is the latest.
        const receipt = ledger.cancel(scope, id);
        requireTask(state.revision === revision);
        if (state.phase === "restoring") profile.restored(scope, revision);
        return report(profile.status(scope), receipt);
      });
    },
    // The browser of this launch never started, and its guest is fenced. The
    // operation and the launch are as they were before their admission.
    postpone(scope, id, { launch, expiresAt, profile: { revision } }) {
      return run(scope, () => {
        ledger.withdraw(scope, id);
        if (launch.kind === "restore") profile.postponed(scope, revision, { ...launch, expiresAt });
        else profile.forget(scope, revision);
        return null;
      });
    },
    reconcile(scope, id) {
      return run(scope, (state) => report(state, ledger.reconcile(scope, id)));
    },
    beginIdleStop(scope, revision) {
      return run(scope, () => {
        requireTask(ledger.status(scope).next !== null);
        return profile.beginIdleStop(scope, revision);
      });
    },
    saved(scope, revision, snapshot) {
      return run(scope, () => profile.saved(scope, revision, snapshot));
    },
    // Call when the controller instance holds no browser connection, as after
    // it takes over. Nobody can use or save an earlier run then. An idle task
    // keeps its snapshot. On an error the caller must stop any remaining guest.
    restarted(scope) {
      return run(scope, (state) =>
        state.phase === "new" || state.phase === "idle" ? state : finish(scope),
      );
    },
    end(scope) {
      storage.transactionSync(() => {
        finish(scope);
      });
    },
  };
}
