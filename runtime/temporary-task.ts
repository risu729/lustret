import { operations, type Outcome, type Receipt, type Scope } from "./operations.ts";
import { admitIf } from "./refusal.ts";
import { type State, unnamedProfile } from "./unnamed.ts";

// Private coordinator for a single authenticated task. Only the trusted
// runtime can provide scope, revisions, fingerprints and lifecycle events.
// No browser I/O or await inside a transition.
const ended: unique symbol = Symbol("ended");
function requireTask(valid: unknown): asserts valid {
  if (!valid) throw new Error("Unavailable temporary task");
}

/** How the browser of an operation starts. */
export type Launch =
  | { kind: "fresh" }
  | { kind: "restore"; snapshot: string; optional?: boolean | undefined };
export interface Admitted {
  launch?: Launch | undefined;
  /** The end of the task before this operation, which a first one does not have. */
  expiresAt?: number | undefined;
  profile: State;
}

function report<Given extends Receipt, Now extends State>(state: Now, receipt: Given) {
  return { ...receipt, next: state.phase === "saving" ? null : receipt.next, profile: state };
}

type Report = ReturnType<typeof report<Receipt, State>>;

export function temporaryTask(storage: DurableObjectStorage, clock: () => number = Date.now) {
  // Join both state machines to the same outer transaction. Never expose
  // these adapters separately or call them outside a transition.
  const joined = { sql: storage.sql, transactionSync: <Result>(action: () => Result) => action() };
  const ledger = operations(joined);
  let at: number;
  const profile = unnamedProfile(joined, () => at);

  function finish(scope: Scope): typeof ended {
    ledger.end(scope);
    profile.end(scope);
    return ended;
  }

  function run<Result>(scope: Scope, action: (state: State) => Result | typeof ended) {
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
    open(scope: Scope) {
      return run(scope, (state) => {
        requireTask(state.phase === "new");
        return report(state, ledger.open(scope));
      });
    },
    status(scope: Scope, id?: string) {
      return run(scope, (state) => report(state, ledger.status(scope, id)));
    },
    // Only a newly accepted browser command counts as use. Keep the
    // snapshot pointer private. A replay returns a receipt, never a launch.
    // repeats names an unknown operation that the caller repeats on purpose.
    admit(scope: Scope, id: string, digest: string, repeats?: string | null) {
      return run(scope, (state): Admitted & Report & { accepted: boolean } => {
        const receipt = ledger.accept(scope, id, digest, repeats);
        if (!receipt.accepted) return report(state, receipt);
        let launch: Launch | undefined;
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
    dispatch(scope: Scope, id: string, revision: number) {
      return run(scope, (state) => {
        requireTask(
          state.revision === revision && (state.phase === "restoring" || state.phase === "active"),
        );
        if (state.phase === "restoring") profile.restored(scope, revision);
        return report(profile.status(scope), ledger.dispatch(scope, id));
      });
    },
    complete(scope: Scope, id: string, outcome: Outcome) {
      return run(scope, (state) => report(state, ledger.complete(scope, id, outcome)));
    },
    // A disconnect alone changes nothing. Keep the outstanding operation
    // until the old controller has been fenced and this guest is confirmed
    // quiescent and reusable. On a lost or unverified guest use end instead.
    interrupted(scope: Scope, id: string, revision: number) {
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
    postpone(scope: Scope, id: string, { launch, expiresAt, profile: { revision } }: Admitted) {
      return run(scope, () => {
        requireTask(launch && revision !== undefined);
        ledger.withdraw(scope, id);
        if (launch.kind === "restore") {
          requireTask(expiresAt !== undefined);
          profile.postponed(scope, revision, { ...launch, expiresAt });
        } else profile.forget(scope, revision);
        return null;
      });
    },
    reconcile(scope: Scope, id: string) {
      return run(scope, (state) => report(state, ledger.reconcile(scope, id)));
    },
    beginIdleStop(scope: Scope, revision: number) {
      return run(scope, () => {
        requireTask(ledger.status(scope).next !== null);
        return profile.beginIdleStop(scope, revision);
      });
    },
    saved(scope: Scope, revision: number, snapshot: string) {
      return run(scope, () => profile.saved(scope, revision, snapshot));
    },
    // Call when the controller instance holds no browser connection, as after
    // it takes over. Nobody can use or save an earlier run then. An idle task
    // keeps its snapshot. On an error the caller must stop any remaining guest.
    restarted(scope: Scope) {
      return run(scope, (state) =>
        state.phase === "new" || state.phase === "idle" ? state : finish(scope),
      );
    },
    end(scope: Scope) {
      storage.transactionSync(() => {
        finish(scope);
      });
    },
  };
}
